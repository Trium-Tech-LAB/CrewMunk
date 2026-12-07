// Run after the workspace build in the exclusive native PostgreSQL recipe window.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertDatabaseMigrationsCurrent,
  createDatabase,
  migrateDatabase,
  migrateKnownLocalDatabase,
} from "../../packages/db/dist/index.js";
import {
  WORKFLOW_QUEUE,
  initializeWorkflowQueue,
  workflowBoss,
} from "../../packages/domain/dist/index.js";
import { ROOT, createPostgresResource } from "../e2/run.mjs";

const baseline = "05cc3a3f8ed9f00ef75d7358ca8e43cdce91ace4";
const currentJournal = JSON.parse(
  await readFile(join(ROOT, "packages/db/migrations/meta/_journal.json"), "utf8"),
).entries;
const workerKey = "crewmunk-e3-worker-v1";
const primarySlot = "local-simulation";
const optionalSlot = "local-simulation-2";
const heldCents = 400;

function pgError(code, message) {
  return (error) => {
    const cause = error.cause ?? error;
    assert.equal(cause.code, code);
    assert.match(cause.message, message);
    return true;
  };
}

async function withWorkerLease(pool, shared, action) {
  const client = await pool.connect();
  try {
    const lock = shared ? "pg_try_advisory_lock_shared" : "pg_try_advisory_lock";
    const {
      rows: [{ acquired }],
    } = await client.query(`SELECT ${lock}(hashtext($1)) AS acquired`, [workerKey]);
    assert.equal(acquired, true);
    try {
      await action();
    } finally {
      const unlock = shared ? "pg_advisory_unlock_shared" : "pg_advisory_unlock";
      const {
        rows: [{ released }],
      } = await client.query(`SELECT ${unlock}(hashtext($1)) AS released`, [workerKey]);
      assert.equal(released, true);
    }
  } finally {
    client.release(true);
  }
}

async function seedPinnedRun(pool) {
  const [
    org,
    project,
    request,
    preview,
    run,
    owner,
    orgCap,
    projectCap,
    accountCap,
    binding,
    effect,
  ] = Array.from({ length: 11 }, () => randomUUID());
  const actor = "workflow-slot-upgrade-fixture";
  const hash = "b".repeat(64);
  await pool.query('INSERT INTO "user"(id,name,email) VALUES($1,$2,$3)', [
    actor,
    "Synthetic upgrade user",
    "workflow-slot-upgrade@example.invalid",
  ]);
  await pool.query("INSERT INTO organizations(id,name) VALUES($1,'Synthetic organization')", [org]);
  await pool.query(
    "INSERT INTO projects(id,organization_id,name) VALUES($1,$2,'Synthetic project')",
    [project, org],
  );
  await pool.query(
    `INSERT INTO workflow_budget_caps(id,scope,scope_id,limit_micros)
     VALUES($1,'organization',$2,5000000),($3,'project',$4,5000000),($5,'account',gen_random_uuid(),5000000)`,
    [orgCap, org, projectCap, project, accountCap],
  );
  await pool.query(
    `INSERT INTO workflow_budget_bindings(id,project_id,organization_cap_id,project_cap_id,account_cap_id)
     VALUES($1,$2,$3,$4,$5)`,
    [binding, project, orgCap, projectCap, accountCap],
  );
  await pool.query(
    `INSERT INTO workflow_submission_previews(id,project_id,owner_id,request_key,fingerprint,source,
       source_kind,file_id,sha256,byte_length,prepared_session_id,generation,expires_at)
     VALUES($1,$2,$3,gen_random_uuid(),$4,'{}','direct',gen_random_uuid(),$4,1,'synthetic',1,now())`,
    [preview, project, actor, hash],
  );
  await pool.query(
    `INSERT INTO workflow_requests(id,project_id,author_id,source_preview_id,request_key,fingerprint)
     VALUES($1,$2,$3,$4,gen_random_uuid(),$5)`,
    [request, project, actor, preview, hash],
  );
  await pool.query(
    `INSERT INTO workflow_request_revisions(request_id,revision,author_id,title,content,file_id,file_hash,file_bytes)
     VALUES($1,1,$2,'Synthetic upgrade request','{}',gen_random_uuid(),$3,1)`,
    [request, actor, hash],
  );
  await pool.query(
    `INSERT INTO workflow_plans(request_id,revision,request_revision,author_id,payload,sha256)
     VALUES($1,1,1,$2,'{}',$3)`,
    [request, actor, hash],
  );
  await pool.query(
    `INSERT INTO workflow_runs(id,request_id,plan_revision,task_key,actor_id,admitted_session_id,
       request_key,fingerprint,basis_hash,budget_binding_id,budget_reserved_cents)
     VALUES($1,$2,1,'synthetic',$3,'synthetic',gen_random_uuid(),$4,$4,$5,$6)`,
    [run, request, actor, hash, binding, heldCents],
  );
  await pool.query(
    `UPDATE workflow_runs SET state='running',started_at=clock_timestamp()-interval '60 seconds',
       lease_owner=$2,lease_until=clock_timestamp()-interval '30 seconds',lease_generation=1 WHERE id=$1`,
    [run, owner],
  );
  await pool.query("UPDATE workflow_runs SET local_dispatch_generation=1 WHERE id=$1", [run]);
  await pool.query(
    `INSERT INTO workflow_effect_intents(id,run_id,effect_key,kind,target_hash,scope_hash,input_hash,
       max_cents,lease_generation)
     VALUES($1,$2,'synthetic-upgrade-effect','append_fixture_marker',$3,$3,$3,100,1)`,
    [effect, run, hash],
  );
  await pool.query("UPDATE workflow_effect_intents SET state='sending' WHERE id=$1", [effect]);
  await pool.query(
    "UPDATE workflow_effect_intents SET state='unknown',observation_hash=$2 WHERE id=$1",
    [effect, "c".repeat(64)],
  );
  await pool.query(
    `INSERT INTO workflow_reservations(resource,run_id,lease_generation,lease_owner,lease_until)
     SELECT $2,id,lease_generation,lease_owner,lease_until FROM workflow_runs WHERE id=$1`,
    [run, primarySlot],
  );
  await pool.query(
    `UPDATE workflow_runs SET state='uncertain',reason='RECOVERY_REQUIRED',finished_at=clock_timestamp(),
       lease_owner=NULL,lease_until=NULL,lease_generation=2 WHERE id=$1`,
    [run],
  );
  return { run, request, actor, hash, effect };
}

async function exercise() {
  await using clean = new AsyncDisposableStack();
  const lab = await realpath(await mkdtemp(join(tmpdir(), "crewmunk-workflow-slot-upgrade-")));
  clean.defer(() => rm(lab, { recursive: true, force: true }));
  const archive = execFileSync("git", ["archive", baseline, "packages/db/migrations"], {
    cwd: ROOT,
    maxBuffer: 16 * 1024 * 1024,
  });
  execFileSync("tar", ["-x", "-C", lab], { input: archive });
  const priorMigrations = join(lab, "packages/db/migrations");
  const stateRoot = join(lab, "postgres");
  await mkdir(stateRoot, { mode: 0o700 });
  const resource = await createPostgresResource({ stateRoot, evidenceDir: join(lab, "logs") });
  clean.defer(() => resource.destroy());
  const database = createDatabase(resource.handoff.databaseUrl);
  const { db, pool } = database;
  clean.defer(() => pool.end());

  await migrateDatabase(db, priorMigrations);
  await assertDatabaseMigrationsCurrent(pool, priorMigrations);
  const journal = async () =>
    (
      await pool.query(
        "SELECT id,hash,created_at::text FROM drizzle.__drizzle_migrations ORDER BY created_at,id",
      )
    ).rows;
  const priorJournal = await journal();
  assert.equal(priorJournal.length, 40);
  const drain = (draining) =>
    pool.query("UPDATE execution_maintenance SET draining=$1 WHERE singleton", [draining]);
  await drain(true);
  const { run, request, actor, hash, effect } = await seedPinnedRun(pool);
  const pinned = async () =>
    (
      await pool.query(
        `SELECT to_jsonb(run) AS run, to_jsonb(slot) AS slot, to_jsonb(effect) AS effect
         FROM workflow_runs run JOIN workflow_reservations slot ON slot.run_id=run.id
         JOIN workflow_effect_intents effect ON effect.run_id=run.id
         WHERE run.id=$1 AND effect.id=$2`,
        [run, effect],
      )
    ).rows[0];
  const before = await pinned();
  assert.equal(before.run.budget_reserved_cents, heldCents);
  assert.equal(before.run.budget_spent_cents, null);
  assert.equal(before.run.local_stopped_at, null);
  assert.equal(before.slot.resource, primarySlot);
  assert.equal(before.effect.state, "unknown");
  const signal = new AbortController().signal;
  const upgrade = () => migrateKnownLocalDatabase(database, signal);
  async function expectPriorSchema() {
    assert.deepEqual(await journal(), priorJournal);
    await assertDatabaseMigrationsCurrent(pool, priorMigrations);
    const {
      rows: [{ absent }],
    } = await pool.query("SELECT to_regclass('public.workflow_execution_slots') IS NULL AS absent");
    assert.equal(absent, true);
    assert.deepEqual(await pinned(), before);
  }
  await withWorkerLease(pool, false, async () => {
    await assert.rejects(
      upgrade(),
      pgError("55006", /migration requires the exclusive worker lease/),
    );
    await expectPriorSchema();
  });
  const unreserved = randomUUID();
  await pool.query(
    `INSERT INTO workflow_runs(id,request_id,plan_revision,task_key,actor_id,admitted_session_id,
       request_key,fingerprint,basis_hash)
     VALUES($1,$2,1,'legacy-retry',$3,'synthetic',gen_random_uuid(),$4,$4)`,
    [unreserved, request, actor, hash],
  );
  await assert.rejects(upgrade(), pgError("55006", /reservations for queued and running runs/));
  await expectPriorSchema();
  const {
    rows: [legacy],
  } = await pool.query(
    `SELECT state, EXISTS (SELECT FROM workflow_reservations WHERE run_id=$1) AS reserved
     FROM workflow_runs WHERE id=$1`,
    [unreserved],
  );
  assert.deepEqual(legacy, { state: "queued", reserved: false });
  await pool.query(
    `UPDATE workflow_runs SET state='cancelled',reason='CANCELLED_BY_USER',
       finished_at=clock_timestamp() WHERE id=$1`,
    [unreserved],
  );
  // The pinned 0039 baseline is followed by 0040 and every later migration in this tree.
  const newer = currentJournal.length - priorJournal.length;
  assert(newer >= 1);
  assert.equal(await upgrade(), newer);
  assert.equal(await upgrade(), 0);
  assert.deepEqual((await journal()).slice(0, priorJournal.length), priorJournal);
  assert.equal((await journal()).length, currentJournal.length);
  await assert.rejects(assertDatabaseMigrationsCurrent(pool, priorMigrations));
  // A run claimed before 0042 is not marked as a pin-protocol claim and keeps its hold (CRV-06).
  // 0043 records no executor call or cost for it: only a later stop witness writes them.
  const upgraded = {
    ...before,
    run: {
      ...before.run,
      dispatch_pin_claim: false,
      local_executor_called: null,
      local_executor_cost_cents: null,
      // 0047 keeps every earlier run a simulation, with no pilot profile or Git base pin.
      execution_mode: "simulation",
      execution_profile_sha256: null,
      git_base_sha: null,
    },
  };
  assert.deepEqual(await pinned(), upgraded);

  const addOptional = () =>
    pool.query("INSERT INTO workflow_execution_slots(resource) VALUES($1)", [optionalSlot]);
  const slots = async () =>
    (await pool.query("SELECT resource FROM workflow_execution_slots ORDER BY resource")).rows.map(
      (row) => row.resource,
    );
  assert.deepEqual(await slots(), [primarySlot]);
  await withWorkerLease(pool, true, () =>
    assert.rejects(
      addOptional(),
      pgError("55006", /provisioning requires the exclusive worker lease/),
    ),
  );
  await assert.rejects(addOptional(), pgError("23514", /provisioning requires drained execution/));
  await assert.rejects(
    pool.query("DELETE FROM workflow_reservations WHERE run_id=$1", [run]),
    pgError("23514", /no stop witness/),
  );
  await assert.rejects(
    pool.query("UPDATE workflow_reservations SET resource=$2 WHERE run_id=$1", [run, optionalSlot]),
    pgError("23514", /reservation identity is immutable/),
  );
  assert.deepEqual(await pinned(), upgraded);

  // Record a synthetic containment witness, leaving the unknown monetary outcome unresolved.
  await pool.query("UPDATE workflow_runs SET local_stopped_at=clock_timestamp() WHERE id=$1", [
    run,
  ]);
  // The executor call and cost are written only with the stop; settlement reads them later (L5 D1).
  for (const assignment of ["local_executor_cost_cents=0", "local_executor_called=true"])
    await assert.rejects(
      pool.query(`UPDATE workflow_runs SET ${assignment} WHERE id=$1`, [run]),
      pgError("23514", /stop witnesses are immutable/),
    );
  assert.equal(
    (await pool.query("DELETE FROM workflow_reservations WHERE run_id=$1", [run])).rowCount,
    1,
  );
  await assert.rejects(addOptional(), pgError("23514", /provisioning requires drained execution/));
  // After the stop witness nobody can attest not_sent (CRV-07). This operator observation at cost 0
  // is not a clean resolution: it releases the liability as not_sent would (a documented limit).
  // The attributed run hold remains intact.
  await assert.rejects(
    pool.query(
      `UPDATE workflow_effect_intents SET state='not_sent',observation_hash=$2,observed_cost_cents=0
       WHERE id=$1`,
      [effect, "d".repeat(64)],
    ),
    pgError("23514", /unstopped original dispatcher/),
  );
  await pool.query(
    `UPDATE workflow_effect_intents SET state='observed',observation_hash=$2,observed_cost_cents=0
     WHERE id=$1`,
    [effect, "d".repeat(64)],
  );
  await drain(false);
  await assert.rejects(addOptional(), pgError("23514", /provisioning requires drained execution/));
  await drain(true);

  await initializeWorkflowQueue(pool);
  const boss = workflowBoss(pool);
  await boss.start({ attempts: 1 });
  clean.defer(() => boss.stop({ graceful: true, timeout: 5000, close: false }));
  const job = randomUUID();
  assert.equal(await boss.send(WORKFLOW_QUEUE, { runId: job }, { id: job }), job);
  assert.equal((await boss.getJobById(WORKFLOW_QUEUE, job))?.state, "created");
  await assert.rejects(addOptional(), pgError("23514", /provisioning requires a drained queue/));
  await boss.cancel(WORKFLOW_QUEUE, job);
  assert.equal((await boss.getJobById(WORKFLOW_QUEUE, job))?.state, "cancelled");

  await addOptional();
  assert.deepEqual(await slots(), [primarySlot, optionalSlot]);
  await assert.rejects(
    pool.query("DELETE FROM workflow_execution_slots WHERE resource=$1", [primarySlot]),
    pgError("23514", /only the optional workflow slot/i),
  );
  await assert.rejects(
    pool.query("UPDATE workflow_execution_slots SET resource=resource WHERE resource=$1", [
      optionalSlot,
    ]),
    pgError("23514", /only the optional workflow slot/i),
  );
  const {
    rows: [hold],
  } = await pool.query(
    "SELECT budget_reserved_cents, budget_spent_cents FROM workflow_runs WHERE id=$1",
    [run],
  );
  assert.deepEqual(hold, { budget_reserved_cents: heldCents, budget_spent_cents: null });

  return {
    scope: "LOCAL/SYNTHETIC",
    baseline,
    observed: {
      migrationRejectedUnderOldExclusiveLease: true,
      migrationRejectedUnreservedLegacyRun: true,
      priorJournalIntact: true,
      applied: 1,
      replayApplied: 0,
      priorVersionGateRejectedUpgradedDatabase: true,
      reservedSlotAndUnknownBudgetPreservedAcrossMigration: true,
      heldCents,
      provisioningRejectedWithLiveWorker: true,
      provisioningRejectedWithUncontainedReservation: true,
      provisioningRejectedWithUnknownEffectAfterContainment: true,
      provisioningRejectedWithAdmissionsOpen: true,
      provisioningRejectedWithPendingQueueJob: true,
      addedOnlyAfterDrain: optionalSlot,
      defaultSlotProtected: true,
      optionalSlotImmutable: true,
    },
  };
}

console.log(JSON.stringify({ ...(await exercise()), cleanupSucceeded: true }, null, 2));
