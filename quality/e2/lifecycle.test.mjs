import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import test from "node:test";
const subject = await import("./run.mjs").catch((error) => {
  if (error.code !== "ERR_MODULE_NOT_FOUND") throw error;
  return {};
});

test("refuse un mode non autorisé avant toute ressource", () => {
  assert.equal(subject.validateMode?.("local"), "local");
  assert.throws(() => subject.validateMode?.("shell"));
});

test("dérive uniquement les noms propres d’une identité UUID valide", () => {
  assert.deepEqual(subject.resourceNames?.("12345678-1234-4234-8234-123456789abc"), {
    containerName: "crewmunk-e2-pg-12345678-1234-4234-8234-123456789abc",
    volumeName: "crewmunk-e2-data-12345678-1234-4234-8234-123456789abc",
  });
  assert.throws(() => subject.resourceNames?.("--all"));
  assert.throws(() => subject.resourceNames?.("cockpit-convex"));
});

test("preview n’hérite aucun secret ni chemin privé du parent", () => {
  const context = {
    apiOrigin: "http://127.0.0.1:3202",
    webOrigin: "http://127.0.0.1:4174",
    databaseUrl: "PUBLIC_DATABASE_SENTINEL",
    authSecret: "PUBLIC_AUTH_SENTINEL",
    artifactRoot: "/private/public-test-artifacts",
    stateRoot: "/private/public-test-state",
    contextPath: "/private/public-test-context",
    fixturePath: "/private/public-test-fixture",
  };
  const inherited = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    DEBUG: "pw:api",
    PWDEBUG: "1",
    CREWMUNK_DATABASE_URL: context.databaseUrl,
    CREWMUNK_AUTH_SECRET: context.authSecret,
    CREWMUNK_E2_ARTIFACT_ROOT: context.artifactRoot,
    CREWMUNK_E2_STATE_ROOT: context.stateRoot,
    CREWMUNK_E2_CONTEXT_PATH: context.contextPath,
    CREWMUNK_E2_FIXTURE_PATH: context.fixturePath,
    CREWMUNK_ARTIFACT_MIN_FREE_BYTES: "65536",
    OPENAI_API_KEY: "PUBLIC_MODEL_SENTINEL",
  };
  assert.equal(
    typeof subject.environmentFor,
    "function",
    "environment separation not yet implemented",
  );
  const env = subject.environmentFor("preview", context, inherited);
  assert.equal(env.CREWMUNK_API_PROXY_TARGET, "http://127.0.0.1:3202");
  for (const key of Object.keys(inherited).filter((key) => !["PATH", "HOME"].includes(key)))
    assert.equal(env[key], undefined, key);
  const api = subject.environmentFor("api", context, inherited);
  assert.equal(api.CREWMUNK_E2_MODE, "simulated");
  assert.equal(api.CREWMUNK_E2_ARTIFACT_ROOT, context.artifactRoot);
  assert.equal(api.CREWMUNK_ARTIFACT_MIN_FREE_BYTES, "65536");
  assert.equal(
    subject.environmentFor("tests", context, inherited).CREWMUNK_ARTIFACT_MIN_FREE_BYTES,
    undefined,
  );
  assert.equal(api.OPENAI_API_KEY, undefined);
});

test("ne qualifie pas clean si un tiers initialement actif s’est arrêté", () => {
  assert.equal(typeof subject.preservationSucceeded, "function");
  const state = {
    listsKnown: true,
    initialAll: ["cockpit-convex"],
    initialRunning: ["probe"],
    finalAll: ["cockpit-convex", "probe"],
    finalRunning: ["probe"],
  };
  assert.equal(subject.preservationSucceeded(state), true);
  assert.equal(subject.preservationSucceeded({ ...state, finalRunning: [] }), false);
  assert.equal(subject.preservationSucceeded({ ...state, listsKnown: false }), false);
});

test("assainit les valeurs privées réellement présentes avant écriture des logs", () => {
  assert.equal(typeof subject.redactText, "function");
  const secret = "PUBLIC_RANDOM_SENTINEL_FOR_LOG_TEST";
  const result = subject.redactText(`failure: ${secret}\nAuthorization: PUBLIC_AUTH_HEADER`, [
    secret,
  ]);
  assert.equal(result.includes(secret), false);
  assert.equal(result.includes("PUBLIC_AUTH_HEADER"), false);
  assert.equal(result.includes("failure:"), true);
});

import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

test("les vrais stdout/stderr privés sont assainis avant toute écriture", async () => {
  assert.equal(typeof subject.createCommandRunner, "function");
  const dir = mkdtempSync(path.join(tmpdir(), "crewmunk-e2-command-test-"));
  const secret = "PUBLIC_STREAM_SENTINEL";
  const runner = subject.createCommandRunner({ evidenceDir: dir, secrets: [secret] });
  try {
    const result = await runner.command("public-stream", [
      process.execPath,
      "-e",
      `process.stdout.write(${JSON.stringify(secret)});process.stderr.write('safe failure');process.exitCode=7;`,
    ]);
    assert.equal(result.code, 7);
    assert.equal(result.stdout.includes(secret), true, "private memory remains usable for parsing");
    for (const file of readdirSync(dir))
      assert.equal(readFileSync(path.join(dir, file), "utf8").includes(secret), false);
  } finally {
    await runner.close();
    rmSync(dir, { recursive: true });
  }
});

test("borne une commande réellement bloquée et ferme son propre enfant", async () => {
  assert.equal(typeof subject.createCommandRunner, "function");
  const dir = mkdtempSync(path.join(tmpdir(), "crewmunk-e2-timeout-test-"));
  const runner = subject.createCommandRunner({ evidenceDir: dir, secrets: [] });
  try {
    const result = await runner.command(
      "owned-timeout",
      [process.execPath, "-e", "setInterval(()=>{},1000)"],
      undefined,
      { timeoutMs: 100 },
    );
    assert.equal(result.timedOut, true);
    assert.notEqual(result.code, 0);
    assert.equal(runner.activeCount(), 0);
  } finally {
    await runner.close();
    rmSync(dir, { recursive: true });
  }
});

test("readiness suit un événement réel avant arrêt borné de l’enfant possédé", async () => {
  assert.equal(typeof subject.createCommandRunner, "function");
  const dir = mkdtempSync(path.join(tmpdir(), "crewmunk-e2-readiness-test-"));
  const runner = subject.createCommandRunner({ evidenceDir: dir, secrets: [] });
  try {
    const handle = runner.start(
      "owned-ready",
      [process.execPath, "-e", "console.log('PUBLIC_READY');setInterval(()=>{},1000)"],
      undefined,
      { ready: (line) => line === "PUBLIC_READY", timeoutMs: 1000 },
    );
    await handle.ready;
    assert.equal(runner.activeCount(), 1);
    await runner.close();
    const ended = await handle.finished;
    assert.equal(ended.signal, "SIGTERM");
    assert.equal(runner.activeCount(), 0);
  } finally {
    await runner.close();
    rmSync(dir, { recursive: true });
  }
});

import { chmodSync, existsSync, lstatSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";

test("refuse une racine préexistante non vide avant tout lancement", async () => {
  assert.equal(typeof subject.createPostgresResource, "function");
  const dir = mkdtempSync(path.join(tmpdir(), "crewmunk-e2-foreign-state-"));
  const evidence = path.join(dir, "evidence");
  const state = path.join(dir, "state");
  mkdirSync(state, { mode: 0o700 });
  writeFileSync(path.join(state, "foreign.txt"), "PUBLIC_FOREIGN_DATA");
  try {
    await assert.rejects(
      subject.createPostgresResource({ stateRoot: state, evidenceDir: evidence }),
    );
    assert.equal(readFileSync(path.join(state, "foreign.txt"), "utf8"), "PUBLIC_FOREIGN_DATA");
    assert.equal(existsSync(evidence), false);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("refuse permissions publiques et symlink au lieu de les réparer", async () => {
  assert.equal(typeof subject.createPostgresResource, "function");
  const dir = mkdtempSync(path.join(tmpdir(), "crewmunk-e2-private-root-"));
  const state = path.join(dir, "state");
  mkdirSync(state, { mode: 0o755 });
  chmodSync(state, 0o755);
  const link = path.join(dir, "link");
  symlinkSync(state, link);
  try {
    await assert.rejects(
      subject.createPostgresResource({ stateRoot: state, evidenceDir: path.join(dir, "evidence") }),
    );
    chmodSync(state, 0o700);
    await assert.rejects(
      subject.createPostgresResource({ stateRoot: link, evidenceDir: path.join(dir, "evidence") }),
    );
    assert.equal(existsSync(path.join(dir, "evidence")), false);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("un port occupé est refusé sans fermer le serveur tiers", async () => {
  assert.equal(typeof subject.availablePort, "function");
  const server = createServer();
  await new Promise((resolve) => server.listen({ host: "127.0.0.1", port: 0 }, resolve));
  const port = server.address().port;
  try {
    await assert.rejects(subject.availablePort(port));
    assert.equal(server.listening, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("restreint uniquement le disque et dossier d’un volume exact possédé", () => {
  assert.equal(typeof subject.secureOwnedVolume, "function");
  const dir = mkdtempSync(path.join(tmpdir(), "crewmunk-e2-volume-mode-"));
  chmodSync(dir, 0o755);
  const id = "12345678-1234-4234-8234-123456789abc";
  const volumeName = "crewmunk-e2-data-12345678-1234-4234-8234-123456789abc";
  const leaf = path.join(dir, volumeName);
  mkdirSync(leaf, { mode: 0o755 });
  chmodSync(leaf, 0o755);
  const disk = path.join(leaf, "data.raw");
  writeFileSync(disk, "PUBLIC_DISK_SENTINEL", { mode: 0o644 });
  chmodSync(disk, 0o644);
  const descriptor = { name: volumeName, source: disk, labels: { "crewmunk.e2.owner": id } };
  try {
    const result = subject.secureOwnedVolume(descriptor, id, dir);
    assert.equal(result.diskMode, "600");
    assert.equal(result.directoryMode, "700");
    assert.equal(readFileSync(disk, "utf8"), "PUBLIC_DISK_SENTINEL");
    assert.equal(lstatSync(dir).mode & 0o777, 0o755, "parent was never changed");
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("refuse label ou symlink de volume avant de changer les modes", () => {
  assert.equal(typeof subject.secureOwnedVolume, "function");
  const dir = mkdtempSync(path.join(tmpdir(), "crewmunk-e2-volume-foreign-"));
  const id = "12345678-1234-4234-8234-123456789abc";
  const name = "crewmunk-e2-data-12345678-1234-4234-8234-123456789abc";
  const leaf = path.join(dir, name);
  mkdirSync(leaf, { mode: 0o755 });
  const disk = path.join(leaf, "data.raw");
  writeFileSync(disk, "PUBLIC_FOREIGN_SENTINEL");
  chmodSync(disk, 0o644);
  try {
    assert.throws(() => subject.secureOwnedVolume({ name, source: disk, labels: {} }, id, dir));
    assert.equal(lstatSync(disk).mode & 0o777, 0o644);
    const alias = path.join(leaf, "alias.raw");
    symlinkSync(disk, alias);
    assert.throws(() =>
      subject.secureOwnedVolume(
        { name, source: alias, labels: { "crewmunk.e2.owner": id } },
        id,
        dir,
      ),
    );
    assert.equal(lstatSync(disk).mode & 0o777, 0o644);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

function privateRecipeFixture() {
  const dir = mkdtempSync(path.join(tmpdir(), "crewmunk-e2-resume-test-"));
  const id = "12345678-1234-4234-8234-123456789abc";
  const appId = "12345678-1234-4234-8234-123456789def";
  const fixture = {
    fixtureVersion: 2,
    instanceId: appId,
    organizationId: id,
    projects: { a: id, b: appId },
    identities: {
      a: { id: "public-a", email: "a@example.invalid", password: "A".repeat(43) },
      b: { id: "public-b", email: "b@example.invalid", password: "B".repeat(43) },
    },
    sources: { a: [], b: [] },
  };
  const marker = {
    format: "crewmunk-e2-pg-v1",
    resourceId: id,
    worktree: subject.ROOT,
    containerName: "crewmunk-e2-pg-12345678-1234-4234-8234-123456789abc",
    volumeName: "crewmunk-e2-data-12345678-1234-4234-8234-123456789abc",
    port: 54321,
    image:
      "docker.io/library/postgres@sha256:41fc5342eefba6cc2ccda736aaf034bbbb7c3df0fdb81516eba1ba33f360162c",
  };
  const credentials = {
    databaseUrl: `postgresql://crewmunk:${"C".repeat(43)}@127.0.0.1:54321/crewmunk_test`,
    authSecret: "D".repeat(43),
  };
  for (const [name, value] of [
    ["resource.json", marker],
    ["cluster-secrets.json", credentials],
    ["fixture.json", fixture],
  ])
    writeFileSync(path.join(dir, name), JSON.stringify(value), { mode: 0o600 });
  const artifacts = path.join(dir, "artifacts");
  mkdirSync(artifacts, { mode: 0o700 });
  writeFileSync(
    path.join(artifacts, ".owner.json"),
    JSON.stringify({ format: "e2-artifacts-v1", instanceId: appId }),
    { mode: 0o600 },
  );
  return { dir, id, appId, fixture, marker };
}

test("finalise une identité immutable et reprend sans réamorcer les fichiers", () => {
  assert.equal(typeof subject.finalizeRecipeState, "function");
  assert.equal(typeof subject.readRecipeState, "function");
  const state = privateRecipeFixture();
  try {
    subject.finalizeRecipeState(state.dir);
    const before = readFileSync(path.join(state.dir, "fixture.json"));
    const resumed = subject.readRecipeState(state.dir);
    assert.equal(resumed.context.instanceId, state.appId);
    assert.equal(resumed.context.apiOrigin, "http://127.0.0.1:3202");
    assert.equal(resumed.context.webOrigin, "http://127.0.0.1:4174");
    assert.deepEqual(readFileSync(path.join(state.dir, "fixture.json")), before);
    assert.equal(lstatSync(path.join(state.dir, "recipe.json")).mode & 0o777, 0o600);
    assert.throws(
      () => subject.finalizeRecipeState(state.dir),
      "never overwrite or reseed an existing initialized recipe",
    );
  } finally {
    rmSync(state.dir, { recursive: true });
  }
});

test("refuse un fixture hash changé sans supprimer ni restaurer les données", () => {
  assert.equal(typeof subject.finalizeRecipeState, "function");
  const state = privateRecipeFixture();
  try {
    subject.finalizeRecipeState(state.dir);
    writeFileSync(path.join(state.dir, "fixture.json"), "PUBLIC_CHANGED_FIXTURE");
    assert.throws(() => subject.readRecipeState(state.dir));
    assert.equal(
      readFileSync(path.join(state.dir, "fixture.json"), "utf8"),
      "PUBLIC_CHANGED_FIXTURE",
    );
  } finally {
    rmSync(state.dir, { recursive: true });
  }
});

test("refuse un lien de fichier privé et un marker appartenant à un autre worktree", () => {
  assert.equal(typeof subject.finalizeRecipeState, "function");
  const state = privateRecipeFixture();
  try {
    const fixture = path.join(state.dir, "fixture.json");
    const alternative = path.join(state.dir, "alternative.json");
    writeFileSync(alternative, readFileSync(fixture), { mode: 0o600 });
    rmSync(fixture);
    symlinkSync(alternative, fixture);
    assert.throws(() => subject.finalizeRecipeState(state.dir));
    rmSync(fixture);
    writeFileSync(fixture, readFileSync(alternative), { mode: 0o600 });
    writeFileSync(
      path.join(state.dir, "resource.json"),
      JSON.stringify({ ...state.marker, worktree: "/PUBLIC_OTHER_WORKTREE" }),
    );
    assert.throws(() => subject.finalizeRecipeState(state.dir));
    assert.equal(existsSync(path.join(state.dir, "recipe.json")), false);
  } finally {
    rmSync(state.dir, { recursive: true });
  }
});

test("reset d’une initialisation partielle ne vise que les deux noms possédés", () => {
  assert.equal(typeof subject.authorizeResetPlan, "function");
  const state = privateRecipeFixture();
  try {
    rmSync(path.join(state.dir, "fixture.json"));
    const plan = subject.authorizeResetPlan(state.dir, {
      containerExists: true,
      containerRunning: false,
      containerOwner: state.id,
      volumeExists: true,
      volumeOwner: state.id,
      applicationPortsFree: true,
    });
    assert.deepEqual(plan.commands, [
      ["delete", "crewmunk-e2-pg-12345678-1234-4234-8234-123456789abc"],
      ["volume", "delete", "crewmunk-e2-data-12345678-1234-4234-8234-123456789abc"],
    ]);
    assert.equal(plan.removeDirectory, realpathSync(state.dir));
    assert.equal(
      existsSync(path.join(state.dir, "cluster-secrets.json")),
      true,
      "authorization does not delete or reseed anything itself",
    );
  } finally {
    rmSync(state.dir, { recursive: true });
  }
});

test("reset refuse une recette active ou des labels étrangers sans toucher au disque", () => {
  assert.equal(typeof subject.authorizeResetPlan, "function");
  const state = privateRecipeFixture();
  const stopped = {
    containerExists: true,
    containerRunning: false,
    containerOwner: state.id,
    volumeExists: true,
    volumeOwner: state.id,
    applicationPortsFree: true,
  };
  try {
    assert.throws(() =>
      subject.authorizeResetPlan(state.dir, { ...stopped, containerRunning: true }),
    );
    assert.throws(() =>
      subject.authorizeResetPlan(state.dir, { ...stopped, volumeOwner: "PUBLIC_OTHER_OWNER" }),
    );
    assert.throws(() =>
      subject.authorizeResetPlan(state.dir, { ...stopped, applicationPortsFree: false }),
    );
    assert.equal(existsSync(path.join(state.dir, "resource.json")), true);
    assert.equal(existsSync(path.join(state.dir, "fixture.json")), true);
  } finally {
    rmSync(state.dir, { recursive: true });
  }
});
