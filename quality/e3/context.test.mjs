import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { e3Environment, readE3Context } from "./context.mjs";
function fixture(parent = tmpdir()) {
  const stateRoot = realpathSync(mkdtempSync(path.join(parent, "crewmunk-e3-context-public-")));
  const artifactRoot = path.join(stateRoot, "artifacts");
  mkdirSync(artifactRoot, { mode: 0o700 });
  const fixturePath = path.join(stateRoot, "fixture.json");
  const contextPath = path.join(stateRoot, "context.json");
  const instanceId = "11111111-1111-4111-8111-111111111111";
  const identity = {
    id: "public",
    email: "public@example.invalid",
    password: "PUBLIC_SYNTHETIC_NOT_A_CREDENTIAL",
  };
  writeFileSync(
    fixturePath,
    JSON.stringify({
      fixtureVersion: 3,
      instanceId,
      projects: { a: instanceId, b: "22222222-2222-4222-8222-222222222222" },
      identities: Object.fromEntries(
        ["a", "b", "c", "d", "e", "accessOnly"].map((k) => [k, identity]),
      ),
    }),
    { mode: 0o600 },
  );
  writeFileSync(
    path.join(artifactRoot, ".owner.json"),
    JSON.stringify({ format: "crewmunk-e3-artifacts-v1", instanceId }),
    { mode: 0o600 },
  );
  const context = {
    databaseUrl: "postgresql://public:PUBLIC_SYNTHETIC@127.0.0.1:55433/crewmunk_test",
    authSecret: "PUBLIC_SYNTHETIC_AUTH_VALUE_NOT_A_SECRET",
    apiOrigin: "http://127.0.0.1:3203",
    webOrigin: "http://127.0.0.1:4175",
    artifactRoot,
    fixturePath,
    stateRoot,
  };
  writeFileSync(contextPath, JSON.stringify(context), { mode: 0o600 });
  return {
    context,
    contextPath,
    dispose: () => rmSync(stateRoot, { recursive: true, force: false }),
  };
}
test("context reads only the exact owned E3 fixture and marker", () => {
  const f = fixture();
  try {
    const c = readE3Context(f.contextPath);
    assert.equal(c.apiOrigin, f.context.apiOrigin);
    chmodSync(f.contextPath, 0o644);
    assert.throws(() => readE3Context(f.contextPath));
  } finally {
    f.dispose();
  }
});
test("context refuses DB query redirection and a foreign marker", () => {
  const f = fixture();
  try {
    writeFileSync(
      f.contextPath,
      JSON.stringify({
        ...f.context,
        databaseUrl: `${f.context.databaseUrl}?host=example.invalid`,
      }),
    );
    assert.throws(() => readE3Context(f.contextPath));
    writeFileSync(f.contextPath, JSON.stringify(f.context));
    writeFileSync(
      path.join(f.context.artifactRoot, ".owner.json"),
      JSON.stringify({ format: "crewmunk-e3-artifacts-v1", instanceId: "other" }),
    );
    assert.throws(() => readE3Context(f.contextPath));
  } finally {
    f.dispose();
  }
});
test("only the API receives credentials named by a GitHub repository grant", () => {
  const f = fixture();
  try {
    const inherited = {
      CREWMUNK_GITHUB_REPOSITORIES: JSON.stringify({
        org: [{ repository: "org/repo", tokenEnv: "CREWMUNK_GITHUB_TOKEN_TEAM" }],
      }),
      CREWMUNK_GITHUB_TOKEN_TEAM: "SYNTHETIC",
      CREWMUNK_GITHUB_TOKEN_UNUSED: "OTHER_SYNTHETIC",
    };
    for (const role of ["api", "worker", "preview", "tests", "base"]) {
      const env = e3Environment(role, f.context, f.contextPath, inherited);
      assert.equal(
        env.CREWMUNK_GITHUB_REPOSITORIES,
        role === "api" ? inherited.CREWMUNK_GITHUB_REPOSITORIES : undefined,
      );
      assert.equal(env.CREWMUNK_GITHUB_TOKEN_TEAM, role === "api" ? "SYNTHETIC" : undefined);
      assert.equal(env.CREWMUNK_GITHUB_TOKEN_UNUSED, undefined);
    }
  } finally {
    f.dispose();
  }
});
test("preview environment cannot inherit DB/auth/context/fixture/debug", () => {
  const f = fixture();
  try {
    const inherited = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      CREWMUNK_DATABASE_URL: "PUBLIC_SENTINEL",
      CREWMUNK_E3_CONTEXT_PATH: "PUBLIC_SENTINEL",
      CREWMUNK_ARTIFACT_MIN_FREE_BYTES: "65536",
      DEBUG: "*",
      PWDEBUG: "1",
    };
    const e = e3Environment("preview", f.context, f.contextPath, inherited);
    const api = e3Environment("api", f.context, f.contextPath, inherited);
    assert.equal(e.CREWMUNK_API_PROXY_TARGET, f.context.apiOrigin);
    for (const key of [
      "CREWMUNK_DATABASE_URL",
      "CREWMUNK_AUTH_SECRET",
      "CREWMUNK_E3_CONTEXT_PATH",
      "CREWMUNK_E3_FIXTURE_PATH",
      "CREWMUNK_ARTIFACT_MIN_FREE_BYTES",
      "DEBUG",
      "PWDEBUG",
    ])
      assert.equal(key in e, false);
    assert.equal(api.CREWMUNK_ARTIFACT_MIN_FREE_BYTES, "65536");
    assert.equal(
      e3Environment("tests", f.context, f.contextPath, inherited).CREWMUNK_ARTIFACT_MIN_FREE_BYTES,
      undefined,
    );
  } finally {
    f.dispose();
  }
});

test("la limite d’admissions simulées atteint seulement le processus API", () => {
  const f = fixture();
  const key = "CREWMUNK_SIMULATION_ADMISSIONS_PER_PROJECT";
  try {
    for (const role of ["api", "base", "preview", "tests", "worker"]) {
      const environment = e3Environment(role, f.context, f.contextPath, { [key]: "0" });
      assert.equal(environment[key], role === "api" ? "0" : undefined);
    }
  } finally {
    f.dispose();
  }
});

test("context refuses owned private files inside the repository", () => {
  const cache = path.resolve(".cache");
  mkdirSync(cache, { recursive: true, mode: 0o700 });
  const f = fixture(cache);
  try {
    assert.equal(f.context.stateRoot.startsWith(cache + path.sep), true);
    assert.throws(() => readE3Context(f.contextPath));
  } finally {
    f.dispose();
  }
});
