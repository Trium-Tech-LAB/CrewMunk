// COLLAB15: one profile saturated while a sibling profile has work, on T1's two-profile pilot
// server (E4 OpenCode first, Pi second) with a scripted loopback driver. No Go, Pi, model, key or
// money: the driver is a raw socket speaking the worker's frame protocol, and the one call it
// makes (SAT-06) is a frame, not a request.
//
// What the code guarantees, written before the recipe:
//   Capacity belongs to the server, not to a profile. A pilot server has one workflow slot and one
//   driver socket; the task's harness picks the profile only after the project and request locks,
//   and the slot is taken last in the admission transaction (reserveWorkflowSlot, after both
//   budget reservations). So while a run of either profile holds the slot, every other admission,
//   whatever its profile, is refused CAPACITY_BUSY and the transaction rolls back: no run, queue
//   job, outbox event, reservation or hold is left. One driver connects at a time, a waiting
//   driver included; a second connection is closed at once (the driver's WORKER_UNAVAILABLE). A run
//   admitted for the other profile than the connected driver's is admitted (admission cannot see
//   the driver) and the driver refuses it PROFILE_MISMATCH before any call: the run fails and
//   frees its slot. A run left unresolved by an unknown Go call frees its slot too (its hold stays
//   whole) but freezes the shared budget, so the sibling is refused BUDGET_EXHAUSTED (here through
//   the one project both profiles run in; the account cap is shared too, not tested apart).
//
// Tagged assertion text lets the fault-control bench match the guard that failed.
//   node quality/e6/profile-saturation-local.mjs
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdtemp, realpath, rm } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { buildApp } from "../../apps/api/dist/app.js";
import { setExecutionDrain } from "../../apps/api/dist/execution-maintenance.js";
import { createFixtureE3 } from "../../apps/api/dist/fixture-e3.js";
import { createGoPilotExecutor } from "../../apps/api/dist/workflow/go-pilot-executor.js";
import {
  parseGoPilotConfig,
  registerExecutionProfile,
} from "../../apps/api/dist/workflow/go-pilot.js";
import { WORKFLOW_QUEUE, WORKFLOW_QUEUE_SCHEMA } from "../../packages/domain/dist/index.js";
import { runGoPilotDriver } from "../e4/go-pilot-driver.mjs";
import { GO_MODEL } from "../e4/go-usage.mjs";
import { runForgeLab } from "../e5/forge-lab.mjs";
import { asRuleManager } from "./rule-manager.mjs";

const limit = 15_000;
const E4 = "a".repeat(64);
const PI = "c".repeat(64);
const BASE = "b".repeat(40);
const FORMAT = { [E4]: "crewmunk-go-pilot-receipt-v1", [PI]: "crewmunk-pi-go-receipt-v1" };
const MODE = { [E4]: "e4-go-pilot", [PI]: "pi-go-qualification" };
const TASKS = ["oc-1", "oc-2", "oc-3", "pi-1", "pi-2", "pi-3"];

async function until(read, matches, label) {
  const end = performance.now() + limit;
  do {
    const value = await read();
    if (matches(value)) return value;
    await wait(25);
  } while (performance.now() < end);
  assert.fail(label);
}

async function provision(pool, organizationId, projectId) {
  const [orgCap, projectCap, accountCap, binding] = Array.from({ length: 4 }, () => randomUUID());
  await setExecutionDrain(pool, true);
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    // T1: both served profiles are qualified ones; the receipt reference is a synthetic label.
    for (const [sha, mode] of [
      [E4, MODE[E4]],
      [PI, MODE[PI]],
    ]) {
      await registerExecutionProfile(c, { mode, profileSha256: sha }, GO_MODEL);
      await c.query("UPDATE execution_profiles SET receipt_ref=$2 WHERE profile_sha256=$1", [
        sha,
        `local-recipe:${sha.slice(0, 8)}`,
      ]);
    }
    await c.query(
      "UPDATE projects SET harness_default='opencode', harness_allowed=$2 WHERE id=$1",
      [projectId, ["opencode", "pi"]],
    );
    // The Pi project cap (EUR 2.50) under the one EUR 4.50 account cap.
    await c.query(
      `INSERT INTO workflow_budget_caps(id,scope,scope_id,limit_micros)
       VALUES($1,'organization',$2,10000000),($3,'project',$4,2500000),
             ($5,'account',gen_random_uuid(),4500000)`,
      [orgCap, organizationId, projectCap, projectId, accountCap],
    );
    await c.query(
      `INSERT INTO workflow_budget_bindings(id,project_id,organization_cap_id,project_cap_id,account_cap_id)
       VALUES($1,$2,$3,$4,$5)`,
      [binding, projectId, orgCap, projectCap, accountCap],
    );
    await c.query("COMMIT");
  } catch (error) {
    await c.query("ROLLBACK");
    throw error;
  } finally {
    c.release();
  }
  await setExecutionDrain(pool, false);
  return accountCap;
}

async function exercise(config, pool, clean) {
  const { projects, identities, organizationId } = await createFixtureE3(config);
  const accountCapId = await provision(pool, organizationId, projects.a);
  await pool.query("INSERT INTO project_capabilities VALUES($1,$2,'project.admit_metered_run')", [
    projects.a,
    identities.a.id,
  ]);
  const sockets = await realpath(await mkdtemp(join(tmpdir(), "cm-saturation-")));
  await chmod(sockets, 0o700);
  clean.defer(() => rm(sockets, { recursive: true, force: true }));
  const socketPath = join(sockets, "worker.sock");
  const executor = createGoPilotExecutor({ socketPath });
  await executor.listen();
  const app = buildApp(config, undefined, {
    ...config,
    simulationOnly: false,
    goPilot: parseGoPilotConfig({
      mode: MODE[E4],
      profileSha256: E4,
      maxRunCents: 450,
      secondProfile: { mode: MODE[PI], profileSha256: PI, maxRunCents: 250 },
      gitBaseSha: BASE,
      projectIds: [projects.a],
      attemptTimeoutMs: 600000,
      accountCapId,
    }),
    executor,
  });
  app.addHook("onClose", () => executor.close());
  clean.defer(() => app.close());
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });

  async function call(cookie, method, path, body) {
    const response = await fetch(origin + path, {
      method,
      headers: {
        origin: config.webOrigin,
        "x-crewmunk-csrf": "1",
        "x-crewmunk-project-representation": "3",
        ...(cookie ? { cookie } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(limit),
    });
    return { response, result: await response.json() };
  }
  async function json(cookie, method, path, status, body) {
    const { result, response } = await call(cookie, method, path, body);
    assert.equal(response.status, status, `${method} ${path}: ${result.error?.code}`);
    return result;
  }
  async function login({ id, email, password }) {
    const { result, response } = await call(undefined, "POST", "/api/e1/login", {
      email,
      password,
    });
    assert.equal(result.user.id, id);
    return response.headers
      .getSetCookie()
      .map((item) => item.split(";", 1)[0])
      .join("; ");
  }
  const [author, reviewer, ruleManager] = await Promise.all(
    [identities.a, identities.b, identities.c].map(login),
  );

  // One approved request holds every task, three per harness, each at the cost of one Go call.
  const project = `/api/e3/projects/${projects.a}`;
  const { preview } = await json(author, "POST", `${project}/submission-previews`, 201, {
    requestKey: randomUUID(),
    source: {
      kind: "direct",
      target: { kind: "unqualified" },
      title: "Profile saturation",
      objective: "Keep one profile's work from corrupting the other's",
      result: "Refusals before queue or outbox, no hold left behind",
      criteria: ["Capacity belongs to the server"],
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
  await change(author, "PUT", "triage", 200, { channel: "application", risk: "low", priority: 4 });
  await change(author, "PUT", "plan", 200, {
    plan: {
      format: "e3-plan-v1",
      budgetEur: 4,
      tasks: TASKS.map((key) => ({
        key,
        title: key,
        deliverable: "A witness edit",
        criteria: ["Stay inside the pinned profile"],
        dependencies: [],
        maxCostEur: 0.25,
        harness: key.startsWith("pi") ? "pi" : "opencode",
      })),
    },
  });
  await asRuleManager(pool, projects.a, identities.c.id, () =>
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
  await change(reviewer, "POST", "decisions", 201, {
    choice: "approve",
    basisHash: request.approvalBasisHash,
    comment: "Approve the bounded pilot tasks",
  });

  const admit = async (taskKey) => {
    const { request: view } = await json(author, "GET", detail, 200);
    return call(author, "POST", `${detail}/tasks/${taskKey}/runs`, {
      requestKey: randomUUID(),
      expectedVersion: view.version,
      planRevision: view.plan.revision,
      basisHash: view.approvalBasisHash,
    });
  };
  async function admitted(taskKey, label) {
    const { response, result } = await admit(taskKey);
    assert.equal(response.status, 202, `${label} ${taskKey} refused ${result.error?.code}`);
    return result.run.id;
  }
  const ledger = async () =>
    (
      await pool.query(
        `SELECT (SELECT count(*)::int FROM workflow_runs) AS runs,
            (SELECT count(*)::int FROM outbox_events WHERE type='workflow.run_admitted') AS admissions,
            (SELECT count(*)::int FROM ${WORKFLOW_QUEUE_SCHEMA}.job WHERE name=$1) AS jobs,
            (SELECT count(*)::int FROM workflow_reservations) AS slots,
            (SELECT COALESCE(sum(budget_reserved_cents),0)::int FROM workflow_runs WHERE budget_spent_cents IS NULL) AS held_cents,
            (SELECT count(*)::int FROM workflow_effect_intents) AS intents`,
        [WORKFLOW_QUEUE],
      )
    ).rows[0];
  const facts = async (runId) =>
    (
      await pool.query(
        `SELECT run.state, run.reason, run.receipt, run.execution_mode AS mode,
            run.execution_profile_sha256 AS profile, run.lease_owner AS owner,
            run.lease_generation AS generation, run.budget_reserved_cents AS held,
            run.budget_spent_cents AS spent, run.budget_review_required AS review,
            slot.resource, job.state AS job_state
         FROM workflow_runs run LEFT JOIN workflow_reservations slot ON slot.run_id=run.id
         JOIN ${WORKFLOW_QUEUE_SCHEMA}.job job ON job.id=run.id AND job.name=$2
         WHERE run.id=$1`,
        [runId, WORKFLOW_QUEUE],
      )
    ).rows[0];
  const ended = (runId, label) =>
    until(
      () => facts(runId),
      (run) => !["queued", "running"].includes(run.state) && run.job_state === "completed",
      label,
    );
  async function refuse(taskKey, code, label) {
    const before = await ledger();
    const { response, result } = await admit(taskKey);
    assert.equal(
      `${response.status} ${result.error?.code}`,
      `409 ${code}`,
      `${label} ${taskKey} was not refused ${code}`,
    );
    assert.deepEqual(await ledger(), before, `${label} ${taskKey} left rows behind its refusal`);
    const { request: view } = await json(author, "GET", detail, 200);
    assert.equal(
      view.runs.some((run) => run.taskKey === taskKey),
      false,
      `${label} ${taskKey} has a run`,
    );
  }

  // The scripted driver: a raw socket on the worker's private socket, frames in and out.
  async function scriptedDriver() {
    const socket = createConnection(socketPath);
    await once(socket, "connect");
    clean.defer(() => socket.destroy());
    const frames = [];
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buffer += chunk;
      for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
        frames.push(JSON.parse(buffer.slice(0, end)));
        buffer = buffer.slice(end + 1);
      }
    });
    const send = (frame) => socket.write(`${JSON.stringify(frame)}\n`);
    const next = (type, label) =>
      until(
        async () => {
          const index = frames.findIndex((frame) => frame.type === type);
          return index < 0 ? undefined : frames.splice(index, 1)[0];
        },
        (frame) => frame !== undefined,
        `${label} no ${type} frame`,
      );
    return {
      socket,
      frames,
      next,
      send,
      finish: (profile, runId, calls = []) =>
        send({
          type: "finished",
          receipt: {
            format: FORMAT[profile],
            attemptId: runId,
            attemptStatus: "finished",
            calls,
            reconciliation: { consistent: true },
          },
        }),
    };
  }
  // A second driver's start: the real driver on the same socket. It answers WORKER_UNAVAILABLE
  // when the worker closes it, and would otherwise wait for a start frame: bounded here.
  async function secondDriver(profileSha256, label) {
    const outcome = await Promise.race([
      runGoPilotDriver({ socketPath, profileSha256 }),
      wait(2000, "ACCEPTED"),
    ]);
    assert.deepEqual(
      outcome,
      { status: "STOP", reason: "WORKER_UNAVAILABLE" },
      `${label} a second driver was accepted while one was connected`,
    );
  }
  const closed = (driver, label) =>
    until(
      async () => driver.socket.closed,
      Boolean,
      `${label} the worker did not end the finished run's socket`,
    );

  // SAT-01: a driver waiting for a run keeps the server's one driver slot.
  const oc = await scriptedDriver();
  await wait(100);
  await secondDriver(PI, "SAT-01");
  assert.equal(oc.socket.destroyed, false, "SAT-01 the waiting driver was dropped");

  // The OpenCode profile saturates the server: its run holds the one slot and the one driver.
  const holder = await admitted("oc-1", "SAT-02");
  const start = await oc.next("start", "SAT-02");
  assert.deepEqual(
    { runId: start.runId, task: start.taskKey, profile: start.profileSha256 },
    { runId: holder, task: "oc-1", profile: E4 },
    "SAT-02 the start frame",
  );
  const held = await facts(holder);
  assert.deepEqual(
    { state: held.state, mode: held.mode, profile: held.profile, held: held.held },
    { state: "running", mode: MODE[E4], profile: E4, held: 25 },
    "SAT-02 the holder is not a running E4 run",
  );
  assert(held.resource && held.owner, "SAT-02 the holder has no slot");
  const saturated = await ledger();
  assert.deepEqual(
    saturated,
    { runs: 1, admissions: 1, jobs: 1, slots: 1, held_cents: 25, intents: 0 },
    "SAT-02 ledger of the saturated server",
  );

  // SAT-02: capacity is the server's: the same profile's next task and the sibling profile's task
  // get the same refusal, before queue and outbox, and the holder's run is untouched.
  // What the sibling's task shows while the slot is held: observed, not asserted (see limits).
  const shown = (await json(author, "GET", detail, 200)).request.taskEligibility.find(
    ({ taskKey }) => taskKey === "pi-1",
  );
  await refuse("oc-2", "CAPACITY_BUSY", "SAT-02");
  await refuse("pi-1", "CAPACITY_BUSY", "SAT-02");
  assert.deepEqual(await facts(holder), held, "SAT-02 a refusal touched the holder's run");
  assert.deepEqual(await ledger(), saturated, "SAT-02 ledger after the refusals");

  // SAT-03: while the run is in hand, a second driver is refused the same way.
  await secondDriver(PI, "SAT-03");
  assert.deepEqual(await facts(holder), held, "SAT-03 a refused driver touched the holder's run");
  assert.deepEqual(oc.frames, [], "SAT-03 the holder's driver heard from the refused one");

  // SAT-04: the holder finishes: its slot and driver go, and the sibling profile's refused task
  // is admitted next, on its own profile, through its own driver.
  oc.finish(E4, holder);
  const done = await ended(holder, "SAT-04 the holder did not end");
  assert.deepEqual(
    { state: done.state, kind: done.receipt?.kind, goCalls: done.receipt?.goCalls },
    { state: "completed", kind: MODE[E4], goCalls: 0 },
    "SAT-04 the holder's outcome",
  );
  assert.equal(done.resource, null, "SAT-04 the finished run kept the slot");
  await closed(oc, "SAT-04");
  const pi = await scriptedDriver();
  await wait(100);
  const sibling = await admitted("pi-1", "SAT-04");
  const piStart = await pi.next("start", "SAT-04");
  assert.deepEqual(
    { runId: piStart.runId, task: piStart.taskKey, profile: piStart.profileSha256 },
    { runId: sibling, task: "pi-1", profile: PI },
    "SAT-04 the sibling's start frame",
  );
  pi.finish(PI, sibling);
  const piDone = await ended(sibling, "SAT-04 the sibling did not end");
  assert.deepEqual(
    { state: piDone.state, mode: piDone.mode, profile: piDone.profile, kind: piDone.receipt?.kind },
    { state: "completed", mode: MODE[PI], profile: PI, kind: MODE[PI] },
    "SAT-04 the sibling's outcome",
  );
  assert.equal(piDone.resource, null, "SAT-04 the sibling kept the slot");
  await closed(pi, "SAT-04");
  assert.deepEqual(
    await ledger(),
    { runs: 2, admissions: 2, jobs: 2, slots: 0, held_cents: 0, intents: 0 },
    "SAT-04 ledger after both runs",
  );

  // SAT-05: a run for the sibling profile reaches a driver of the saturated one. It is admitted
  // (admission cannot see the driver), the driver refuses it before any call, the run fails with
  // nothing sent and no slot kept, and the next OpenCode task runs on a fresh driver.
  const wrong = runGoPilotDriver({ socketPath, profileSha256: E4 }).catch((error) => ({
    threw: error.code ?? error.message,
  }));
  await wait(100);
  const mismatched = await admitted("pi-2", "SAT-05");
  assert.deepEqual(
    await Promise.race([wrong, wait(5000, { hung: true })]),
    { status: "STOP", reason: "PROFILE_MISMATCH" },
    "SAT-05 the driver of another profile began",
  );
  const failed = await ended(mismatched, "SAT-05 the mismatched run did not end");
  assert.deepEqual(
    {
      state: failed.state,
      reason: failed.reason,
      receipt: failed.receipt,
      resource: failed.resource,
      spent: failed.spent,
    },
    { state: "failed", reason: "EXECUTION_FAILED", receipt: null, resource: null, spent: 0 },
    "SAT-05 the mismatched run",
  );
  assert.equal((await ledger()).intents, 0, "SAT-05 a call was recorded");
  assert.equal((await ledger()).slots, 0, "SAT-05 the failed run kept the slot");
  await wait(200);
  const again = await scriptedDriver();
  await wait(100);
  const retry = await admitted("oc-2", "SAT-05");
  await again.next("start", "SAT-05");
  again.finish(E4, retry);
  assert.equal((await ended(retry, "SAT-05 the next run did not end")).state, "completed");
  await closed(again, "SAT-05");

  // SAT-06: a call of unknown outcome on the saturated profile leaves its run unresolved, and
  // the sibling is refused too, explicitly, with no row behind the refusal.
  const last = await scriptedDriver();
  await wait(100);
  const unresolved = await admitted("oc-3", "SAT-06");
  await last.next("start", "SAT-06");
  const callId = randomUUID();
  last.send({ type: "authorize", callId, requestId: 1 });
  assert.equal((await last.next("grant", "SAT-06")).callId, callId, "SAT-06 call not granted");
  last.send({ type: "outcome", callId, requestId: 2, outcome: "unknown" });
  await last.next("recorded", "SAT-06");
  last.finish(E4, unresolved, [{ outcome: "unknown" }]);
  const stuck = await ended(unresolved, "SAT-06 the unresolved run did not end");
  assert.deepEqual(
    { state: stuck.state, reason: stuck.reason, review: stuck.review, receipt: stuck.receipt },
    { state: "uncertain", reason: "RECOVERY_REQUIRED", review: true, receipt: null },
    "SAT-06 the unknown call did not leave the run unresolved",
  );
  await closed(last, "SAT-06");
  assert.equal(stuck.resource, null, "SAT-06 the unresolved run kept the slot");
  const frozen = await ledger();
  assert.equal(frozen.slots, 0, "SAT-06 a slot is still reserved");
  const { request: view } = await json(author, "GET", detail, 200);
  const sibling3 = view.taskEligibility.find(({ taskKey }) => taskKey === "pi-3");
  assert.deepEqual(
    sibling3?.blockedReasons,
    ["SHARED_BUDGET_FROZEN"],
    "SAT-06 the sibling's eligibility does not say why",
  );
  const refusal = await admit("pi-3");
  assert.equal(
    `${refusal.response.status} ${refusal.result.error?.code}`,
    "409 BUDGET_EXHAUSTED",
    "SAT-06 the sibling was not refused",
  );
  assert.deepEqual(await ledger(), frozen, "SAT-06 the refusal left rows behind");

  return {
    scope: "LOCAL/SYNTHETIC",
    case: "COLLAB15",
    infrastructure:
      "Disposable PostgreSQL 18, real pg-boss, one two-profile pilot server, raw driver sockets",
    driverSlot: "SAT-01 SAT-03 refused WORKER_UNAVAILABLE",
    siblingEligibilityWhileSaturated: shown,
    saturated: { ledger: saturated },
    sat06: {
      eligibility: sibling3,
      refusal: refusal.result.error?.code,
      stuck: { state: stuck.state, held: stuck.held, resource: stuck.resource },
      ledger: frozen,
    },
    providerCalls: 0,
  };
}

console.log(JSON.stringify(await runForgeLab("profile-saturation", exercise), null, 2));
