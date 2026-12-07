// Held-out adverse schedule for the CORE-LOCAL independent review (COLLAB07/09/11/12/14).
// Member C is removed while C's run, on the second parallel worker, holds half of a saturated
// shared account cap and an unknown (lost-ack) effect. The active monitors are parked, so the
// revocation commit strictly precedes the result-admission transaction and only the result
// boundary can fence it. C's old tab then replays its admission, and B probes the freed slot.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { buildApp } from "../../apps/api/dist/app.js";
import { setExecutionDrain } from "../../apps/api/dist/execution-maintenance.js";
import { createFixtureE3 } from "../../apps/api/dist/fixture-e3.js";
import { createApplicationServices } from "../../apps/api/dist/services.js";
import { createLocalEffectHost } from "../../apps/api/dist/workflow/effect-dispatch.js";
import { createGitHubReader } from "../../apps/api/dist/workflow/git-reader.js";
import { SnapshotStore } from "../../apps/api/dist/workflow/storage.js";
import { WorkflowWorker, deterministicExecutor } from "../../apps/api/dist/workflow/worker.js";
import { WORKFLOW_QUEUE, WORKFLOW_QUEUE_SCHEMA } from "../../packages/domain/dist/index.js";
import { runForgeLab } from "../e5/forge-lab.mjs";
import { asRuleManager } from "./rule-manager.mjs";

const limit = 12_000;
const accountCents = 200;
const effectCents = 17;
const targetId = "heldout-review-witness";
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
       VALUES ($1,'organization',$2,3000000),($3,'project',$4,2500000),($5,'account',$6,$7)`,
      [orgCap, organization, projectCap, project, accountCap, account, accountCents * 10_000],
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

// In-process witness: the target accepts once and loses its acknowledgement; reads never write.
function lostAckWitness() {
  const journal = [];
  const operations = [];
  const accepted = Promise.withResolvers();
  return {
    journal,
    operations,
    accepted: accepted.promise,
    adapter: {
      targetId,
      bindingSha256: digest("heldout-review-fixture"),
      async start(command) {
        operations.push({ method: "start", id: command.id });
        assert.equal(journal.length, 0, "A second remote write was attempted");
        journal.push({ ...command, receiptHash: digest(command.id), costCents: effectCents });
        accepted.resolve(command.id);
        throw new Error("Acknowledgement lost after remote acceptance");
      },
      async observe(command) {
        operations.push({ method: "observe", id: command.id });
        const rows = journal.filter((entry) => entry.id === command.id);
        assert.equal(rows.length, 1);
        return rows[0];
      },
    },
  };
}

async function exercise(config, pool, clean) {
  const { projects, identities, organizationId } = await createFixtureE3(config);
  const projectId = projects.a;
  const binding = await provision(pool, organizationId, projectId);
  await pool.query(
    "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability='project.admit_recipe'",
    [projectId, identities.a.id],
  );
  await pool.query("INSERT INTO project_capabilities VALUES($1,$2,'project.admit_recipe')", [
    projectId,
    identities.c.id,
  ]);
  const witness = lostAckWitness();

  // Barrier 1: park every active monitor so only the result boundary can observe the revocation.
  const parked = [];
  const releaseMonitors = Promise.withResolvers();
  const original = WorkflowWorker.prototype.monitorActive;
  WorkflowWorker.prototype.monitorActive = async function (...args) {
    parked.push(args[0]);
    await releaseMonitors.promise;
    return original.apply(this, args);
  };
  clean.defer(() => {
    WorkflowWorker.prototype.monitorActive = original;
  });
  clean.defer(() => releaseMonitors.resolve());

  const gate = () => ({ entered: Promise.withResolvers(), release: Promise.withResolvers() });
  const steady = gate();
  const victim = gate();
  clean.defer(() => steady.release.resolve());
  clean.defer(() => victim.release.resolve());
  const calls = [];
  function executor(worker) {
    return {
      ...deterministicExecutor,
      async run(input, signal, effect) {
        signal.throwIfAborted();
        const task = input.task.key;
        calls.push({ worker, task, id: input.runId });
        if (task === "steady") {
          steady.entered.resolve(input.runId);
          await steady.release.promise;
          signal.throwIfAborted();
          return { text: "Unrelated work settled", costCents: 45 };
        }
        if (task === "victim") {
          const envelopeId = await effect.reserve({ key: "victim-child", maxCents: 60 });
          await effect.dispatch({ key: "lost-ack", envelopeId, maxCents: 35 });
          victim.entered.resolve(input.runId);
          await victim.release.promise;
          // Deliberately ignore the abort signal: this is the stale result the core must refuse.
          return { text: "A result produced under revoked authority", costCents: 0 };
        }
        if (task === "fit") return { text: "Exactly the remaining headroom", costCents: 10 };
        if (task === "probe") return { text: "Admitted after reconciliation", costCents: 20 };
        throw new Error(`Unexpected execution of ${task}`);
      },
    };
  }
  const app = buildApp(config, undefined, {
    ...config,
    parallelWorkers: true,
    executor: executor("first-worker"),
    localEffects: witness.adapter,
    gitReader: createGitHubReader(undefined, async () => assert.fail("Loopback fixture only")),
  });
  clean.defer(() => app.close());
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });

  async function json(cookie, method, path, status, body, code) {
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
  const [author, runnerB, runnerC, admin] = await Promise.all(
    [identities.a, identities.b, identities.c, identities.accessOnly].map(login),
  );
  const project = `/api/e3/projects/${projectId}`;
  const { preview } = await json(author, "POST", `${project}/submission-previews`, 201, {
    requestKey: randomUUID(),
    source: {
      kind: "direct",
      target: { kind: "unqualified" },
      title: "Held-out revocation under a saturated cap",
      objective: "Fence a revoked parallel result without refunding its unknown effect",
      result: "An attributable ledger within the shared account cap",
      criteria: ["Keep the unknown effect liability until it is observed"],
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
  const id = request.id;
  const detail = `${project}/requests/${id}`;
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
      budgetEur: 4,
      tasks: [task("steady", 1), task("victim", 1), task("fit", 0.55), task("probe", 0.6)],
    },
  });
  await change(runnerB, "POST", "decisions", 201, {
    basisHash: request.approvalBasisHash,
    choice: "approve",
    comment: "Approve the held-out local schedule",
  });

  const view = async (cookie = runnerB) => (await json(cookie, "GET", detail, 200)).request;
  const body = (v) => ({
    requestKey: randomUUID(),
    expectedVersion: v.version,
    planRevision: v.plan.revision,
    basisHash: v.approvalBasisHash,
  });
  const runs = (key) => `${detail}/tasks/${key}/runs`;
  async function facts(runId) {
    const {
      rows: [row],
    } = await pool.query(
      `SELECT run.state, run.reason, run.receipt IS NOT NULL AS receipt, run.actor_id AS actor,
              run.budget_reserved_cents AS held, run.budget_spent_cents AS spent,
              run.local_stopped_at IS NOT NULL AS stopped, slot.resource,
              (SELECT count(*)::int FROM outbox_events
                WHERE event_key='workflow.run_terminal:'||run.id::text) AS terminal_events
       FROM workflow_runs run LEFT JOIN workflow_reservations slot ON slot.run_id=run.id
       WHERE run.id=$1`,
      [runId],
    );
    return row;
  }
  const counts = async () =>
    (
      await pool.query(
        `SELECT (SELECT count(*)::int FROM workflow_runs WHERE request_id=$1) AS runs,
            (SELECT count(*)::int FROM outbox_events WHERE project_id=$2 AND type='workflow.run_admitted') AS admissions,
            (SELECT count(*)::int FROM ${WORKFLOW_QUEUE_SCHEMA}.job WHERE name=$3) AS jobs,
            (SELECT count(*)::int FROM workflow_reservations) AS slots,
            (SELECT count(*)::int FROM workflow_mutations WHERE request_id=$1) AS mutations`,
        [id, projectId, WORKFLOW_QUEUE],
      )
    ).rows[0];
  // Settled spend plus every open liability, against the one shared account cap.
  const committed = async () =>
    Number(
      (
        await pool.query(
          `SELECT COALESCE(sum(CASE WHEN spent IS NOT NULL THEN spent ELSE held END),0) AS total FROM (
             SELECT run.budget_spent_cents AS spent, run.budget_reserved_cents AS held
             FROM workflow_runs run WHERE run.budget_binding_id=$1) x`,
          [binding],
        )
      ).rows[0].total,
    );
  const intents = async (runId) =>
    (
      await pool.query(
        "SELECT state, observed_cost_cents AS cost FROM workflow_effect_intents WHERE run_id=$1 ORDER BY id",
        [runId],
      )
    ).rows;
  async function refused(cookie, key, status, codes, v) {
    const before = await counts();
    const outcome = await json(cookie, "POST", runs(key), status, v ?? body(await view()));
    if (codes) assert(codes.includes(outcome.error?.code), outcome.error?.code);
    assert.deepEqual(await counts(), before, `Refused ${key} left a durable trace`);
    return outcome.error?.code;
  }
  const settle = (runId, state) =>
    until(
      () => facts(runId),
      (run) => run.state === state && run.resource === null,
      `Run did not settle as ${state}`,
    );

  // S1: B admits unrelated work on the first worker.
  const steadyRun = (await json(runnerB, "POST", runs("steady"), 202, body(await view()))).run;
  assert.equal(await within(steady.entered.promise, "steady did not enter"), steadyRun.id);

  // S2: the second worker takes C's run, which spends into a lost acknowledgement.
  const services = createApplicationServices(config);
  clean.defer(() => services.pool.end());
  const second = new WorkflowWorker(
    services,
    new SnapshotStore(config.artifactRoot),
    executor("second-worker"),
    false,
    createLocalEffectHost(witness.adapter),
    true,
  );
  clean.defer(() => second.close());
  await second.start();
  const victimBody = body(await view(runnerC));
  const victimRun = (await json(runnerC, "POST", runs("victim"), 202, victimBody)).run;
  const effectId = await within(witness.accepted, "the remote target did not accept");
  assert.equal(await within(victim.entered.promise, "victim did not enter"), victimRun.id);
  assert.deepEqual(
    calls.map(({ worker, task }) => [worker, task]),
    [
      ["first-worker", "steady"],
      ["second-worker", "victim"],
    ],
  );
  assert.deepEqual(new Set(parked), new Set([steadyRun.id, victimRun.id]));
  assert.deepEqual(await intents(victimRun.id), [{ state: "unknown", cost: null }]);
  assert.equal(await committed(), accountCents, "The cap was not saturated by the two holds");
  const basisBefore = (await view()).approvalBasisHash;

  // S3: revocation commits while C's executor is still inside the effect-bearing attempt.
  const generation = async () =>
    BigInt(
      (
        await pool.query(
          "SELECT generation FROM workflow_authority_versions WHERE project_id=$1 AND user_id=$2",
          [projectId, identities.c.id],
        )
      ).rows[0].generation,
    );
  const generationBefore = await generation();
  assert.deepEqual(
    await json(admin, "DELETE", `/api/e1/projects/${projectId}/members/${identities.c.id}`, 200),
    { removed: true, cancelledInvitations: 0 },
  );
  assert((await generation()) > generationBefore, "Revocation did not advance C's generation");
  const parkedWindow = await facts(victimRun.id);
  // With monitors parked, nothing may have terminalized the run yet: the next fence is the result.
  assert.equal(parkedWindow.state, "running");
  assert(parkedWindow.resource);

  // S4: during the window, no oversubscription and no stale or blind replay.
  const windowCode = await refused(runnerB, "probe", 409, ["CAPACITY_BUSY", "BUDGET_EXHAUSTED"]);
  const replayStatus = await (async () => {
    const before = await counts();
    const outcome = await json(runnerC, "POST", runs("victim"), 404, victimBody, "NOT_FOUND");
    assert.deepEqual(await counts(), before);
    return outcome.error.code;
  })();
  await refused(runnerC, "fit", 404, ["NOT_FOUND"], { ...victimBody, requestKey: randomUUID() });
  await json(runnerC, "GET", detail, 404, undefined, "NOT_FOUND");
  assert.equal((await facts(steadyRun.id)).state, "running");

  // S5: the stale result arrives after the revocation commit.
  victim.release.resolve();
  const fenced = await until(
    () => facts(victimRun.id),
    (run) => run.stopped && run.resource === null,
    "The revoked attempt did not record its stop",
  );
  assert.deepEqual(fenced, {
    state: "failed",
    reason: "AUTHORIZATION_CHANGED",
    receipt: false,
    actor: identities.c.id,
    held: 100,
    spent: null,
    stopped: true,
    resource: null,
    terminal_events: 1,
  });
  assert.deepEqual(await intents(victimRun.id), [{ state: "unknown", cost: null }]);
  releaseMonitors.resolve();

  // S6: unrelated work by B still settles under the unchanged approval.
  steady.release.resolve();
  const steadyDone = await settle(steadyRun.id, "simulated");
  assert.equal(steadyDone.receipt, true);
  assert.equal(steadyDone.spent, 45);
  const afterSteady = await view();
  assert.equal(
    afterSteady.approvalBasisHash,
    basisBefore,
    "Revoking a non-decider moved the basis",
  );

  // S7: both slots are free; only the retained unknown liability limits B. 200-45-100 = 55.
  assert.equal(await committed(), 145);
  const unknownCode = await refused(runnerB, "probe", 409, ["BUDGET_EXHAUSTED"]);
  const fitRun = (await json(runnerB, "POST", runs("fit"), 202, body(await view()))).run;
  assert.equal((await settle(fitRun.id, "simulated")).spent, 10);
  assert.equal(await committed(), 155);

  // S8: C's old tab cannot observe; an eligible member reconciles by read-only observation.
  const observePath = `${detail}/runs/${victimRun.id}/effects/${effectId}/observe`;
  await json(runnerC, "POST", observePath, 404, {}, "NOT_FOUND");
  const observed = await json(author, "POST", observePath, 200, {});
  assert.equal(observed.state, "observed");
  assert.equal(observed.costCents, effectCents);
  const reconciled = await facts(victimRun.id);
  assert.deepEqual(
    { state: reconciled.state, reason: reconciled.reason, receipt: reconciled.receipt },
    { state: "failed", reason: "AUTHORIZATION_CHANGED", receipt: false },
  );
  assert.equal(reconciled.spent, effectCents);
  assert.equal(await committed(), 45 + 10 + effectCents);

  // S9: only now does the released liability fund B's probe.
  const probeRun = (await json(runnerB, "POST", runs("probe"), 202, body(await view()))).run;
  assert.equal((await settle(probeRun.id, "simulated")).spent, 20);
  const total = await committed();
  assert.equal(total, 45 + 10 + effectCents + 20);
  assert(total <= accountCents);

  assert.deepEqual(witness.operations, [
    { method: "start", id: effectId },
    { method: "observe", id: effectId },
  ]);
  assert.equal(witness.journal.length, 1);
  assert.deepEqual(calls.map(({ task }) => task).sort(), ["fit", "probe", "steady", "victim"]);
  const { mutations: _, ...final } = await counts();
  assert.deepEqual(final, { runs: 4, admissions: 4, jobs: 4, slots: 0 });

  return {
    scope: "LOCAL/SYNTHETIC",
    schedule:
      "heldout: member revocation x parallel result admission x saturated cap x unknown effect",
    cases: ["COLLAB07", "COLLAB09", "COLLAB11", "COLLAB12", "COLLAB14"],
    capCents: accountCents,
    saturatedHolds: [100, 100],
    windowRefusal: windowCode,
    oldTabReplay: replayStatus,
    staleResultReceipt: fenced.receipt,
    fencedReason: fenced.reason,
    unknownRetainedAfterStop: true,
    refusalWhileUnknownHeld: unknownCode,
    exactHeadroomAdmittedCents: 55,
    effectSettledCents: effectCents,
    committedCents: total,
    remoteWrites: 1,
    approvalBasisPreserved: true,
  };
}

console.log(JSON.stringify(await runForgeLab("heldout-review", exercise), null, 2));
