// CRV-06: a claim made under the dispatch pin protocol that never pinned is proven unstarted.
// Three in-process API workers share one disposable PostgreSQL. The pg client hook delays the
// acknowledgement of a committed claim, so the claiming worker is held between its claim and its
// dispatch pin. A peer process then cancels one held claim; two other held workers lose their
// database session (the effect of a crash) and a third worker recovers their runs. A claim that
// the hook rewrites to the pre-0042 statement models a legacy run and must keep its hold.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { buildApp } from "../../apps/api/dist/app.js";
import { setExecutionDrain } from "../../apps/api/dist/execution-maintenance.js";
import { createFixtureE3 } from "../../apps/api/dist/fixture-e3.js";
import { createGitHubReader } from "../../apps/api/dist/workflow/git-reader.js";
import { deterministicExecutor } from "../../apps/api/dist/workflow/worker.js";
import { runForgeLab } from "../e5/forge-lab.mjs";
import { asRuleManager } from "./rule-manager.mjs";

const deadlineMs = 12_000;
const claimStatement = /^UPDATE workflow_runs SET state='running',started_at=clock_timestamp\(\)/;
const pinMark = "dispatch_pin_claim=(dispatch_pin_claim OR lease_generation=0),";

async function until(read, matches, label, limit = deadlineMs) {
  const end = performance.now() + limit;
  do {
    const value = await read();
    if (matches(value)) return value;
    await wait(50);
  } while (performance.now() < end);
  assert.fail(label);
}

async function provision(pool, organization, project) {
  const [orgCap, projectCap, accountCap, account, binding] = Array.from({ length: 5 }, () =>
    randomUUID(),
  );
  await setExecutionDrain(pool, true);
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query("INSERT INTO workflow_execution_slots(resource) VALUES ('local-simulation-2')");
    await c.query(
      `INSERT INTO workflow_budget_caps(id,scope,scope_id,limit_micros)
       VALUES ($1,'organization',$2,9000000),($3,'project',$4,8000000),($5,'account',$6,6000000)`,
      [orgCap, organization, projectCap, project, accountCap, account],
    );
    await c.query(
      `INSERT INTO workflow_budget_bindings(id,project_id,organization_cap_id,project_cap_id,account_cap_id)
       VALUES ($1,$2,$3,$4,$5)`,
      [binding, project, orgCap, projectCap, accountCap],
    );
    await c.query("COMMIT");
  } catch (error) {
    await c.query("ROLLBACK");
    throw error;
  } finally {
    c.release();
  }
  await setExecutionDrain(pool, false);
}

// Hold each claiming worker after PostgreSQL acknowledged its claim, before its dispatch pin.
async function holdClaims(pool, clean) {
  const client = await pool.connect();
  const prototype = Object.getPrototypeOf(client);
  client.release();
  const query = prototype.query;
  const claiming = new Map();
  const held = new Map();
  let legacyNext = false;
  const gate = (runId) => {
    if (!held.has(runId))
      held.set(runId, { claimed: Promise.withResolvers(), release: Promise.withResolvers() });
    return held.get(runId);
  };
  prototype.query = function (...args) {
    const statement = typeof args[0] === "string" ? args[0] : "";
    if (claimStatement.test(statement)) {
      claiming.set(this, args[1][0]);
      if (legacyNext) {
        // The claim statement before migration 0042 did not mark the run.
        assert(statement.includes(pinMark), "The claim no longer marks the pin protocol");
        args[0] = statement.replace(pinMark, "");
        legacyNext = false;
      }
    }
    const result = Reflect.apply(query, this, args);
    if (statement === "ROLLBACK") claiming.delete(this);
    if (statement !== "COMMIT" || !claiming.has(this)) return result;
    const { claimed, release } = gate(claiming.get(this));
    claiming.delete(this);
    return result.then(async (acknowledgement) => {
      claimed.resolve(this.processID);
      await release.promise;
      return acknowledgement;
    });
  };
  clean.defer(() => {
    prototype.query = query;
    for (const { release } of held.values()) release.resolve();
  });
  return {
    claimed: (runId) => gate(runId).claimed.promise,
    release: (runId) => gate(runId).release.resolve(),
    legacyNext: () => {
      legacyNext = true;
    },
  };
}

async function exercise(config, pool, clean) {
  const { projects, identities, organizationId } = await createFixtureE3(config);
  const projectId = projects.a;
  await provision(pool, organizationId, projectId);
  await pool.query(
    "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability='project.admit_recipe'",
    [projectId, identities.a.id],
  );
  const dispatched = [];
  const executor = {
    ...deterministicExecutor,
    async run(input, signal) {
      dispatched.push(input.task.key);
      signal.throwIfAborted();
      assert.equal(input.task.key, "after", "An unpinned claim reached the executor");
      return { text: "Headroom restored locally", costCents: 10 };
    },
  };
  const claims = await holdClaims(pool, clean);
  async function startApi() {
    const app = buildApp(config, undefined, {
      ...config,
      parallelWorkers: true,
      executor,
      gitReader: createGitHubReader(undefined, async () => assert.fail("Local fixture only")),
    });
    clean.defer(() => app.close());
    return app.listen({ host: "127.0.0.1", port: 0 });
  }
  async function call(origin, cookie, method, path, status, body, code) {
    const response = await fetch(origin + path, {
      method,
      headers: {
        origin: config.webOrigin,
        "x-crewmunk-csrf": "1",
        ...(cookie ? { cookie } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(deadlineMs),
    });
    const result = await response.json();
    assert.equal(response.status, status, result.error?.code);
    if (code) assert.equal(result.error?.code, code);
    return { result, response };
  }
  let api = await startApi();
  const json = async (...args) => (await call(api, ...args)).result;
  async function login({ id, email, password }) {
    const { result, response } = await call(api, undefined, "POST", "/api/e1/login", 200, {
      email,
      password,
    });
    assert.equal(result.user.id, id);
    return response.headers
      .getSetCookie()
      .map((item) => item.split(";", 1)[0])
      .join("; ");
  }
  const [author, reviewer] = await Promise.all([identities.a, identities.b].map(login));
  const project = `/api/e3/projects/${projectId}`;
  const { preview } = await json(author, "POST", `${project}/submission-previews`, 201, {
    requestKey: randomUUID(),
    source: {
      kind: "direct",
      target: { kind: "unqualified" },
      title: "Release unpinned claims",
      objective: "Prove that an unpinned claim never started",
      result: "Restored budget headroom after a crash or a peer cancellation",
      criteria: ["Keep the hold of a legacy claim"],
      impacts: "",
    },
  });
  await json(author, "POST", `${project}/submission-previews/${preview.id}/confirm`, 200, {
    sha256: preview.sha256,
  });
  let { request } = await json(author, "POST", `${project}/requests`, 201, {
    requestKey: randomUUID(),
    previewId: preview.id,
    sha256: preview.sha256,
  });
  const detail = `${project}/requests/${request.id}`;
  async function change(cookie, method, route, status, fields) {
    ({ request } = await json(cookie, method, `${detail}/${route}`, status, {
      requestKey: randomUUID(),
      expectedVersion: request.version,
      ...fields,
    }));
  }
  const task = (key) => ({
    key,
    maxCostEur: 1,
    title: key,
    deliverable: "A local accounting observation",
    criteria: ["Settle only what is proven"],
    dependencies: [],
  });
  await change(author, "PUT", "triage", 200, { channel: "application", risk: "low", priority: 2 });
  // D16: e, a manager who does not write the plan, sets its rule.
  const ruleManager = await login(identities.e);
  await asRuleManager(pool, projects.a, identities.e.id, () =>
    change(ruleManager, "PUT", "decision-rule", 200, {
      rule: {
        mode: "named",
        reviewerIds: [identities.b.id],
        businessReviewerIds: [],
        technicalReviewerIds: [],
        independent: true,
      },
    }),
  );
  await change(author, "PUT", "plan", 200, {
    plan: {
      format: "e3-plan-v1",
      budgetEur: 3,
      tasks: ["peer-cancel", "crash", "legacy", "after"].map(task),
    },
  });
  await change(reviewer, "POST", "decisions", 201, {
    basisHash: request.approvalBasisHash,
    choice: "approve",
    comment: "Approve the unpinned claim fixture",
  });
  async function admit(key) {
    const { request: view } = await json(reviewer, "GET", detail, 200);
    const body = {
      requestKey: randomUUID(),
      expectedVersion: view.version,
      planRevision: view.plan.revision,
      basisHash: view.approvalBasisHash,
    };
    return (await json(reviewer, "POST", `${detail}/tasks/${key}/runs`, 202, body)).run;
  }
  async function facts(runId) {
    const {
      rows: [row],
    } = await pool.query(
      `SELECT run.state, run.reason, run.budget_reserved_cents AS reserved,
              run.budget_spent_cents AS spent, run.budget_review_required AS review,
              run.started_at IS NULL AS unstarted, run.local_dispatch_generation AS pin,
              run.dispatch_pin_claim AS marked, pos.committed_cents::int AS committed,
              (SELECT count(*)::int FROM workflow_reservations slot WHERE slot.run_id=run.id) AS slots
       FROM workflow_runs run CROSS JOIN LATERAL workflow_run_budget_position(run.id) pos
       WHERE run.id=$1`,
      [runId],
    );
    return row;
  }
  const within = (promise, label, limit = deadlineMs) =>
    Promise.race([promise, wait(limit, undefined, { ref: false }).then(() => assert.fail(label))]);

  // A peer process cancels a claim its owner has committed but not pinned.
  const cancelled = await admit("peer-cancel");
  await within(claims.claimed(cancelled.id), "The owner did not claim the run");
  api = await startApi();
  const { run: afterCancel } = await json(
    reviewer,
    "POST",
    `${detail}/runs/${cancelled.id}/cancel`,
    200,
    { requestKey: randomUUID() },
  );
  assert.equal(afterCancel.state, "cancelled");
  claims.release(cancelled.id);

  // Two held claims lose their worker session; the legacy one is claimed without the mark.
  const crashed = await admit("crash");
  const crashedSession = await within(claims.claimed(crashed.id), "No worker claimed the run");
  claims.legacyNext();
  const legacy = await admit("legacy");
  const legacySession = await within(claims.claimed(legacy.id), "No peer claimed the legacy run");
  assert.notEqual(crashedSession, legacySession);
  assert.equal((await facts(crashed.id)).marked, true);
  assert.equal((await facts(legacy.id)).marked, false);
  for (const session of [crashedSession, legacySession])
    await pool.query("SELECT pg_terminate_backend($1)", [session]);
  api = await startApi();
  const recovered = await until(
    () => Promise.all([crashed, legacy].map(({ id }) => facts(id))),
    (rows) => rows.every(({ state }) => !["queued", "running"].includes(state)),
    "The recovering worker did not settle the abandoned claims",
    75_000,
  );

  const proven = {
    reserved: 100,
    spent: 0,
    review: false,
    unstarted: true,
    pin: null,
    marked: true,
    committed: 0,
    slots: 0,
  };
  assert.deepEqual(
    [await facts(cancelled.id), ...recovered],
    [
      { state: "cancelled", reason: "CANCELLED_BY_USER", ...proven },
      { state: "uncertain", reason: "RECOVERY_REQUIRED", ...proven },
      {
        ...proven,
        state: "uncertain",
        reason: "RECOVERY_REQUIRED",
        spent: null,
        unstarted: false,
        marked: false,
        committed: 100,
      },
    ],
  );
  assert.deepEqual(dispatched, []);
  // Only a first claim marks a run: direct SQL cannot promote a legacy run or demote a marked one.
  for (const [run, mark] of [
    [legacy, true],
    [crashed, false],
  ])
    await assert.rejects(
      pool.query("UPDATE workflow_runs SET dispatch_pin_claim=$2 WHERE id=$1", [run.id, mark]),
      { code: "23514" },
    );
  assert.deepEqual((await json(reviewer, "GET", detail, 200)).request.budget, {
    limitEur: 3,
    spentEur: 0,
    reservedEur: 1,
    availableEur: 2,
  });

  // The restored headroom admits the last task, which the legacy hold alone would not prevent.
  const after = await admit("after");
  claims.release(after.id);
  const completed = await until(
    () => facts(after.id),
    ({ state }) => state === "simulated",
    "The task admitted on restored headroom did not complete",
  );
  assert.equal(completed.spent, 10);
  assert.deepEqual(dispatched, ["after"]);
  return {
    scope: "LOCAL/SYNTHETIC",
    finding: "CRV-06",
    infrastructure: "Disposable PostgreSQL, real pg-boss, three in-process API workers",
    peerCancellation: { state: "cancelled", spentCents: 0, executorStarts: 0 },
    crashAfterClaim: { state: recovered[0].state, spentCents: 0, executorStarts: 0 },
    legacyClaimHoldCents: recovered[1].committed,
    restoredHeadroomAdmitted: completed.state,
  };
}

console.log(JSON.stringify(await runForgeLab("dispatch-pin", exercise), null, 2));
