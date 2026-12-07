// COLLAB06/COLLAB09/COLLAB12 worker progress (CLR-B4, CLR-B7, CLR-B9). One worker and two execution slots:
// 1. a real pilot GET against a stalled target, which holds the project row lock across its
//    read, never aborts a healthy active run (CLR-B4 b, PILOT-GET);
// 2. a run cancelled after its effect was observed keeps its whole reservation until the local
//    stop witness, and the executor's late cost is added to the observed effect cost (CLR-B7);
// 3. an executor's own auxiliary cost alongside an observed effect is settled, not dropped;
// 3b. a user cancellation while an effect intent is only prepared never sends it and keeps the
//    slot until the stop witness (CLR-B9 b, PREPARED-CANCEL);
// 4. a user cancellation while an effect is sending keeps its request on record, signals the
//    executor before the reply and keeps the unknown effect and its commitment;
// 5. an uncovered breach of the shared caps freezes new admissions but never discards a
//    sibling that was admitted within budget before it, while scene 4's effect outcome is still
//    unknown and keeps its commitment on the same caps (COLLAB09 delayed outcome, DELAYED-01).
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { buildApp } from "../../apps/api/dist/app.js";
import { setExecutionDrain } from "../../apps/api/dist/execution-maintenance.js";
import { createFixtureE3 } from "../../apps/api/dist/fixture-e3.js";
import { deterministicExecutor } from "../../apps/api/dist/workflow/worker.js";
import { runForgeLab } from "../e5/forge-lab.mjs";
import { asRuleManager } from "./rule-manager.mjs";

const limit = 12_000;
// observePilot gives up on a silent target after 3 s (six 500 ms monitor periods). The GET must
// last nearly that long, and still hold the project row lock past five and a half periods.
const minimumHoldMs = 2900;
const lateProbeMs = 2750;
const targetId = "worker-progress-witness";
const effectCents = 12;
const digest = (value) => createHash("sha256").update(value).digest("hex");

async function within(promise, label) {
  const expired = Symbol(label);
  const result = await Promise.race([promise, wait(limit, expired, { ref: false })]);
  assert.notEqual(result, expired, label);
  return result;
}

async function until(read, matches, label) {
  const end = performance.now() + limit;
  do {
    const value = await read();
    if (matches(value)) return value;
    await wait(25);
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
       VALUES ($1,'organization',$2,10000000),($3,'project',$4,10000000),($5,'account',$6,10000000)`,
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

function gate() {
  return { entered: Promise.withResolvers(), release: Promise.withResolvers() };
}

async function exercise(config, pool, clean) {
  const { projects, identities, organizationId } = await createFixtureE3(config);
  const projectId = projects.a;
  await provision(pool, organizationId, projectId);
  // The plan author cannot auto-admit; the reviewer admits each run explicitly.
  await pool.query(
    "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability='project.admit_recipe'",
    [projectId, identities.a.id],
  );
  const steady = gate();
  const sending = gate();
  const lateCost = gate();
  const overrun = gate();
  const prepared = gate();
  const preparedStop = Promise.withResolvers();
  const preparedDispatch = Promise.withResolvers();
  let holdPrepared = false;
  const effectStarted = Promise.withResolvers();
  const releaseEffect = Promise.withResolvers();
  const signals = new Map();
  const writes = [];
  // Set while an executor dispatches an effect that the target acknowledges at this cost.
  let acknowledgedCents;
  for (const g of [steady, sending, lateCost, overrun, prepared])
    clean.defer(() => g.release.resolve());
  clean.defer(() => preparedStop.resolve());
  clean.defer(() => releaseEffect.resolve());
  const executor = {
    ...deterministicExecutor,
    async run(input, signal, effect) {
      signal.throwIfAborted();
      const task = input.task.key;
      signals.set(task, signal);
      if (task === "steady") {
        steady.entered.resolve(input.runId);
        await steady.release.promise;
        signal.throwIfAborted();
        return { text: "Healthy run completed under a held project lock", costCents: 7 };
      }
      if (task === "sending") {
        const envelopeId = await effect.reserve({ key: "sending-child", maxCents: 40 });
        const dispatched = effect.dispatch({ key: "held", envelopeId, maxCents: 30 });
        sending.entered.resolve({ dispatched: Promise.allSettled([dispatched]) });
        await sending.release.promise;
        return { text: "A result after cancellation must not be admitted", costCents: 0 };
      }
      if (task === "prepared") {
        const envelopeId = await effect.reserve({ key: "prepared-child", maxCents: 40 });
        const [outcome] = await Promise.allSettled([
          effect.dispatch({ key: "held-prepared", envelopeId, maxCents: 30 }),
        ]);
        preparedDispatch.resolve(outcome);
        await preparedStop.promise;
        return { text: "A result after a cancel before send", costCents: 3 };
      }
      if (task === "late-cost" || task === "auxiliary") {
        const envelopeId = await effect.reserve({ key: `${task}-child`, maxCents: 40 });
        acknowledgedCents = effectCents;
        const observed = await effect.dispatch({ key: task, envelopeId, maxCents: 30 });
        acknowledgedCents = undefined;
        assert.equal(observed?.costCents, effectCents);
        if (task === "auxiliary") return { text: "Model calls beside the effect", costCents: 5 };
        lateCost.entered.resolve(input.runId);
        await lateCost.release.promise;
        // The executor reports its own model cost after the user's cancellation.
        return { text: "A late result after cancellation", costCents: 9 };
      }
      if (task === "overrun") {
        overrun.entered.resolve(input.runId);
        await overrun.release.promise;
        return { text: "A known overrun", costCents: 150 };
      }
      if (task === "sibling") return { text: "Sibling within its own reservation", costCents: 20 };
      throw new Error(`Unexpected execution of ${task}`);
    },
  };
  const adapter = {
    targetId,
    bindingSha256: digest("worker-progress-fixture"),
    async start(command) {
      writes.push(command.id);
      if (acknowledgedCents !== undefined)
        return { ...command, receiptHash: digest(command.id), costCents: acknowledgedCents };
      effectStarted.resolve(command.id);
      await releaseEffect.promise;
      throw new Error("Acknowledgement lost after remote acceptance");
    },
    async observe() {
      assert.fail("The worker progress fixture never reconciles");
    },
    // Holds the dispatcher once between the committed 'prepared' intent and its send.
    async afterPrepare(intentId) {
      if (!holdPrepared) return;
      holdPrepared = false;
      prepared.entered.resolve(intentId);
      await prepared.release.promise;
    },
  };
  // A pilot target that accepts the read and never answers (B4b).
  const stalled = Promise.withResolvers();
  const pilotTarget = createServer((request) => stalled.resolve(request.method));
  clean.defer(async () => {
    const closed = new Promise((resolve) => pilotTarget.close(resolve));
    pilotTarget.closeAllConnections();
    await closed;
  });
  pilotTarget.listen(0, "127.0.0.1");
  await once(pilotTarget, "listening");
  const pilotRoot = join(config.stateRoot, "local-pilot");
  await mkdir(pilotRoot, { mode: 0o700 });
  const key = () => randomBytes(32).toString("base64url");
  await writeFile(
    join(pilotRoot, "pilot.json"),
    JSON.stringify({
      id: randomUUID(),
      port: pilotTarget.address().port,
      controlKey: key(),
      projects: { [projectId]: { branch: "main", operators: [identities.b.id], readKey: key() } },
    }),
    { flag: "wx", mode: 0o600 },
  );
  const priorPilot = process.env.CREWMUNK_PILOT_DIR;
  process.env.CREWMUNK_PILOT_DIR = pilotRoot;
  clean.defer(() => {
    if (priorPilot === undefined) Reflect.deleteProperty(process.env, "CREWMUNK_PILOT_DIR");
    else process.env.CREWMUNK_PILOT_DIR = priorPilot;
  });
  // The pilot GET reads only projects with a Git origin, which requires an idea brief.
  await pool.query(
    `INSERT INTO project_idea_briefs(project_id,created_by,creation_key,creation_fingerprint,content)
     VALUES($1,$2,$3,$4,'{}')`,
    [projectId, identities.a.id, randomUUID(), digest("worker-progress-origin")],
  );
  await pool.query("INSERT INTO project_git_origins(project_id,origin) VALUES($1,$2)", [
    projectId,
    JSON.stringify({
      repository: "fixture/worker-progress",
      repositoryId: "1",
      visibility: "private",
      branch: "main",
      sha: digest("worker-progress-base").slice(0, 40),
      rootEntries: ["index.html"],
      scripts: [],
      manifest: "absent",
      truncated: false,
    }),
  ]);
  const app = buildApp(config, undefined, {
    ...config,
    // Parallel mode admits a second slot; this single worker still runs one job at a time.
    parallelWorkers: true,
    executor,
    localEffects: adapter,
    gitReader: {
      async canReadOrigin(org, _origin, actor) {
        return org === organizationId && actor === identities.b.id;
      },
      async branches() {
        assert.fail("The pilot GET never reads branches");
      },
    },
  });
  clean.defer(() => app.close());
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });

  async function json(cookie, method, path, status, body, code) {
    const response = await fetch(origin + path, {
      method,
      headers: {
        origin: config.webOrigin,
        "x-crewmunk-csrf": "1",
        ...(cookie ? { cookie } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(limit),
    });
    const result = await response.json();
    assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(result)}`);
    if (code) assert.equal(result.error?.code, code);
    return result;
  }
  async function login({ id, email, password }) {
    const response = await fetch(`${origin}/api/e1/login`, {
      method: "POST",
      headers: {
        origin: config.webOrigin,
        "x-crewmunk-csrf": "1",
        "content-type": "application/json",
      },
      body: JSON.stringify({ email, password }),
    });
    assert.equal((await response.json()).user.id, id);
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
      title: "Keep unrelated work progressing",
      objective: "Abort work only on a real change and keep cancellation on record",
      result: "An attributable ledger for every attempt",
      criteria: ["Freeze new admissions, not admitted work, after a breach"],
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
  const task = (key, maxCostEur) => ({
    key,
    maxCostEur,
    title: key,
    deliverable: "A local accounting record",
    criteria: ["Use the current authorization and budget"],
    dependencies: [],
  });
  await change(author, "PUT", "triage", 200, { channel: "application", risk: "low", priority: 3 });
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
      budgetEur: 10,
      tasks: [
        task("steady", 0.5),
        task("sending", 1),
        task("prepared", 1),
        task("late-cost", 1),
        task("auxiliary", 1),
        task("overrun", 1),
        task("sibling", 0.5),
        task("frozen", 0.1),
      ],
    },
  });
  await change(reviewer, "POST", "decisions", 201, {
    basisHash: request.approvalBasisHash,
    choice: "approve",
    comment: "Approve the local worker progress schedule",
  });
  const view = async () => (await json(reviewer, "GET", detail, 200)).request;
  async function admit(key, status, code) {
    const v = await view();
    return json(
      reviewer,
      "POST",
      `${detail}/tasks/${key}/runs`,
      status,
      {
        requestKey: randomUUID(),
        expectedVersion: v.version,
        planRevision: v.plan.revision,
        basisHash: v.approvalBasisHash,
      },
      code,
    );
  }
  async function facts(runId) {
    const {
      rows: [row],
    } = await pool.query(
      `SELECT run.state, run.reason, run.receipt IS NOT NULL AS receipt,
              run.budget_reserved_cents AS held, run.budget_spent_cents AS spent,
              run.budget_review_required AS review, run.local_stopped_at IS NOT NULL AS stopped,
              slot.resource IS NOT NULL AS slot
       FROM workflow_runs run LEFT JOIN workflow_reservations slot ON slot.run_id=run.id
       WHERE run.id=$1`,
      [runId],
    );
    return row;
  }
  const settled = (runId, label) =>
    until(
      () => facts(runId),
      (row) => !["queued", "running"].includes(row.state) && row.stopped && !row.slot,
      label,
    );

  // 1. The reviewer's pilot GET reads a target that never answers. It holds the project row
  //    FOR UPDATE across that read, probed at its start and again just before its 3 s observe
  //    timeout. The healthy run is not aborted and completes (B4b: the real GET, not an emulated
  //    lock).
  const { run: steadyRun } = await admit("steady", 202);
  assert.equal(await within(steady.entered.promise, "The steady run did not start"), steadyRun.id);
  const getStarted = performance.now();
  const pilotGet = json(reviewer, "GET", `${project}/pilot`, 200);
  assert.equal(
    await within(
      Promise.race([stalled.promise, pilotGet.then(() => "returned")]),
      "PILOT-GET-00 The pilot GET never reached its target",
    ),
    "GET",
  );
  const reached = performance.now();
  async function lockedNow(message) {
    const probe = await pool.connect();
    try {
      await probe.query("BEGIN");
      await assert.rejects(
        probe.query("SELECT id FROM projects WHERE id=$1 FOR UPDATE NOWAIT", [projectId]),
        { code: "55P03" },
        message,
      );
    } finally {
      await probe.query("ROLLBACK").catch(() => {});
      probe.release();
    }
  }
  await lockedNow("PILOT-GET-02 The pilot GET did not hold the project row lock during its read");
  await wait(lateProbeMs - (performance.now() - reached));
  await lockedNow(`PILOT-GET-05 The pilot GET released the project row before ${lateProbeMs} ms`);
  const { pilot } = await within(pilotGet, "PILOT-GET-03 The pilot GET did not return");
  const pilotHeldMs = Math.round(performance.now() - getStarted);
  assert.equal(pilot.observed, "unknown");
  assert(pilotHeldMs >= minimumHoldMs, `PILOT-GET-04 The stalled read lasted ${pilotHeldMs} ms`);
  assert.equal(
    signals.get("steady").aborted,
    false,
    "PILOT-GET-01 A pilot GET against a stalled target aborted a healthy run",
  );
  steady.release.resolve();
  const steadyDone = await settled(steadyRun.id, "The steady run did not settle");
  assert.deepEqual(steadyDone, {
    state: "simulated",
    reason: null,
    receipt: true,
    held: 50,
    spent: 7,
    review: false,
    stopped: true,
    slot: false,
  });

  // 2. The effect is observed at a known cost, then the user cancels while the executor still
  //    runs. No refund happens before the stop witness: the run keeps its whole reservation, and
  //    the executor's late cost is settled with the effect cost (CLR-B7).
  const { run: lateRun } = await admit("late-cost", 202);
  assert.equal(
    await within(lateCost.entered.promise, "The late-cost run did not start"),
    lateRun.id,
  );
  const { run: lateCancelled } = await json(
    reviewer,
    "POST",
    `${detail}/runs/${lateRun.id}/cancel`,
    200,
    { requestKey: randomUUID() },
  );
  assert.equal(lateCancelled.state, "cancelled");
  assert.deepEqual(
    await facts(lateRun.id),
    {
      state: "cancelled",
      reason: "CANCELLED_BY_USER",
      receipt: false,
      held: 100,
      spent: null,
      review: false,
      stopped: false,
      slot: true,
    },
    "A cancellation refunded the reservation before the local stop witness",
  );
  lateCost.release.resolve();
  const lateDone = await settled(lateRun.id, "The cancelled late-cost run did not stop");
  assert.deepEqual(
    lateDone,
    {
      state: "cancelled",
      reason: "CANCELLED_BY_USER",
      receipt: false,
      held: 100,
      spent: effectCents + 9,
      review: false,
      stopped: true,
      slot: false,
    },
    "The executor's late cost was dropped at the stop witness",
  );

  // 3. An executor reports its own model cost beside an observed effect: both are settled.
  const { run: auxiliaryRun } = await admit("auxiliary", 202);
  const auxiliary = await settled(auxiliaryRun.id, "The auxiliary-cost run did not settle");
  assert.deepEqual(
    { state: auxiliary.state, spent: auxiliary.spent, review: auxiliary.review },
    { state: "uncertain", spent: effectCents + 5, review: false },
    "The executor's auxiliary cost beside an effect was dropped",
  );

  // 3b. The user cancels while the effect intent is only prepared. The run is cancelled, keeps
  //     its slot and reservation until the stop witness, and the intent is never sent.
  holdPrepared = true;
  const { run: preparedRun } = await admit("prepared", 202);
  const preparedId = await within(prepared.entered.promise, "The prepared run did not prepare");
  const preparedState = async () =>
    (
      await pool.query("SELECT state FROM workflow_effect_intents WHERE id=$1 AND run_id=$2", [
        preparedId,
        preparedRun.id,
      ])
    ).rows[0].state;
  assert.equal(await preparedState(), "prepared");
  const { run: preparedCancelled } = await json(
    reviewer,
    "POST",
    `${detail}/runs/${preparedRun.id}/cancel`,
    200,
    { requestKey: randomUUID() },
  );
  const preparedAborted = signals.get("prepared").aborted;
  const heldBeforeStop = {
    state: "cancelled",
    reason: "CANCELLED_BY_USER",
    receipt: false,
    held: 100,
    spent: null,
    review: false,
    stopped: false,
    slot: true,
  };
  assert.deepEqual(
    [preparedCancelled.state, preparedCancelled.reason, preparedAborted],
    ["cancelled", "CANCELLED_BY_USER", true],
    "PREPARED-CANCEL-01 A cancel before send did not end the run cancelled and abort its executor",
  );
  assert.deepEqual(
    await facts(preparedRun.id),
    heldBeforeStop,
    "PREPARED-CANCEL-02 A cancel before send released the liability before the stop witness",
  );
  prepared.release.resolve();
  const preparedOutcome = await within(preparedDispatch.promise, "The held dispatch did not end");
  assert.deepEqual(
    preparedOutcome,
    { status: "fulfilled", value: undefined },
    "PREPARED-CANCEL-03 The dispatcher's claim fence did not refuse the cancelled prepared intent",
  );
  assert.deepEqual(
    [await preparedState(), writes.length, await facts(preparedRun.id)],
    ["prepared", 2, heldBeforeStop],
    "PREPARED-CANCEL-04 A cancelled prepared intent was sent or its slot released before the stop",
  );
  preparedStop.resolve();
  const preparedDone = await settled(preparedRun.id, "The cancelled prepared run did not stop");
  assert.deepEqual(
    [preparedDone, await preparedState(), writes.length],
    [{ ...heldBeforeStop, spent: 3, stopped: true, slot: false }, "prepared", 2],
    "PREPARED-CANCEL-05 The stop witness did not settle the executor cost alone",
  );

  // 4. The user cancels while the effect is sending. The cancellation stays on record, the
  //    executor is signalled before the reply, and the unknown effect keeps its commitment.
  const { run: sendingRun } = await admit("sending", 202);
  const { dispatched } = await within(sending.entered.promise, "The sending run did not start");
  const intentId = await within(effectStarted.promise, "The effect never reached the target");
  const intent = async () =>
    (
      await pool.query("SELECT state FROM workflow_effect_intents WHERE id=$1 AND run_id=$2", [
        intentId,
        sendingRun.id,
      ])
    ).rows[0].state;
  assert.equal(await intent(), "sending");
  const { run: cancelled } = await json(
    reviewer,
    "POST",
    `${detail}/runs/${sendingRun.id}/cancel`,
    200,
    { requestKey: randomUUID() },
  );
  const abortedAtReply = signals.get("sending").aborted;
  assert.deepEqual(
    { state: cancelled.state, reason: cancelled.reason, receipt: cancelled.receipt },
    { state: "uncertain", reason: "CANCELLED_BY_USER", receipt: null },
    "The cancellation request was not kept while the effect is unresolved",
  );
  assert.equal(abortedAtReply, true, "The cancel reply preceded the executor abort");
  releaseEffect.resolve();
  const [sent] = await within(dispatched, "The held dispatch did not return");
  // A lost acknowledgement leaves the outcome unknown, not failed.
  assert.deepEqual(sent, { status: "fulfilled", value: undefined });
  assert.equal(await intent(), "unknown");
  sending.release.resolve();
  const cancelledDone = await settled(sendingRun.id, "The cancelled run did not record its stop");
  assert.deepEqual(cancelledDone, {
    state: "uncertain",
    reason: "CANCELLED_BY_USER",
    receipt: false,
    held: 100,
    spent: null,
    review: false,
    stopped: true,
    slot: false,
  });
  assert.equal(await intent(), "unknown");
  // One target write per effect: the two acknowledged ones above and this unknown one.
  assert.deepEqual(writes.slice(2), [intentId]);
  assert.equal(writes.length, 3);

  // 5. A sibling admitted within budget is queued behind a run whose known overrun opens an
  //    uncovered breach. The sibling is claimed, dispatched and admitted after the breach; only
  //    new admissions stay frozen (D1 is closed, so the breach is not reconciled here).
  // COLLAB09 (delayed outcome): scene 4's effect outcome is still unknown, its 100 cents still
  // committed on the same caps, while the sibling below is admitted and settled.
  const committed = async (runId) =>
    Number(
      (
        await pool.query("SELECT (workflow_run_budget_position($1)).committed_cents AS cents", [
          runId,
        ])
      ).rows[0].cents,
    );
  assert.deepEqual(
    [await intent(), await committed(sendingRun.id)],
    ["unknown", 100],
    "DELAYED-01 the delayed outcome lost its commitment before the sibling",
  );
  const { run: overrunRun } = await admit("overrun", 202);
  assert.equal(await within(overrun.entered.promise, "The overrun did not start"), overrunRun.id);
  const { run: siblingRun } = await admit("sibling", 202);
  assert.equal((await facts(siblingRun.id)).state, "queued");
  overrun.release.resolve();
  const breach = await settled(overrunRun.id, "The overrun did not settle");
  assert.deepEqual(
    { state: breach.state, spent: breach.spent, review: breach.review },
    { state: "uncertain", spent: 150, review: true },
  );
  const sibling = await until(
    () => facts(siblingRun.id),
    (row) => !["queued", "running"].includes(row.state) && !row.slot,
    "The sibling did not settle",
  );
  assert.deepEqual(
    sibling,
    {
      state: "simulated",
      reason: null,
      receipt: true,
      held: 50,
      spent: 20,
      review: false,
      stopped: true,
      slot: false,
    },
    "An unrelated breach discarded the sibling's in-budget result",
  );
  assert.deepEqual(
    [await intent(), await committed(sendingRun.id)],
    ["unknown", 100],
    "DELAYED-01 the sibling's settlement released the delayed outcome's commitment",
  );
  const before = (await pool.query("SELECT count(*)::int AS n FROM workflow_runs")).rows[0].n;
  await admit("frozen", 409, "BUDGET_EXHAUSTED");
  assert.equal(
    (await pool.query("SELECT count(*)::int AS n FROM workflow_runs")).rows[0].n,
    before,
  );

  return {
    scope: "LOCAL/SYNTHETIC",
    cases: ["COLLAB06", "COLLAB09", "COLLAB12"],
    pilotGetBesideWorker: {
      observed: pilot.observed,
      projectLockHeld: true,
      heldMs: pilotHeldMs,
      healthyRunAborted: false,
      state: steadyDone.state,
    },
    cancelWhilePrepared: {
      state: preparedDone.state,
      reason: preparedDone.reason,
      executorAbortedBeforeReply: preparedAborted,
      intent: "prepared",
      heldBeforeStop: true,
      settledAtStopCents: preparedDone.spent,
    },
    cancelWhileSending: {
      state: cancelledDone.state,
      reason: cancelledDone.reason,
      executorAbortedBeforeReply: abortedAtReply,
      intent: "unknown",
      heldCents: cancelledDone.held,
    },
    noRefundBeforeStop: {
      heldBeforeStopCents: 100,
      settledAtStopCents: lateDone.spent,
      executorLateCostCents: 9,
    },
    auxiliaryBesideEffect: { settledCents: auxiliary.spent, executorCostCents: 5 },
    siblingAfterBreach: {
      breachSpentCents: breach.spent,
      breachReviewRequired: breach.review,
      siblingState: sibling.state,
      siblingSpentCents: sibling.spent,
      newAdmission: "BUDGET_EXHAUSTED",
      delayedOutcome: { intent: "unknown", committedCents: 100 },
    },
    effectWrites: writes.length,
  };
}

console.log(JSON.stringify(await runForgeLab("worker-progress", exercise), null, 2));
