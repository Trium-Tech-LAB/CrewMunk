import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDatabase } from "@crewmunk/db";
import { describe, expect, it, vi } from "vitest";
import {
  authOrigin,
  createRuntimeAuth,
  runtimeConfigFromEnvironment,
  secondFactorRequired,
  validateRuntimeConfig,
} from "../src/auth.js";
import { createFixture, createFixtureBootstrap } from "../src/fixture.js";

const config = {
  databaseUrl: "invalid-before-any-connection",
  authSecret: "type-and-configuration-test-only".repeat(2),
  apiOrigin: "http://127.0.0.1:3201",
  webOrigin: "http://127.0.0.1:4173",
};
describe("configuration E1 fermée et sortie privée de fixture", () => {
  it("refuse secrets absents et origines non locales ou non canoniques", () => {
    expect(() => validateRuntimeConfig({ ...config, authSecret: "" })).toThrow();
    for (const webOrigin of [
      "https://example.invalid",
      "http://localhost:4173",
      "http://127.0.0.1:4173/path",
      "http://user:password@127.0.0.1:4173",
      "http://127.0.0.1:4173?query=1",
    ]) {
      expect(() => validateRuntimeConfig({ ...config, webOrigin })).toThrow();
    }
    expect(validateRuntimeConfig(config)).toEqual(config);
  });
  it("exige un opt-in et une origine HTTPS loopback exacte pour la Web E6", () => {
    const webOrigin = "https://127.0.0.1:54321";
    expect(() => validateRuntimeConfig({ ...config, webOrigin })).toThrow();
    const tls = { ...config, webOrigin, webTransport: "tls-loopback" } as const;
    expect(validateRuntimeConfig(tls)).toEqual(tls);
    expect(() => validateRuntimeConfig({ ...tls, apiOrigin: webOrigin })).toThrow();
    for (const origin of [
      config.webOrigin,
      "https://127.0.0.1:54321/",
      "https://127.0.0.1:443",
      "https://127.0.0.1:444",
      "https://localhost:54321",
      "https://0.0.0.0:54321",
    ]) {
      expect(() => validateRuntimeConfig({ ...tls, webOrigin: origin })).toThrow();
    }
  });
  it("épingle l’origine HTTPS de la façade et conserve l’écoute API sur loopback", () => {
    const env = {
      CREWMUNK_DATABASE_URL: config.databaseUrl,
      CREWMUNK_AUTH_SECRET: config.authSecret,
      CREWMUNK_API_ORIGIN: config.apiOrigin,
      CREWMUNK_WEB_ORIGIN: "https://crewmunk.test",
    };
    expect(() => runtimeConfigFromEnvironment(env)).toThrow();
    expect(() =>
      runtimeConfigFromEnvironment({ ...env, CREWMUNK_WEB_TRANSPORT: "tls-proxy" }),
    ).toThrow();
    const proxied = runtimeConfigFromEnvironment(env, "tls-proxy");
    expect(proxied.apiOrigin).toBe(config.apiOrigin);
    expect(authOrigin(proxied)).toBe(env.CREWMUNK_WEB_ORIGIN);
    expect(authOrigin(config)).toBe(config.apiOrigin);
    for (const webOrigin of [
      "http://crewmunk.test",
      "https://crewmunk.test:443",
      "https://crewmunk.test:0",
      "https://crewmunk.test/",
      "https://crewmunk.test/path",
      "https://crewmunk.test?query",
      "https://crewmunk.test#fragment",
      "https://user:pass@crewmunk.test",
      "https://crewmunk.test.",
      "https://crewmunk_test.example",
      "https://localhost",
      "https://[::1]",
      "https://127.0.0.1",
      "https://192.0.2.1",
    ]) {
      expect(() => validateRuntimeConfig({ ...proxied, webOrigin })).toThrow();
    }
    expect(() => validateRuntimeConfig({ ...proxied, apiOrigin: "http://0.0.0.0:3201" })).toThrow();
  });
  it("ne laisse aucun fichier privé si la DB est refusée avant connexion", async () => {
    const directory = await mkdtemp(join(tmpdir(), "crewmunk-fixture-unit-"));
    const output = join(directory, "fixture.json");
    try {
      await expect(createFixture(config, output)).rejects.toThrow();
      expect(
        await stat(output).then(
          () => true,
          () => false,
        ),
      ).toBe(false);
    } finally {
      await rm(directory, { recursive: true });
    }
  });
  it("ne remplace jamais un fichier existant", async () => {
    const directory = await mkdtemp(join(tmpdir(), "crewmunk-fixture-unit-"));
    const output = join(directory, "fixture.json");
    try {
      await writeFile(output, "preserved", { mode: 0o600 });
      await expect(
        createFixture(
          { ...config, databaseUrl: "postgresql://synthetic:unused@127.0.0.1:5555/crewmunk_test" },
          output,
        ),
      ).rejects.toThrow();
      expect(await readFile(output, "utf8")).toBe("preserved");
    } finally {
      await rm(directory, { recursive: true });
    }
  });
  it("D10: telemetry off, TOTP and recovery codes only, required beyond loopback", async () => {
    const { db, pool } = createDatabase(
      "postgresql://synthetic:unused@127.0.0.1:5455/crewmunk_test",
    );
    try {
      const proxied = {
        ...config,
        webOrigin: "https://crewmunk.test",
        webTransport: "tls-proxy",
      } as const;
      const auth = createRuntimeAuth(db, proxied);
      expect(auth.options.telemetry).toEqual({ enabled: false });
      const plugin = auth.options.plugins.find((item) => item.id === "two-factor");
      expect(plugin?.options?.otpOptions).toBeUndefined();
      expect(plugin?.options?.totpOptions?.disable).not.toBe(true);
      expect(plugin?.options?.skipVerificationOnEnable).not.toBe(true);
      expect(secondFactorRequired(proxied)).toBe(true);
      expect(secondFactorRequired(config)).toBe(false);
      // L5: the fixture bootstrap instance follows the same rule.
      expect(createFixtureBootstrap(db, proxied).options.telemetry).toEqual({ enabled: false });
      // The environment switch would override the option, so it stops the server instead.
      for (const value of ["1", "true"]) {
        vi.stubEnv("BETTER_AUTH_TELEMETRY", value);
        try {
          expect(() => createFixtureBootstrap(db, proxied)).toThrow();
          expect(() => createRuntimeAuth(db, proxied)).toThrow();
        } finally {
          vi.unstubAllEnvs();
        }
      }
    } finally {
      await pool.end();
    }
  });
});
