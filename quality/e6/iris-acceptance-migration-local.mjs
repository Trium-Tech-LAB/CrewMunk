// Run after the workspace build, in the exclusive native PostgreSQL recipe window.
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
  migrateKnownLocalDatabase,
} from "../../packages/db/dist/index.js";
import { ROOT, createPostgresResource } from "../e2/run.mjs";

const baseline = "9d9f5efb0b907ad423e9af85e50c7bd0ad273814";
const irisProofRevision = "bc8cbc1c68dfe0efd6fbca361322baca44a7a651";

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
  const lab = await realpath(await mkdtemp(join(tmpdir(), "crewmunk-iris-upgrade-")));
  clean.defer(() => rm(lab, { recursive: true, force: true }));
  const priorMigrations = await archiveMigrations(baseline, join(lab, "prior"));
  const irisMigrations = await archiveMigrations(irisProofRevision, join(lab, "iris"));
  const stateRoot = join(lab, "postgres");
  await mkdir(stateRoot, { mode: 0o700 });
  const resource = await createPostgresResource({ stateRoot, evidenceDir: join(lab, "logs") });
  clean.defer(() => resource.destroy());
  const database = createDatabase(resource.handoff.databaseUrl);
  const { db, pool } = database;
  clean.defer(() => pool.end());

  await migrateDatabase(db, priorMigrations);
  await assertDatabaseMigrationsCurrent(pool, priorMigrations);
  const migrationsBefore = (
    await pool.query("SELECT count(*)::int AS count FROM drizzle.__drizzle_migrations")
  ).rows[0].count;
  assert.equal(migrationsBefore, 36);

  const [org, project, request, preview] = Array.from({ length: 4 }, () => randomUUID());
  const actor = "migration-fixture";
  const digest = "b".repeat(64);
  await pool.query('INSERT INTO "user"(id,name,email) VALUES($1,$2,$3)', [
    actor,
    "Synthetic migration user",
    "migration@example.invalid",
  ]);
  await pool.query("INSERT INTO organizations(id,name) VALUES($1,'Migration fixture')", [org]);
  await pool.query("INSERT INTO projects(id,organization_id,name) VALUES($1,$2,'Old project')", [
    project,
    org,
  ]);
  await pool.query(
    `INSERT INTO workflow_submission_previews(id,project_id,owner_id,request_key,fingerprint,source,
      source_kind,file_id,sha256,byte_length,prepared_session_id,generation,expires_at)
     VALUES($1,$2,$3,gen_random_uuid(),$4,'{}','direct',gen_random_uuid(),$4,1,'old-session',0,now())`,
    [preview, project, actor, digest],
  );
  await pool.query(
    `INSERT INTO workflow_requests(id,project_id,author_id,source_preview_id,request_key,fingerprint,plan_revision,state,channel)
     VALUES($1,$2,$3,$4,gen_random_uuid(),$5,1,'simulated','application')`,
    [request, project, actor, preview, digest],
  );
  await pool.query(
    `INSERT INTO workflow_request_revisions(request_id,revision,author_id,title,content,file_id,file_hash,file_bytes)
     VALUES($1,1,$2,'Legacy request','{}',gen_random_uuid(),$3,1)`,
    [request, actor, digest],
  );
  await pool.query(
    `INSERT INTO workflow_plans(request_id,revision,request_revision,author_id,payload,sha256)
     VALUES($1,1,1,$2,'{}',$3)`,
    [request, actor, digest],
  );

  const receipt = {
    kind: "simulated",
    taskKey: "legacy",
    planHash: digest,
    artifactHash: digest,
    externalCalls: 0,
    modelTokens: null,
    modelLatencyMs: null,
    modelCostEur: null,
  };
  const settled = randomUUID();
  await pool.query(
    `INSERT INTO workflow_runs(id,request_id,plan_revision,task_key,actor_id,admitted_session_id,request_key,
      fingerprint,basis_hash,state,reason,receipt,started_at,finished_at,budget_reserved_cents,budget_spent_cents)
     VALUES($1,$2,1,'legacy',$3,'old-session',gen_random_uuid(),$4,$4,'simulated',NULL,$5,now(),now(),400,125),
           (gen_random_uuid(),$2,1,'legacy',$3,'old-session',gen_random_uuid(),$4,$4,'uncertain','RECOVERY_REQUIRED',NULL,now(),now(),400,NULL)`,
    [settled, request, actor, digest, receipt],
  );
  const snapshot = async () =>
    (
      await pool.query(
        `SELECT id,state,reason,receipt,budget_reserved_cents,budget_spent_cents
       FROM workflow_runs WHERE request_id=$1 ORDER BY id`,
        [request],
      )
    ).rows;
  const before = await snapshot();
  await migrateDatabase(db, irisMigrations);
  await assertDatabaseMigrationsCurrent(pool, irisMigrations);
  const irisMigrationCount = (
    await pool.query("SELECT count(*)::int AS count FROM drizzle.__drizzle_migrations")
  ).rows[0].count;
  assert.equal(irisMigrationCount - migrationsBefore, 1);
  assert.deepEqual(await snapshot(), before);
  const proofPins = async () =>
    (
      await pool.query(
        `SELECT r.acceptance_context_version,w.business_dependency_hash FROM workflow_requests r
         JOIN workflow_runs w ON w.request_id=r.id WHERE r.id=$1`,
        [request],
      )
    ).rows;
  const pins = await proofPins();
  assert.deepEqual(
    pins,
    Array.from({ length: 2 }, () => ({
      acceptance_context_version: 0,
      business_dependency_hash: null,
    })),
  );
  await assert.rejects(
    pool.query("UPDATE workflow_runs SET business_dependency_hash='invalid' WHERE id=$1", [
      settled,
    ]),
    { code: "23514" },
  );
  const signal = new AbortController().signal;
  const appliedAfterIris = await migrateKnownLocalDatabase(database, signal);
  assert(appliedAfterIris >= 1);
  await assertDatabaseMigrationsCurrent(pool);
  assert.equal(await migrateKnownLocalDatabase(database, signal), 0);
  assert.deepEqual(await snapshot(), before);
  assert.deepEqual(await proofPins(), pins);
  const historicalPins = (
    await pool.query(
      "SELECT budget_binding_id,local_dispatch_generation,local_stopped_at,admitted_request_version FROM workflow_runs WHERE request_id=$1",
      [request],
    )
  ).rows;
  assert.deepEqual(
    historicalPins,
    Array.from({ length: 2 }, () => ({
      budget_binding_id: null,
      local_dispatch_generation: null,
      local_stopped_at: null,
      admitted_request_version: null,
    })),
  );
  assert.equal(
    (await pool.query("SELECT 1 FROM workflow_task_handovers WHERE request_id=$1", [request]))
      .rowCount,
    0,
  );
  const effectRows = (
    await pool.query(
      `SELECT EXISTS (SELECT FROM workflow_effect_envelopes) AS envelopes,
              EXISTS (SELECT FROM workflow_effect_intents) AS intents`,
    )
  ).rows[0];
  assert.deepEqual(effectRows, { envelopes: false, intents: false });
  return {
    scope: "LOCAL",
    migration: "0035→0036→current",
    baseline,
    migrationsBefore,
    irisProofRevision,
    appliedForIris: irisMigrationCount - migrationsBefore,
    appliedAfterIris,
    reappliedCurrent: 0,
    preservedSettledCents: 125,
    preservedUnknownLiabilityCents: 400,
    backfilledPins: 0,
    backfilledSharedBudgetBindings: 0,
    backfilledDispatchOrStopWitnesses: 0,
    backfilledHandovers: 0,
    backfilledEffectEnvelopes: 0,
    backfilledEffectIntents: 0,
    invalidPinRejected: true,
  };
}

console.log(JSON.stringify({ ...(await verifyUpgrade()), cleanupSucceeded: true }, null, 2));
