// Run after the workspace build, in the exclusive native PostgreSQL recipe window.
// D37 upgrade (0056): a project that predates the migration keeps the formal roles on, so the
// upgrade relaxes no approval rule; a project created afterwards starts with them off.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertDatabaseMigrationsCurrent,
  createDatabase,
  migrateDatabase,
} from "../../packages/db/dist/index.js";
import { ROOT, createPostgresResource } from "../e2/run.mjs";

// main with 0055 (Chat guards), the last migration before 0056.
const baseline = "ea9409f77d2979b95869cc0621ac2ccfa80582ed";

async function archiveMigrations(revision, target) {
  await mkdir(target, { mode: 0o700 });
  const archive = execFileSync("git", ["archive", revision, "packages/db/migrations"], {
    cwd: ROOT,
    maxBuffer: 16 * 1024 * 1024,
  });
  execFileSync("tar", ["-x", "-C", target], { input: archive });
  return join(target, "packages/db/migrations");
}

async function verifyUpgrade() {
  await using clean = new AsyncDisposableStack();
  const lab = await realpath(await mkdtemp(join(tmpdir(), "crewmunk-people-upgrade-")));
  clean.defer(() => rm(lab, { recursive: true, force: true }));
  const prior = await archiveMigrations(baseline, join(lab, "prior"));
  const stateRoot = join(lab, "postgres");
  await mkdir(stateRoot, { mode: 0o700 });
  const resource = await createPostgresResource({ stateRoot, evidenceDir: join(lab, "logs") });
  clean.defer(() => resource.destroy());
  const { db, pool } = createDatabase(resource.handoff.databaseUrl);
  clean.defer(() => pool.end());

  await migrateDatabase(db, prior);
  await assertDatabaseMigrationsCurrent(pool, prior);
  const [org, old, created] = Array.from({ length: 3 }, () => randomUUID());
  await pool.query("INSERT INTO organizations(id,name) VALUES($1,'Migration fixture')", [org]);
  await pool.query("INSERT INTO projects(id,organization_id,name) VALUES($1,$2,'Old project')", [
    old,
    org,
  ]);

  const current = join(ROOT, "packages/db/migrations");
  await migrateDatabase(db, current);
  await assertDatabaseMigrationsCurrent(pool, current);
  await pool.query("INSERT INTO projects(id,organization_id,name) VALUES($1,$2,'New project')", [
    created,
    org,
  ]);
  const rows = (
    await pool.query(
      `SELECT id,phase,formal_approval_roles AS formal,formal_approval_roles_revision AS revision
       FROM projects WHERE id=ANY($1::uuid[])`,
      [[old, created]],
    )
  ).rows;
  const byId = Object.fromEntries(rows.map((row) => [row.id, row]));
  assert.deepEqual(byId[old], { id: old, phase: "mvp", formal: true, revision: 0 });
  assert.deepEqual(byId[created], { id: created, phase: "mvp", formal: false, revision: 0 });
  return {
    scope: "LOCAL",
    migration: "0055→current",
    baseline,
    existingProjectFormalRoles: true,
    newProjectFormalRoles: false,
    phaseDefault: "mvp",
  };
}

console.log(JSON.stringify({ ...(await verifyUpgrade()), cleanupSucceeded: true }, null, 2));
