import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

function publicContext() {
  const root = mkdtempSync(path.join(tmpdir(), "crewmunk-e2-config-test-"));
  chmodSync(root, 0o700);
  const instanceId = "12345678-1234-4234-8234-123456789abc";
  const fixturePath = path.join(root, "fixture.json");
  const artifactRoot = path.join(root, "artifacts");
  mkdirSync(artifactRoot, { mode: 0o700 });
  writeFileSync(fixturePath, JSON.stringify({ instanceId }), { mode: 0o600 });
  writeFileSync(
    path.join(artifactRoot, ".owner.json"),
    JSON.stringify({ format: "e2-artifacts-v1", instanceId }),
    { mode: 0o600 },
  );
  const contextPath = path.join(root, "context.json");
  const context = {
    databaseUrl: `postgresql://crewmunk:${"A".repeat(43)}@127.0.0.1:54321/crewmunk_test`,
    authSecret: "B".repeat(43),
    apiOrigin: "http://127.0.0.1:3202",
    webOrigin: "http://127.0.0.1:4174",
    fixturePath,
    artifactRoot,
    instanceId,
  };
  writeFileSync(contextPath, JSON.stringify(context), { mode: 0o600 });
  return { root, contextPath, context };
}

const importFixture = publicContext();
const originalContextPath = process.env.CREWMUNK_E2_CONTEXT_PATH;
process.env.CREWMUNK_E2_CONTEXT_PATH = importFixture.contextPath;
const subject = await import("./playwright.config.ts").catch((error) => {
  if (error.code !== "ERR_MODULE_NOT_FOUND") throw error;
  return {};
});
if (originalContextPath === undefined)
  Reflect.deleteProperty(process.env, "CREWMUNK_E2_CONTEXT_PATH");
else process.env.CREWMUNK_E2_CONTEXT_PATH = originalContextPath;
rmSync(importFixture.root, { recursive: true });

test("preview issu de la vraie config ne reçoit aucun secret après fusion process.env", () => {
  assert.equal(typeof subject.createE2PlaywrightConfig, "function");
  const fixture = publicContext();
  const inherited = {
    ...process.env,
    CREWMUNK_DATABASE_URL: "PUBLIC_INHERITED_DB",
    CREWMUNK_AUTH_SECRET: "PUBLIC_INHERITED_AUTH",
    CREWMUNK_E2_CONTEXT_PATH: fixture.contextPath,
    CREWMUNK_E2_FIXTURE_PATH: fixture.context.fixturePath,
    CREWMUNK_E2_ARTIFACT_ROOT: fixture.context.artifactRoot,
    OPENAI_API_KEY: "PUBLIC_MODEL_SENTINEL",
    DEBUG: "pw:api",
    PWDEBUG: "1",
  };
  const keys = [
    "CREWMUNK_DATABASE_URL",
    "CREWMUNK_AUTH_SECRET",
    "CREWMUNK_E2_CONTEXT_PATH",
    "CREWMUNK_E2_FIXTURE_PATH",
    "CREWMUNK_E2_ARTIFACT_ROOT",
    "OPENAI_API_KEY",
    "DEBUG",
    "PWDEBUG",
  ];
  try {
    const config = subject.createE2PlaywrightConfig(fixture.contextPath, inherited);
    const script = `console.log(JSON.stringify(Object.fromEntries(${JSON.stringify(keys)}.map(key=>[key,Object.hasOwn(process.env,key)]))))`;
    const preview = spawnSync(process.execPath, ["-e", script], {
      env: { ...inherited, ...config.webServer[1].env },
      encoding: "utf8",
    });
    assert.equal(preview.status, 0);
    assert.equal(Object.values(JSON.parse(preview.stdout)).some(Boolean), false);
    const api = spawnSync(process.execPath, ["-e", script], {
      env: { ...inherited, ...config.webServer[0].env },
      encoding: "utf8",
    });
    assert.equal(api.status, 0);
    assert.deepEqual(JSON.parse(api.stdout), {
      CREWMUNK_DATABASE_URL: true,
      CREWMUNK_AUTH_SECRET: true,
      CREWMUNK_E2_CONTEXT_PATH: false,
      CREWMUNK_E2_FIXTURE_PATH: false,
      CREWMUNK_E2_ARTIFACT_ROOT: true,
      OPENAI_API_KEY: false,
      DEBUG: false,
      PWDEBUG: false,
    });
    assert.equal(config.outputDir, path.join(realpathSync(fixture.root), "playwright-output"));
    assert.equal(config.preserveOutput, "never");
  } finally {
    rmSync(fixture.root, { recursive: true });
  }
});

test("config refuse contexte public, origine étrangère ou owner de fichiers différent", () => {
  assert.equal(typeof subject.createE2PlaywrightConfig, "function");
  const fixture = publicContext();
  try {
    chmodSync(fixture.contextPath, 0o644);
    assert.throws(() => subject.createE2PlaywrightConfig(fixture.contextPath));
    chmodSync(fixture.contextPath, 0o600);
    writeFileSync(
      fixture.contextPath,
      JSON.stringify({ ...fixture.context, apiOrigin: "https://example.invalid" }),
    );
    assert.throws(() => subject.createE2PlaywrightConfig(fixture.contextPath));
    writeFileSync(fixture.contextPath, JSON.stringify(fixture.context));
    writeFileSync(
      path.join(fixture.context.artifactRoot, ".owner.json"),
      JSON.stringify({ format: "e2-artifacts-v1", instanceId: "PUBLIC_OTHER_ID" }),
    );
    assert.throws(() => subject.createE2PlaywrightConfig(fixture.contextPath));
  } finally {
    rmSync(fixture.root, { recursive: true });
  }
});
