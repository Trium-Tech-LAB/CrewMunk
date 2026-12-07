import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { buildApp } from "../../apps/api/dist/app.js";
import { setExecutionDrain } from "../../apps/api/dist/execution-maintenance.js";
import { createFixtureE3 } from "../../apps/api/dist/fixture-e3.js";
import { createGitHubReader } from "../../apps/api/dist/workflow/git-reader.js";
import { WorkflowWorker, deterministicExecutor } from "../../apps/api/dist/workflow/worker.js";
import { WORKFLOW_QUEUE, WORKFLOW_QUEUE_SCHEMA } from "../../packages/domain/dist/index.js";
import { runForgeLab } from "../e5/forge-lab.mjs";
import { asRuleManager } from "./rule-manager.mjs";

const abortBoundMs = 3000;

async function until(promise, timeout = 8000) {
  const timedOut = Symbol("timeout");
  const value = await Promise.race([promise, wait(timeout, timedOut, { ref: false })]);
  assert.notEqual(value, timedOut, "The expected execution observation did not arrive");
  return value;
}

async function exercise(config, pool, clean) {
  const { projects, identities, organizationId } = await createFixtureE3(config);
  // The plan author keeps plan-management rights. Only the three explicit admissions may run.
  const manualOnly = await pool.query(
    `DELETE FROM project_capabilities
     WHERE project_id=$1 AND user_id=$2 AND capability='project.admit_recipe'`,
    [projects.a, identities.a.id],
  );
  assert.equal(manualOnly.rowCount, 1);
  const [orgCap, projectCap, accountCap, account, binding] = Array.from({ length: 5 }, () =>
    randomUUID(),
  );
  await setExecutionDrain(pool, true);
  await pool.query(
    `INSERT INTO workflow_budget_caps(id,scope,scope_id,limit_micros)
     VALUES ($1,'organization',$2,6000000),($3,'project',$4,5000000),($5,'account',$6,4000000)`,
    [orgCap, organizationId, projectCap, projects.a, accountCap, account],
  );
  await pool.query(
    `INSERT INTO workflow_budget_bindings(id,project_id,organization_cap_id,project_cap_id,account_cap_id)
     VALUES ($1,$2,$3,$4,$5)`,
    [binding, projects.a, orgCap, projectCap, accountCap],
  );
  await setExecutionDrain(pool, false);

  async function accounting(id) {
    const { rows } = await pool.query(
      `SELECT run.state,run.reason,run.receipt,run.budget_binding_id AS binding,
             run.budget_reserved_cents AS reserved,run.budget_spent_cents AS spent,
             run.local_dispatch_generation AS dispatched,run.local_stopped_at IS NOT NULL AS stopped,
             request.version AS request_version,
             EXISTS(SELECT FROM session WHERE id=run.admitted_session_id) AS session_current,
             EXISTS(SELECT FROM workflow_reservations WHERE run_id=run.id) AS slot,
             (SELECT count(*)::int FROM outbox_events
               WHERE event_key='workflow.run_terminal:'||run.id::text) AS terminal_events
      FROM workflow_runs run JOIN workflow_requests request ON request.id=run.request_id
      WHERE run.id=$1`,
      [id],
    );
    return rows[0];
  }

  const held = () => ({
    active: Promise.withResolvers(),
    observed: Promise.withResolvers(),
    release: Promise.withResolvers(),
  });
  const attempt = held();
  const cancelled = held();
  const controls = new Map([
    ["held", attempt],
    ["cancel-after-revoke", cancelled],
  ]);
  const monitorBlocked = Promise.withResolvers();
  const releaseMonitor = Promise.withResolvers();
  const original = WorkflowWorker.prototype.monitorActive;
  let pauseMonitor = false;
  WorkflowWorker.prototype.monitorActive = async function (...args) {
    if (pauseMonitor) {
      monitorBlocked.resolve(args[0]);
      await releaseMonitor.promise;
    }
    return original.apply(this, args);
  };
  clean.defer(() => {
    WorkflowWorker.prototype.monitorActive = original;
  });
  const started = [];
  const executor = {
    ...deterministicExecutor,
    async run(input, signal) {
      started.push(input.task.key);
      const gate = controls.get(input.task.key);
      if (!gate) return deterministicExecutor.run(input, signal);
      const capture = () => {
        const at = performance.now();
        gate.observed.resolve(accounting(input.runId).then((state) => ({ at, state })));
      };
      signal.addEventListener("abort", capture, { once: true });
      try {
        gate.active.resolve(input.runId);
        await gate.release.promise;
        return { text: "A stale local output", costCents: 75 };
      } finally {
        signal.removeEventListener("abort", capture);
      }
    },
  };
  const app = buildApp(config, undefined, {
    ...config,
    executor,
    gitReader: createGitHubReader(undefined, async () => assert.fail("Loopback fixture only")),
  });
  clean.defer(() => app.close());
  clean.defer(() => {
    releaseMonitor.resolve();
    for (const gate of controls.values()) gate.release.resolve();
  });
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  async function call(cookie, method, path, status, fields) {
    const response = await fetch(origin + path, {
      method,
      headers: {
        origin: config.webOrigin,
        "x-crewmunk-csrf": "1",
        ...(cookie ? { cookie } : {}),
        ...(fields === undefined ? {} : { "content-type": "application/json" }),
      },
      body: fields === undefined ? undefined : JSON.stringify(fields),
      signal: AbortSignal.timeout(8000),
    });
    const body = await response.json();
    assert.equal(response.status, status, JSON.stringify(body));
    return { body, response };
  }
  const json = async (...args) => (await call(...args)).body;
  async function login({ id, email, password }) {
    const { body, response } = await call(undefined, "POST", "/api/e1/login", 200, {
      email,
      password,
    });
    assert.equal(body.user.id, id);
    return response.headers
      .getSetCookie()
      .map((item) => item.split(";", 1)[0])
      .join("; ");
  }
  const [author, admittedSession, freshSession] = await Promise.all(
    [identities.a, identities.b, identities.b].map(login),
  );
  assert.notEqual(admittedSession, freshSession);
  const project = `/api/e3/projects/${projects.a}`;
  const { preview } = await json(author, "POST", `${project}/submission-previews`, 201, {
    requestKey: randomUUID(),
    source: {
      kind: "direct",
      target: { kind: "unqualified" },
      title: "Observe active logout",
      objective: "Stop the live local attempt when its exact session ends",
      result: "A fenced output and accurate late cost",
      criteria: ["Retain capacity until the executor ends"],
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
  const path = `${project}/requests/${request.id}`;
  const read = async () => (await json(freshSession, "GET", path, 200)).request;
  async function change(cookie, method, route, status, fields) {
    ({ request } = await json(cookie, method, `${path}/${route}`, status, {
      requestKey: randomUUID(),
      expectedVersion: request.version,
      ...fields,
    }));
  }
  await change(author, "PUT", "triage", 200, { channel: "application", risk: "low", priority: 2 });
  // D16: the rule precedes the plan, whose author may not set it afterwards.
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
      budgetEur: 6,
      tasks: ["held", "independent", "cancel-after-revoke"].map((key) => ({
        key,
        title: key,
        deliverable: "An audited local result",
        criteria: ["Preserve prior accounting"],
        dependencies: [],
        maxCostEur: 2,
      })),
    },
  });
  const {
    rows: [delegation],
  } = await pool.query(
    `SELECT delegated_session_id, delegated_generation
     FROM workflow_plans WHERE request_id=$1 AND revision=$2`,
    [request.id, request.plan.revision],
  );
  assert.deepEqual(delegation, { delegated_session_id: null, delegated_generation: null });
  await change(freshSession, "POST", "decisions", 201, {
    basisHash: request.approvalBasisHash,
    choice: "approve",
    comment: "Approve this bounded local simulation",
  });
  async function admit(cookie, key, status, view = request) {
    return json(cookie, "POST", `${path}/tasks/${key}/runs`, status, {
      expectedVersion: view.version,
      basisHash: view.approvalBasisHash,
      planRevision: view.plan.revision,
      requestKey: randomUUID(),
    });
  }
  async function stopObserved(id) {
    const deadline = performance.now() + 5000;
    do {
      const state = await accounting(id);
      if (state.stopped) return state;
      await wait(25);
    } while (performance.now() < deadline);
    assert.fail("The local stop witness did not commit");
  }
  async function waitForQueueAcknowledgement(id) {
    const deadline = performance.now() + 5000;
    do {
      const {
        rows: [job],
      } = await pool.query(
        `SELECT state FROM ${WORKFLOW_QUEUE_SCHEMA}.job WHERE name=$1 AND id=$2`,
        [WORKFLOW_QUEUE, id],
      );
      if (job?.state === "completed") return;
      assert.equal(job?.state, "active", "The settled run entered an unexpected queue state");
      await wait(25);
    } while (performance.now() < deadline);
    assert.fail("The queue did not acknowledge the settled run");
  }
  const { run } = await admit(admittedSession, "held", 202);
  assert.equal(await until(attempt.active.promise), run.id);
  const before = await accounting(run.id);
  assert.match(before.dispatched, /^[1-9]\d*$/);
  assert.equal(before.state, "running");
  assert.equal(before.slot, true);
  assert.equal(before.stopped, false);
  assert.equal(before.binding, binding);
  const logoutStarted = performance.now();
  assert.equal((await json(admittedSession, "POST", "/api/e1/logout", 200, {})).signedOut, true);
  const { at, state: stopping } = await until(attempt.observed.promise, abortBoundMs);
  assert(at - logoutStarted < abortBoundMs);
  assert.deepEqual(stopping, {
    ...before,
    state: "failed",
    // COLLAB17 (CLR-B11): the member's authority is unchanged; only the admitted session ended.
    reason: "SESSION_ENDED",
    receipt: null,
    reserved: 200,
    spent: null,
    session_current: false,
    terminal_events: 1,
    request_version: before.request_version + 1,
  });
  // Exercise the recycle path without waiting for the normal lease to elapse.
  await pool.query(
    "UPDATE workflow_reservations SET lease_until=clock_timestamp()-interval '1 second' WHERE run_id=$1",
    [run.id],
  );
  const denial = await admit(freshSession, "independent", 409, await read());
  assert.equal(denial.error.code, "CAPACITY_BUSY");
  assert.deepEqual(await accounting(run.id), stopping);
  assert.deepEqual(started, ["held"]);

  attempt.release.resolve();
  const contained = await stopObserved(run.id);
  assert.deepEqual(contained, {
    ...stopping,
    stopped: true,
    slot: false,
    spent: 75,
    request_version: stopping.request_version + 1,
  });
  await waitForQueueAcknowledgement(run.id);
  const next = await admit(freshSession, "independent", 202, await read());
  assert.notEqual(next.run.id, run.id);
  const nextStopped = await stopObserved(next.run.id);
  assert.equal(nextStopped.state, "simulated");
  assert.equal(nextStopped.slot, false);
  await waitForQueueAcknowledgement(next.run.id);

  // Delay only the second active probe to deterministically make the user cancellation win.
  pauseMonitor = true;
  const laterSession = await login(identities.b);
  const later = await admit(laterSession, "cancel-after-revoke", 202, await read());
  assert.equal(await until(cancelled.active.promise), later.run.id);
  assert.equal(await until(monitorBlocked.promise), later.run.id);
  assert.equal((await json(laterSession, "POST", "/api/e1/logout", 200, {})).signedOut, true);
  const stoppedByCommand = await json(
    freshSession,
    "POST",
    `${path}/runs/${later.run.id}/cancel`,
    200,
    { requestKey: randomUUID() },
  );
  assert.equal(stoppedByCommand.run.state, "failed");
  assert.equal(
    stoppedByCommand.run.reason,
    "SESSION_ENDED",
    "SESSION-02 a logout recorded an authority change",
  );
  releaseMonitor.resolve();
  await until(cancelled.observed.promise);
  cancelled.release.resolve();
  assert.equal((await stopObserved(later.run.id)).terminal_events, 1);
  const handover = await json(
    freshSession,
    "GET",
    `${path}/tasks/cancel-after-revoke/handover`,
    200,
  );
  assert.equal(handover.status, "not_required", "SESSION-02 a logout suspended the task");
  // The same member starts an explicit new attempt under a fresh session and current generation.
  const renewed = await admit(freshSession, "cancel-after-revoke", 202, await read());
  assert.notEqual(renewed.run.id, later.run.id);
  const renewedStopped = await stopObserved(renewed.run.id);
  assert.equal(renewedStopped.state, "simulated");
  assert.equal(renewedStopped.session_current, true);
  assert.deepEqual(started, ["held", "independent", "cancel-after-revoke", "cancel-after-revoke"]);

  return {
    level: "LOCAL",
    observed: {
      control: "HTTP logout of admitted session",
      healthySiblingSession: true,
      abortAfterTerminalCommit: true,
      abortMsFromLogoutRequest: Math.round(at - logoutStarted),
      abortBoundMs,
      sessionEndRecordedApartFromAuthorityChange: true,
      sameMemberNewAttemptAfterLogout: true,
      expiredSlotDeniedBeforeStop: true,
      publishedContainmentVersion: contained.request_version,
      acknowledgedBeforeNextAdmission: 2,
      freshAdmissionAfterMatchedStop: true,
      reservationCentsBeforeObservation: 200,
      observedLateCostCents: 75,
      staleReceiptPublished: false,
      terminalEvents: contained.terminal_events,
    },
    limits:
      "Single trusted in-process local recipe. Child exit is exercised by the handover fixture.",
  };
}

console.log(JSON.stringify(await runForgeLab("active-revocation", exercise), null, 2));
