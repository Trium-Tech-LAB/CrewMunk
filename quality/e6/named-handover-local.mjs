import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { buildApp } from "../../apps/api/dist/app.js";
import { setExecutionDrain } from "../../apps/api/dist/execution-maintenance.js";
import { createFixtureE3 } from "../../apps/api/dist/fixture-e3.js";
import { createGitHubReader } from "../../apps/api/dist/workflow/git-reader.js";
import { deterministicExecutor } from "../../apps/api/dist/workflow/worker.js";
import { WORKFLOW_QUEUE, WORKFLOW_QUEUE_SCHEMA } from "../../packages/domain/dist/index.js";
import { holdExecutionSlot } from "../e3/held-slot.mjs";
import { runForgeLab } from "../e5/forge-lab.mjs";
import { asRuleManager } from "./rule-manager.mjs";

const budgetMaximumCents = 200;
const privateTitle = "The departing member's unshared workshop";
const privateText = "Only the first actor may read this private input";
const lateText = "A stale executor result must not become shared evidence";
const containmentDeadline = 12000;

async function within(promise, message) {
  const result = await Promise.race([
    promise,
    wait(containmentDeadline, undefined, { ref: false }),
  ]);
  assert.notEqual(result, undefined, message);
  return result;
}

async function until(read, passes, message) {
  const end = performance.now() + containmentDeadline;
  do {
    const value = await read();
    if (passes(value)) return value;
    await wait(30);
  } while (performance.now() < end);
  assert.fail(message);
}

async function provisionBudget(pool, organization, project) {
  const [orgCap, projectCap, accountCap, account, binding] = Array.from({ length: 5 }, () =>
    randomUUID(),
  );
  await setExecutionDrain(pool, true);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO workflow_budget_caps(id,scope,scope_id,limit_micros)
       VALUES ($1,'organization',$2,7000000),($3,'project',$4,6000000),($5,'account',$6,5000000)`,
      [orgCap, organization, projectCap, project, accountCap, account],
    );
    await client.query(
      `INSERT INTO workflow_budget_bindings(id,project_id,organization_cap_id,project_cap_id,account_cap_id)
       VALUES ($1,$2,$3,$4,$5)`,
      [binding, project, orgCap, projectCap, accountCap],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  await setExecutionDrain(pool, false);
  return binding;
}

async function exercise(config, pool, clean) {
  const { projects, identities, organizationId } = await createFixtureE3(config);
  const project = projects.a;
  const departing = identities.a;
  const successor = identities.b;
  const manager = identities.accessOnly;
  // A second manager without admission authority replans without delegating automatic admission.
  const replanner = identities.c;
  const binding = await provisionBudget(pool, organizationId, project);
  // The manager may author the plan but cannot delegate it to automatic admission at save time.
  await pool.query("INSERT INTO project_capabilities VALUES ($1,$2,'project.manage_workflow')", [
    project,
    manager.id,
  ]);
  const launched = [];
  const oldChildStarted = Promise.withResolvers();
  const oldAbortObserved = Promise.withResolvers();
  const releaseOldChild = Promise.withResolvers();
  const oldChildExited = Promise.withResolvers();
  let child;
  let awaitingOldAbort = true;
  const executor = {
    ...deterministicExecutor,
    async run(input, signal) {
      const rendered = JSON.stringify(input);
      for (const secret of [privateTitle, privateText, lateText]) {
        assert.equal(rendered.includes(secret), false);
      }
      signal.throwIfAborted();
      launched.push({ id: input.runId, task: input.task.key });
      if (input.task.key !== "continue" || !awaitingOldAbort) {
        const valid = await deterministicExecutor.run(input, signal);
        return { ...valid, costCents: input.task.key === "establish" ? 25 : 50 };
      }
      awaitingOldAbort = false;
      const ready = Promise.withResolvers();
      child = spawn(process.execPath, ["-e", "console.log('ready'); setInterval(() => {}, 1000)"], {
        env: {},
        stdio: ["ignore", "pipe", "ignore"],
      });
      child.stdout.once("data", () => ready.resolve());
      child.once("error", ready.reject);
      child.once("close", (code, exitSignal) => oldChildExited.resolve({ code, exitSignal }));
      const observed = () => oldAbortObserved.resolve(input.runId);
      signal.addEventListener("abort", observed, { once: true });
      try {
        await ready.promise;
        oldChildStarted.resolve(input.runId);
        // Leave the actual child alive until the fixture has inspected the durable hold.
        await releaseOldChild.promise;
        child.kill("SIGTERM");
        await oldChildExited.promise;
        return { text: lateText };
      } finally {
        signal.removeEventListener("abort", observed);
      }
    },
  };

  let app;
  let origin;
  async function stop() {
    const current = app;
    app = undefined;
    await current?.close();
  }
  clean.defer(stop);
  clean.defer(async () => {
    releaseOldChild.resolve();
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    if (child) await within(oldChildExited.promise, "The fixture child did not exit at cleanup");
  });
  async function start() {
    app = buildApp(
      config,
      { artifactRoot: join(config.artifactRoot, "e2"), simulationOnly: true },
      {
        ...config,
        executor,
        gitReader: createGitHubReader(undefined, async () =>
          assert.fail("The handover fixture must remain local"),
        ),
      },
    );
    origin = await app.listen({ host: "127.0.0.1", port: 0 });
  }
  await start();

  function call(cookie, method, path, body) {
    return fetch(origin + path, {
      method,
      headers: {
        origin: config.webOrigin,
        "x-crewmunk-csrf": "1",
        "x-crewmunk-project-representation": "3",
        ...(cookie ? { cookie } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(containmentDeadline),
    });
  }
  async function read(response, status, code) {
    const data = await response.json();
    assert.equal(response.status, status, data.error?.code);
    if (code) assert.equal(data.error?.code, code);
    return data;
  }
  const json = async (cookie, method, path, status, body, code) =>
    read(await call(cookie, method, path, body), status, code);
  async function login({ email, password, id }) {
    const response = await call(undefined, "POST", "/api/e1/login", { email, password });
    assert.equal((await read(response, 200)).user.id, id);
    const cookie = response.headers
      .getSetCookie()
      .map((item) => item.split(";", 1)[0])
      .join("; ");
    assert(cookie);
    return cookie;
  }

  const [a, b, c, r] = await Promise.all([departing, successor, manager, replanner].map(login));
  const workflow = `/api/e3/projects/${project}`;
  const member = `/api/e1/projects/${project}/members/${departing.id}`;
  const conversationPath = `/api/e2/projects/${project}/conversations`;
  const { conversation } = await json(a, "POST", conversationPath, 201, {
    requestKey: randomUUID(),
    title: privateTitle,
  });
  const privatePath = `${conversationPath}/${conversation.id}`;
  await json(a, "POST", `${privatePath}/messages`, 201, {
    requestKey: randomUUID(),
    expectedRevision: conversation.revision,
    text: privateText,
  });
  await json(b, "GET", privatePath, 404, undefined, "NOT_FOUND");

  const { preview } = await json(a, "POST", `${workflow}/submission-previews`, 201, {
    requestKey: randomUUID(),
    source: {
      kind: "direct",
      target: { kind: "unqualified" },
      title: "Preserve the current trial when the executor departs",
      objective: "Hand over the exact approved task under current authority",
      result: "One execution by the successor with the original shared evidence available",
      criteria: ["Keep the original shared plan and verified baseline available"],
      impacts: "",
    },
  });
  await json(a, "POST", `${workflow}/submission-previews/${preview.id}/confirm`, 200, {
    sha256: preview.sha256,
  });
  let { request } = await json(a, "POST", `${workflow}/requests`, 201, {
    requestKey: randomUUID(),
    previewId: preview.id,
    sha256: preview.sha256,
  });
  const { id: requestId } = request;
  const path = `${workflow}/requests/${requestId}`;
  const taskPath = (task) => `${path}/tasks/${task}/runs`;
  const handoverPath = `${path}/tasks/continue/handover`;
  const detail = async (cookie) => (await json(cookie, "GET", path, 200)).request;
  const command = (view, fields) => ({
    requestKey: randomUUID(),
    expectedVersion: view.version,
    ...fields,
  });
  const admission = (view) =>
    command(view, { planRevision: view.plan.revision, basisHash: view.approvalBasisHash });
  async function change(cookie, method, route, status, fields) {
    ({ request } = await json(
      cookie,
      method,
      `${path}/${route}`,
      status,
      command(request, fields),
    ));
  }
  await change(c, "PUT", "triage", 200, { channel: "application", risk: "low", priority: 4 });
  // D16: e, a manager who does not write the plan, sets its rule.
  const ruleManager = await login(identities.e);
  await asRuleManager(pool, projects.a, identities.e.id, () =>
    change(ruleManager, "PUT", "decision-rule", 200, {
      rule: {
        mode: "named",
        reviewerIds: [successor.id],
        businessReviewerIds: [],
        technicalReviewerIds: [],
        independent: true,
      },
    }),
  );
  await change(c, "PUT", "plan", 200, {
    plan: {
      format: "e3-plan-v1",
      budgetEur: 6,
      tasks: [
        {
          key: "establish",
          title: "Establish the baseline",
          deliverable: "A reusable baseline receipt",
          criteria: ["Document the initial outcome"],
          dependencies: [],
          maxCostEur: 0.5,
        },
        {
          key: "continue",
          title: "Continue the current trial",
          deliverable: "A fresh receipt for the same plan",
          criteria: ["Keep the shared baseline intact"],
          dependencies: [
            { requestId, planRevision: 1, taskKey: "establish", milestone: "simulation_completed" },
          ],
          maxCostEur: budgetMaximumCents / 100,
        },
      ],
    },
  });
  // This models a capable competing manager without enabling unattended work on the old plan.
  await pool.query("INSERT INTO project_capabilities VALUES ($1,$2,'project.admit_recipe')", [
    project,
    manager.id,
  ]);
  for (const cookie of [b, c]) {
    const config = await json(cookie, "GET", `${workflow}/config`, 200);
    assert(config.capabilities.current.includes("project.admit_recipe"));
  }
  request = await detail(b);
  await change(b, "POST", "decisions", 201, {
    choice: "approve",
    basisHash: request.approvalBasisHash,
    comment: "Review the shared plan and approve the current evidence",
  });
  let approved = request.approvalBasisHash;
  let originalPlan = request.plan;
  const originalContent = request.content;
  let originalDecisions = request.decisions;
  assert.equal(originalPlan.author.id, manager.id);
  assert.equal(originalDecisions.length, 1);
  assert.equal(originalDecisions[0].actor.id, successor.id);
  assert.equal(originalDecisions[0].invalidated, false);
  // Contract 2.10/CI-11: list and detail agree, and a suspended task names its next action.
  async function assertSuspendedVisible(cookie) {
    const view = await detail(cookie);
    const { requests } = await json(cookie, "GET", `${workflow}/requests`, 200);
    assert.equal(view.state, "uncertain", "Detail hid the retained hold of a revoked attempt");
    assert.equal(requests.find(({ id }) => id === requestId)?.state, view.state);
    const task = view.taskEligibility.find(({ taskKey }) => taskKey === "continue");
    assert.equal(task.canAdmit, false, "Suspended task offered generic admission");
    assert(task.blockedReasons.includes("HANDOVER_REQUIRED"));
  }
  function assertShared(view) {
    assert.equal(view.id, requestId);
    assert.equal(view.approvalBasisHash, approved);
    assert.deepEqual(view.plan, originalPlan);
    assert.deepEqual(view.content, originalContent);
    assert.deepEqual(view.decisions, originalDecisions);
    const rendered = JSON.stringify(view);
    for (const secret of [privateTitle, privateText, lateText]) {
      assert.equal(rendered.includes(secret), false);
    }
  }
  const getRun = async (cookie, id) => (await json(cookie, "GET", `${path}/runs/${id}`, 200)).run;
  const observed = (id, state) =>
    until(
      () => getRun(b, id),
      (run) => run.state === state,
      `Run did not reach ${state}`,
    );
  async function runFacts(id) {
    return (
      await pool.query(
        `SELECT run.actor_id, run.admitted_session_id, run.admitted_generation, run.basis_hash,
                run.lease_generation, run.local_dispatch_generation, run.local_stopped_at,
                run.state, run.reason, run.receipt, run.budget_binding_id AS binding,
                run.budget_reserved_cents AS reserved, run.budget_spent_cents AS spent,
                EXISTS (SELECT 1 FROM workflow_reservations s WHERE s.run_id=run.id) AS capacity_held,
                EXISTS (SELECT 1 FROM session s WHERE s.id=run.admitted_session_id
                        AND s.user_id=run.actor_id) AS session_exists
         FROM workflow_runs run WHERE id=$1`,
        [id],
      )
    ).rows[0];
  }
  async function effects() {
    return (
      await pool.query(
        `WITH runs AS (SELECT id FROM workflow_runs WHERE request_id=$1)
         SELECT (SELECT count(*)::int FROM runs) AS runs,
                (SELECT count(*)::int FROM ${WORKFLOW_QUEUE_SCHEMA}.job
                  WHERE name=$2 AND id IN (SELECT id FROM runs)) AS jobs,
                (SELECT count(*)::int FROM ${WORKFLOW_QUEUE_SCHEMA}.job job
                  WHERE job.name=$2 AND NOT EXISTS (SELECT 1 FROM workflow_runs run WHERE run.id=job.id)) AS orphan_jobs,
                (SELECT count(*)::int FROM outbox_events WHERE project_id=$3
                  AND type='workflow.run_admitted') AS admissions`,
        [requestId, WORKFLOW_QUEUE, project],
      )
    ).rows[0];
  }

  const viewHandover = (cookie) => json(cookie, "GET", handoverPath, 200);
  const grantFacts = async () =>
    (
      await pool.query(
        `SELECT id, predecessor_run_id, manager_id, successor_id, plan_revision, task_key,
                 basis_hash, profile_id, max_cost_cents, budget_binding_id, accepted_run_id
          FROM workflow_task_handovers WHERE project_id=$1 AND request_id=$2 ORDER BY request_version`,
        [project, requestId],
      )
    ).rows;
  const issue = (view) =>
    command(
      { version: view.requestVersion },
      {
        planRevision: view.planRevision,
        basisHash: view.basisHash,
        predecessorRunId: view.predecessor.id,
        successorId: successor.id,
      },
    );
  let admitted = 2;
  const noExtraRun = async () => {
    assert.deepEqual(await effects(), {
      runs: admitted,
      jobs: admitted,
      orphan_jobs: 0,
      admissions: admitted,
    });
    assert.equal(launched.length, admitted);
  };

  const baseline = (await json(a, "POST", taskPath("establish"), 202, admission(request))).run;
  const earlier = await observed(baseline.id, "simulated");
  assert.equal(earlier.receipt.planHash, originalPlan.sha256);
  const oldAdmission = admission(await detail(a));
  const oldRun = (await json(a, "POST", taskPath("continue"), 202, oldAdmission)).run;
  assert.equal(await within(oldChildStarted.promise, "The first child did not start"), oldRun.id);
  const before = await until(
    () => runFacts(oldRun.id),
    (run) => run.state === "running" && run.local_dispatch_generation !== null,
    "The running attempt did not persist its dispatch mark",
  );
  assert.equal(before.actor_id, departing.id);
  assert.equal(before.basis_hash, approved);
  assert.equal(before.capacity_held, true);
  assert.equal(before.local_dispatch_generation, before.lease_generation);
  assert.equal(before.local_stopped_at, null);
  assert.equal(before.binding, binding);
  assert.equal(before.reserved, budgetMaximumCents);
  assert.equal(before.spent, null);
  assert.deepEqual(await effects(), { runs: 2, jobs: 2, orphan_jobs: 0, admissions: 2 });

  assert.deepEqual(await json(c, "DELETE", member, 200), {
    removed: true,
    cancelledInvitations: 0,
  });
  const oldAuthority = await pool.query(
    "SELECT generation FROM workflow_authority_versions WHERE project_id=$1 AND user_id=$2",
    [project, departing.id],
  );
  assert(BigInt(oldAuthority.rows[0].generation) > BigInt(before.admitted_generation));
  await json(a, "GET", path, 404, undefined, "NOT_FOUND");
  await json(a, "GET", handoverPath, 404, undefined, "NOT_FOUND");
  await json(a, "POST", taskPath("continue"), 404, oldAdmission, "NOT_FOUND");
  await json(a, "GET", "/api/e1/session", 200);
  assertShared(await detail(b));
  assert.equal(
    await within(oldAbortObserved.promise, "Revocation did not signal the still-running executor"),
    oldRun.id,
  );
  assert.equal(child.exitCode, null);
  assert.equal(child.signalCode, null);
  const stopping = await runFacts(oldRun.id);
  assert.equal(stopping.state, "failed");
  assert.equal(stopping.reason, "AUTHORIZATION_CHANGED");
  assert.equal(stopping.capacity_held, true);
  assert.equal(stopping.reserved, budgetMaximumCents);
  assert.equal(stopping.spent, null);
  assert.equal(stopping.receipt, null);
  assert.equal(stopping.local_dispatch_generation, before.local_dispatch_generation);
  assert.equal(stopping.local_stopped_at, null);
  const waiting = await viewHandover(c);
  assert.equal(waiting.status, "awaiting_stop");
  assert.equal(waiting.basisHash, approved);
  assert.deepEqual(waiting.predecessor, { id: oldRun.id, actorId: departing.id });
  assert.equal(waiting.grant, null);
  assert.equal(waiting.canAssign, false);
  assert.equal(waiting.resolutionOwnerId, manager.id);
  await assertSuspendedVisible(b);
  await json(c, "POST", handoverPath, 409, issue(waiting), "CAPACITY_BUSY");
  await json(b, "POST", taskPath("continue"), 409, admission(await detail(b)), "CAPACITY_BUSY");
  await noExtraRun();
  assert.equal((await runFacts(oldRun.id)).capacity_held, true);
  assert.equal(child.exitCode, null);
  assert.equal(child.signalCode, null);
  assert.equal((await json(a, "POST", "/api/e1/logout", 200, {})).signedOut, true);

  releaseOldChild.resolve();
  assert.deepEqual(await within(oldChildExited.promise, "The revoked child did not exit"), {
    code: null,
    exitSignal: "SIGTERM",
  });
  const contained = await until(
    () => runFacts(oldRun.id),
    (run) => !run.capacity_held,
    "The contained child still owns the physical reservation",
  );
  assert.equal(contained.binding, binding);
  assert.equal(contained.reserved, budgetMaximumCents);
  assert.equal(contained.spent, null);
  assert.equal(contained.receipt, null);
  assert(contained.local_stopped_at instanceof Date);
  assert.equal(contained.local_dispatch_generation, before.local_dispatch_generation);
  assert.equal(contained.actor_id, departing.id);
  assert.equal(contained.session_exists, false);
  assert(BigInt(contained.lease_generation) > BigInt(before.lease_generation));
  await noExtraRun();
  assert.deepEqual(await getRun(c, baseline.id), earlier);
  assertShared(await detail(c));
  await json(b, "GET", privatePath, 404, undefined, "NOT_FOUND");

  const assignable = await viewHandover(c);
  assert.equal(assignable.status, "awaiting_assignment");
  assert.equal(assignable.canAssign, true);
  assert.equal(assignable.canAccept, false);
  assert.equal(assignable.resolutionOwnerId, manager.id);
  assert.equal(assignable.grant, null);
  // HANDOVER-SLOT-01 (contract 2.9, CI-11): an unresolved run keeping the only execution slot
  // never hides the assignment of a suspended task; assigning reserves no slot.
  const releaseSlot = await holdExecutionSlot(pool, {
    requestId,
    planRevision: assignable.planRevision,
    taskKey: "establish",
    actorId: manager.id,
  });
  try {
    assert.equal(
      (await viewHandover(c)).canAssign,
      true,
      "HANDOVER-SLOT-01 a held execution slot hid the handover assignment",
    );
  } finally {
    await releaseSlot();
  }
  for (const cookie of [b, c]) {
    await assertSuspendedVisible(cookie);
    const view = await detail(cookie);
    assertShared(view);
    await json(cookie, "POST", taskPath("continue"), 409, admission(view), "REVISION_CONFLICT");
  }
  await noExtraRun();

  const stale = issue(assignable);
  const staleIssue = await call(c, "POST", handoverPath, {
    ...stale,
    expectedVersion: stale.expectedVersion - 1,
  });
  assert.deepEqual(
    [staleIssue.status, (await staleIssue.json()).error?.code],
    [409, "REVISION_CONFLICT"],
    "HANDOVER-STALE-01 an assignment from an old version was accepted",
  );
  await json(b, "POST", handoverPath, 403, stale, "FORBIDDEN");
  // B4-handover-race (contract 2.5, 2.7): two managers assign the same task from one version.
  // Exactly one commits; the other meets REVISION_CONFLICT and no second grant or run exists.
  await pool.query("INSERT INTO project_capabilities VALUES ($1,$2,'project.manage_workflow')", [
    project,
    replanner.id,
  ]);
  const contested = await viewHandover(c);
  assert.equal(contested.canAssign, true);
  const bodies = [c, r].map((cookie) => [cookie, issue(contested)]);
  const raced = await Promise.all(
    bodies.map(([cookie, body]) => call(cookie, "POST", handoverPath, body)),
  );
  assert.deepEqual(
    raced.map(({ status }) => status).sort(),
    [201, 409],
    "HANDOVER-RACE-01 two managers both assigned the task",
  );
  const winner = raced.findIndex(({ status }) => status === 201);
  await read(raced[1 - winner], 409, "REVISION_CONFLICT");
  let issued = await read(raced[winner], 201);
  const issuer = winner === 0 ? manager : replanner;
  assert.equal((await grantFacts()).length, 1, "HANDOVER-RACE-01 a second grant was stored");
  await noExtraRun();
  const assignment = bodies[winner][1];
  const issuerCookie = bodies[winner][0];
  assert.equal(issued.status, "assigned");
  assert.equal(issued.grant.assignedById, issuer.id);
  assert.equal(issued.grant.successorId, successor.id);
  assert.equal(issued.grant.planRevision, originalPlan.revision);
  assert.equal(issued.grant.basisHash, approved);
  assert.equal(issued.grant.businessDependencyHash, null);
  assert.equal(issued.grant.profileId, "e3-local-simulation-v1");
  assert.equal(issued.grant.maxCostCents, budgetMaximumCents);
  assert.equal(issued.grant.acceptedRunId, null);
  let savedGrant = {
    id: issued.grant.id,
    predecessor_run_id: oldRun.id,
    manager_id: issuer.id,
    successor_id: successor.id,
    plan_revision: originalPlan.revision,
    task_key: "continue",
    basis_hash: approved,
    profile_id: issued.grant.profileId,
    max_cost_cents: budgetMaximumCents,
    budget_binding_id: binding,
    accepted_run_id: null,
  };
  assert.deepEqual(await grantFacts(), [savedGrant]);
  let acceptPath = `${handoverPath}/${issued.grant.id}/accept`;
  const issueReplay = await json(issuerCookie, "POST", handoverPath, 200, assignment);
  assert.deepEqual(issueReplay.grant, issued.grant);
  await noExtraRun();

  // COLLAB02 (CLR-B15): d admits recipes in Q. P's grant stays unreachable from P and from Q, and
  // through Q's own request it answers exactly as an unknown grant does.
  await pool.query(
    `INSERT INTO project_capabilities(project_id,user_id,capability)
       SELECT $1,$2,c FROM unnest($3::text[]) c ON CONFLICT DO NOTHING`,
    [projects.b, identities.d.id, ["project.submit_requests", "project.admit_recipe"]],
  );
  const outsider = await login(identities.d);
  const qWorkflow = `/api/e3/projects/${projects.b}`;
  const { preview: qDraft } = await json(
    outsider,
    "POST",
    `${qWorkflow}/submission-previews`,
    201,
    {
      requestKey: randomUUID(),
      source: {
        kind: "direct",
        target: { kind: "unqualified" },
        title: "Another project's request",
        objective: "Own a request in Q",
        result: "A Q request",
        criteria: ["Stay in Q"],
        impacts: "",
      },
    },
  );
  await json(outsider, "POST", `${qWorkflow}/submission-previews/${qDraft.id}/confirm`, 200, {
    sha256: qDraft.sha256,
  });
  const { request: qRequest } = await json(outsider, "POST", `${qWorkflow}/requests`, 201, {
    requestKey: randomUUID(),
    previewId: qDraft.id,
    sha256: qDraft.sha256,
  });
  for (const path of [acceptPath, acceptPath.replace(workflow, qWorkflow)])
    await json(outsider, "POST", path, 404, admission(request), "NOT_FOUND");
  async function qAccept(grantId) {
    const response = await call(
      outsider,
      "POST",
      `${qWorkflow}/requests/${qRequest.id}/tasks/continue/handover/${grantId}/accept`,
      { ...admission(request), expectedVersion: qRequest.version },
    );
    return [response.status, await response.json()];
  }
  assert.deepEqual(
    await qAccept(issued.grant.id),
    await qAccept(randomUUID()),
    "SUBST-03 Q's own request told P's grant from an unknown one",
  );
  await noExtraRun();
  assert.deepEqual(await grantFacts(), [savedGrant]);

  // CRV-04: a new plan revision refuses the issued grant, even once a fresh approval exists.
  // The replanner already manages the workflow since the assignment race.
  request = await detail(r);
  await change(r, "PUT", "plan", 200, {
    plan: {
      format: "e3-plan-v1",
      budgetEur: 6,
      tasks: [
        {
          key: "continue",
          title: "Continue the current trial",
          deliverable: "A fresh receipt for the replanned trial",
          criteria: ["Keep the shared baseline intact"],
          dependencies: [],
          maxCostEur: budgetMaximumCents / 100,
        },
        {
          key: "sibling",
          title: "Document an independent sibling",
          deliverable: "A separate receipt",
          criteria: ["Leave the handover subject untouched"],
          dependencies: [],
          maxCostEur: 0.5,
        },
      ],
    },
  });
  assert.equal(request.plan.revision, originalPlan.revision + 1);
  request = await detail(b);
  await change(b, "POST", "decisions", 201, {
    choice: "approve",
    basisHash: request.approvalBasisHash,
    comment: "Review the replanned trial and approve the current evidence",
  });
  const replanned = await detail(b);
  assert.notEqual(replanned.approvalBasisHash, approved);
  const refusedGrant = savedGrant;
  const superseded = await viewHandover(b);
  assert.equal(superseded.status, "awaiting_assignment");
  assert.equal(superseded.grant, null);
  assert.equal(superseded.canAccept, false);
  assert.equal(superseded.resolutionOwnerId, replanner.id);
  await json(b, "POST", acceptPath, 409, admission(replanned), "REVISION_CONFLICT");
  await noExtraRun();
  approved = replanned.approvalBasisHash;
  originalPlan = replanned.plan;
  originalDecisions = replanned.decisions;
  assertShared(replanned);

  const reassignable = await viewHandover(c);
  assert.equal(reassignable.status, "awaiting_assignment");
  assert.equal(reassignable.canAssign, true);
  issued = await json(c, "POST", handoverPath, 201, issue(reassignable));
  assert.equal(issued.status, "assigned");
  assert.equal(issued.grant.assignedById, manager.id);
  assert.equal(issued.grant.planRevision, originalPlan.revision);
  assert.equal(issued.grant.basisHash, approved);
  assert.equal(issued.grant.maxCostCents, budgetMaximumCents);
  savedGrant = {
    ...savedGrant,
    id: issued.grant.id,
    // c issued this one, whoever won the race above.
    manager_id: manager.id,
    plan_revision: originalPlan.revision,
    basis_hash: approved,
  };
  assert.deepEqual(await grantFacts(), [refusedGrant, savedGrant]);
  acceptPath = `${handoverPath}/${issued.grant.id}/accept`;

  // CRV-04: a sibling task that moves the request version leaves the named grant acceptable.
  const sibling = (await json(c, "POST", taskPath("sibling"), 202, admission(await detail(c)))).run;
  const siblingDone = await observed(sibling.id, "simulated");
  admitted = 3;
  await noExtraRun();
  const moved = await viewHandover(b);
  assert(moved.requestVersion > issued.requestVersion);
  assert.equal(moved.status, "assigned", "A sibling task expired the named grant");
  assert.equal(moved.canAccept, true);
  assert.deepEqual(moved.grant, issued.grant);

  // Restart the actual API and worker with the grant present and the old cost still unknown.
  await stop();
  await start();
  await json(a, "GET", path, 401, undefined, "UNAUTHENTICATED");
  await json(b, "GET", privatePath, 404, undefined, "NOT_FOUND");
  assert.deepEqual(await runFacts(oldRun.id), contained);
  const current = await detail(b);
  assertShared(current);
  assert.deepEqual(current.runs, [earlier, await getRun(b, oldRun.id), siblingDone]);
  const restored = await viewHandover(b);
  assert.equal(restored.status, "assigned");
  assert.equal(restored.canAssign, false);
  assert.equal(restored.canAccept, true);
  assert.deepEqual(restored.grant, issued.grant);
  assert.deepEqual(await grantFacts(), [refusedGrant, savedGrant]);
  assert.equal(restored.requestVersion, current.version);
  assert.equal(restored.resolutionOwnerId, replanner.id);

  // CRV-04: direct SQL may not bind a grant superseded by a later one, even to an otherwise exact run.
  const forger = await pool.connect();
  try {
    await forger.query("BEGIN");
    const { version } = (
      await forger.query("SELECT version FROM workflow_requests WHERE id=$1 FOR UPDATE", [
        requestId,
      ])
    ).rows[0];
    await forger.query(
      `INSERT INTO workflow_task_handovers(id,project_id,request_id,request_version,request_revision,
         plan_revision,task_key,predecessor_run_id,manager_id,manager_generation,successor_id,
         successor_generation,request_key,fingerprint,basis_hash,business_dependency_hash,profile_id,
         max_cost_cents,budget_binding_id)
       SELECT gen_random_uuid(),project_id,request_id,$2,request_revision,plan_revision,task_key,
         predecessor_run_id,manager_id,manager_generation,successor_id,successor_generation,
         gen_random_uuid(),fingerprint,basis_hash,business_dependency_hash,profile_id,max_cost_cents,
         budget_binding_id
       FROM workflow_task_handovers WHERE id=$1`,
      [savedGrant.id, version + 1],
    );
    await forger.query("UPDATE workflow_requests SET version=$2 WHERE id=$1", [
      requestId,
      version + 1,
    ]);
    const forged = await forger.query(
      `INSERT INTO workflow_runs(id,request_id,plan_revision,task_key,actor_id,admitted_session_id,
         admitted_generation,request_key,fingerprint,basis_hash,business_dependency_hash,
         budget_reserved_cents,budget_binding_id,admitted_request_version)
       SELECT gen_random_uuid(),request_id,plan_revision,task_key,successor_id,'forged',
         successor_generation,gen_random_uuid(),fingerprint,basis_hash,business_dependency_hash,
         max_cost_cents,budget_binding_id,$2
       FROM workflow_task_handovers WHERE id=$1 RETURNING id`,
      [savedGrant.id, version + 2],
    );
    await forger.query("UPDATE workflow_requests SET version=$2 WHERE id=$1", [
      requestId,
      version + 2,
    ]);
    await assert.rejects(
      forger.query("UPDATE workflow_task_handovers SET accepted_run_id=$2 WHERE id=$1", [
        savedGrant.id,
        forged.rows[0].id,
      ]),
      { code: "23514", message: "Workflow handover requires a single matching successor run" },
      "A superseded grant accepted a run in direct SQL",
    );
  } finally {
    await forger.query("ROLLBACK");
    forger.release();
  }
  assert.deepEqual(await grantFacts(), [refusedGrant, savedGrant]);

  const next = admission(current);
  await json(c, "POST", acceptPath, 403, next, "FORBIDDEN");
  await json(a, "POST", acceptPath, 401, next, "UNAUTHENTICATED");
  await json(
    b,
    "POST",
    acceptPath,
    409,
    { ...next, expectedVersion: next.expectedVersion - 1 },
    "REVISION_CONFLICT",
  );
  await json(b, "POST", taskPath("continue"), 409, next, "REVISION_CONFLICT");
  await noExtraRun();

  const competing = [next, admission(current)];
  const submissions = await Promise.all(competing.map((body) => call(b, "POST", acceptPath, body)));
  assert.deepEqual(submissions.map(({ status }) => status).sort(), [202, 409]);
  const accepted = submissions.findIndex(({ status }) => status === 202);
  const { run: newRun } = await read(submissions[accepted], 202);
  await read(submissions[1 - accepted], 409, "REVISION_CONFLICT");
  assert.notEqual(newRun.id, oldRun.id);
  const completed = await observed(newRun.id, "simulated");
  assert.equal(completed.receipt.planHash, originalPlan.sha256);
  const acceptanceReplay = await json(b, "POST", acceptPath, 200, competing[accepted]);
  assert.deepEqual(acceptanceReplay.run, completed);
  await json(c, "POST", acceptPath, 403, admission(await detail(c)), "FORBIDDEN");
  const confirmed = await viewHandover(b);
  assert.equal(confirmed.status, "accepted");
  assert.equal(confirmed.grant.acceptedRunId, completed.id);
  assert.deepEqual(await grantFacts(), [
    refusedGrant,
    { ...savedGrant, accepted_run_id: completed.id },
  ]);

  const currentRun = await runFacts(completed.id);
  assert.equal(currentRun.actor_id, successor.id);
  assert.notEqual(currentRun.admitted_session_id, contained.admitted_session_id);
  assert.equal(currentRun.session_exists, true);
  const currentAuthority = await pool.query(
    "SELECT generation FROM workflow_authority_versions WHERE project_id=$1 AND user_id=$2",
    [project, successor.id],
  );
  assert.equal(currentRun.admitted_generation, currentAuthority.rows[0].generation);
  assert.equal(currentRun.basis_hash, approved);
  assert.equal(currentRun.binding, binding);
  assert.equal(currentRun.reserved, budgetMaximumCents);
  assert.equal(currentRun.spent, 50);
  assert.deepEqual(await runFacts(oldRun.id), contained);
  const final = await detail(c);
  assertShared(final);
  assert.deepEqual(final.runs, [earlier, await getRun(c, oldRun.id), siblingDone, completed]);
  assert.deepEqual(final.budget, {
    limitEur: 6,
    spentEur: 1.25,
    reservedEur: 2,
    availableEur: 2.75,
  });
  assert.deepEqual(await effects(), { runs: 4, jobs: 4, orphan_jobs: 0, admissions: 4 });
  assert.deepEqual(launched, [
    { id: earlier.id, task: "establish" },
    { id: oldRun.id, task: "continue" },
    { id: siblingDone.id, task: "sibling" },
    { id: completed.id, task: "continue" },
  ]);

  // Inject a clock-order reversal in PostgreSQL without changing the committed admission order.
  const reversed = await pool.query(
    `UPDATE workflow_runs successor SET queued_at=predecessor.queued_at-interval '1 second'
     FROM workflow_runs predecessor WHERE successor.id=$1 AND predecessor.id=$2
     RETURNING successor.queued_at<predecessor.queued_at AS timestamp_reversed,
               successor.admitted_request_version>predecessor.admitted_request_version AS causal_order`,
    [completed.id, oldRun.id],
  );
  assert.deepEqual(reversed.rows, [{ timestamp_reversed: true, causal_order: true }]);
  const afterClockConflict = await viewHandover(b);
  assert.equal(afterClockConflict.status, "accepted");
  assert.equal(afterClockConflict.canAccept, false);
  assert.deepEqual(afterClockConflict.grant, confirmed.grant);

  return {
    scope: "LOCAL",
    transport: "real PostgreSQL, HTTP and queue; held local child and synthetic executor",
    executorRevokedWhileChildAlive: true,
    capacityHeldUntilObservedChildExit: true,
    unresolvedCostRetainedCents: contained.reserved,
    previousApprovalWithDifferentAuthorAndVoterPreserved: true,
    baselineReceiptPreserved: true,
    genericAdmissionBeforeGrantDenied: true,
    wrongHumanVersionAndRetiredSessionDenied: true,
    assignmentAndBudgetSurvivedRestart: true,
    grantRefusedAfterPlanRevisionChange: true,
    grantSurvivedSiblingTaskCompletion: true,
    acceptedLineageSurvivedReversedQueueTimestamps: true,
    namedHandover: { admitted: 1, competingAcceptanceDenied: 1, replayedSameRun: true },
    admittedJobs: 4,
    observedExecutions: 4,
    externalCalls: 0,
  };
}

console.log(JSON.stringify(await runForgeLab("named-handover", exercise), null, 2));
