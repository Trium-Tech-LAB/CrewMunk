import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { buildApp } from "../../apps/api/dist/app.js";
import { setExecutionDrain } from "../../apps/api/dist/execution-maintenance.js";
import { createFixtureE3 } from "../../apps/api/dist/fixture-e3.js";
import { createGitHubReader } from "../../apps/api/dist/workflow/git-reader.js";
import { deterministicExecutor } from "../../apps/api/dist/workflow/worker.js";
import { WORKFLOW_QUEUE, WORKFLOW_QUEUE_SCHEMA } from "../../packages/domain/dist/index.js";
import { runForgeLab } from "../e5/forge-lab.mjs";
import { asRuleManager } from "./rule-manager.mjs";

async function provision(pool, organization, project) {
  const [orgCap, projectCap, accountCap, account, binding] = Array.from({ length: 5 }, () =>
    randomUUID(),
  );
  await setExecutionDrain(pool, true);
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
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
  return binding;
}

async function exercise(config, pool, clean) {
  const { projects, identities, organizationId } = await createFixtureE3(config);
  const projectId = projects.a;
  const binding = await provision(pool, organizationId, projectId);
  // The owner creates a budgeted plan; the reviewer admits each run explicitly.
  await pool.query(
    "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability='project.admit_recipe'",
    [projectId, identities.a.id],
  );
  const dispatched = [];
  const unresolvedStarted = Promise.withResolvers();
  const releaseUnresolved = Promise.withResolvers();
  const unresolvedExited = Promise.withResolvers();
  const executor = {
    ...deterministicExecutor,
    async run(input, signal) {
      const key = input.task.key;
      dispatched.push(key);
      if (key === "unresolved") {
        unresolvedStarted.resolve(input.runId);
        try {
          await releaseUnresolved.promise;
          signal.throwIfAborted();
          assert.fail("The cancelled run must exit without a settled cost");
        } finally {
          unresolvedExited.resolve(signal.aborted);
        }
      }
      signal.throwIfAborted();
      assert(["settled", "overrun"].includes(key), "A denied task reached the worker");
      return { text: "Synthetic metering observation", costCents: key === "settled" ? 100 : 150 };
    },
  };
  const app = buildApp(config, undefined, {
    ...config,
    executor,
    gitReader: createGitHubReader(undefined, async () => {
      assert.fail("The shared budget fixture must remain local");
    }),
  });
  clean.defer(() => app.close());
  clean.defer(() => releaseUnresolved.resolve());
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  const project = `/api/e3/projects/${projectId}`;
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
      signal: AbortSignal.timeout(12000),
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
    return cookie;
  }
  const [author, reviewer] = await Promise.all([identities.a, identities.b].map(login));
  const { preview } = await json(author, "POST", `${project}/submission-previews`, 201, {
    requestKey: randomUUID(),
    source: {
      kind: "direct",
      target: { kind: "unqualified" },
      title: "Check shared budget accounting",
      objective: "Bind admission and results to their budget scope",
      result: "An auditable local accounting record",
      criteria: ["Enforce the account cap before publication"],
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
  const { id } = request;
  const detail = `${project}/requests/${id}`;
  async function change(actor, method, route, status, fields) {
    ({ request } = await json(actor, method, `${detail}/${route}`, status, {
      requestKey: randomUUID(),
      expectedVersion: request.version,
      ...fields,
    }));
  }
  await change(author, "PUT", "triage", 200, { channel: "application", risk: "low", priority: 2 });
  const task = (key, maxCostEur) => ({
    key,
    maxCostEur,
    title: key,
    deliverable: "A local accounting observation",
    criteria: ["Use the current budget scope"],
    dependencies: [],
  });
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
      budgetEur: 20,
      tasks: [
        task("settled", 3),
        task("unresolved", 3),
        task("too-expensive", 3),
        task("overrun", 1),
        task("within-cap", 0.25),
      ],
    },
  });
  await change(reviewer, "POST", "decisions", 201, {
    basisHash: request.approvalBasisHash,
    choice: "approve",
    comment: "Approve the local simulated budget",
  });
  const requestView = async () => (await json(reviewer, "GET", detail, 200)).request;
  const taskPath = (key) => `${detail}/tasks/${key}/runs`;
  const getRun = async (runId) => (await json(reviewer, "GET", `${detail}/runs/${runId}`, 200)).run;
  const admission = (view) => ({
    expectedVersion: view.version,
    basisHash: view.approvalBasisHash,
    planRevision: view.plan.revision,
    requestKey: randomUUID(),
  });
  async function admit(key, body) {
    const command = body ?? admission(await requestView());
    return (await json(reviewer, "POST", taskPath(key), 202, command)).run;
  }
  async function waitForState(runId, state) {
    const deadline = performance.now() + 12000;
    do {
      const run = await getRun(runId);
      if (run.state === state) return run;
      assert(["queued", "running"].includes(run.state), `Expected ${state}, received ${run.state}`);
      await wait(25);
    } while (performance.now() < deadline);
    assert.fail(`Run did not reach ${state}`);
  }
  async function ledger() {
    return (
      await pool.query(
        `SELECT budget_binding_id AS binding, task_key AS task, state, budget_reserved_cents AS reserved,
              budget_spent_cents AS spent, budget_review_required AS review
         FROM workflow_runs WHERE request_id=$1 ORDER BY queued_at,id`,
        [id],
      )
    ).rows;
  }
  async function durableEffects() {
    return (
      await pool.query(
        `SELECT (SELECT count(*)::int FROM workflow_runs WHERE request_id=$1) AS runs,
              (SELECT count(*)::int FROM outbox_events WHERE project_id=$2 AND type='workflow.run_admitted') AS admissions,
              (SELECT count(*)::int FROM ${WORKFLOW_QUEUE_SCHEMA}.job WHERE name=$3) AS queue_jobs,
              (SELECT count(*)::int FROM ${WORKFLOW_QUEUE_SCHEMA}.job job
                WHERE job.name=$3 AND NOT EXISTS (SELECT FROM workflow_runs run WHERE run.id=job.id)) AS orphan_jobs,
              (SELECT count(*)::int FROM workflow_reservations) AS execution_reservations`,
        [id, projectId, WORKFLOW_QUEUE],
      )
    ).rows[0];
  }
  // The view names the shared cap that admission enforces (CRV-18).
  async function refuse(key, reason) {
    const [before, effects, reservations] = await Promise.all([
      requestView(),
      durableEffects(),
      ledger(),
    ]);
    const { canAdmit, blockedReasons } = before.taskEligibility.find((x) => x.taskKey === key);
    assert.deepEqual({ canAdmit, blockedReasons }, { canAdmit: false, blockedReasons: [reason] });
    await json(reviewer, "POST", taskPath(key), 409, admission(before), "BUDGET_EXHAUSTED");
    assert.deepEqual(await requestView(), before);
    assert.deepEqual(await durableEffects(), effects);
    assert.deepEqual(await ledger(), reservations);
  }

  const firstBody = admission(await requestView());
  const known = await admit("settled", firstBody);
  const settled = await waitForState(known.id, "simulated");
  assert.equal(settled.receipt.externalCalls, 0);
  assert.deepEqual(
    (await json(reviewer, "POST", taskPath("settled"), 200, firstBody)).run,
    settled,
  );
  assert.deepEqual(await ledger(), [
    { binding, task: "settled", state: "simulated", reserved: 300, spent: 100, review: false },
  ]);

  const unknown = await admit("unresolved");
  assert.equal(
    await Promise.race([unresolvedStarted.promise, wait(12000, null, { ref: false })]),
    unknown.id,
  );
  assert.equal((await getRun(unknown.id)).state, "running");
  try {
    const { run: cancelled } = await json(
      reviewer,
      "POST",
      `${detail}/runs/${unknown.id}/cancel`,
      200,
      { requestKey: randomUUID() },
    );
    assert.equal(cancelled.state, "cancelled");
    assert.equal(cancelled.receipt, null);
  } finally {
    releaseUnresolved.resolve();
  }
  assert.equal(
    await Promise.race([unresolvedExited.promise, wait(12000, null, { ref: false })]),
    true,
  );
  const stopDeadline = performance.now() + 12000;
  while (
    !(await pool.query("SELECT local_stopped_at FROM workflow_runs WHERE id=$1", [unknown.id]))
      .rows[0].local_stopped_at
  ) {
    assert(performance.now() < stopDeadline, "The local stop witness was not committed");
    await wait(30);
  }
  assert.deepEqual((await ledger()).at(-1), {
    binding,
    task: "unresolved",
    state: "cancelled",
    reserved: 300,
    spent: null,
    review: false,
  });
  await refuse("too-expensive", "SHARED_BUDGET_EXHAUSTED");

  const exceeded = await admit("overrun");
  const violation = await waitForState(exceeded.id, "uncertain");
  assert.equal(violation.reason, "RECOVERY_REQUIRED");
  assert.equal(violation.receipt, null);
  assert.deepEqual((await ledger()).at(-1), {
    binding,
    task: "overrun",
    state: "uncertain",
    reserved: 100,
    spent: 150,
    review: true,
  });
  assert.equal(
    (await ledger()).reduce((total, run) => total + (run.spent ?? run.reserved), 0),
    550,
  );
  const planBudget = (await requestView()).budget;
  assert.deepEqual(planBudget, { limitEur: 20, spentEur: 2.5, reservedEur: 3, availableEur: 14.5 });
  await refuse("within-cap", "SHARED_BUDGET_FROZEN");
  assert.deepEqual(dispatched, ["settled", "unresolved", "overrun"]);
  const effects = await durableEffects();
  assert.deepEqual(effects, {
    runs: 3,
    admissions: 3,
    queue_jobs: 3,
    orphan_jobs: 0,
    execution_reservations: 0,
  });
  return {
    scope: "LOCAL",
    profile: "local-simulation",
    caps: { organizationCents: 900, projectCents: 800, accountCents: 600 },
    settledCents: 100,
    unresolvedReservationCents: 300,
    measuredOverrun: { reservationCents: 100, actualCents: 150, receiptAccepted: false },
    accountCommitmentCents: 550,
    planBudget,
    deniedBeforeQueueOrOutbox: 2,
    quarantineRefusedEvenBelowAccountCap: true,
    replayedKnownRun: true,
    effects,
  };
}

console.log(JSON.stringify(await runForgeLab("shared-budget-http", exercise), null, 2));
