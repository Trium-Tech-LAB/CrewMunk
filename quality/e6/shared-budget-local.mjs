import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { createFixtureE3 } from "../../apps/api/dist/fixture-e3.js";
import {
  requireSharedBudget,
  reserveSharedBudget,
  settlePlanBudget,
} from "../../apps/api/dist/workflow/plan-budget.js";
import { runForgeLab } from "../e5/forge-lab.mjs";

const hash = "b".repeat(64);

async function inTransaction(pool, action) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const value = await action(client);
    await client.query("COMMIT");
    return value;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function waitForLock(pool, applicationName) {
  const end = performance.now() + 2500;
  do {
    const {
      rows: [observation],
    } = await pool.query(
      `SELECT EXISTS (
         SELECT 1 FROM pg_stat_activity WHERE application_name=$1 AND wait_event_type='Lock'
           AND cardinality(pg_blocking_pids(pid))>0
           AND query LIKE '%workflow_budget_caps%' AND query LIKE '%FOR NO KEY UPDATE%'
       ) AS blocked`,
      [applicationName],
    );
    if (observation.blocked) return;
    await wait(20);
  } while (performance.now() < end);
  assert.fail("CAP-LOCK-01 PostgreSQL did not expose contention on the shared cap row");
}

async function exercise(config, pool) {
  const { identities } = await createFixtureE3(config);
  const actor = identities.a.id;
  async function organization() {
    const id = randomUUID();
    await pool.query("INSERT INTO organizations(id,name) VALUES($1,'Synthetic organization')", [
      id,
    ]);
    return id;
  }
  async function cap(scope, scopeId, limitMicros) {
    const id = randomUUID();
    await pool.query(
      "INSERT INTO workflow_budget_caps(id,scope,scope_id,limit_micros) VALUES($1,$2,$3,$4)",
      [id, scope, scopeId, limitMicros],
    );
    return id;
  }
  async function project(organizationId, organizationCap, account, projectLimit = 10_000_000) {
    const id = randomUUID();
    await pool.query(
      "INSERT INTO projects(id,organization_id,name) VALUES($1,$2,'Synthetic project')",
      [id, organizationId],
    );
    const binding = randomUUID();
    const projectCap = await cap("project", id, projectLimit);
    await pool.query(
      `INSERT INTO workflow_budget_bindings(id,project_id,organization_cap_id,project_cap_id,account_cap_id)
       VALUES($1,$2,$3,$4,$5)`,
      [binding, id, organizationCap, projectCap, account],
    );
    return { id, binding, projectCap };
  }
  async function request(projectId) {
    return inTransaction(pool, async (c) => {
      const id = randomUUID();
      const preview = randomUUID();
      await c.query(
        `INSERT INTO workflow_submission_previews(id,project_id,owner_id,request_key,fingerprint,
           source,source_kind,file_id,sha256,byte_length,prepared_session_id,generation,expires_at)
         VALUES($1,$2,$3,gen_random_uuid(),$4,'{}','direct',gen_random_uuid(),$4,1,'synthetic',1,now())`,
        [preview, projectId, actor, hash],
      );
      await c.query(
        `INSERT INTO workflow_requests(id,project_id,author_id,source_preview_id,request_key,fingerprint)
         VALUES($1,$2,$3,$4,gen_random_uuid(),$5)`,
        [id, projectId, actor, preview, hash],
      );
      await c.query(
        `INSERT INTO workflow_request_revisions(request_id,revision,author_id,title,content,file_id,file_hash,file_bytes)
         VALUES($1,1,$2,'Synthetic budget','{}',gen_random_uuid(),$3,1)`,
        [id, actor, hash],
      );
      await c.query(
        `INSERT INTO workflow_plans(request_id,revision,request_revision,author_id,payload,sha256)
         VALUES($1,1,1,$2,'{}',$3)`,
        [id, actor, hash],
      );
      await c.query("UPDATE workflow_requests SET plan_revision=1 WHERE id=$1", [id]);
      return { id, projectId };
    });
  }
  async function insertRun(c, owner, id, cents) {
    await c.query(
      `INSERT INTO workflow_runs(id,request_id,plan_revision,task_key,actor_id,admitted_session_id,
          request_key,fingerprint,basis_hash,budget_reserved_cents)
       VALUES($1,$2,1,$1::uuid::text,$3,'synthetic',gen_random_uuid(),$4,$4,$5)`,
      [id, owner.id, actor, hash, cents],
    );
  }
  async function reserve(c, owner, id, cents) {
    await c.query("SELECT id FROM projects WHERE id=$1 FOR UPDATE", [owner.projectId]);
    await insertRun(c, owner, id, cents);
    await reserveSharedBudget(c, owner.projectId, id);
    return id;
  }
  async function row(id) {
    const { rows } = await pool.query("SELECT * FROM workflow_runs WHERE id=$1", [id]);
    return rows[0];
  }
  const attempt = (target, amount) =>
    inTransaction(pool, (connection) => reserve(connection, target, randomUUID(), amount));
  const [orgA, orgB, oldOrg, cappedOrg] = await Promise.all(
    Array.from({ length: 4 }, organization),
  );
  await assert.rejects(cap("organization", orgA, 5_000_000), { code: "23514" });
  await pool.query("UPDATE execution_maintenance SET draining=true WHERE singleton");
  const [aCap, bCap, oldCap, cappedOrgLimit, sharedAccount, otherAccount] = await Promise.all([
    cap("organization", orgA, 5_000_000),
    cap("organization", orgB, 10_000_000),
    cap("organization", oldOrg, 10_000_000),
    cap("organization", cappedOrg, 10_000_000),
    cap("account", randomUUID(), 5_000_001),
    cap("account", randomUUID(), 10_000_000),
  ]);
  const a = await project(orgA, aCap, sharedAccount);
  const b = await project(orgB, bCap, sharedAccount);
  const otherInA = await project(orgA, aCap, otherAccount);
  const independent = await project(orgB, bCap, otherAccount);
  const old = await project(oldOrg, oldCap, otherAccount);
  const projectLimited = await project(cappedOrg, cappedOrgLimit, otherAccount, 2_999_999);
  await pool.query("UPDATE execution_maintenance SET draining=false WHERE singleton");
  const [reqA, reqB, reqOther, reqIndependent, reqOld, reqLimited] = await Promise.all(
    [a, b, otherInA, independent, old, projectLimited].map(({ id }) => request(id)),
  );
  const aRun = randomUUID();
  const abandoned = randomUUID();
  const actorB = "crewmunk-budget-cross-scope";
  const aClient = await pool.connect();
  let blocked;
  try {
    await aClient.query("BEGIN");
    await reserve(aClient, reqA, aRun, 300);
    blocked = inTransaction(pool, async (bClient) => {
      await bClient.query("SELECT set_config('application_name',$1,true)", [actorB]);
      return reserve(bClient, reqB, abandoned, 300);
    });
    // Observe the lock before judging the outcome: an unlocked read settles B before A commits.
    blocked.catch(() => {});
    await waitForLock(pool, actorB);
    await aClient.query("COMMIT");
    await assert.rejects(
      blocked,
      { code: "BUDGET_EXHAUSTED" },
      "CAP-COMPARE-01 the shared account cap admitted a second reservation",
    );
  } finally {
    await aClient.query("ROLLBACK");
    aClient.release();
    await blocked?.catch(() => {});
  }
  assert.equal(await row(abandoned), undefined);
  assert.deepEqual(
    { binding: (await row(aRun)).budget_binding_id, spent: (await row(aRun)).budget_spent_cents },
    { binding: a.binding, spent: null },
  );
  // Different billed accounts still share A's organization cap.
  await assert.rejects(attempt(reqOther, 300), { code: "BUDGET_EXHAUSTED" });
  // Budget uses exact integer micros, so 2.999999 cannot reserve 3.00.
  await assert.rejects(
    attempt(reqLimited, 300),
    { code: "BUDGET_EXHAUSTED" },
    "CAP-COMPARE-01 a project cap of 2.999999 admitted 3.00",
  );
  // A distinct account in B can make progress while A's commitment remains uncertain.
  const independentId = await attempt(reqIndependent, 300);
  assert.equal((await row(independentId)).budget_binding_id, independent.binding);

  const legacyId = randomUUID();
  await inTransaction(pool, async (connection) => {
    await insertRun(connection, reqOld, legacyId, null);
    await connection.query(
      `UPDATE workflow_runs SET state='uncertain',reason='RECOVERY_REQUIRED',
           finished_at=clock_timestamp(),lease_generation=2 WHERE id=$1`,
      [legacyId],
    );
  });
  await assert.rejects(attempt(reqOld, 1), { code: "COST_UNKNOWN" });
  await assert.rejects(
    inTransaction(pool, (connection) => settlePlanBudget(connection, aRun, 100)),
    { code: "23514" },
  );
  // A scoped commitment survives its terminal transition with no known charged amount.
  await pool.query(
    `UPDATE workflow_runs SET state='uncertain',reason='RECOVERY_REQUIRED',
       finished_at=clock_timestamp() WHERE id=$1`,
    [aRun],
  );
  await pool.query("UPDATE workflow_budget_bindings SET revoked_at=clock_timestamp() WHERE id=$1", [
    a.binding,
  ]);
  const pinned = await row(aRun);
  await assert.rejects(
    inTransaction(pool, async (connection) => {
      await connection.query("SELECT id FROM projects WHERE id=$1 FOR UPDATE", [a.id]);
      await requireSharedBudget(connection, a.id, pinned);
    }),
    { code: "COST_UNKNOWN" },
  );
  await assert.rejects(attempt(reqB, 300), { code: "BUDGET_EXHAUSTED" });
  await assert.rejects(pool.query("DELETE FROM workflow_runs WHERE id=$1", [aRun]), {
    code: "23514",
  });
  await assert.rejects(
    pool.query("UPDATE workflow_budget_bindings SET revoked_at=NULL WHERE id=$1", [a.binding]),
    { code: "23514" },
  );
  await assert.rejects(
    pool.query("UPDATE workflow_budget_bindings SET account_cap_id=$2 WHERE id=$1", [
      a.binding,
      otherAccount,
    ]),
    { code: "23514" },
  );
  await inTransaction(pool, async (connection) => {
    await settlePlanBudget(connection, aRun, 100);
    await settlePlanBudget(connection, aRun, 100);
  });
  await assert.rejects(
    inTransaction(pool, (connection) => settlePlanBudget(connection, aRun, 0)),
    { code: "REQUEST_CONFLICT" },
  );
  const afterSettlement = await attempt(reqB, 300);
  assert.equal((await row(afterSettlement)).budget_binding_id, b.binding);
  assert.equal((await row(aRun)).budget_spent_cents, 100);
  return {
    level: "LOCAL",
    case: "COLLAB09",
    exercised: "Direct PostgreSQL scoped reservation helper with independent project transactions",
    observed: {
      blockedOnSharedAccountLock: true,
      loserRolledBack: true,
      organizationCapAcrossAccounts: true,
      projectMicrosBound: true,
      independentAccountReservedDuringUncertainty: true,
      historicalUnboundUnknownDenied: true,
      oldBindingFencedAndRetained: true,
      knownSettlementAfterRevocationCents: 100,
      conflictingResettlementDenied: true,
      providerCalls: 0,
    },
  };
}

const receipt = await runForgeLab("shared-budget", exercise);
process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
