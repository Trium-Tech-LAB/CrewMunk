// COLLAB10 (CLR-B8, CLR-B13): the same queue job delivered again while its lease is live, to the
// owning worker and to a peer, and a still-healthy worker returning after its lease expired,
// with and without a re-claim by the peer. Two real workers share one PostgreSQL and pg-boss.
// Tagged assertion text lets the fault-control bench match the guard that failed.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { buildApp } from "../../apps/api/dist/app.js";
import { setExecutionDrain } from "../../apps/api/dist/execution-maintenance.js";
import { createFixtureE3 } from "../../apps/api/dist/fixture-e3.js";
import { createApplicationServices } from "../../apps/api/dist/services.js";
import { createGitHubReader } from "../../apps/api/dist/workflow/git-reader.js";
import { SnapshotStore } from "../../apps/api/dist/workflow/storage.js";
import { WorkflowWorker, deterministicExecutor } from "../../apps/api/dist/workflow/worker.js";
import { WORKFLOW_QUEUE, WORKFLOW_QUEUE_SCHEMA } from "../../packages/domain/dist/index.js";
import { runForgeLab } from "../e5/forge-lab.mjs";
import { asRuleManager } from "./rule-manager.mjs";

const limit = 10_000;

async function within(promise, label) {
  const expired = Symbol(label);
  const value = await Promise.race([promise, wait(limit, expired, { ref: false })]);
  assert.notEqual(value, expired, label);
  return value;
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

const gate = () => ({ entered: Promise.withResolvers(), release: Promise.withResolvers() });

async function exercise(config, pool, clean) {
  const { projects, identities } = await createFixtureE3(config);
  await setExecutionDrain(pool, true);
  await pool.query("INSERT INTO workflow_execution_slots(resource) VALUES ('local-simulation-2')");
  await setExecutionDrain(pool, false);

  // Capture both worker instances, and hold one worker between its claim and its intent commit.
  const workers = [];
  const start = WorkflowWorker.prototype.start;
  WorkflowWorker.prototype.start = function (...args) {
    workers.push(this);
    return start.apply(this, args);
  };
  const tx = WorkflowWorker.prototype.tx;
  let hold;
  WorkflowWorker.prototype.tx = function (id, ...rest) {
    // The claimer's first transaction for the run is its claim, the second its dispatch intent.
    if (hold && !hold.known.has(id)) {
      hold.id ??= id;
      hold.worker ??= this;
    }
    if (hold?.id === id && hold.worker === this && ++hold.calls === 2) {
      const held = hold;
      held.entered.resolve(this);
      const result = held.release.promise.then(() => tx.call(this, id, ...rest));
      held.outcome.resolve(
        result.then(
          (value) => ({ value }),
          (error) => ({ error }),
        ),
      );
      return result;
    }
    return tx.call(this, id, ...rest);
  };
  clean.defer(() => {
    WorkflowWorker.prototype.start = start;
    WorkflowWorker.prototype.tx = tx;
  });
  // The next new run is held: its id is unknown until after the worker may have claimed it.
  async function holdBeforeIntent() {
    const { rows } = await pool.query("SELECT id FROM workflow_runs");
    const known = new Set(rows.map((row) => row.id));
    hold = { known, calls: 0, ...gate(), outcome: Promise.withResolvers() };
    clean.defer(() => hold.release.resolve());
    return hold;
  }

  const gates = new Map([
    ["live", gate()],
    ["reclaimed", gate()],
  ]);
  clean.defer(() => {
    for (const g of gates.values()) g.release.resolve();
  });
  const calls = [];
  const executor = (label) => ({
    ...deterministicExecutor,
    async run(input, signal) {
      calls.push({ worker: label, task: input.task.key, id: input.runId });
      const g = gates.get(input.task.key);
      if (g) {
        g.entered.resolve(input.runId);
        await g.release.promise;
      }
      return deterministicExecutor.run(input, signal);
    },
  });
  const app = buildApp(config, undefined, {
    ...config,
    parallelWorkers: true,
    executor: executor("app-worker"),
    gitReader: createGitHubReader(undefined, async () => assert.fail("Loopback fixture only")),
  });
  clean.defer(() => app.close());
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  const services = createApplicationServices(config);
  clean.defer(() => services.pool.end());
  const peerWorker = new WorkflowWorker(
    services,
    new SnapshotStore(config.artifactRoot),
    executor("peer-worker"),
    false,
    undefined,
    true,
  );
  clean.defer(() => peerWorker.close());
  await peerWorker.start();
  assert.equal(workers.length, 2);

  async function json(cookie, method, path, status, body) {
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
    assert.equal(response.status, status, JSON.stringify(result));
    return { result, response };
  }
  async function login({ id, email, password }) {
    const { result, response } = await json(undefined, "POST", "/api/e1/login", 200, {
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
  const project = `/api/e3/projects/${projects.a}`;
  const call = async (...args) => (await json(...args)).result;
  const { preview } = await call(author, "POST", `${project}/submission-previews`, 201, {
    requestKey: randomUUID(),
    source: {
      kind: "direct",
      target: { kind: "unqualified" },
      title: "Fence duplicate deliveries",
      objective: "One owner per run while its lease is live",
      result: "A single local simulation per task",
      criteria: ["A replaced or expired claim never dispatches"],
      impacts: "",
    },
  });
  await call(author, "POST", `${project}/submission-previews/${preview.id}/confirm`, 200, {
    sha256: preview.sha256,
  });
  let { request } = await call(author, "POST", `${project}/requests`, 201, {
    requestKey: randomUUID(),
    previewId: preview.id,
    sha256: preview.sha256,
  });
  const path = `${project}/requests/${request.id}`;
  async function change(cookie, method, route, status, fields) {
    ({ request } = await call(cookie, method, `${path}/${route}`, status, {
      requestKey: randomUUID(),
      expectedVersion: request.version,
      ...fields,
    }));
  }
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
      tasks: ["live", "expired", "reclaimed"].map((key) => ({
        key,
        title: key,
        deliverable: "A local simulation",
        criteria: ["Run once under one claim"],
        dependencies: [],
      })),
    },
  });
  await change(reviewer, "POST", "decisions", 201, {
    basisHash: request.approvalBasisHash,
    choice: "approve",
    comment: "Approve the duplicate-delivery schedules",
  });
  async function admit(taskKey) {
    const { request: view } = await call(reviewer, "GET", path, 200);
    return (
      await call(reviewer, "POST", `${path}/tasks/${taskKey}/runs`, 202, {
        requestKey: randomUUID(),
        expectedVersion: view.version,
        planRevision: view.plan.revision,
        basisHash: view.approvalBasisHash,
      })
    ).run.id;
  }
  async function facts(id) {
    const {
      rows: [row],
    } = await pool.query(
      `SELECT run.state, run.reason, run.receipt IS NOT NULL AS receipt,
              run.lease_owner AS owner, run.lease_generation::text AS generation,
              run.lease_until, run.local_dispatch_generation::text AS dispatched,
              slot.lease_generation::text AS slot_generation, slot.lease_owner AS slot_owner,
              job.state AS job_state, job.retry_count
       FROM workflow_runs run LEFT JOIN workflow_reservations slot ON slot.run_id=run.id
       JOIN ${WORKFLOW_QUEUE_SCHEMA}.job job ON job.id=run.id AND job.name=$2
       WHERE run.id=$1`,
      [id, WORKFLOW_QUEUE],
    );
    assert(row, "Expected a run paired with its queue job");
    return row;
  }
  const deliver = (worker, id) =>
    worker.execute(id, 0, worker.executor.run.bind(worker.executor)).then(
      () => undefined,
      (error) => error,
    );
  const callsFor = (id) => calls.filter((entry) => entry.id === id);
  async function expire(id) {
    await pool.query(
      "UPDATE workflow_runs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",
      [id],
    );
    await pool.query(
      "UPDATE workflow_reservations SET lease_until=clock_timestamp()-interval '1 second' WHERE run_id=$1",
      [id],
    );
  }

  // S1: duplicate delivery while the first claim's lease is live.
  const live = await admit("live");
  assert.equal(await within(gates.get("live").entered.promise, "The live run did not start"), live);
  const before = await facts(live);
  assert.equal(before.state, "running");
  const owner = workers.find((worker) => worker.owner === before.owner);
  const peer = workers.find((worker) => worker !== owner);
  assert(owner && peer);
  const owned = owner.controllers.get(live);
  assert(owned);
  const sameWorker = await deliver(owner, live);
  assert.match(
    String(sameWorker?.message),
    /An E3 delivery is already executing/,
    "DUPLICATE-LIVE-01 the owning worker accepted a second delivery of its live job",
  );
  assert.equal(
    owner.controllers.get(live),
    owned,
    "DUPLICATE-LIVE-01 a duplicate delivery replaced the live attempt's abort controller",
  );
  assert.equal(owned.signal.aborted, false, "DUPLICATE-LIVE-01 the live attempt was aborted");
  const peerDelivery = await deliver(peer, live);
  assert.match(
    String(peerDelivery?.message),
    /encore détenu/,
    "DUPLICATE-LIVE-02 a peer worker took a job whose lease was live",
  );
  assert.deepEqual(await facts(live), before, "DUPLICATE-LIVE-03 a duplicate changed the claim");
  assert.equal(callsFor(live).length, 1, "DUPLICATE-LIVE-03 a duplicate reached the executor");
  gates.get("live").release.resolve();
  const settled = await until(
    () => facts(live),
    (row) => row.state === "simulated" && row.job_state === "completed",
    "The live run did not settle",
  );
  assert.equal(settled.receipt, true);
  assert.equal(callsFor(live).length, 1);

  // S2: the claimer returns after its lease expired and before anyone re-claimed the run.
  const expiredHold = await holdBeforeIntent();
  const expired = await admit("expired");
  const expiredWorker = await within(expiredHold.entered.promise, "The claim was not held");
  assert.equal(expiredHold.id, expired);
  const claimed = await facts(expired);
  assert.equal(claimed.state, "running");
  assert.equal(claimed.owner, expiredWorker.owner);
  await expire(expired);
  expiredHold.release.resolve();
  const expiredOutcome = await within(expiredHold.outcome.promise, "The expired worker hung");
  assert.equal(expiredOutcome.error, undefined, String(expiredOutcome.error));
  const lost = await until(
    () => facts(expired),
    (row) => row.state !== "running",
    "The expired claim was not fenced",
  );
  assert.equal(callsFor(expired).length, 0, "LEASE-FENCE-01 an expired claim reached the executor");
  assert.deepEqual(
    { state: lost.state, reason: lost.reason, dispatched: lost.dispatched },
    { state: "uncertain", reason: "LEASE_LOST", dispatched: null },
    "LEASE-FENCE-01 an expired claim pinned a dispatch",
  );

  // S3: a still-healthy old worker returns after the peer re-claimed and dispatched the run.
  const reclaimHold = await holdBeforeIntent();
  const reclaimed = await admit("reclaimed");
  const oldWorker = await within(reclaimHold.entered.promise, "The first claim was not held");
  assert.equal(reclaimHold.id, reclaimed);
  const newWorker = workers.find((worker) => worker !== oldWorker);
  const first = await facts(reclaimed);
  assert.equal(first.owner, oldWorker.owner);
  await expire(reclaimed);
  await newWorker.recover();
  const requeued = await facts(reclaimed);
  assert.equal(requeued.state, "queued");
  assert.equal(requeued.generation, String(BigInt(first.generation) + 1n));
  const redelivery = deliver(newWorker, reclaimed);
  assert.equal(
    await within(gates.get("reclaimed").entered.promise, "The re-claim did not dispatch"),
    reclaimed,
  );
  const current = await facts(reclaimed);
  assert.equal(current.owner, newWorker.owner);
  assert.equal(current.dispatched, current.generation);
  assert.equal(oldWorker.healthy, true, "The old worker must still be healthy");
  reclaimHold.release.resolve();
  const oldOutcome = await within(reclaimHold.outcome.promise, "The old worker hung");
  assert.match(
    String(oldOutcome.error?.message),
    /Prise de job E3 remplacée/,
    "CLAIM-FENCE-01 the returning worker kept its replaced claim",
  );
  assert.deepEqual(
    await facts(reclaimed),
    current,
    "CLAIM-FENCE-01 the returning worker changed the re-claimed run",
  );
  assert.deepEqual(
    callsFor(reclaimed).map(({ worker }) => worker),
    [newWorker === peerWorker ? "peer-worker" : "app-worker"],
    "CLAIM-FENCE-01 the replaced claim reached the executor",
  );
  gates.get("reclaimed").release.resolve();
  assert.equal(await within(redelivery, "The re-claimed run did not finish"), undefined);
  const done = await facts(reclaimed);
  assert.equal(done.state, "simulated", "CLAIM-FENCE-01 the re-claimed run lost its result");
  assert.equal(done.receipt, true);

  return {
    scope: "LOCAL/SYNTHETIC",
    case: "COLLAB10",
    infrastructure: "Disposable PostgreSQL, real pg-boss, two parallel workers in one process",
    liveLease: {
      sameWorkerDuplicate: "rejected before claim; live controller kept",
      peerDuplicate: "rejected on the live lease",
      claimUnchanged: true,
      executorCalls: 1,
      result: settled.state,
    },
    expiredBeforeReclaim: { state: lost.state, reason: lost.reason, executorCalls: 0 },
    returnAfterReclaim: {
      oldWorkerHealthy: true,
      oldIntent: "refused as replaced",
      newOwnerResult: done.state,
      executorCalls: 1,
    },
    limits:
      "A duplicate is delivered by calling the worker's job handler body; pg-boss itself redelivers only after expiry.",
  };
}

console.log(JSON.stringify(await runForgeLab("worker-fence", exercise), null, 2));
