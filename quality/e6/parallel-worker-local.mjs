import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { open, readFile } from "node:fs/promises";
import { createServer, request as sendHttp } from "node:http";
import { join } from "node:path";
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

const deadlineMs = 12_000;
const accountCents = 200;
const maxAttemptCents = 100;
const measuredCents = 17;
const targetId = "parallel-worker-witness";
const digest = (value) => createHash("sha256").update(value).digest("hex");

async function within(promise, label, limit = deadlineMs) {
  const expired = Symbol(label);
  const result = await Promise.race([promise, wait(limit, expired, { ref: false })]);
  assert.notEqual(result, expired, label);
  return result;
}

async function until(read, matches, label, limit = deadlineMs) {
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

async function openWitness(stateRoot, clean) {
  const path = join(stateRoot, "parallel-effect-witness.jsonl");
  const file = await open(path, "ax", 0o600);
  const delivered = Promise.withResolvers();
  const operations = [];
  const errors = [];
  clean.defer(() => file.close());
  const journal = async () =>
    (await readFile(path, "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  const server = createServer(async (req, res) => {
    try {
      const id = /^\/effects\/([0-9a-f-]{36})$/.exec(req.url)?.[1];
      assert(id && ["GET", "POST"].includes(req.method));
      operations.push({ method: req.method, id });
      if (req.method === "GET") {
        const rows = (await journal()).filter((entry) => entry.id === id);
        assert.equal(rows.length, 1);
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(rows[0]));
        return;
      }
      req.setEncoding("utf8");
      let body = "";
      for await (const chunk of req) {
        body += chunk;
        assert(body.length <= 1024);
      }
      const command = JSON.parse(body);
      assert.equal(command.id, id);
      assert.equal(command.kind, "append_fixture_marker");
      assert.equal(command.targetId, targetId);
      assert.equal(operations.filter(({ method }) => method === "POST").length, 1);
      const receipt = {
        ...command,
        receiptHash: digest(`${id}:${command.inputHash}`),
        costCents: measuredCents,
      };
      await file.writeFile(`${JSON.stringify(receipt)}\n`);
      await file.sync();
      // The target accepted once and deliberately loses its HTTP acknowledgment.
      delivered.resolve(id);
      res.destroy();
    } catch (error) {
      errors.push(error);
      res.destroy();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  clean.defer(async () => {
    const closing = new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    server.closeAllConnections();
    await closing;
  });
  function call(method, command, signal) {
    return new Promise((resolve, reject) => {
      const req = sendHttp(
        {
          hostname: "127.0.0.1",
          port,
          method,
          path: `/effects/${command.id}`,
          signal,
          agent: false,
        },
        async (res) => {
          try {
            let body = "";
            res.setEncoding("utf8");
            for await (const chunk of res) {
              body += chunk;
              assert(body.length <= 1024);
            }
            assert.equal(res.statusCode, 200);
            resolve(JSON.parse(body));
          } catch (error) {
            reject(error);
          }
        },
      );
      req.once("error", reject);
      req.end(method === "POST" ? JSON.stringify(command) : undefined);
    });
  }
  return {
    adapter: {
      targetId,
      bindingSha256: digest(`parallel-fixture:${port}`),
      start: (command, signal) => call("POST", command, signal),
      observe: (command, signal) => call("GET", command, signal),
    },
    accepted: delivered.promise,
    journal,
    operations,
    errors,
  };
}

async function exercise(config, pool, clean) {
  const { projects, identities, organizationId } = await createFixtureE3(config);
  const binding = await provision(pool, organizationId, projects.a);
  // The author may approve setup but cannot auto-admit their budgeted plan.
  await pool.query(
    "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability='project.admit_recipe'",
    [projects.a, identities.a.id],
  );
  await pool.query("INSERT INTO project_capabilities VALUES($1,$2,'project.admit_recipe')", [
    projects.a,
    identities.c.id,
  ]);
  const witness = await openWitness(config.stateRoot, clean);
  const first = {
    entered: Promise.withResolvers(),
    release: Promise.withResolvers(),
    late: Promise.withResolvers(),
  };
  const second = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
  const executorCalls = [];
  const deliveredToSecond = [];
  function executor(worker) {
    return {
      ...deterministicExecutor,
      async run(input, signal, effect) {
        signal.throwIfAborted();
        const task = input.task.key;
        executorCalls.push({ worker, task, id: input.runId });
        if (task === "first") {
          first.entered.resolve(effect);
          await first.release.promise;
          first.late.resolve(
            await Promise.allSettled([effect.dispatch({ key: "after-expiry", maxCents: 1 })]),
          );
          return { text: "A result from an expired attempt", costCents: 0 };
        }
        if (task === "second") {
          second.entered.resolve(effect);
          await second.release.promise;
          signal.throwIfAborted();
          return { text: "Independent completed task", costCents: measuredCents };
        }
        if (task === "after-second") return { text: "Dependency satisfied locally", costCents: 83 };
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
  clean.defer(() => first.release.resolve());
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });

  async function call(cookie, method, path, expectedStatus, body, code) {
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
      signal: AbortSignal.timeout(deadlineMs),
    });
    const result = await response.json();
    assert.equal(response.status, expectedStatus, result.error?.code);
    if (code) assert.equal(result.error?.code, code);
    return { result, response };
  }
  const json = async (...args) => (await call(...args)).result;
  async function login({ id, email, password }) {
    const { result, response } = await call(undefined, "POST", "/api/e1/login", 200, {
      email,
      password,
    });
    assert.equal(result.user.id, id);
    const cookie = response.headers
      .getSetCookie()
      .map((item) => item.split(";", 1)[0])
      .join("; ");
    assert(cookie);
    return cookie;
  }
  const [author, runnerA, runnerB] = await Promise.all(
    [identities.a, identities.b, identities.c].map(login),
  );
  const project = `/api/e3/projects/${projects.a}`;
  const { preview } = await json(author, "POST", `${project}/submission-previews`, 201, {
    requestKey: randomUUID(),
    source: {
      kind: "direct",
      target: { kind: "unqualified" },
      title: "Parallel workflow qualification",
      objective: "Keep shared reservations and fenced queue ownership",
      result: "Budgeted independent work with one durable remote observation",
      criteria: ["Keep the uncertain effect and the independent task separate"],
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
  const task = (key, maxCostEur, dependencies = []) => ({
    key,
    maxCostEur,
    title: key,
    deliverable: "A local accounting record",
    criteria: ["Use the current authorization and budget"],
    dependencies,
  });
  await change(author, "PUT", "triage", 200, { channel: "application", risk: "low", priority: 4 });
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
      tasks: [
        task("first", 1),
        task("second", 1),
        task("capacity-probe", 0),
        task("over-budget", 0.84),
        task("after-second", 0.83, [
          { requestId: id, planRevision: 1, taskKey: "second", milestone: "simulation_completed" },
        ]),
      ],
    },
  });
  await change(runnerA, "POST", "decisions", 201, {
    basisHash: request.approvalBasisHash,
    choice: "approve",
    comment: "Approve independent local tasks and their dependency",
  });

  async function admissionBody(cookie) {
    const { request: view } = await json(cookie, "GET", detail, 200);
    return {
      requestKey: randomUUID(),
      expectedVersion: view.version,
      planRevision: view.plan.revision,
      basisHash: view.approvalBasisHash,
    };
  }
  const submitRun = (cookie, taskKey, status, body, code) =>
    json(cookie, "POST", `${detail}/tasks/${taskKey}/runs`, status, body, code);
  async function admit(cookie, taskKey, code, status = code ? 409 : 202) {
    const result = await submitRun(cookie, taskKey, status, await admissionBody(cookie), code);
    return result.run;
  }

  async function assertHttpRunProjection(cookie, state, runs) {
    const { request: view } = await json(cookie, "GET", detail, 200);
    const { requests } = await json(cookie, "GET", `${project}/requests`, 200);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].id, id);
    assert.equal(requests[0].version, view.version);
    assert.equal(requests[0].state, state, "Request list lost the current execution state");
    assert.equal(view.state, state, "Request detail lost the current execution state");
    assert.deepEqual(
      new Map(view.runs.map((run) => [run.id, [run.taskKey, run.state]])),
      new Map(runs.map(({ run, state }) => [run.id, [run.taskKey, state]])),
    );
    return view.version;
  }

  async function facts(runId) {
    const {
      rows: [row],
    } = await pool.query(
      `SELECT run.state, run.reason, run.receipt, run.actor_id AS actor, run.lease_owner AS owner,
              run.lease_generation AS generation, run.budget_binding_id AS binding,
              run.budget_reserved_cents AS held, run.budget_spent_cents AS spent,
              run.lease_until <= clock_timestamp() AS expired,
              floor(extract(epoch FROM clock_timestamp()-run.started_at)*1000)::int AS age_ms,
              slot.resource, job.state AS job_state, job.retry_count,
              run.local_stopped_at IS NOT NULL AS stopped
       FROM workflow_runs run LEFT JOIN workflow_reservations slot ON slot.run_id=run.id
       JOIN ${WORKFLOW_QUEUE_SCHEMA}.job job ON job.id=run.id AND job.name=$2
       WHERE run.id=$1`,
      [runId, WORKFLOW_QUEUE],
    );
    assert(row, "Expected a durable run paired with a queue job");
    return row;
  }

  const ledgerCounts = async () =>
    (
      await pool.query(
        `SELECT (SELECT count(*)::int FROM workflow_runs WHERE request_id=$1) AS runs,
            (SELECT count(*)::int FROM outbox_events WHERE project_id=$2 AND type='workflow.run_admitted') AS admissions,
            (SELECT count(*)::int FROM ${WORKFLOW_QUEUE_SCHEMA}.job WHERE name=$3) AS jobs,
            (SELECT count(*)::int FROM workflow_reservations) AS slots`,
        [id, projects.a, WORKFLOW_QUEUE],
      )
    ).rows[0];
  async function refuse(cookie, taskKey, code, status = 409) {
    const before = await ledgerCounts();
    await admit(cookie, taskKey, code, status);
    assert.deepEqual(await ledgerCounts(), before);
  }

  const firstBody = await admissionBody(runnerA);
  const { run: firstRun } = await submitRun(runnerA, "first", 202, firstBody);
  const firstBridge = await within(first.entered.promise, "The first worker did not enter");
  assert(firstBridge);
  assert.equal((await facts(firstRun.id)).job_state, "active");

  const services = createApplicationServices(config);
  clean.defer(() => services.pool.end());
  const worker = new WorkflowWorker(
    services,
    new SnapshotStore(config.artifactRoot),
    executor("second-worker"),
    false,
    createLocalEffectHost(witness.adapter),
    true,
  );
  clean.defer(() => worker.close());
  clean.defer(() => second.release.resolve());
  const work = worker.boss.work.bind(worker.boss);
  worker.boss.work = (queue, options, handler) =>
    work(queue, options, async (jobs) => {
      for (const job of jobs) deliveredToSecond.push({ id: job.id, retryCount: job.retryCount });
      return handler(jobs);
    });
  await worker.start();

  const secondRun = await admit(runnerB, "second");
  const secondBridge = await within(second.entered.promise, "The second worker did not enter");
  assert(secondBridge);
  const parallel = await Promise.all([facts(firstRun.id), facts(secondRun.id)]);
  for (const run of parallel) {
    assert.equal(run.state, "running");
    assert.equal(run.job_state, "active");
    assert.equal(run.retry_count, 0);
    assert.equal(run.binding, binding);
    assert.equal(run.held, maxAttemptCents);
    assert.equal(run.spent, null);
    assert.equal(run.expired, false);
    assert(run.owner && run.resource);
  }
  assert.notEqual(parallel[0].owner, parallel[1].owner);
  assert.notEqual(parallel[0].resource, parallel[1].resource);
  const excessServices = createApplicationServices(config);
  const excessWorker = new WorkflowWorker(
    excessServices,
    new SnapshotStore(config.artifactRoot),
    deterministicExecutor,
    false,
    undefined,
    true,
  );
  try {
    await assert.rejects(excessWorker.start(), /All workflow worker permits are occupied/);
  } finally {
    await excessWorker.close();
    await excessServices.pool.end();
  }
  assert.deepEqual(
    parallel.map(({ actor }) => actor),
    [identities.b.id, identities.c.id],
  );
  assert.deepEqual(executorCalls, [
    { worker: "first-worker", task: "first", id: firstRun.id },
    { worker: "second-worker", task: "second", id: secondRun.id },
  ]);
  assert.equal(
    parallel.reduce((total, run) => total + run.held, 0),
    accountCents,
  );
  const activeRuns = [
    { run: firstRun, state: "running" },
    { run: secondRun, state: "running" },
  ];
  const activeVersion = await assertHttpRunProjection(runnerA, "running", activeRuns);
  const beforeReplay = await ledgerCounts();
  const replay = await submitRun(runnerA, "first", 200, firstBody);
  assert.equal(replay.run.id, firstRun.id);
  assert.equal(replay.run.state, "running");
  assert.equal(replay.requestVersion, activeVersion);
  await submitRun(runnerA, "capacity-probe", 409, firstBody, "REQUEST_CONFLICT");
  await submitRun(
    runnerB,
    "capacity-probe",
    409,
    { ...firstBody, requestKey: randomUUID() },
    "REVISION_CONFLICT",
  );
  assert.deepEqual(await ledgerCounts(), beforeReplay);
  assert.equal(await assertHttpRunProjection(runnerB, "running", activeRuns), activeVersion);
  await refuse(runnerA, "capacity-probe", "CAPACITY_BUSY");
  await refuse(runnerB, "after-second", "DEPENDENCY_BLOCKED", 422);

  const [firstChild, secondChild] = await Promise.all([
    firstBridge.reserve({ key: "first-child", maxCents: 60 }),
    secondBridge.reserve({ key: "second-child", maxCents: 60 }),
  ]);
  assert.notEqual(firstChild, secondChild);
  const envelopes = await pool.query(
    "SELECT id,run_id,max_cents FROM workflow_effect_envelopes WHERE run_id=ANY($1::uuid[])",
    [[firstRun.id, secondRun.id]],
  );
  assert.deepEqual(
    new Map(envelopes.rows.map((row) => [row.run_id, [row.id, row.max_cents]])),
    new Map([
      [firstRun.id, [firstChild, 60]],
      [secondRun.id, [secondChild, 60]],
    ]),
  );
  await assert.rejects(secondBridge.reserve({ key: "over-allocation", maxCents: 41 }), {
    code: "BUDGET_EXHAUSTED",
  });
  const effect = firstBridge.dispatch({ key: "original", envelopeId: firstChild, maxCents: 35 });
  const effectId = await within(
    witness.accepted,
    "The independent witness did not accept the effect",
  );
  assert.equal(
    await within(effect, "Original dispatch did not reach its lost-ack state"),
    undefined,
  );
  const unknown = await pool.query(
    "SELECT state,observed_cost_cents FROM workflow_effect_intents WHERE id=$1 AND run_id=$2",
    [effectId, firstRun.id],
  );
  assert.deepEqual(unknown.rows, [{ state: "unknown", observed_cost_cents: null }]);

  second.release.resolve();
  const settled = await until(
    () => facts(secondRun.id),
    (run) => run.state === "simulated" && run.job_state === "completed",
    "The independent run did not settle",
  );
  assert.equal(settled.spent, measuredCents);
  assert.equal(settled.resource, null);
  assert.equal((await facts(firstRun.id)).resource, parallel[0].resource);
  assert.equal((await facts(firstRun.id)).spent, null);
  await assertHttpRunProjection(runnerA, "running", [
    { run: firstRun, state: "running" },
    { run: secondRun, state: "simulated" },
  ]);
  await refuse(runnerA, "over-budget", "BUDGET_EXHAUSTED");

  // Let pg-boss expire the original 30-second claim and deliver the same job to the other worker.
  // The original executor is still alive. The second handler must classify, not launch another effect.
  const recovered = await until(
    () => facts(firstRun.id),
    (run) => run.state === "uncertain" && run.job_state === "completed" && run.retry_count === 1,
    "The original job was not naturally redelivered and fenced",
    52_000,
  );
  assert.deepEqual(
    deliveredToSecond.filter((job) => job.id === firstRun.id),
    [{ id: firstRun.id, retryCount: 1 }],
  );
  assert.equal(recovered.generation, String(BigInt(parallel[0].generation) + 1n));
  assert.equal(recovered.reason, "RECOVERY_REQUIRED");
  assert(recovered.age_ms >= 30_000, "Redelivery preceded the natural business lease deadline");
  assert.equal(recovered.resource, parallel[0].resource);
  assert.equal(recovered.held, maxAttemptCents);
  assert.equal(recovered.spent, null);
  assert.equal(recovered.receipt, null);
  assert.equal(recovered.stopped, false);
  assert.equal(executorCalls.filter(({ id }) => id === firstRun.id).length, 1);

  const dependent = await admit(runnerB, "after-second");
  const advanced = await until(
    () => facts(dependent.id),
    (run) => run.state === "simulated" && run.job_state === "completed",
    "The dependent task could not use the available slot",
  );
  assert.deepEqual(
    executorCalls.filter(({ id }) => id === dependent.id).map(({ task }) => task),
    ["after-second"],
  );
  const pending = await facts(firstRun.id);
  assert.equal(pending.state, "uncertain");
  assert.equal(pending.resource, recovered.resource);
  assert.equal(pending.held, recovered.held);
  assert.equal(pending.spent, null);
  assert.equal(pending.stopped, false);
  assert.equal(advanced.spent + settled.spent + pending.held, accountCents);
  await assertHttpRunProjection(runnerA, "uncertain", [
    { run: firstRun, state: "uncertain" },
    { run: secondRun, state: "simulated" },
    { run: dependent, state: "simulated" },
  ]);

  first.release.resolve();
  const [late] = await within(first.late.promise, "The original worker did not return");
  assert.equal(late.status, "rejected");
  assert(["FORBIDDEN", "RUN_NOT_ACTIVE"].includes(late.reason.code));
  const lateResult = await until(
    () => facts(firstRun.id),
    (run) => run.stopped,
    "The original worker's physical stop was not recorded",
  );
  assert.equal(lateResult.state, "uncertain");
  assert.equal(lateResult.receipt, null);
  assert.equal(lateResult.spent, null);
  assert.equal(lateResult.held, maxAttemptCents);
  assert.equal(lateResult.resource, null);
  // COLLAB02 (CLR-B15): d manages workflows in Q. P's run and effect stay unreachable from P, from
  // Q and through Q's own request, and no observation reaches the host.
  const observePath = `${detail}/runs/${firstRun.id}/effects/${effectId}/observe`;
  await pool.query(
    `INSERT INTO project_capabilities(project_id,user_id,capability)
       SELECT $1,$2,c FROM unnest($3::text[]) c ON CONFLICT DO NOTHING`,
    [projects.b, identities.d.id, ["project.submit_requests", "project.manage_workflow"]],
  );
  const outsider = await login(identities.d);
  const qProject = `/api/e3/projects/${projects.b}`;
  const { preview: qDraft } = await json(outsider, "POST", `${qProject}/submission-previews`, 201, {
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
  });
  await json(outsider, "POST", `${qProject}/submission-previews/${qDraft.id}/confirm`, 200, {
    sha256: qDraft.sha256,
  });
  const { request: qRequest } = await json(outsider, "POST", `${qProject}/requests`, 201, {
    requestKey: randomUUID(),
    previewId: qDraft.id,
    sha256: qDraft.sha256,
  });
  for (const path of [
    observePath,
    observePath.replace(project, qProject),
    observePath.replace(detail, `${qProject}/requests/${qRequest.id}`),
  ])
    await json(outsider, "POST", path, 404, {}, "NOT_FOUND").catch((error) =>
      assert.fail(`SUBST-03 ${path.replaceAll(/[0-9a-f-]{36}/g, ":id")}: ${error.message}`),
    );
  const observation = await json(author, "POST", observePath, 200, {});
  assert.equal(observation.state, "observed");
  assert.equal(observation.costCents, measuredCents);
  assert.equal((await facts(firstRun.id)).spent, measuredCents);
  assert.deepEqual(witness.operations, [
    { method: "POST", id: effectId },
    { method: "GET", id: effectId },
  ]);
  assert.deepEqual(witness.errors, []);
  assert.equal((await witness.journal()).length, 1);
  assert.deepEqual(await ledgerCounts(), { runs: 3, admissions: 3, jobs: 3, slots: 0 });
  const {
    rows: [terminal],
  } = await pool.query("SELECT count(*)::int AS count FROM outbox_events WHERE event_key=$1", [
    `workflow.run_terminal:${firstRun.id}`,
  ]);
  assert.equal(terminal.count, 1);

  return {
    scope: "LOCAL/SYNTHETIC",
    cases: ["COLLAB09", "COLLAB10"],
    infrastructure: "Disposable PostgreSQL 18, real pg-boss, two workers, loopback HTTP witness",
    distinctPrincipals: identities.b.id !== identities.c.id,
    distinctActiveOwnersAndSlots: true,
    thirdWorkerDenied: true,
    caps: { organizationCents: 300, projectCents: 250, accountCents },
    activeHoldsCents: parallel.map(({ held }) => held),
    listAndDetailPreservedSiblingStates: true,
    exactReplayAndStaleVersionLeftLedgerUnchanged: true,
    concurrentChildEnvelopes: 2,
    fullCapacityRejectedBeforeQueueOrOutbox: true,
    dependencyBlockedUntilPredecessorCompleted: true,
    siblingProgressPreservedUnknownRequestState: true,
    headroomCents: 83,
    refusedAvailableSlotRequestCents: 84,
    naturalRedelivery: {
      firstAttempt: 0,
      secondAttempt: recovered.retry_count,
      measuredAgeMs: recovered.age_ms,
      originalExecutorCalls: 1,
    },
    unknownAfterRedeliveryCents: recovered.held,
    lateResultReceipt: lateResult.receipt,
    observedHttp: {
      writes: 1,
      readbacks: 1,
      settledCents: measuredCents,
      terminalEvents: terminal.count,
    },
    providerCalls: 0,
  };
}

console.log(JSON.stringify(await runForgeLab("parallel-worker", exercise), null, 2));
