// Which PostgreSQL the E2 resource runs, without starting one: the platform default, where the
// native tools are found, and the reset of a native recipe. Labs and the E4/Pi launchers start their children with an allowlisted
// environment (PATH, HOME, ...), so on Linux both must work from PATH alone.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  NATIVE_TOOLS,
  nativeBinDir,
  nativeClusterRunning,
  nativeStateEntries,
} from "./native-postgres.mjs";
import { PG_IMAGE, ROOT, defaultRuntime, resetRecipe, resourceNames } from "./run.mjs";

function binDir(root, name, tools = NATIVE_TOOLS) {
  const dir = path.join(root, name);
  mkdirSync(dir);
  for (const tool of tools) {
    writeFileSync(path.join(dir, tool), "#!/bin/sh\n");
    chmodSync(path.join(dir, tool), 0o755);
  }
  return dir;
}

test("NATIVE-PG-01: Apple Container on macOS only, the native resource elsewhere", () => {
  assert.equal(defaultRuntime("darwin"), "container");
  assert.equal(defaultRuntime("linux"), "native");
});

test("NATIVE-PG-02: CREWMUNK_PG_BIN_DIR wins, else the first PATH directory with every tool", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "crewmunk-native-pg-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const partial = binDir(root, "partial", ["pg_ctl"]);
  const full = binDir(root, "pg18");
  const other = binDir(root, "other");
  const PATH = ["relative/bin", partial, full, other].join(path.delimiter);
  assert.equal(nativeBinDir({ CREWMUNK_PG_BIN_DIR: other, PATH }), other);
  assert.equal(nativeBinDir({ PATH }), full);
  assert.throws(() => nativeBinDir({ PATH: partial }), /CREWMUNK_PG_BIN_DIR or put PostgreSQL/);
  assert.throws(() => nativeBinDir({}), /CREWMUNK_PG_BIN_DIR or put PostgreSQL/);
  // An explicit directory is never replaced by PATH: a missing tool there is refused.
  assert.throws(
    () => nativeBinDir({ CREWMUNK_PG_BIN_DIR: partial, PATH }),
    /PostgreSQL tool missing: initdb/,
  );
});

// A persistent recipe's reset on the native resource: same identity and file checks as the
// container reset, the cluster's files accepted only under a native marker, inactivity from
// pg_ctl status (0 runs, 3 does not), then the state root goes as a whole.
function nativeStateRoot(root, runtime = "native") {
  const stateRoot = path.join(root, "state");
  mkdirSync(stateRoot, { mode: 0o700 });
  const resourceId = randomUUID();
  const marker = {
    format: "crewmunk-e2-pg-v1",
    resourceId,
    worktree: ROOT,
    ...resourceNames(resourceId),
    image: PG_IMAGE,
    port: 54321,
    ...(runtime === "native" && { runtime }),
  };
  writeFileSync(path.join(stateRoot, "resource.json"), JSON.stringify(marker), { mode: 0o600 });
  mkdirSync(path.join(stateRoot, "pgdata"), { mode: 0o700 });
  writeFileSync(path.join(stateRoot, "pgdata", "PG_VERSION"), "18\n", { mode: 0o600 });
  writeFileSync(path.join(stateRoot, "postgres.log"), "", { mode: 0o600 });
  return stateRoot;
}

function fakePgCtl(root, status) {
  const bin = binDir(root, `pg-status-${status}`);
  writeFileSync(path.join(bin, "pg_ctl"), `#!/bin/sh\nexit ${status}\n`);
  return bin;
}

test("NATIVE-PG-03: a stopped native recipe resets; a running one, or a container root holding a cluster, does not", async (t) => {
  // The reset refuses any path that is not its own realpath; macOS's tmpdir() is under the /var
  // symlink, so the root is resolved first, as the recipe's own state root always is.
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "crewmunk-native-reset-")));
  const saved = process.env.CREWMUNK_PG_BIN_DIR;
  t.after(() => {
    if (saved === undefined) Reflect.deleteProperty(process.env, "CREWMUNK_PG_BIN_DIR");
    else process.env.CREWMUNK_PG_BIN_DIR = saved;
    rmSync(root, { recursive: true, force: true });
  });
  const evidence = (name) => path.join(root, `evidence-${name}`);

  const running = path.join(root, "running");
  mkdirSync(running);
  const busy = nativeStateRoot(running);
  process.env.CREWMUNK_PG_BIN_DIR = fakePgCtl(root, 0);
  assert.deepEqual(await nativeClusterRunning(busy), true);
  const refused = await resetRecipe(busy, evidence("running"), { ports: [] });
  assert.equal(refused.code, 1);
  assert.equal(existsSync(busy), true);
  assert.match(
    readFileSync(path.join(evidence("running"), "FAILURE.json"), "utf8"),
    /"phase":"reset"/,
  );

  const stopped = path.join(root, "stopped");
  mkdirSync(stopped);
  const idle = nativeStateRoot(stopped);
  process.env.CREWMUNK_PG_BIN_DIR = fakePgCtl(root, 3);
  assert.deepEqual(nativeStateEntries(idle), ["pgdata", "postgres.log"]);
  assert.deepEqual(await resetRecipe(idle, evidence("stopped"), { ports: [] }), {
    code: 0,
    nativeResourcesAbsent: true,
    preserved: true,
  });
  assert.equal(existsSync(idle), false);

  // Without the native marker the cluster's files are unknown entries.
  const container = path.join(root, "container");
  mkdirSync(container);
  assert.deepEqual(nativeStateEntries(nativeStateRoot(container, "container")), []);
});
