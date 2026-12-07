import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { setExecutionDrain } from "../../apps/api/dist/execution-maintenance.js";

// Seeds an unresolved run keeping the only execution slot (CRV-19), the state that makes run
// admission refuse with EXECUTION_SLOT_HELD. With `live` the run stays running instead: the slot
// is busy (EXECUTION_SLOT_BUSY), as while a worker holds it. The release removes the synthetic run.
export async function holdExecutionSlot(
  pool,
  { requestId, planRevision, taskKey, actorId, live = false },
) {
  const run = randomUUID();
  const hash = "d".repeat(64);
  await pool.query(
    `INSERT INTO workflow_runs(id,request_id,plan_revision,task_key,actor_id,admitted_session_id,
       request_key,fingerprint,basis_hash)
     VALUES($1,$2,$3,$4,$5,'synthetic',gen_random_uuid(),$6,$6)`,
    [run, requestId, planRevision, taskKey, actorId, hash],
  );
  await pool.query(
    `UPDATE workflow_runs SET state='running',started_at=clock_timestamp(),lease_owner=gen_random_uuid(),
       lease_until=clock_timestamp()+interval '1 minute',lease_generation=1 WHERE id=$1`,
    [run],
  );
  await pool.query(
    `INSERT INTO workflow_reservations(resource,run_id,lease_generation,lease_owner,lease_until)
     SELECT 'local-simulation',id,lease_generation,lease_owner,lease_until FROM workflow_runs WHERE id=$1`,
    [run],
  );
  if (!live)
    await pool.query(
      `UPDATE workflow_runs SET state='uncertain',reason='RECOVERY_REQUIRED',finished_at=clock_timestamp(),
         lease_owner=NULL,lease_until=NULL,lease_generation=2 WHERE id=$1`,
      [run],
    );
  const {
    rows: [{ held }],
  } = await pool.query(
    `SELECT NOT EXISTS (SELECT 1 FROM workflow_execution_slots slot WHERE NOT EXISTS (
       SELECT 1 FROM workflow_reservations r WHERE r.resource=slot.resource)) AS held`,
  );
  assert.equal(held, true, "the seeded run does not keep every execution slot");
  return async () => {
    await pool.query("DELETE FROM workflow_reservations WHERE run_id=$1", [run]);
    await pool.query("DELETE FROM workflow_runs WHERE id=$1", [run]);
  };
}

// Seeds a finished run of the request that spent more than its plan budget, the state that makes
// the task's own budget reason BUDGET_EXHAUSTED. It holds no slot and touches no shared cap; the
// task key is outside the plan so no other task reason moves. The release removes the run.
export async function exhaustOwnBudget(
  pool,
  { requestId, planRevision, actorId, cents = 100_000 },
) {
  const run = randomUUID();
  const hash = "e".repeat(64);
  await pool.query(
    `INSERT INTO workflow_runs(id,request_id,plan_revision,task_key,actor_id,admitted_session_id,
       request_key,fingerprint,basis_hash,state,reason,started_at,finished_at,
       budget_reserved_cents,budget_spent_cents)
     VALUES($1,$2,$3,'budget-witness',$4,'synthetic',gen_random_uuid(),$5,$5,'failed',
       'EXECUTION_FAILED',clock_timestamp(),clock_timestamp(),$6,$6)`,
    [run, requestId, planRevision, actorId, hash, cents],
  );
  return async () => {
    await pool.query("DELETE FROM workflow_runs WHERE id=$1", [run]);
  };
}

// Binds the project to shared caps smaller than any priced task, the state that makes run
// admission refuse with SHARED_BUDGET_EXHAUSTED. Provisioning needs no live run or reservation.
// The returned release removes the caps; the provisioning triggers keep bindings, so it bypasses them.
export async function fillSharedCap(pool, { organizationId, projectId }) {
  const caps = [randomUUID(), randomUUID(), randomUUID()];
  const binding = randomUUID();
  await setExecutionDrain(pool, true);
  try {
    await pool.query(
      `INSERT INTO workflow_budget_caps(id,scope,scope_id,limit_micros)
       VALUES ($1,'organization',$2,0),($3,'project',$4,0),($5,'account',gen_random_uuid(),0)`,
      [caps[0], organizationId, caps[1], projectId, caps[2]],
    );
    await pool.query(
      `INSERT INTO workflow_budget_bindings(id,project_id,organization_cap_id,project_cap_id,account_cap_id)
       VALUES ($1,$2,$3,$4,$5)`,
      [binding, projectId, ...caps],
    );
  } finally {
    await setExecutionDrain(pool, false);
  }
  return async () => {
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query("SET LOCAL session_replication_role=replica");
      await c.query("DELETE FROM workflow_budget_bindings WHERE id=$1", [binding]);
      await c.query("DELETE FROM workflow_budget_caps WHERE id=ANY($1::uuid[])", [caps]);
      await c.query("COMMIT");
    } catch (error) {
      await c.query("ROLLBACK");
      throw error;
    } finally {
      c.release();
    }
  };
}

// A priced, approved low-risk plan is admitted autonomously; waits until that run has ended, so
// its transient RUN_ACTIVE never races the recipe and cap provisioning finds no live run.
export async function settleAutonomousRun(pool, requestId) {
  const end = Date.now() + 60_000;
  for (;;) {
    const {
      rows: [run],
    } = await pool.query(
      `SELECT count(*)::int AS runs, count(*) FILTER (WHERE x.state IN ('queued','running'))::int AS live
       FROM workflow_runs x JOIN workflow_requests q ON q.id=x.request_id AND q.plan_revision=x.plan_revision
       WHERE x.request_id=$1`,
      [requestId],
    );
    if (run.runs > 0 && run.live === 0) return;
    assert.ok(Date.now() < end, "the autonomous run of the priced plan did not end");
    await wait(100);
  }
}
