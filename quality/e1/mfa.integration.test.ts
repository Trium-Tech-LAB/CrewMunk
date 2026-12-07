// D10: application MFA for every member of an instance served beyond loopback (tls-proxy).
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { buildApp } from "../../apps/api/src/app.js";
import { createFixtureBootstrap } from "../../apps/api/src/fixture.js";
import { issueEnrolmentCode, resetSecondFactor } from "../../apps/api/src/second-factor.js";
import { createDatabase } from "../../packages/db/src/index.js";
import { totp, wrongTotp } from "./totp.mjs";

type FastifyInstance = ReturnType<typeof buildApp>;

type Context = { databaseUrl: string; authSecret: string; apiOrigin: string; webOrigin: string };
const contextPath = process.env.CREWMUNK_E1_CONTEXT_PATH;
if (!contextPath || (statSync(contextPath).mode & 0o077) !== 0)
  throw new Error("The private recipe context must be protected.");
const context = JSON.parse(readFileSync(contextPath, "utf8")) as Context;
const webOrigin = "https://crewmunk.test";
const config = { ...context, webOrigin, webTransport: "tls-proxy" as const };
const { pool, db } = createDatabase(context.databaseUrl);
const opened: FastifyInstance[] = [];
// better-auth keeps its memory rate limit per process and, without a trusted client IP, in one
// bucket per path. The clock (shared by the in-process server and the test authenticator) jumps
// past the 60 s window (D22) before each test, so each test starts from an empty bucket.
const nextWindow = () => vi.setSystemTime(Date.now() + 61_000);
vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
beforeEach(nextWindow);
afterEach(async () => {
  await Promise.all(opened.splice(0).map((app) => app.close()));
});
afterAll(async () => {
  vi.useRealTimers();
  await pool.end();
});

type Member = { id: string; email: string; password: string; projectId: string };
// Each member has a project of their own, so these tests leave the E1 fixture untouched.
async function member(): Promise<Member> {
  const email = `mfa-${randomUUID()}@recipe.invalid`;
  const password = randomBytes(32).toString("base64url");
  const { user } = await createFixtureBootstrap(db, context).api.signUpEmail({
    body: { name: "MFA member", email, password },
  });
  const organizationId = randomUUID();
  const projectId = randomUUID();
  await pool.query("INSERT INTO organizations (id,name) VALUES ($1,'MFA organization')", [
    organizationId,
  ]);
  await pool.query("INSERT INTO projects (id,organization_id,name) VALUES ($1,$2,'MFA project')", [
    projectId,
    organizationId,
  ]);
  await pool.query(
    "INSERT INTO organization_memberships (organization_id,user_id) VALUES ($1,$2)",
    [organizationId, user.id],
  );
  await pool.query("INSERT INTO project_memberships (project_id,user_id) VALUES ($1,$2)", [
    projectId,
    user.id,
  ]);
  await pool.query(
    "INSERT INTO project_capabilities (project_id,user_id,capability) VALUES ($1,$2,'project.read')",
    [projectId, user.id],
  );
  return { id: user.id, email, password, projectId };
}

// One browser: a cookie jar over app.inject, with the facade origin and the CSRF header, and
// optionally the Cf-Connecting-Ip value Caddy lets through from Cloudflare's edge.
function browser(app: FastifyInstance, extra: Record<string, string> = {}) {
  const jar = new Map<string, string>();
  return {
    jar,
    async call(method: "GET" | "POST", path: string, body?: unknown) {
      const response = await app.inject({
        method,
        url: `/api/e1${path}`,
        headers: {
          origin: webOrigin,
          "x-crewmunk-csrf": "1",
          ...extra,
          ...(jar.size && {
            cookie: [...jar].map(([name, value]) => `${name}=${value}`).join("; "),
          }),
        },
        ...(body !== undefined && { payload: body as object }),
      });
      const set = response.headers["set-cookie"] ?? [];
      for (const cookie of Array.isArray(set) ? set : [set]) {
        const [pair = ""] = cookie.split(";", 1);
        const index = pair.indexOf("=");
        const name = pair.slice(0, index);
        const value = pair.slice(index + 1);
        if (!value || /max-age=0/i.test(cookie)) jar.delete(name);
        else jar.set(name, value);
      }
      return { status: response.statusCode, body: response.json() };
    },
  };
}
const start = () => {
  const app = buildApp(config);
  opened.push(app);
  return app;
};
const sessions = async (userId: string) =>
  (await pool.query("SELECT count(*)::int AS count FROM session WHERE user_id=$1", [userId]))
    .rows[0].count as number;
function expectError(response: { status: number; body: unknown }, status: number, code: string) {
  expect(response.status).toBe(status);
  expect(response.body).toMatchObject({ error: { code } });
}
// The operator's enrolment code, as staging:accounts issues it.
const enrolmentCode = async (who: Member) => (await issueEnrolmentCode(pool, who.id)).code;
// Enrolment from a fresh sign-in; returns the enrolled browser and the authenticator URI.
async function enrol(app: FastifyInstance, who: Member) {
  const device = browser(app);
  const login = await device.call("POST", "/login", { email: who.email, password: who.password });
  expect(login).toEqual({ status: 200, body: { secondFactor: "enrolment_required" } });
  const enrolment = await device.call("POST", "/second-factor/enrol", {
    password: who.password,
    token: await enrolmentCode(who),
  });
  expect(enrolment.status).toBe(200);
  const { totpUri, recoveryCodes } = enrolment.body as {
    totpUri: string;
    recoveryCodes: string[];
  };
  expect(totpUri).toMatch(/^otpauth:\/\/totp\/CrewMunk:/);
  expect(recoveryCodes).toHaveLength(10);
  expect(
    (await device.call("POST", "/second-factor/confirm", { code: totp(totpUri) })).status,
  ).toBe(200);
  return { device, totpUri, recoveryCodes };
}

describe("D10 application MFA behind the HTTPS facade", () => {
  test("no project access before an enrolled factor; enrolment revokes password-only sessions", async () => {
    const app = start();
    const who = await member();
    const other = browser(app);
    const device = browser(app);
    for (const each of [other, device])
      expect(
        await each.call("POST", "/login", { email: who.email, password: who.password }),
      ).toEqual({ status: 200, body: { secondFactor: "enrolment_required" } });
    for (const path of ["/session", "/projects", `/projects/${who.projectId}`])
      expectError(await device.call("GET", path), 403, "SECOND_FACTOR_ENROLMENT_REQUIRED");
    const token = await enrolmentCode(who);
    // M2: the password alone never enrols; neither does a wrong code.
    for (const body of [
      { password: who.password },
      { password: who.password, token: randomBytes(32).toString("base64url") },
    ])
      expectError(
        await device.call("POST", "/second-factor/enrol", body),
        403,
        "ENROLMENT_CODE_INVALID",
      );
    expectError(
      await device.call("POST", "/second-factor/enrol", { password: "incorrect", token }),
      401,
      "INVALID_CREDENTIALS",
    );
    // The code binds to the first session that redeems it.
    expect(
      (await device.call("POST", "/second-factor/enrol", { password: who.password, token })).status,
    ).toBe(200);
    expectError(
      await other.call("POST", "/second-factor/enrol", { password: who.password, token }),
      403,
      "ENROLMENT_CODE_INVALID",
    );
    const enrolment = await device.call("POST", "/second-factor/enrol", {
      password: who.password,
    });
    expect(enrolment.status).toBe(200);
    const { totpUri } = enrolment.body as { totpUri: string };
    // An enrolment not yet confirmed by a code grants nothing.
    expectError(await device.call("GET", "/projects"), 403, "SECOND_FACTOR_ENROLMENT_REQUIRED");
    expectError(
      await device.call("POST", "/second-factor/confirm", { code: wrongTotp(totpUri) }),
      401,
      "INVALID_SECOND_FACTOR",
    );
    expectError(await device.call("GET", "/projects"), 403, "SECOND_FACTOR_ENROLMENT_REQUIRED");
    const confirmed = await device.call("POST", "/second-factor/confirm", { code: totp(totpUri) });
    expect(confirmed.status).toBe(200);
    expect(confirmed.body).toMatchObject({ user: { id: who.id, email: who.email } });
    expect((await device.call("GET", `/projects/${who.projectId}`)).status).toBe(200);
    // The other browser only ever proved the password: it is signed out, not upgraded.
    expectError(await other.call("GET", "/projects"), 401, "UNAUTHENTICATED");
    expect(await sessions(who.id)).toBe(1);
    // The code is spent once the factor is confirmed.
    expect(
      (await pool.query("SELECT 1 FROM second_factor_enrolments WHERE user_id=$1", [who.id]))
        .rowCount,
    ).toBe(0);
    // M3: an enrolled member cannot enrol again over a proven session.
    expectError(
      await device.call("POST", "/second-factor/enrol", { password: who.password, token }),
      403,
      "FORBIDDEN",
    );
  });

  test("M3: the gate needs a session that passed the factor, not only an enrolled account", async () => {
    const app = start();
    const who = await member();
    // A password-only session that survives a confirm (as if it were opened around it).
    const late = browser(app);
    await late.call("POST", "/login", { email: who.email, password: who.password });
    const row = (await pool.query("SELECT * FROM session WHERE user_id=$1", [who.id])).rows[0];
    const { device } = await enrol(app, who);
    await pool.query(
      `INSERT INTO session (id,expires_at,token,created_at,updated_at,ip_address,user_agent,user_id)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        row.id,
        row.expires_at,
        row.token,
        row.created_at,
        row.updated_at,
        row.ip_address,
        row.user_agent,
        row.user_id,
      ],
    );
    expect((await device.call("GET", `/projects/${who.projectId}`)).status).toBe(200);
    expectError(await late.call("GET", `/projects/${who.projectId}`), 401, "UNAUTHENTICATED");
    // The sign-in second step refuses a request that already carries a session (no confirm path).
    const other = await member();
    const pending = browser(app);
    await pending.call("POST", "/login", { email: other.email, password: other.password });
    const setup = await pending.call("POST", "/second-factor/enrol", {
      password: other.password,
      token: await enrolmentCode(other),
    });
    const { totpUri } = setup.body as { totpUri: string };
    expectError(
      await pending.call("POST", "/login/second-factor", { kind: "totp", code: totp(totpUri) }),
      403,
      "FORBIDDEN",
    );
    expect(
      (await pool.query('SELECT two_factor_enabled FROM "user" WHERE id=$1', [other.id])).rows[0]
        .two_factor_enabled,
    ).toBe(false);
    expectError(await pending.call("GET", "/projects"), 403, "SECOND_FACTOR_ENROLMENT_REQUIRED");
  });

  test("an enrolled member signs in with a second step and a wrong code is refused", async () => {
    const app = start();
    const who = await member();
    const { totpUri } = await enrol(app, who);
    const device = browser(app);
    const before = await sessions(who.id);
    expect(
      await device.call("POST", "/login", { email: who.email, password: who.password }),
    ).toEqual({ status: 200, body: { secondFactor: "required" } });
    expect(await sessions(who.id)).toBe(before);
    expectError(await device.call("GET", "/session"), 401, "UNAUTHENTICATED");
    expectError(
      await device.call("POST", "/login/second-factor", { kind: "totp", code: wrongTotp(totpUri) }),
      401,
      "INVALID_SECOND_FACTOR",
    );
    expect(await sessions(who.id)).toBe(before);
    expectError(await device.call("GET", "/projects"), 401, "UNAUTHENTICATED");
    const signedIn = await device.call("POST", "/login/second-factor", {
      kind: "totp",
      code: totp(totpUri),
    });
    expect(signedIn.status).toBe(200);
    expect(Object.keys(signedIn.body as object).sort()).toEqual(["expiresAt", "user"]);
    expect((await device.call("GET", `/projects/${who.projectId}`)).status).toBe(200);
    // Without a pending challenge the second step proves nothing.
    // Past the rate-limit window, so the limiter does not answer first.
    nextWindow();
    expectError(
      await browser(app).call("POST", "/login/second-factor", {
        kind: "totp",
        code: totp(totpUri),
      }),
      401,
      "INVALID_SECOND_FACTOR",
    );
  });

  test("a recovery code signs in once only", async () => {
    const app = start();
    const who = await member();
    const { recoveryCodes } = await enrol(app, who);
    const [first, second] = recoveryCodes;
    const device = browser(app);
    await device.call("POST", "/login", { email: who.email, password: who.password });
    expect(
      (await device.call("POST", "/login/second-factor", { kind: "recovery", code: first })).status,
    ).toBe(200);
    expect((await device.call("POST", "/logout", {})).status).toBe(200);
    await device.call("POST", "/login", { email: who.email, password: who.password });
    expectError(
      await device.call("POST", "/login/second-factor", { kind: "recovery", code: first }),
      401,
      "INVALID_SECOND_FACTOR",
    );
    expect(
      (await device.call("POST", "/login/second-factor", { kind: "recovery", code: second }))
        .status,
    ).toBe(200);
  });

  test("a factor reset revokes the member's other sessions and requires a new enrolment", async () => {
    const app = start();
    const who = await member();
    const { device: first, totpUri } = await enrol(app, who);
    const second = browser(app);
    await second.call("POST", "/login", { email: who.email, password: who.password });
    await second.call("POST", "/login/second-factor", { kind: "totp", code: totp(totpUri) });
    expect(await sessions(who.id)).toBe(2);
    nextWindow();
    const code = totp(totpUri);
    expectError(
      await second.call("POST", "/second-factor/reset", {
        password: "incorrect",
        kind: "totp",
        code,
      }),
      401,
      "INVALID_CREDENTIALS",
    );
    // L1: the password alone does not reset the factor.
    expectError(
      await second.call("POST", "/second-factor/reset", { password: who.password }),
      400,
      "VALIDATION_ERROR",
    );
    expectError(
      await second.call("POST", "/second-factor/reset", {
        password: who.password,
        kind: "totp",
        code: wrongTotp(totpUri),
      }),
      401,
      "INVALID_SECOND_FACTOR",
    );
    expect((await first.call("GET", "/session")).status).toBe(200);
    expect(
      await second.call("POST", "/second-factor/reset", {
        password: who.password,
        kind: "totp",
        code,
      }),
    ).toEqual({ status: 200, body: { secondFactor: "enrolment_required" } });
    expectError(await first.call("GET", "/session"), 401, "UNAUTHENTICATED");
    expectError(await second.call("GET", "/projects"), 403, "SECOND_FACTOR_ENROLMENT_REQUIRED");
    expect(await sessions(who.id)).toBe(1);
    // The reset itself authorizes this session's new enrolment, without an operator code.
    nextWindow();
    expect(
      (await second.call("POST", "/second-factor/enrol", { password: who.password })).status,
    ).toBe(200);
    const again = browser(app);
    expect(
      await again.call("POST", "/login", { email: who.email, password: who.password }),
    ).toEqual({ status: 200, body: { secondFactor: "enrolment_required" } });
  });

  test("a factor stored under another auth secret needs an operator reset, never a password-only sign-in", async () => {
    const app = start();
    const who = await member();
    const { device, recoveryCodes } = await enrol(app, who);
    // A restore onto a new auth secret: the factor was encrypted under the old one.
    const restored = buildApp({ ...config, authSecret: randomBytes(32).toString("base64url") });
    opened.push(restored);
    const before = await sessions(who.id);
    const attempt = browser(restored);
    expectError(
      await attempt.call("POST", "/login", { email: who.email, password: who.password }),
      409,
      "SECOND_FACTOR_RESET_REQUIRED",
    );
    // Neither a session nor a pending challenge: nothing to continue with the password alone.
    expect(attempt.jar.size).toBe(0);
    expect(await sessions(who.id)).toBe(before);
    // A proven session meets the same refusal on reset when its stored factor cannot be read.
    const other = await member();
    await enrol(restored, other);
    await pool.query(
      `UPDATE two_factor SET (secret,backup_codes)=(SELECT secret,backup_codes FROM two_factor
        WHERE user_id=$2) WHERE user_id=$1`,
      [who.id, other.id],
    );
    nextWindow();
    expectError(
      await device.call("POST", "/second-factor/reset", {
        password: who.password,
        kind: "recovery",
        code: recoveryCodes[0],
      }),
      409,
      "SECOND_FACTOR_RESET_REQUIRED",
    );
    expect((await device.call("GET", "/session")).status).toBe(200);
    // The operator's reset (staging:accounts reset-2fa) hands out a new enrolment code.
    const { code: token } = await resetSecondFactor(pool, who.id);
    const fresh = browser(restored);
    expect(
      await fresh.call("POST", "/login", { email: who.email, password: who.password }),
    ).toEqual({ status: 200, body: { secondFactor: "enrolment_required" } });
    expect(
      (await fresh.call("POST", "/second-factor/enrol", { password: who.password, token })).status,
    ).toBe(200);
  });

  test("D22: an enrolment code is valid for 7 days", async () => {
    const who = await member();
    await enrolmentCode(who);
    const { rows } = await pool.query(
      "SELECT extract(epoch FROM expires_at-clock_timestamp())::int AS seconds FROM second_factor_enrolments WHERE user_id=$1",
      [who.id],
    );
    expect(rows[0].seconds).toBeGreaterThan(7 * 86_400 - 60);
    expect(rows[0].seconds).toBeLessThanOrEqual(7 * 86_400);
  });

  test("D22: sign-in allows 10 per minute per Cloudflare client IP, with a higher shared ceiling", async () => {
    const app = start();
    const who = await member();
    const wrong = { email: who.email, password: "incorrect" };
    const first = browser(app, { "cf-connecting-ip": "203.0.113.10" });
    const attempts = [];
    for (let index = 0; index < 11; index++)
      attempts.push(await first.call("POST", "/login", wrong));
    expect(attempts.slice(0, 10).map((attempt) => attempt.status)).toEqual(Array(10).fill(401));
    expectError(attempts[10] ?? { status: 0, body: null }, 429, "RATE_LIMITED");
    // One minute: 59 s on the client is still refused, past the window it may try again.
    vi.setSystemTime(Date.now() + 59_000);
    expectError(await first.call("POST", "/login", wrong), 429, "RATE_LIMITED");
    nextWindow();
    expectError(await first.call("POST", "/login", wrong), 401, "INVALID_CREDENTIALS");
    // H1: another client keeps its own bucket.
    const second = browser(app, { "cf-connecting-ip": "2001:db8::20" });
    expectError(await second.call("POST", "/login", wrong), 401, "INVALID_CREDENTIALS");
    // Without the header (or with a list, which Cloudflare never sends) one shared bucket is used,
    // with a ten times higher ceiling: 100 per minute, shared by both.
    nextWindow();
    const bare = browser(app);
    for (let index = 0; index < 100; index++)
      expectError(await bare.call("POST", "/login", wrong), 401, "INVALID_CREDENTIALS");
    const listed = browser(app, { "cf-connecting-ip": "203.0.113.11, 203.0.113.12" });
    expectError(await listed.call("POST", "/login", wrong), 429, "RATE_LIMITED");
    expectError(await bare.call("POST", "/login", wrong), 429, "RATE_LIMITED");
    // A client with a usable address keeps its own bucket meanwhile.
    expectError(
      await browser(app, { "cf-connecting-ip": "203.0.113.13" }).call("POST", "/login", wrong),
      401,
      "INVALID_CREDENTIALS",
    );
  }, 60_000);

  test("D22: the second step allows 10 codes per minute per client, apart from the lockout", async () => {
    const app = start();
    const [a, b] = [await member(), await member()];
    const [enrolledA, enrolledB] = [await enrol(app, a), await enrol(app, b)];
    nextWindow();
    const challenge = async (who: Member, ip: string) => {
      const device = browser(app, { "cf-connecting-ip": ip });
      await device.call("POST", "/login", { email: who.email, password: who.password });
      return device;
    };
    const [fromA, fromB] = [await challenge(a, "203.0.113.40"), await challenge(b, "203.0.113.40")];
    // Five wrong codes per account from one client: ten in the window, neither account locked.
    for (const [device, { totpUri }] of [
      [fromA, enrolledA],
      [fromB, enrolledB],
    ] as const)
      for (let index = 0; index < 5; index++)
        expectError(
          await device.call("POST", "/login/second-factor", {
            kind: "totp",
            code: wrongTotp(totpUri),
          }),
          401,
          "INVALID_SECOND_FACTOR",
        );
    const code = () => ({ kind: "totp", code: totp(enrolledA.totpUri) });
    expectError(await fromA.call("POST", "/login/second-factor", code()), 429, "RATE_LIMITED");
    // The same account from another client still signs in.
    const elsewhere = await challenge(a, "203.0.113.41");
    expect((await elsewhere.call("POST", "/login/second-factor", code())).status).toBe(200);
  });

  test("M4: public routes are rate limited per client and the desktop probe stays a 204", async () => {
    const app = start();
    const hit = (url: string, ip?: string) =>
      app.inject({ method: "GET", url, headers: ip ? { "cf-connecting-ip": ip } : {} });
    const probe = await hit("/api/desktop", "203.0.113.30");
    expect(probe.statusCode).toBe(204);
    expect(probe.headers["x-crewmunk-desktop-protocol"]).toBe("1");
    for (let index = 1; index < 120; index++)
      expect((await hit("/healthz", "203.0.113.30")).statusCode).toBe(200);
    for (const url of ["/healthz", "/readyz", "/storagez", "/api/desktop"])
      expect((await hit(url, "203.0.113.30")).statusCode).toBe(429);
    expect((await hit("/api/desktop", "203.0.113.31")).statusCode).toBe(204);
    expect((await hit("/api/desktop")).statusCode).toBe(204);
    // R1: an IPv6 client is one /64, as for better-auth's sign-in limit.
    for (let index = 0; index < 120; index++)
      expect((await hit("/healthz", `2001:db8:5:6::${(index + 1).toString(16)}`)).statusCode).toBe(
        200,
      );
    expect((await hit("/healthz", "2001:db8:5:6:ffff::1")).statusCode).toBe(429);
    expect((await hit("/healthz", "2001:db8:5:7::1")).statusCode).toBe(200);
  });

  test("R2: wrong reset passwords and codes count toward the factor lockout; reset is rate limited", async () => {
    const app = start();
    const who = await member();
    const { device, totpUri } = await enrol(app, who);
    // The enrolled session, seen from another Cloudflare client address.
    const from = (ip: string) => {
      const other = browser(app, { "cf-connecting-ip": ip });
      for (const [name, value] of device.jar) other.jar.set(name, value);
      return other;
    };
    nextWindow();
    const wrongPassword = () => ({ password: "incorrect", kind: "totp", code: totp(totpUri) });
    const wrongCode = () => ({ password: who.password, kind: "totp", code: wrongTotp(totpUri) });
    // D22: 10 resets per minute per client. A malformed body spends the client's limit, not the
    // account's factor budget.
    const one = from("198.51.100.40");
    for (let index = 0; index < 10; index++)
      expectError(
        await one.call("POST", "/second-factor/reset", { password: who.password }),
        400,
        "VALIDATION_ERROR",
      );
    expectError(await one.call("POST", "/second-factor/reset", wrongCode()), 429, "RATE_LIMITED");
    // Ten failures, one per address, lock the factor, as on sign-in.
    for (let index = 0; index < 10; index++) {
      const failure = await from(`198.51.100.${50 + index}`).call(
        "POST",
        "/second-factor/reset",
        index % 2 ? wrongPassword() : wrongCode(),
      );
      expect(failure.status).toBe(401);
    }
    const right = () => ({ password: who.password, kind: "totp", code: totp(totpUri) });
    expectError(
      await from("198.51.100.60").call("POST", "/second-factor/reset", right()),
      429,
      "RATE_LIMITED",
    );
    // The same lock holds the sign-in second step.
    const signIn = browser(app, { "cf-connecting-ip": "198.51.100.61" });
    await signIn.call("POST", "/login", { email: who.email, password: who.password });
    expectError(
      await signIn.call("POST", "/login/second-factor", { kind: "totp", code: totp(totpUri) }),
      429,
      "RATE_LIMITED",
    );
    // After the 15-minute lock the right password and code reset the factor.
    vi.setSystemTime(Date.now() + 15 * 60_000 + 1_000);
    expect(await from("198.51.100.62").call("POST", "/second-factor/reset", right())).toEqual({
      status: 200,
      body: { secondFactor: "enrolment_required" },
    });
  });

  test("L4: signing out on the code step drops the pending challenge", async () => {
    const app = start();
    const who = await member();
    const { totpUri } = await enrol(app, who);
    const device = browser(app);
    await device.call("POST", "/login", { email: who.email, password: who.password });
    expect([...device.jar.keys()].some((name) => name.endsWith(".two_factor"))).toBe(true);
    await device.call("POST", "/logout", {});
    expect([...device.jar.keys()].some((name) => name.endsWith(".two_factor"))).toBe(false);
    expectError(
      await device.call("POST", "/login/second-factor", { kind: "totp", code: totp(totpUri) }),
      401,
      "INVALID_SECOND_FACTOR",
    );
  });
});
