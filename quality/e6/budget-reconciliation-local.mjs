// CRV-05 run-level budget reconciliation (design section 7, tests 1-5 and 7-17, and test 18 for
// the CRV-13/CRV-14 direct SQL barriers; the two-person release of test 6 is not implemented). `--seeded-fault` replaces workflow_run_budget_position
// in the disposable database with a committed amount that ignores acknowledgements and observed
// costs, then runs only the COLLAB24 control. It prints a JSON verdict and exits 0 only when the
// 151-cent admission is wrongly admitted (fault detected), 3 when the control misses the fault and
// 4 on any other failure.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { buildApp } from "../../apps/api/dist/app.js";
import { setExecutionDrain } from "../../apps/api/dist/execution-maintenance.js";
import { createFixtureE3 } from "../../apps/api/dist/fixture-e3.js";
import { createGitHubReader } from "../../apps/api/dist/workflow/git-reader.js";
import { reserveSharedBudget } from "../../apps/api/dist/workflow/plan-budget.js";
import { deterministicExecutor } from "../../apps/api/dist/workflow/worker.js";
import { runForgeLab } from "../e5/forge-lab.mjs";

const root = resolve(import.meta.dirname, "../..");
const args = process.argv.slice(2);
if (args.some((arg) => arg !== "--seeded-fault")) {
  console.error("Usage: node quality/e6/budget-reconciliation-local.mjs [--seeded-fault]");
  process.exit(2);
}
const seededFault = args.includes("--seeded-fault");
const hash = "b".repeat(64);
const hex = (label) => createHash("sha256").update(String(label)).digest("hex");
const micros = (cents) => cents * 10_000;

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

// COLLAB24: drop observed costs and acknowledgements from the single committed amount.
async function seedFault(pool) {
  const migration = await readFile(
    join(root, "packages/db/migrations/0041_workflow_budget_reconciliation.sql"),
    "utf8",
  );
  const start = migration.indexOf("CREATE FUNCTION workflow_run_budget_position");
  const body = migration.slice(start, migration.indexOf("$$;", start) + 3);
  const committed = `GREATEST(COALESCE(run.budget_spent_cents::bigint, run.budget_reserved_cents::bigint),
             fx.observed, rec.accepted, rec.attested),`;
  assert.equal(body.split(committed).length, 2, "The committed expression must occur once");
  await pool.query(
    body
      .replace("CREATE FUNCTION", "CREATE OR REPLACE FUNCTION")
      .replace(
        committed,
        "COALESCE(run.budget_spent_cents::bigint, run.budget_reserved_cents::bigint),",
      ),
  );
}

async function exercise(config, pool, clean) {
  if (seededFault) await seedFault(pool);
  const { projects, identities, organizationId } = await createFixtureE3(config);
  const [a, b, c, d, e] = ["a", "b", "c", "d", "e"].map((key) => identities[key]);
  const projectA = projects.a;

  // ---- Provisioning, memberships and grants before any approval basis exists. ----
  async function organization() {
    const id = randomUUID();
    await pool.query("INSERT INTO organizations(id,name) VALUES($1,'Synthetic organization')", [
      id,
    ]);
    return id;
  }
  async function cap(scope, scopeId, cents) {
    const id = randomUUID();
    await pool.query(
      "INSERT INTO workflow_budget_caps(id,scope,scope_id,limit_micros) VALUES($1,$2,$3,$4)",
      [id, scope, scopeId, micros(cents)],
    );
    return { id, cents };
  }
  async function bind(org, orgCap, account, existing) {
    const projectId = existing ?? randomUUID();
    if (!existing)
      await pool.query(
        "INSERT INTO projects(id,organization_id,name) VALUES($1,$2,'Synthetic project')",
        [projectId, org],
      );
    const projectCap = await cap("project", projectId, 1_000_000);
    const binding = randomUUID();
    await pool.query(
      `INSERT INTO workflow_budget_bindings(id,project_id,organization_cap_id,project_cap_id,account_cap_id)
       VALUES($1,$2,$3,$4,$5)`,
      [binding, projectId, orgCap.id, projectCap.id, account.id],
    );
    return { projectId, binding, org, orgCap };
  }
  async function member(user, org, projectId, grant) {
    await pool.query(
      `INSERT INTO organization_memberships(organization_id,user_id,can_reconcile_budget)
       VALUES($1,$2,$3) ON CONFLICT (organization_id,user_id)
       DO UPDATE SET can_reconcile_budget=EXCLUDED.can_reconcile_budget`,
      [org, user.id, grant],
    );
    if (!projectId) return;
    await pool.query(
      "INSERT INTO project_memberships(project_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING",
      [projectId, user.id],
    );
    for (const capability of ["project.read", "project.manage_workflow"])
      await pool.query("INSERT INTO project_capabilities VALUES($1,$2,$3) ON CONFLICT DO NOTHING", [
        projectId,
        user.id,
        capability,
      ]);
  }
  async function grant(user, org, value) {
    await pool.query(
      "UPDATE organization_memberships SET can_reconcile_budget=$3 WHERE organization_id=$1 AND user_id=$2",
      [org, user.id, value],
    );
  }

  const [o2, o3, o4, o5, o6, o7] = await Promise.all(Array.from({ length: 6 }, organization));
  await setExecutionDrain(pool, true);
  const accountX = await cap("account", randomUUID(), 1_000_000);
  const orgCapO = await cap("organization", organizationId, 1_000_000);
  const A = await bind(organizationId, orgCapO, accountX, projectA);
  // Project S in another organization shares A's account cap (test 2).
  const S = await bind(o2, await cap("organization", o2, 1_000_000), accountX);
  const orgCap3 = await cap("organization", o3, 300);
  const P3 = await bind(o3, orgCap3, await cap("account", randomUUID(), 1_000_000));
  const Q3 = await bind(o3, orgCap3, await cap("account", randomUUID(), 1_000_000));
  const R4 = await bind(
    o4,
    await cap("organization", o4, 1_000_000),
    await cap("account", randomUUID(), 1_000_000),
  );
  const orgCap5 = await cap("organization", o5, 300);
  const P5 = await bind(o5, orgCap5, await cap("account", randomUUID(), 1_000_000));
  const Q5 = await bind(o5, orgCap5, await cap("account", randomUUID(), 1_000_000));
  const orgCap6 = await cap("organization", o6, 300);
  const P6 = await bind(o6, orgCap6, await cap("account", randomUUID(), 1_000_000));
  const Q6 = await bind(o6, orgCap6, await cap("account", randomUUID(), 1_000_000));
  const P7 = await bind(
    o7,
    await cap("organization", o7, 1_000_000),
    await cap("account", randomUUID(), 1_000_000),
  );
  // An unbound project of O7 for the CRV-13 binding barrier, bound only in a rolled-back probe.
  const spare = randomUUID();
  await pool.query(
    "INSERT INTO projects(id,organization_id,name) VALUES($1,$2,'Synthetic project')",
    [spare, o7],
  );
  const spareCap = await cap("project", spare, 1_000_000);
  await setExecutionDrain(pool, false);

  // The owner a authors budgeted plans; reviewer b admits every real run.
  await pool.query(
    "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability='project.admit_recipe'",
    [projectA, a.id],
  );
  await grant(a, organizationId, true);
  await grant(e, organizationId, true);
  // c holds the budget owner grant of every organization sharing account X, without manage_workflow.
  await grant(c, organizationId, true);
  await member(c, o2, null, true);
  await member(e, organizationId, projectA, true);
  await member(d, organizationId, projectA, false); // d manages without the grant.
  await member(e, o2, null, true);
  await member(a, o3, P3.projectId, false); // D1: the operator grants a later.
  await member(a, o5, P5.projectId, true);
  await member(a, o6, P6.projectId, true);
  await member(a, o7, P7.projectId, true);
  await member(e, o7, P7.projectId, true);

  // ---- HTTP harness, as in shared-budget-http-local.mjs. ----
  const dispatched = [];
  const heldStarted = Promise.withResolvers();
  const releaseHeld = Promise.withResolvers();
  const heldExited = Promise.withResolvers();
  const executor = {
    ...deterministicExecutor,
    async run(input, signal) {
      const key = input.task.key;
      dispatched.push(key);
      if (key === "held") {
        heldStarted.resolve(input.runId);
        try {
          await releaseHeld.promise;
          signal.throwIfAborted();
          assert.fail("The cancelled run must exit without a settled cost");
        } finally {
          heldExited.resolve(signal.aborted);
        }
      }
      signal.throwIfAborted();
      assert.equal(key, "overrun", "A denied task reached the worker");
      return { text: "Synthetic metering observation", costCents: 150 };
    },
  };
  const app = buildApp(config, undefined, {
    ...config,
    executor,
    gitReader: createGitHubReader(undefined, async () => {
      assert.fail("The budget reconciliation fixture must remain local");
    }),
  });
  clean.defer(() => app.close());
  clean.defer(() => releaseHeld.resolve());
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  function call(cookie, method, path, body) {
    return fetch(origin + path, {
      method,
      headers: {
        origin: config.webOrigin,
        "x-crewmunk-csrf": "1",
        ...(cookie ? { cookie } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
  }
  async function read(response, status, code) {
    const body = await response.json();
    assert.equal(response.status, status, body.error?.code);
    if (code) assert.equal(body.error?.code, code);
    return body;
  }
  const json = async (cookie, method, path, status, body, code) =>
    read(await call(cookie, method, path, body), status, code);
  async function login({ id, email, password }) {
    const response = await call(undefined, "POST", "/api/e1/login", { email, password });
    assert.equal((await read(response, 200)).user.id, id);
    const cookie = response.headers
      .getSetCookie()
      .map((item) => item.split(";", 1)[0])
      .join("; ");
    assert(cookie);
    const {
      rows: [session],
    } = await pool.query(
      "SELECT id FROM session WHERE user_id=$1 ORDER BY created_at DESC,id DESC LIMIT 1",
      [id],
    );
    return { cookie, session: session.id, user: id };
  }
  const as = { a: await login(a), b: await login(b), c: await login(c), d: await login(d) };
  as.e = await login(e);

  // ---- Shared helpers. ----
  let created = 0;
  const path = (owner, runId) =>
    `/api/e3/projects/${owner.projectId}/requests/${owner.id}/runs/${runId}/budget-reconciliations`;
  const view = async (who, owner, runId) => json(who.cookie, "GET", path(owner, runId), 200);
  function command(kind, amountCents, positionHash) {
    return {
      kind,
      requestKey: randomUUID(),
      expectedPositionHash: positionHash,
      amountCents,
      evidenceSha256: hex(`evidence:${kind}:${amountCents}`),
      evidenceRef: `synthetic-statement:${amountCents}`,
      ...(kind === "liability_accepted"
        ? { rationale: "The budget owner accepts this bounded liability" }
        : {}),
    };
  }
  async function reconcile(who, owner, runId, kind, amount, status = 201, code = undefined) {
    const current = (await view(who, owner, runId)).position.positionHash;
    const body = command(kind, amount, current);
    const result = await json(who.cookie, "POST", path(owner, runId), status, body, code);
    if (status === 201) created++;
    return { body, result };
  }
  async function snapshot(owner, runId) {
    const {
      rows: [state],
    } = await pool.query(
      `SELECT (SELECT count(*)::int FROM workflow_run_budget_reconciliations WHERE run_id=$1) AS records,
         (SELECT count(*)::int FROM outbox_events WHERE type='workflow.run_budget_reconciled') AS events,
         (SELECT version FROM workflow_requests WHERE id=$2) AS version,
         (SELECT row_to_json(pos) FROM workflow_run_budget_position($1) pos) AS position`,
      [runId, owner.id],
    );
    return state;
  }
  async function refused(who, owner, runId, kinds, status, code) {
    const before = await snapshot(owner, runId);
    for (const kind of kinds) await reconcile(who, owner, runId, kind, 1_000, status, code);
    assert.deepEqual(await snapshot(owner, runId), before);
  }
  async function position(runId) {
    const { rows } = await pool.query("SELECT * FROM workflow_run_budget_position($1)", [runId]);
    return rows[0];
  }
  async function generationOf(user, projectId) {
    const { rows } = await pool.query(
      "SELECT generation::text FROM workflow_authority_versions WHERE project_id=$1 AND user_id=$2",
      [projectId, user.id],
    );
    return rows[0]?.generation;
  }
  async function directInsert(owner, runId, who, kind, amount, overrides = {}) {
    return (overrides.db ?? pool).query(
      `INSERT INTO workflow_run_budget_reconciliations(id,project_id,request_id,run_id,
         budget_binding_id,kind,amount_cents,evidence_sha256,evidence_ref,rationale,position_hash,
         reconciler_id,reconciler_session_id,reconciler_generation,request_key,fingerprint)
       VALUES(gen_random_uuid(),$1,$2,$3,$4,$5,$6,$7,'direct-sql',$8,$9,$10,$11,$12,
         gen_random_uuid(),$13)`,
      [
        owner.projectId,
        owner.id,
        runId,
        owner.binding,
        kind,
        amount,
        hex("direct"),
        "Direct SQL attempt",
        hex(randomUUID()),
        overrides.reconciler ?? who.user,
        overrides.session ?? who.session,
        overrides.generation ?? (await generationOf({ id: who.user }, owner.projectId)),
        hex(randomUUID()),
      ],
    );
  }
  const independent = /independent current manager/;
  const denied = (promise, message) =>
    assert.rejects(promise, { code: "23514", ...(message ? { message } : {}) });

  // A synthetic request whose plan author is `author`; the route never reads its snapshot.
  async function request(target, author = a) {
    return inTransaction(pool, async (client) => {
      const id = randomUUID();
      const preview = randomUUID();
      await client.query(
        `INSERT INTO workflow_submission_previews(id,project_id,owner_id,request_key,fingerprint,
           source,source_kind,file_id,sha256,byte_length,prepared_session_id,generation,expires_at)
         VALUES($1,$2,$3,gen_random_uuid(),$4,'{}','direct',gen_random_uuid(),$4,1,'synthetic',1,now())`,
        [preview, target.projectId, author.id, hash],
      );
      await client.query(
        `INSERT INTO workflow_requests(id,project_id,author_id,source_preview_id,request_key,fingerprint)
         VALUES($1,$2,$3,$4,gen_random_uuid(),$5)`,
        [id, target.projectId, author.id, preview, hash],
      );
      await client.query(
        `INSERT INTO workflow_request_revisions(request_id,revision,author_id,title,content,file_id,file_hash,file_bytes)
         VALUES($1,1,$2,'Synthetic budget','{}',gen_random_uuid(),$3,1)`,
        [id, author.id, hash],
      );
      await client.query(
        `INSERT INTO workflow_plans(request_id,revision,request_revision,author_id,payload,sha256)
         VALUES($1,1,1,$2,'{}',$3)`,
        [id, author.id, hash],
      );
      await client.query("UPDATE workflow_requests SET plan_revision=1 WHERE id=$1", [id]);
      return { ...target, id };
    });
  }
  // A terminal attributed run built through the guarded transitions of 0037-0040.
  async function seedRun(
    owner,
    {
      actor = b,
      reserved = 100,
      spent = null,
      state = "failed",
      review = false,
      dispatch = "none",
      intents = [],
    } = {},
  ) {
    const id = randomUUID();
    await inTransaction(pool, async (client) => {
      await client.query("SELECT id FROM projects WHERE id=$1 FOR UPDATE", [owner.projectId]);
      await client.query(
        `INSERT INTO workflow_runs(id,request_id,plan_revision,task_key,actor_id,admitted_session_id,
            request_key,fingerprint,basis_hash,budget_reserved_cents,budget_binding_id)
         VALUES($1,$2,1,$1::uuid::text,$3,'synthetic',gen_random_uuid(),$4,$4,$5,$6)`,
        [id, owner.id, actor.id, hash, reserved, owner.binding],
      );
      if (dispatch !== "none" || intents.length) {
        await client.query(
          `UPDATE workflow_runs SET state='running',started_at=clock_timestamp(),lease_generation=1,
             lease_owner=gen_random_uuid(),lease_until=clock_timestamp()+interval '1 minute' WHERE id=$1`,
          [id],
        );
        await client.query("UPDATE workflow_runs SET local_dispatch_generation=1 WHERE id=$1", [
          id,
        ]);
        for (const [index, intent] of intents.entries()) {
          const intentId = randomUUID();
          await client.query(
            `INSERT INTO workflow_effect_intents(id,run_id,effect_key,kind,target_hash,scope_hash,
               input_hash,max_cents,lease_generation)
             VALUES($1,$2,$3,'append_fixture_marker',$4,$5,$5,$6,1)`,
            [intentId, id, `effect-${index}`, hex(intentId), hash, intent.max],
          );
          await client.query("UPDATE workflow_effect_intents SET state='sending' WHERE id=$1", [
            intentId,
          ]);
          await client.query(
            "UPDATE workflow_effect_intents SET state=$2,observation_hash=$3,observed_cost_cents=$4 WHERE id=$1",
            [intentId, intent.state, hex(`observation:${intentId}`), intent.observed ?? null],
          );
          intent.id = intentId;
        }
        if (dispatch !== "uncontained")
          await client.query(
            "UPDATE workflow_runs SET local_stopped_at=clock_timestamp() WHERE id=$1",
            [id],
          );
      }
      await client.query(
        `UPDATE workflow_runs SET state=$2,reason=$3,finished_at=clock_timestamp(),lease_owner=NULL,
           lease_until=NULL,lease_generation=lease_generation+1,budget_spent_cents=$4,
           budget_review_required=$5 WHERE id=$1`,
        [
          id,
          state,
          state === "uncertain" ? "RECOVERY_REQUIRED" : "EXECUTION_FAILED",
          spent,
          review,
        ],
      );
    });
    return id;
  }
  // The budget half of admission: insert a run and reserve it against the shared caps. The
  // admitted run is closed as a terminal bounded hold in the same transaction.
  async function insertCandidate(client, target, cents) {
    const id = randomUUID();
    await client.query("SELECT id FROM projects WHERE id=$1 FOR UPDATE", [target.projectId]);
    await client.query(
      `INSERT INTO workflow_runs(id,request_id,plan_revision,task_key,actor_id,admitted_session_id,
          request_key,fingerprint,basis_hash,budget_reserved_cents)
       VALUES($1,$2,1,$1::uuid::text,$3,'synthetic',gen_random_uuid(),$4,$4,$5)`,
      [id, target.id, b.id, hash, cents],
    );
    return id;
  }
  async function closeCandidate(client, id) {
    await client.query(
      `UPDATE workflow_runs SET state='cancelled',reason='CANCELLED_BY_USER',
         finished_at=clock_timestamp(),lease_generation=1 WHERE id=$1`,
      [id],
    );
  }
  const admit = (target, cents) =>
    inTransaction(pool, async (client) => {
      const id = await insertCandidate(client, target, cents);
      await reserveSharedBudget(client, target.projectId, id);
      await closeCandidate(client, id);
      return id;
    });
  async function capTotals(orgCap) {
    const { rows } = await pool.query(
      `SELECT sum(pos.committed_cents)::int AS committed FROM workflow_budget_bindings binding
       JOIN workflow_runs run ON run.budget_binding_id=binding.id
       CROSS JOIN LATERAL workflow_run_budget_position(run.id) pos
       WHERE binding.organization_cap_id=$1`,
      [orgCap.id],
    );
    return rows[0].committed ?? 0;
  }
  // Deterministic barriers: wait until PostgreSQL reports the expected lock wait.
  async function until(check, label) {
    const end = performance.now() + 8000;
    do {
      if (await check()) return;
      await wait(20);
    } while (performance.now() < end);
    assert.fail(label);
  }
  const blockedBy = (pid) =>
    until(
      async () =>
        (
          await pool.query(
            "SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))",
            [pid],
          )
        ).rows[0].n > 0,
      `No backend waited on ${pid}`,
    );
  const waiting = (pid) =>
    until(
      async () =>
        (await pool.query("SELECT cardinality(pg_blocking_pids($1))>0 AS b", [pid])).rows[0].b,
      `Backend ${pid} did not wait`,
    );
  async function holder(sql, values) {
    const client = await pool.connect();
    await client.query("BEGIN");
    const {
      rows: [{ pid }],
    } = await client.query("SELECT pg_backend_pid() AS pid");
    const pending = client.query(sql, values);
    let open = true;
    async function finish(command = "COMMIT") {
      if (!open) return;
      open = false;
      await pending.catch(() => {});
      try {
        await client.query(command);
      } finally {
        client.release();
      }
    }
    // A failed assertion must not leave a barrier open, or pool.end() never returns.
    clean.defer(() => finish("ROLLBACK"));
    return { client, pid, pending, finish };
  }
  const lockSession = (who) =>
    holder("SELECT 1 FROM session WHERE id=$1 FOR UPDATE", [who.session]);

  // ---- COLLAB24 control (test 17): exact acknowledgement counting at the organization cap. ----
  async function control17() {
    const P = await request(P5);
    const Q = await request(Q5);
    const run = await seedRun(P, { state: "uncertain", review: true });
    await reconcile(as.a, P, run, "liability_accepted", 150);
    await assert.rejects(
      admit(Q, 151),
      { code: "BUDGET_EXHAUSTED" },
      "COLLAB24 control: Q at 151 cents must be refused with 150 accepted on a 300 cent cap",
    );
    await admit(Q, 150);
    assert.equal(await capTotals(orgCap5), 300);
    return { organizationCapCents: 300, acceptedCents: 150, refusedAt: 151, admittedAt: 150 };
  }
  if (seededFault) {
    // Detected only when the 151-cent admission was admitted, not refused for another reason.
    let observed;
    try {
      await assert.rejects(control17(), (error) => {
        observed = error.message;
        return (
          error instanceof assert.AssertionError &&
          /^Missing expected rejection: COLLAB24 control: Q at 151 cents must be refused/.test(
            error.message,
          )
        );
      });
    } catch (error) {
      return { verdict: observed === undefined ? "missed" : "unexpected", observed, error };
    }
    return { verdict: "detected", observed };
  }

  // ---- Test 1: independence (synthetic runs in A, which shares account X with S in O2). ----
  const kinds = ["observed_cost", "liability_accepted"];
  const autonomous = await request(A, a);
  const ownRun = await seedRun(autonomous, { actor: a });
  const ownView = await view(as.e, autonomous, ownRun);
  assert.deepEqual(
    { can: ownView.canReconcile, owner: ownView.resolutionOwnerId, waitingOn: ownView.waitingOn },
    { can: true, owner: e.id, waitingOn: "eligible_reconciler" },
  );
  await refused(as.a, autonomous, ownRun, kinds, 403, "FORBIDDEN"); // actor and plan author
  await refused(as.d, autonomous, ownRun, kinds, 403, "FORBIDDEN"); // no organization grant
  await denied(directInsert(autonomous, ownRun, as.a, "liability_accepted", 1_000), independent);
  await denied(
    directInsert(autonomous, ownRun, as.e, "liability_accepted", 1_000, { session: as.a.session }),
    independent,
  );
  // manage_workflow in isolation: c holds the grant in O and O2, a session and project.read.
  assert.equal(
    (
      await pool.query(
        `SELECT count(*)::int AS n FROM organization_memberships
         WHERE user_id=$1 AND organization_id=ANY($2::uuid[]) AND can_reconcile_budget`,
        [c.id, [organizationId, o2]],
      )
    ).rows[0].n,
    2,
  );
  await refused(as.c, autonomous, ownRun, kinds, 403, "FORBIDDEN");
  await denied(directInsert(autonomous, ownRun, as.c, "liability_accepted", 1_000), independent);
  // Actor exclusion in isolation: in P7, a holds every other condition and reconciles a sibling.
  const actorOwned = await request(P7, a);
  const actorRun = await seedRun(actorOwned, { actor: a });
  await refused(as.a, actorOwned, actorRun, kinds, 403, "FORBIDDEN");
  await denied(directInsert(actorOwned, actorRun, as.a, "liability_accepted", 1_000), independent);
  await reconcile(as.a, actorOwned, await seedRun(actorOwned), "liability_accepted", 100);
  const stale = await login(e);
  await pool.query(
    "UPDATE session SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",
    [stale.session],
  );
  await denied(
    directInsert(autonomous, ownRun, as.e, "liability_accepted", 1_000, { session: stale.session }),
    independent,
  );
  await reconcile(as.e, autonomous, ownRun, "liability_accepted", 100);

  // ---- Test 2: every organization sharing the run's account cap must grant. ----
  const shared = await request(A, a);
  const sharedRun = await seedRun(shared);
  await refused(as.a, shared, sharedRun, kinds, 403, "FORBIDDEN"); // grant in O only
  await member(a, o2, null, true);
  await reconcile(as.a, shared, sharedRun, "liability_accepted", 100);
  assert.notEqual(S.binding, A.binding);

  // ---- Tests 3, 14 and 15: real admitted runs through the worker. ----
  const projectPath = `/api/e3/projects/${projectA}`;
  async function realRequest(title, plan) {
    const { preview } = await json(as.a.cookie, "POST", `${projectPath}/submission-previews`, 201, {
      requestKey: randomUUID(),
      source: {
        kind: "direct",
        target: { kind: "unqualified" },
        title,
        objective: "Reconcile a run-level budget liability",
        result: "An accountable reconciliation record",
        criteria: ["Never release a reservation"],
        impacts: "",
      },
    });
    await json(
      as.a.cookie,
      "POST",
      `${projectPath}/submission-previews/${preview.id}/confirm`,
      200,
      {
        sha256: preview.sha256,
      },
    );
    let { request: current } = await json(as.a.cookie, "POST", `${projectPath}/requests`, 201, {
      requestKey: randomUUID(),
      previewId: preview.id,
      sha256: preview.sha256,
    });
    const detail = `${projectPath}/requests/${current.id}`;
    const change = async (who, method, route, status, fields) => {
      ({ request: current } = await json(who.cookie, method, `${detail}/${route}`, status, {
        requestKey: randomUUID(),
        expectedVersion: current.version,
        ...fields,
      }));
    };
    await change(as.a, "PUT", "triage", 200, { channel: "application", risk: "low", priority: 2 });
    // D16: d, a manager who does not write the plan, sets its rule.
    await change(as.d, "PUT", "decision-rule", 200, {
      rule: {
        mode: "named",
        reviewerIds: [b.id],
        businessReviewerIds: [],
        technicalReviewerIds: [],
        independent: true,
      },
    });
    await change(as.a, "PUT", "plan", 200, { plan });
    await change(as.b, "POST", "decisions", 201, {
      basisHash: current.approvalBasisHash,
      choice: "approve",
      comment: "Approve the local simulated budget",
    });
    const requestView = async () => (await json(as.b.cookie, "GET", detail, 200)).request;
    return {
      id: current.id,
      projectId: projectA,
      binding: A.binding,
      detail,
      requestView,
      async admit(key) {
        const v = await requestView();
        return (
          await json(as.b.cookie, "POST", `${detail}/tasks/${key}/runs`, 202, {
            expectedVersion: v.version,
            basisHash: v.approvalBasisHash,
            planRevision: v.plan.revision,
            requestKey: randomUUID(),
          })
        ).run;
      },
      async cancel(status, code) {
        const v = await requestView();
        return json(
          as.a.cookie,
          "POST",
          `${detail}/cancel`,
          status,
          { requestKey: randomUUID(), expectedVersion: v.version },
          code,
        );
      },
      async waitForState(runId, state) {
        await until(async () => {
          const { run } = await json(as.b.cookie, "GET", `${detail}/runs/${runId}`, 200);
          return run.state === state;
        }, `Run did not reach ${state}`);
      },
    };
  }
  const task = (key, maxCostEur) => ({
    key,
    maxCostEur,
    title: key,
    deliverable: "A local accounting observation",
    criteria: ["Use the current budget scope"],
    dependencies: [],
  });
  const R1 = await realRequest("Reconcile a held run", {
    format: "e3-plan-v1",
    budgetEur: 3,
    tasks: [task("held", 1), task("spare", 1.75)],
  });
  const R2 = await realRequest("Reconcile a measured overrun", {
    format: "e3-plan-v1",
    budgetEur: 5,
    tasks: [task("overrun", 1)],
  });
  const records = async (runId) =>
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM workflow_run_budget_reconciliations WHERE run_id=$1",
        [runId],
      )
    ).rows[0].n;
  const runRow = async (runId) =>
    (
      await pool.query(
        `SELECT state,local_stopped_at,budget_spent_cents AS spent,budget_review_required AS review,
           (SELECT count(*)::int FROM workflow_reservations WHERE run_id=$1) AS slots
         FROM workflow_runs WHERE id=$1`,
        [runId],
      )
    ).rows[0];

  const held = await R1.admit("held");
  assert.equal(
    await Promise.race([heldStarted.promise, wait(15000, null, { ref: false })]),
    held.id,
  );
  try {
    const { run } = await json(as.b.cookie, "POST", `${R1.detail}/runs/${held.id}/cancel`, 200, {
      requestKey: randomUUID(),
    });
    assert.equal(run.state, "cancelled");
    // Test 3: no reconciliation of either kind before the worker's stop witness.
    const before = await runRow(held.id);
    assert.equal(before.local_stopped_at, null);
    assert.equal(before.slots, 1);
    const pending = await view(as.a, R1, held.id);
    assert.equal(pending.position.contained, false);
    assert.equal(pending.canReconcile, false);
    await refused(as.a, R1, held.id, ["observed_cost", "liability_accepted"], 409, "CAPACITY_BUSY");
    assert.deepEqual(await runRow(held.id), before);
    const handover = await json(as.a.cookie, "GET", `${R1.detail}/tasks/held/handover`, 200);
    assert.equal(handover.status, "awaiting_stop");
    // Test 15: an uncontained run keeps the request unresolved.
    await R1.cancel(409, "CAPACITY_BUSY");
  } finally {
    releaseHeld.resolve();
  }
  assert.equal(await Promise.race([heldExited.promise, wait(15000, null, { ref: false })]), true);
  await until(async () => (await runRow(held.id)).local_stopped_at !== null, "No stop witness");
  assert.deepEqual(
    { ...(await runRow(held.id)), local_stopped_at: undefined },
    { state: "cancelled", local_stopped_at: undefined, spent: null, review: false, slots: 0 },
  );
  assert.equal(await records(held.id), 0, "The worker must not write a reconciliation");
  // Test 15: a contained intent-less run with no spend is still an unsettled liability.
  await R1.cancel(409, "CAPACITY_BUSY");
  const owed = await view(as.a, R1, held.id);
  assert.deepEqual(
    {
      needs: owed.position.needsReconciliation,
      can: owed.canReconcile,
      owner: owed.resolutionOwnerId,
      waitingOn: owed.waitingOn,
    },
    { needs: true, can: true, owner: a.id, waitingOn: "eligible_reconciler" },
  );
  assert.equal((await view(as.b, R1, held.id)).canReconcile, false);
  const budgetBefore = (await R1.requestView()).budget;
  assert.deepEqual(budgetBefore, { limitEur: 3, spentEur: 0, reservedEur: 1, availableEur: 2 });
  const spareBefore = (await R1.requestView()).taskEligibility.find((x) => x.taskKey === "spare");
  assert(!spareBefore.blockedReasons.includes("BUDGET_EXHAUSTED"));
  const versionBefore = (await R1.requestView()).version;
  const accepted = await reconcile(as.a, R1, held.id, "liability_accepted", 150);
  assert.equal(accepted.result.requestVersion, versionBefore + 1);
  assert.deepEqual(
    {
      committed: accepted.result.position.committedCents,
      ack: accepted.result.position.ackCents,
      needs: accepted.result.position.needsReconciliation,
    },
    { committed: 150, ack: 150, needs: false },
  );
  const budgetAfter = (await R1.requestView()).budget;
  assert.deepEqual(budgetAfter, { limitEur: 3, spentEur: 0, reservedEur: 1.5, availableEur: 1.5 });
  const spareAfter = (await R1.requestView()).taskEligibility.find((x) => x.taskKey === "spare");
  assert(spareAfter.blockedReasons.includes("BUDGET_EXHAUSTED"));

  const overrun = await R2.admit("overrun");
  await R2.waitForState(overrun.id, "uncertain");
  assert.deepEqual(
    { ...(await runRow(overrun.id)), local_stopped_at: undefined },
    { state: "uncertain", local_stopped_at: undefined, spent: 150, review: true, slots: 0 },
  );
  assert.equal(await records(overrun.id), 0, "A worker terminal must not write a reconciliation");
  const observed = await reconcile(as.a, R2, overrun.id, "observed_cost", 150);
  assert.equal(observed.result.position.openBreach, false);
  // An uncertain run of the current revision without a later success stays unresolved.
  await R2.cancel(409, "CAPACITY_BUSY");
  await R1.cancel(200);
  assert.deepEqual(dispatched, ["held", "overrun"]);

  // ---- Tests 4, 5, 7, 11, 12, 13 and 16 in P7. ----
  const P7r = await request(P7);
  // Test 4: a pending effect blocks coverage and provisioning; its observation changes the hash.
  const intents = [{ state: "unknown", max: 60 }];
  const pendingRun = await seedRun(P7r, { dispatch: "stopped", intents });
  const stalePosition = (await view(as.a, P7r, pendingRun)).position;
  assert.equal(stalePosition.pendingEffects, true);
  await refused(as.a, P7r, pendingRun, ["liability_accepted"], 409, "CAPACITY_BUSY");
  const provisionCap = () =>
    inTransaction(pool, async (client) => {
      await client.query(
        "INSERT INTO workflow_budget_caps(id,scope,scope_id,limit_micros) VALUES(gen_random_uuid(),'account',gen_random_uuid(),1)",
      );
      throw new Error("rollback provisioning probe");
    });
  await setExecutionDrain(pool, true);
  try {
    await assert.rejects(provisionCap(), { code: "23514" });
    // Resolution through the per-intent observation path (as the observe route stores it).
    await pool.query(
      "UPDATE workflow_effect_intents SET state='observed',observed_cost_cents=40 WHERE id=$1",
      [intents[0].id],
    );
    await assert.rejects(provisionCap(), { message: "rollback provisioning probe" });
  } finally {
    await setExecutionDrain(pool, false);
  }
  await json(
    as.a.cookie,
    "POST",
    path(P7r, pendingRun),
    409,
    command("liability_accepted", 100, stalePosition.positionHash),
    "REVISION_CONFLICT",
  );
  assert.notEqual(
    (await view(as.a, P7r, pendingRun)).position.positionHash,
    stalePosition.positionHash,
  );
  await reconcile(as.a, P7r, pendingRun, "liability_accepted", 100);

  // Test 5: floors, from the application and from a direct insert.
  async function floor(runId, kind, amount) {
    await reconcile(as.a, P7r, runId, kind, amount, 409, "REQUEST_CONFLICT");
    await denied(directInsert(P7r, runId, as.a, kind, amount));
  }
  const reservedRun = await seedRun(P7r);
  await floor(reservedRun, "liability_accepted", 99);
  const spentRun = await seedRun(P7r, { state: "uncertain", review: true, spent: 150 });
  await floor(spentRun, "liability_accepted", 149);
  await floor(spentRun, "observed_cost", 149);
  const effectRun = await seedRun(P7r, {
    dispatch: "stopped",
    intents: [{ state: "observed", max: 100, observed: 130 }],
  });
  await floor(effectRun, "liability_accepted", 120);
  await floor(effectRun, "observed_cost", 200);
  await reconcile(as.a, P7r, reservedRun, "liability_accepted", 100);
  await floor(reservedRun, "liability_accepted", 99); // below the earlier acknowledgement
  await floor(reservedRun, "liability_accepted", 200); // covered: nothing to reconcile

  // Test 7: an acceptance cannot be erased by a later, smaller statement.
  const acceptedRun = await seedRun(P7r);
  await reconcile(as.a, P7r, acceptedRun, "liability_accepted", 150);
  await reconcile(as.a, P7r, acceptedRun, "observed_cost", 30, 409, "REQUEST_CONFLICT");
  assert.equal(Number((await position(acceptedRun)).committed_cents), 150);

  // Test 11: two reconcilers on one position serialize on the project lock that access.transaction
  // takes first (the run lock cannot be reached without it over HTTP); the database backs it up.
  const contested = await seedRun(P7r);
  const contestedHash = (await view(as.a, P7r, contested)).position.positionHash;
  const barrier = await lockSession(as.a);
  const first = call(
    as.a.cookie,
    "POST",
    path(P7r, contested),
    command("liability_accepted", 100, contestedHash),
  );
  await blockedBy(barrier.pid);
  const second = call(
    as.e.cookie,
    "POST",
    path(P7r, contested),
    command("liability_accepted", 100, contestedHash),
  );
  await until(
    async () =>
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type='Lock' AND datname=current_database()",
        )
      ).rows[0].n >= 2,
    "The second reconciler did not queue behind the first",
  );
  await barrier.finish();
  await read(await first, 201);
  created++;
  await read(await second, 409, "REVISION_CONFLICT");
  const {
    rows: [winner],
  } = await pool.query("SELECT * FROM workflow_run_budget_reconciliations WHERE run_id=$1", [
    contested,
  ]);
  await inTransaction(pool, async (client) => {
    await client.query(
      "ALTER TABLE workflow_run_budget_reconciliations DISABLE TRIGGER workflow_run_budget_reconciliation_authority",
    );
    await assert.rejects(
      client.query(
        `INSERT INTO workflow_run_budget_reconciliations
           SELECT gen_random_uuid(),project_id,request_id,run_id,budget_binding_id,kind,amount_cents,
             evidence_sha256,evidence_ref,rationale,position_hash,reconciler_id,reconciler_session_id,
             reconciler_generation,gen_random_uuid(),fingerprint,created_at
           FROM workflow_run_budget_reconciliations WHERE id=$1`,
        [winner.id],
      ),
      { code: "23505" },
    );
    throw new Error("rollback backstop probe");
  }).catch((error) => assert.equal(error.message, "rollback backstop probe"));

  // Test 12: idempotency.
  const idempotent = await seedRun(P7r);
  const once = await reconcile(as.a, P7r, idempotent, "liability_accepted", 100);
  const replayState = await snapshot(P7r, idempotent);
  const replay = await json(as.a.cookie, "POST", path(P7r, idempotent), 200, once.body);
  assert.equal(replay.reconciliation.id, once.result.reconciliation.id);
  assert.deepEqual(await snapshot(P7r, idempotent), replayState);
  assert.equal(
    (
      await pool.query("SELECT count(*)::int AS n FROM outbox_events WHERE event_key=$1", [
        `workflow.run_budget_reconciled:${once.result.reconciliation.id}`,
      ])
    ).rows[0].n,
    1,
  );
  await json(
    as.a.cookie,
    "POST",
    path(P7r, idempotent),
    409,
    { ...once.body, amountCents: 101 },
    "REQUEST_CONFLICT",
  );

  // Test 13: the records and the review flag are append-only history.
  await denied(pool.query("UPDATE workflow_run_budget_reconciliations SET amount_cents=0"));
  await denied(pool.query("DELETE FROM workflow_run_budget_reconciliations"));
  await denied(pool.query("TRUNCATE workflow_run_budget_reconciliations"));
  await denied(
    pool.query("UPDATE workflow_runs SET budget_review_required=false WHERE id=$1", [spentRun]),
  );

  // Test 16: a fault after the insert and before the outbox rolls everything back.
  const faulted = await seedRun(P7r, { state: "uncertain", review: true });
  const faultState = await snapshot(P7r, faulted);
  await pool.query(`CREATE FUNCTION crewmunk_fault_reconciled_outbox() RETURNS trigger
    LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Seeded outbox fault'; END; $$`);
  await pool.query(`CREATE TRIGGER crewmunk_fault_reconciled_outbox BEFORE INSERT ON outbox_events
    FOR EACH ROW WHEN (NEW.type='workflow.run_budget_reconciled')
    EXECUTE FUNCTION crewmunk_fault_reconciled_outbox()`);
  try {
    const faultedHash = (await view(as.a, P7r, faulted)).position.positionHash;
    const response = await call(
      as.a.cookie,
      "POST",
      path(P7r, faulted),
      command("liability_accepted", 100, faultedHash),
    );
    await response.body?.cancel();
    assert.equal(response.status, 500);
  } finally {
    await pool.query("DROP TRIGGER crewmunk_fault_reconciled_outbox ON outbox_events");
    await pool.query("DROP FUNCTION crewmunk_fault_reconciled_outbox()");
  }
  assert.deepEqual(await snapshot(P7r, faulted), faultState);
  assert.equal(faultState.position.open_breach, true);
  await reconcile(as.a, P7r, faulted, "liability_accepted", 100);

  // ---- Test 8: scope. Only uncovered breaches freeze, at every cap of the run's binding. ----
  const P3r = await request(P3);
  const Q3r = await request(Q3);
  const R4r = await request(R4);
  const review3 = await seedRun(P3r, { state: "uncertain", review: true });
  const unowned = await view(as.a, P3r, review3);
  assert.deepEqual(
    { owner: unowned.resolutionOwnerId, waitingOn: unowned.waitingOn },
    { owner: null, waitingOn: "operator_grant" },
  );
  await refused(as.a, P3r, review3, ["liability_accepted"], 403, "FORBIDDEN");
  await assert.rejects(admit(Q3r, 1), { code: "BUDGET_EXHAUSTED" });
  await admit(R4r, 100);
  await grant(a, o3, true);
  assert.equal((await view(as.a, P3r, review3)).waitingOn, "eligible_reconciler");
  const overrun3 = await seedRun(P3r, { reserved: 50, spent: 60 });
  await reconcile(as.a, P3r, review3, "liability_accepted", 100);
  await assert.rejects(admit(Q3r, 1), { code: "BUDGET_EXHAUSTED" }); // known overrun, no narrowing
  await reconcile(as.a, P3r, overrun3, "observed_cost", 60);
  assert.equal(await capTotals(orgCap3), 160);
  await assert.rejects(admit(Q3r, 141), { code: "BUDGET_EXHAUSTED" });
  await admit(Q3r, 140);
  assert.equal(await capTotals(orgCap3), 300);

  // ---- Test 17 in the normal run: the control passes without the seeded fault. ----
  const control = await control17();

  // ---- Test 9: reconciliation and admission on one organization cap, in both orders. ----
  const P6r = await request(P6);
  const Q6r = await request(Q6);
  const outboxFor = async (projectId) =>
    (
      await pool.query("SELECT count(*)::int AS n FROM outbox_events WHERE project_id=$1", [
        projectId,
      ])
    ).rows[0].n;
  // Admission first: it holds the caps and refuses; the reconciliation waits, then commits.
  const firstHold = await seedRun(P6r, { state: "uncertain", review: true });
  const admission = await pool.connect();
  let reconciliationAfter;
  try {
    await admission.query("BEGIN");
    const {
      rows: [{ pid }],
    } = await admission.query("SELECT pg_backend_pid() AS pid");
    const candidate = await insertCandidate(admission, Q6r, 100);
    await assert.rejects(reserveSharedBudget(admission, Q6r.projectId, candidate), {
      code: "BUDGET_EXHAUSTED",
    });
    const hash6 = (await view(as.a, P6r, firstHold)).position.positionHash;
    reconciliationAfter = call(
      as.a.cookie,
      "POST",
      path(P6r, firstHold),
      command("liability_accepted", 100, hash6),
    );
    await blockedBy(pid);
  } finally {
    await admission.query("ROLLBACK");
    admission.release();
  }
  await read(await reconciliationAfter, 201);
  created++;
  assert.equal(
    (await pool.query("SELECT count(*)::int AS n FROM workflow_runs WHERE request_id=$1", [Q6r.id]))
      .rows[0].n,
    0,
  );
  assert.equal(await outboxFor(Q6r.projectId), 0);
  // Reconciliation first: it holds the caps until commit; the admission then reads fresh sums.
  const secondHold = await seedRun(P6r, { state: "uncertain", review: true });
  const hash6b = (await view(as.a, P6r, secondHold)).position.positionHash;
  const paused = await lockSession(as.a);
  const reconciliationFirst = call(
    as.a.cookie,
    "POST",
    path(P6r, secondHold),
    command("liability_accepted", 100, hash6b),
  );
  await blockedBy(paused.pid);
  const late = await pool.connect();
  let admitted;
  try {
    await late.query("BEGIN");
    const {
      rows: [{ pid }],
    } = await late.query("SELECT pg_backend_pid() AS pid");
    const candidate = await insertCandidate(late, Q6r, 100);
    admitted = reserveSharedBudget(late, Q6r.projectId, candidate);
    await waiting(pid);
    await paused.finish();
    await read(await reconciliationFirst, 201);
    created++;
    await admitted;
    await closeCandidate(late, candidate);
    await late.query("COMMIT");
  } catch (error) {
    await late.query("ROLLBACK");
    throw error;
  } finally {
    late.release();
  }
  assert.equal(await capTotals(orgCap6), 300);
  for (const runId of [firstHold, secondHold])
    assert.equal(
      (
        await pool.query(
          `SELECT count(*)::int AS n FROM outbox_events event
           JOIN workflow_run_budget_reconciliations rec
             ON event.event_key='workflow.run_budget_reconciled:'||rec.id
           WHERE rec.run_id=$1`,
          [runId],
        )
      ).rows[0].n,
      1,
    );

  // ---- Test 10: reconciliation and revocation, in both orders, for each revocation kind. ----
  const P7v = await request(P7);
  const Av = await request(A); // run organization O; O2 shares account cap X
  const revokeGrant = (org) => [
    "UPDATE organization_memberships SET can_reconcile_budget=false WHERE organization_id=$1 AND user_id=$2",
    [org, e.id],
  ];
  const cases = [
    {
      // manage_workflow removal takes the project lock (authority trigger) and bumps the generation.
      label: "capability",
      owner: P7v,
      revoke: [
        "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability='project.manage_workflow'",
        [P7.projectId, e.id],
      ],
      restore: () =>
        pool.query("INSERT INTO project_capabilities VALUES($1,$2,'project.manage_workflow')", [
          P7.projectId,
          e.id,
        ]),
    },
    // A grant removal is a flag UPDATE: no project lock and no generation bump. The barrier is the
    // reconciler's membership row, read FOR SHARE NOWAIT after the cap locks.
    {
      label: "grant",
      owner: P7v,
      revoke: revokeGrant(o7),
      restore: () => grant(e, o7, true),
    },
    {
      label: "grant",
      owner: Av,
      revoke: revokeGrant(o2),
      restore: () => grant(e, o2, true),
    },
  ];
  async function rowLockWaiter(pid) {
    const { rows } = await pool.query(
      `SELECT count(*)::int AS n FROM pg_locks WHERE pid=$1 AND locktype='tuple'
         AND relation='organization_memberships'::regclass`,
      [pid],
    );
    return rows[0].n > 0;
  }
  for (const { label, owner, revoke, restore } of cases) {
    const runId = await seedRun(owner);
    const before = await snapshot(owner, runId);
    // Views take the project lock, so every expected hash is read before a barrier is held.
    const current = (await view(as.e, owner, runId)).position.positionHash;
    const revocation = await holder(...revoke);
    await revocation.pending;
    if (label === "capability") {
      // Revocation first: the reconciliation waits for the project lock and is then refused.
      const refusedCall = call(
        as.e.cookie,
        "POST",
        path(owner, runId),
        command("liability_accepted", 100, current),
      );
      await blockedBy(revocation.pid);
      await revocation.finish();
      await read(await refusedCall, 403, "FORBIDDEN");
    } else {
      // Revocation first, in flight: the membership row is held, so the reconciliation fails
      // closed without waiting; once the removal commits it is refused.
      await json(
        as.e.cookie,
        "POST",
        path(owner, runId),
        409,
        command("liability_accepted", 100, current),
        "CAPACITY_BUSY",
      );
      assert.deepEqual(await snapshot(owner, runId), before);
      await revocation.finish();
      await json(
        as.e.cookie,
        "POST",
        path(owner, runId),
        403,
        command("liability_accepted", 100, current),
        "FORBIDDEN",
      );
    }
    assert.deepEqual(await snapshot(owner, runId), before);
    await restore();
    // Reconciliation first: the gate holds the reconciliation at its final session check, after
    // the project lock and the membership row locks; the revocation then waits on it.
    const pin = await generationOf(e, owner.projectId);
    const body = command("liability_accepted", 100, current);
    const gate = await lockSession(as.e);
    const pending = call(as.e.cookie, "POST", path(owner, runId), body);
    await blockedBy(gate.pid);
    const {
      rows: [reconciler],
    } = await pool.query(
      "SELECT array_agg(pid) AS pids FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))",
      [gate.pid],
    );
    assert.equal(reconciler.pids.length, 1);
    const late = await holder(...revoke);
    await waiting(late.pid);
    assert.deepEqual(
      (await pool.query("SELECT pg_blocking_pids($1) AS pids", [late.pid])).rows[0].pids,
      reconciler.pids,
    );
    if (label === "grant") assert(await rowLockWaiter(late.pid), "No membership row lock wait");
    await gate.finish();
    const committed = await read(await pending, 201);
    created++;
    await late.finish();
    assert.equal(committed.reconciliation.reconcilerGeneration, pin);
    if (label === "grant") assert.equal(await generationOf(e, owner.projectId), pin);
    else assert.notEqual(await generationOf(e, owner.projectId), pin);
    await json(as.e.cookie, "POST", path(owner, runId), 403, body, "FORBIDDEN");
    await restore();
    // An unrelated grant bumps the generation; readback is authorized by current capability.
    await pool.query(
      "INSERT INTO project_capabilities VALUES($1,$2,'project.review_plans') ON CONFLICT DO NOTHING",
      [owner.projectId, e.id],
    );
    await pool.query(
      "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability='project.review_plans'",
      [owner.projectId, e.id],
    );
    assert.equal(
      (await json(as.e.cookie, "POST", path(owner, runId), 200, body)).reconciliation.id,
      committed.reconciliation.id,
    );
  }
  // ---- Test 18: direct SQL against the insert trigger's barriers (CRV-14, CRV-13). ----
  // A bounded probe rolls back, and a wait it should not need ends as 57014 rather than hanging.
  async function bounded(action, setting = "statement_timeout") {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`SET LOCAL ${setting}='2s'`);
      return await action(client);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  }
  const directAs = (owner, runId) => (db) =>
    directInsert(owner, runId, as.e, "liability_accepted", 100, { db });
  // CRV-14: a grant revocation in flight fails the direct insert closed without waiting.
  const nowaitRun = await seedRun(P7v);
  const inFlight = await holder(...revokeGrant(o7));
  await inFlight.pending;
  await assert.rejects(bounded(directAs(P7v, nowaitRun)), {
    code: "55P03",
    message: /could not obtain lock on row in relation "organization_memberships"/,
  });
  await inFlight.finish("ROLLBACK");
  // CRV-13: the sharing organizations are read under the account cap, which a binding change locks.
  const accountOf = async (binding) =>
    (await pool.query("SELECT account_cap_id FROM workflow_budget_bindings WHERE id=$1", [binding]))
      .rows[0].account_cap_id;
  const shareRun = await seedRun(Av);
  const revokeShare = [
    "UPDATE workflow_budget_bindings SET revoked_at=clock_timestamp() WHERE id=$1",
    [S.binding],
  ];
  // Binding change first: the reconciliation waits for the account cap.
  const revoking = await holder(...revokeShare);
  await revoking.pending;
  await assert.rejects(bounded(directAs(Av, shareRun), "lock_timeout"), {
    code: "55P03",
    message: /lock timeout/,
  });
  await revoking.finish("ROLLBACK");
  // Reconciliation first: a revocation and a new binding on the same account cap both wait on it.
  const bindSpare = [
    `INSERT INTO workflow_budget_bindings(id,project_id,organization_cap_id,project_cap_id,account_cap_id)
     VALUES(gen_random_uuid(),$1,$2,$3,$4)`,
    [spare, P7.orgCap.id, spareCap.id, await accountOf(P7.binding)],
  ];
  for (const [owner, runId, change] of [
    [Av, shareRun, revokeShare],
    [P7v, nowaitRun, bindSpare],
  ]) {
    const first = await holder("SELECT 1");
    await first.pending;
    await directAs(owner, runId)(first.client);
    const second = await holder(...change);
    // The new binding may then fail the drain check; only its wait on the cap is asserted.
    second.pending.catch(() => {});
    await waiting(second.pid);
    assert.deepEqual(
      (await pool.query("SELECT pg_blocking_pids($1) AS pids", [second.pid])).rows[0].pids,
      [first.pid],
    );
    await first.finish("ROLLBACK");
    await second.finish("ROLLBACK");
  }
  assert.equal(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM workflow_run_budget_reconciliations WHERE run_id=ANY($1)",
        [[nowaitRun, shareRun]],
      )
    ).rows[0].n,
    0,
  );

  // Logout first, in flight: the final session lock refuses the reconciliation.
  const loggedOut = await seedRun(P7v);
  const logoutBefore = await snapshot(P7v, loggedOut);
  const loggedOutHash = (await view(as.e, P7v, loggedOut)).position.positionHash;
  const logout = await holder("DELETE FROM session WHERE id=$1", [as.e.session]);
  await logout.pending;
  const loggedOutCall = call(
    as.e.cookie,
    "POST",
    path(P7v, loggedOut),
    command("liability_accepted", 100, loggedOutHash),
  );
  await blockedBy(logout.pid);
  await logout.finish();
  await read(await loggedOutCall, 401, "UNAUTHENTICATED");
  assert.deepEqual(await snapshot(P7v, loggedOut), logoutBefore);
  // Reconciliation first, then logout: the record stays and a replay needs a session.
  as.e = await login(e);
  const kept = await reconcile(as.e, P7v, loggedOut, "liability_accepted", 100);
  await json(as.e.cookie, "POST", "/api/e1/logout", 200, {});
  await json(as.e.cookie, "POST", path(P7v, loggedOut), 401, kept.body, "UNAUTHENTICATED");

  // ---- Test 14: no automatic writer. ----
  const sources = [];
  for (const file of await readdir(join(root, "apps/api/src"), { recursive: true })) {
    if (!file.endsWith(".ts")) continue;
    if (
      (await readFile(join(root, "apps/api/src", file), "utf8")).includes(
        "INSERT INTO workflow_run_budget_reconciliations",
      )
    )
      sources.push(file);
  }
  assert.deepEqual(sources, ["workflow/budget-reconciliation.ts"]);
  assert.equal(
    (await pool.query("SELECT count(*)::int AS n FROM workflow_run_budget_reconciliations")).rows[0]
      .n,
    created,
  );

  return {
    scope: "LOCAL",
    case: "CRV-05",
    profile: "local-simulation",
    release: "not implemented (owner decision D2: no release below the reservation)",
    observed: {
      independence: true,
      crossOrganizationAccountGrant: true,
      containmentBeforeStopWitness: true,
      pendingEffectBlocksCoverage: true,
      floors: true,
      acceptanceNotErased: true,
      scopedFreeze: true,
      admissionRaceBothOrders: true,
      revocationRaceBothOrders: [
        "capability",
        "organization grant (run organization)",
        "organization grant (sharing organization)",
        "logout",
      ],
      directInsertBarriers: [
        "grant revocation in flight, NOWAIT (CRV-14)",
        "binding revocation and new binding on the account cap, both orders (CRV-13)",
      ],
      concurrentReconcilers: true,
      idempotentReplay: true,
      appendOnly: true,
      noAutomaticWriter: true,
      projections: { budgetBefore, budgetAfter },
      atomicFault: true,
      collab24Control: control,
      reconciliations: created,
    },
    notExercised: [
      "test 6 two-person release (not implemented)",
      "observe-route timeout and client deadline (no effect host in this harness)",
    ],
  };
}

if (!seededFault)
  console.log(JSON.stringify(await runForgeLab("budget-reconciliation", exercise), null, 2));
else {
  let verdict;
  try {
    verdict = await runForgeLab("budget-reconciliation", exercise);
  } catch (error) {
    verdict = { verdict: "unexpected", error };
  }
  const { error, ...report } = verdict;
  const exitCode = { detected: 0, missed: 3 }[verdict.verdict] ?? 4;
  console.log(
    JSON.stringify(
      {
        scope: "LOCAL",
        case: "CRV-05 COLLAB24 seeded fault",
        ...report,
        ...(error ? { error: String(error?.stack ?? error) } : {}),
        exitCode,
      },
      null,
      2,
    ),
  );
  process.exit(exitCode);
}
