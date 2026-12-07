import { isIP } from "node:net";
import { drizzleAdapter } from "@better-auth/drizzle-adapter";
import {
  type Database,
  account,
  accountRelations,
  session,
  sessionRelations,
  twoFactor as twoFactorTable,
  user,
  userRelations,
  verification,
} from "@crewmunk/db";
import { betterAuth } from "better-auth";
import { twoFactor } from "better-auth/plugins/two-factor";
import type { SoloLaunch } from "./solo.js";

export interface E1RuntimeConfig {
  databaseUrl: string;
  authSecret: string;
  apiOrigin: string;
  webOrigin: string;
  webTransport?: "tls-loopback" | "tls-proxy";
  // D11: one implicit owner on loopback, signed in by this launch's access token only.
  mode?: "solo";
  soloLaunch?: SoloLaunch;
}

const dnsName = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function validateRuntimeConfig(config: E1RuntimeConfig): E1RuntimeConfig {
  try {
    if (
      typeof config.databaseUrl !== "string" ||
      !config.databaseUrl ||
      typeof config.authSecret !== "string" ||
      Buffer.byteLength(config.authSecret) < 32 ||
      (config.webTransport !== undefined &&
        config.webTransport !== "tls-loopback" &&
        config.webTransport !== "tls-proxy") ||
      (config.mode !== undefined && config.mode !== "solo") ||
      (config.mode === "solo") !== (config.soloLaunch !== undefined)
    )
      throw new Error();
    // Solo is plain loopback HTTP with the web on the API origin, never behind the facade.
    if (
      config.mode === "solo" &&
      (config.webTransport !== undefined ||
        config.webOrigin !== config.apiOrigin ||
        config.soloLaunch?.accessTokenSha256.length !== 32)
    )
      throw new Error();
    const api = new URL(config.apiOrigin);
    if (
      api.protocol !== "http:" ||
      api.hostname !== "127.0.0.1" ||
      !api.port ||
      api.origin !== config.apiOrigin
    )
      throw new Error();

    const web = new URL(config.webOrigin);
    if (web.origin !== config.webOrigin) throw new Error();
    if (config.webTransport === "tls-proxy") {
      if (
        web.protocol !== "https:" ||
        web.port === "0" ||
        web.hostname.length > 253 ||
        !dnsName.test(web.hostname) ||
        isIP(web.hostname)
      )
        throw new Error();
    } else {
      const secureWeb = config.webTransport === "tls-loopback";
      if (
        web.protocol !== (secureWeb ? "https:" : "http:") ||
        web.hostname !== "127.0.0.1" ||
        !web.port ||
        (secureWeb && Number(web.port) < 1024)
      )
        throw new Error();
    }
  } catch {
    throw new Error("Configuration E1 invalide.");
  }
  return config;
}

export function authOrigin(config: E1RuntimeConfig) {
  return config.webTransport === "tls-proxy" ? config.webOrigin : config.apiOrigin;
}

// D10/D11: the one switch for the second factor. Every instance served beyond loopback requires
// an enrolled TOTP factor before any project access; loopback recipes keep password sign-in until
// the solo mode (D11) replaces them.
export const secondFactorRequired = (config: E1RuntimeConfig) =>
  config.webTransport === "tls-proxy";

// H1: behind the facade the client is the single Cf-Connecting-Ip value. Caddy drops a copy that
// does not come from Cloudflare's edge (infra/Caddyfile.desktop), and the edge sets one value.
export function clientIp(value: string | null | undefined) {
  const ip = value?.trim();
  return ip && isIP(ip) ? ip : undefined;
}
// The factor budget per account, across sign-in challenges and resets (better-auth's defaults).
export const SECOND_FACTOR_LOCKOUT = { maxFailedAttempts: 10, durationSeconds: 900 };
// D22: sign-in and second-factor attempts, 10 per minute per client (better-auth: 3 per 10 s).
export const SIGN_IN_LIMIT = { window: 60, max: 10 };
// Without a client IP every request shares one bucket, so that bucket gets ten times more.
const sharedCeiling = (request: Request) =>
  clientIp(request.headers.get("cf-connecting-ip"))
    ? SIGN_IN_LIMIT
    : { ...SIGN_IN_LIMIT, max: SIGN_IN_LIMIT.max * 10 };

// better-auth lets BETTER_AUTH_TELEMETRY override `telemetry: { enabled: false }`, so every
// better-auth instance refuses to start with it set.
export function assertTelemetryOff() {
  const telemetry = process.env.BETTER_AUTH_TELEMETRY?.toLowerCase();
  if (telemetry && telemetry !== "0" && telemetry !== "false")
    throw new Error("BETTER_AUTH_TELEMETRY must stay unset: telemetry is off.");
}

export function createRuntimeAuth(db: Database, config: E1RuntimeConfig) {
  validateRuntimeConfig(config);
  assertTelemetryOff();
  return betterAuth({
    database: drizzleAdapter(db, {
      provider: "pg",
      schema: {
        user,
        session,
        account,
        verification,
        twoFactor: twoFactorTable,
        userRelations,
        sessionRelations,
        accountRelations,
      },
    }),
    baseURL: authOrigin(config),
    secret: config.authSecret,
    trustedOrigins: [config.webOrigin],
    logger: { disabled: true },
    telemetry: { enabled: false },
    // TOTP and recovery codes only: no otpOptions, so no email or SMS code can be sent.
    plugins: [twoFactor({ issuer: "CrewMunk", accountLockout: SECOND_FACTOR_LOCKOUT })],
    emailAndPassword: { enabled: true, disableSignUp: true },
    session: {
      // Solo: a launch's one session lasts the launch; every start deletes all sessions.
      expiresIn: config.mode === "solo" ? 365 * 24 * 3600 : 3600,
      disableSessionRefresh: true,
      cookieCache: { enabled: false },
      // M3: the second-factor proof belongs to the session; only the API's verify paths set it.
      additionalFields: { secondFactorAt: { type: "date", required: false, input: false } },
    },
    ...(config.webTransport === "tls-proxy" && {
      rateLimit: {
        enabled: true,
        customRules: { "/sign-in/*": sharedCeiling, "/two-factor/*": sharedCeiling },
      },
    }),
    advanced: {
      // Cookies ignore the port: solo's name never meets an E1 loopback instance's on 127.0.0.1.
      cookiePrefix: config.mode === "solo" ? "crewmunk-solo" : "crewmunk-e1",
      useSecureCookies: config.webTransport !== undefined,
      trustedProxyHeaders: false,
      ...(config.webTransport === "tls-proxy" && {
        ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
      }),
      defaultCookieAttributes: {
        httpOnly: true,
        sameSite: config.mode === "solo" ? "strict" : "lax",
      },
    },
  });
}

export function runtimeConfigFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  webTransport?: E1RuntimeConfig["webTransport"],
): E1RuntimeConfig {
  return validateRuntimeConfig({
    databaseUrl: env.CREWMUNK_DATABASE_URL ?? "",
    authSecret: env.CREWMUNK_AUTH_SECRET ?? "",
    apiOrigin: env.CREWMUNK_API_ORIGIN ?? "",
    webOrigin: env.CREWMUNK_WEB_ORIGIN ?? "",
    ...(webTransport && { webTransport }),
  });
}
