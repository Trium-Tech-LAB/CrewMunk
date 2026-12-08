// Which PostgreSQL the E2 resource runs, without starting one: the platform default and where the
// native tools are found. Labs and the E4/Pi launchers start their children with an allowlisted
// environment (PATH, HOME, ...), so on Linux both must work from PATH alone.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { NATIVE_TOOLS, nativeBinDir } from "./native-postgres.mjs";
import { defaultRuntime } from "./run.mjs";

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
