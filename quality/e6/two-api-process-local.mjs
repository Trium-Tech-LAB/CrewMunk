// COLLAB10: two real API processes (separate `node` processes of the built apps/api) on one
// PostgreSQL and one pg-boss queue. The exclusive E3 worker lease is held by one process at a
// time; the holder is killed (SIGKILL) at two points and the other process takes over; a job
// pg-boss redelivers while the dead holder's claim is still live is refused. The target is the
// loopback witness of parallel-worker-local.mjs, in this parent process, so one write count spans
// every API process. Tagged assertion text lets the fault-control bench match the guard that failed.
//
//   node quality/e6/two-api-process-local.mjs            the recipe (parent)
//   node quality/e6/two-api-process-local.mjs --child    one API process (started by the parent)
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { open, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as wait } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { buildApp } from "../../apps/api/dist/app.js";
import { setExecutionDrain } from "../../apps/api/dist/execution-maintenance.js";
import { createFixtureE3 } from "../../apps/api/dist/fixture-e3.js";
import { createGitHubReader } from "../../apps/api/dist/workflow/git-reader.js";
import { WorkflowWorker, deterministicExecutor } from "../../apps/api/dist/workflow/worker.js";
import { WORKFLOW_QUEUE, WORKFLOW_QUEUE_SCHEMA } from "../../packages/domain/dist/index.js";
import { asRuleManager } from "./rule-manager.mjs";

const limit = 15_000;
const targetId = "two-api-witness";
const measuredCents = 17;
const maxAttemptCents = 100;
const digest = (value) => createHash("sha256").update(value).digest("hex");

// ---- one API process ----------------------------------------------------------------------
// A thin launcher over the built app: main-e3.js offers no way to inject the executor or the
// loopback effect adapter. It runs the same `buildApp` (E3 profile, exclusive worker lease).
async function child() {
  const role = process.env.TWO_API_ROLE;
  const hangBeforeClaim = process.env.TWO_API_HANG_BEFORE_CLAIM;
  const config = JSON.parse(process.env.TWO_API_CONFIG);
  const witness = `http://127.0.0.1:${process.env.TWO_API_WITNESS_PORT}`;
  const say = (event) => process.stdout.write(`${JSON.stringify({ role, ...event })}\n`);

  async function send(method, command, signal) {
    const response = await fetch(`${witness}/effects/${command.id}`, {
      method,
      signal,
      headers: { "content-type": "application/json" },
      body: method === "POST" ? JSON.stringify(command) : undefined,
    });
    assert.equal(response.status, 200);
    return response.json();
  }
  const executor = {
    ...deterministicExecutor,
    async run(input, signal, effect) {
      say({ event: "executor", task: input.task.key, id: input.runId });
      await effect.dispatch({ key: input.task.key, maxCents: 40 });
      if (input.task.key === "handoff") return { text: "A completed handoff", costCents: 0 };
      // The task that is killed after its dispatch: it never returns.
      await new Promise((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
      );
    },
  };

  const workers = [];
  const start = WorkflowWorker.prototype.start;
  WorkflowWorker.prototype.start = function (...args) {
    workers.push(this);
    return start.apply(this, args);
  };
  // Every delivery pg-boss makes to this process is reported with the claim's state as read from
  // PostgreSQL just before the handler runs. A process can also be held before its first claim.
  const execute = WorkflowWorker.prototype.execute;
  WorkflowWorker.prototype.execute = async function (id, retryCount, run) {
    const {
      rows: [row],
    } = await this.services.pool.query(
      `SELECT task_key, state, lease_until, lease_until>clock_timestamp() AS lease_live,
              clock_timestamp() AS at FROM workflow_runs WHERE id=$1`,
      [id],
    );
    say({ event: "delivery", id, retryCount, ...row });
    if (row.task_key === hangBeforeClaim && retryCount === 0) {
      say({ event: "held-before-claim", id });
      await new Promise(() => {});
    }
    try {
      await execute.call(this, id, retryCount, run);
      say({ event: "delivery-done", id, retryCount });
    } catch (error) {
      say({ event: "delivery-refused", id, retryCount, message: error.message });
      throw error;
    }
  };

  const app = buildApp(config, undefined, {
    ...config,
    executor,
    localEffects: {
      targetId,
      bindingSha256: digest(`two-api-fixture:${process.env.TWO_API_WITNESS_PORT}`),
      start: (command, signal) => send("POST", command, signal),
      observe: (command, signal) => send("GET", command, signal),
    },
    gitReader: createGitHubReader(undefined, async () => assert.fail("Loopback fixture only")),
  });
  try {
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    const [worker] = workers;
    // The worker's lease backend, read on its own serialized connection.
    const { rows } = await worker.withLease((lease) =>
      lease.query("SELECT pg_backend_pid() AS pid"),
    );
    say({ event: "ready", origin, leasePid: rows[0].pid });
  } catch (error) {
    say({ event: "start-refused", message: error.message });
    process.exit(3);
  }
  process.on("SIGTERM", () => {
    app.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  });
}

// ---- the recipe ---------------------------------------------------------------------------
async function within(promise, label, ms = limit) {
  const expired = Symbol(label);
  const value = await Promise.race([promise, wait(ms, expired, { ref: false })]);
  assert.notEqual(value, expired, label);
  return value;
}

async function until(read, matches, label, ms = limit) {
  const end = performance.now() + ms;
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
    await c.query(
      `INSERT INTO workflow_budget_caps(id,scope,scope_id,limit_micros)
       VALUES ($1,'organization',$2,3000000),($3,'project',$4,2500000),($5,'account',$6,2000000)`,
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

// The target outside every API process: a durable journal, one write per intent id, an
// acknowledgment that can be dropped on demand.
async function openWitness(stateRoot, clean) {
  const path = join(stateRoot, "two-api-witness.jsonl");
  const file = await open(path, "ax", 0o600);
  clean.defer(() => file.close());
  const witness = { mode: "ack", posts: [], reads: [], errors: [] };
  const journal = async () =>
    (await readFile(path, "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  witness.journal = journal;
  const server = createServer(async (req, res) => {
    try {
      const id = /^\/effects\/([0-9a-f-]{36})$/.exec(req.url)?.[1];
      assert(id && ["GET", "POST"].includes(req.method));
      if (req.method === "GET") {
        witness.reads.push(id);
        const rows = (await journal()).filter((entry) => entry.id === id);
        assert.equal(rows.length, 1);
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(rows[0]));
        return;
      }
      let body = "";
      req.setEncoding("utf8");
      for await (const chunk of req) {
        body += chunk;
        assert(body.length <= 1024);
      }
      const command = JSON.parse(body);
      assert.equal(command.id, id);
      assert.equal(command.kind, "append_fixture_marker");
      assert.equal(command.targetId, targetId);
      // The target itself refuses a second write for the same intent.
      assert(!(await journal()).some((entry) => entry.id === id));
      const receipt = {
        ...command,
        receiptHash: digest(`${id}:${command.inputHash}`),
        costCents: measuredCents,
      };
      await file.writeFile(`${JSON.stringify(receipt)}\n`);
      await file.sync();
      witness.posts.push(id);
      if (witness.mode === "lose-ack") res.destroy();
      else res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(receipt));
    } catch (error) {
      witness.errors.push(error);
      res.destroy();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  witness.port = server.address().port;
  clean.defer(async () => {
    const closing = new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    server.closeAllConnections();
    await closing;
  });
  return witness;
}

// pg-boss itself, as one more supervisor of the queue with a one-second pass (its default is
// sixty, so in production a redelivery comes 30 to 90 s after the fetch): it expires an active job
// whose window has elapsed and puts it back for retry. Nothing here fetches or delivers a job.
// It starts when the caller says so: the handoff run's redelivery is held back until the
// recovery sweep has had several passes at the run (see below).
async function openSupervisor(pool, clean) {
  const { PgBoss } = await import(
    pathToFileURL(
      join(import.meta.dirname, "../../packages/domain/node_modules/pg-boss/dist/index.js"),
    )
  );
  const boss = new PgBoss({
    schema: WORKFLOW_QUEUE_SCHEMA,
    db: { executeSql: (query, values) => pool.query(query, values) },
    migrate: false,
    schedule: false,
    reindex: false,
    persistQueueStats: false,
    superviseIntervalSeconds: 1,
    monitorIntervalSeconds: 1,
  });
  boss.on("error", () => {});
  let started = false;
  clean.defer(() => started && boss.stop({ graceful: true, timeout: 5000, close: false }));
  return async () => {
    if (started) return;
    started = true;
    await boss.start({ attempts: 1 });
  };
}

async function exercise(config, pool, clean) {
  const { projects, identities, organizationId } = await createFixtureE3(config);
  await provision(pool, organizationId, projects.a);
  await pool.query(
    "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability='project.admit_recipe'",
    [projects.a, identities.a.id],
  );
  await pool.query("INSERT INTO project_capabilities VALUES($1,$2,'project.admit_recipe')", [
    projects.a,
    identities.c.id,
  ]);
  const witness = await openWitness(config.stateRoot, clean);
  const startSupervisor = await openSupervisor(pool, clean);

  // ---- API processes ----
  const children = [];
  clean.defer(async () => {
    const live = children.filter(
      (c) => c.process.exitCode === null && c.process.signalCode === null,
    );
    for (const c of live) c.process.kill("SIGTERM");
    await Promise.race([Promise.all(live.map((c) => c.exited)), wait(6000)]);
    for (const c of live) c.process.kill("SIGKILL");
  });
  const allEvents = [];
  function launch(role, env = {}) {
    const process = spawn(globalThis.process.execPath, [import.meta.filename, "--child"], {
      env: {
        ...globalThis.process.env,
        TWO_API_ROLE: role,
        TWO_API_CONFIG: JSON.stringify(config),
        TWO_API_WITNESS_PORT: String(witness.port),
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const c = { role, process, events: [], stderr: [] };
    c.exited = once(process, "exit");
    process.stderr.on("data", (chunk) => c.stderr.push(String(chunk)));
    createInterface({ input: process.stdout }).on("line", (line) => {
      try {
        const event = { ...JSON.parse(line), process: c };
        c.events.push(event);
        allEvents.push(event);
      } catch {
        // Not an event line.
      }
    });
    children.push(c);
    return c;
  }
  const seen = (c, name) => c.events.filter((event) => event.event === name);
  // Starts a process and reports how its start ended. A refused start exits at once.
  async function attempt(role, env, label) {
    const c = launch(role, env);
    const ended = await until(
      () => seen(c, "ready")[0] ?? seen(c, "start-refused")[0],
      Boolean,
      `${label}: the process neither started nor refused`,
      30_000,
    );
    if (ended.event === "start-refused")
      await within(c.exited, `${label}: a refused start stayed up`);
    return { c, ended };
  }
  // What a supervisor that restarts a failed service does: try again until the lease is free.
  async function startWhenFree(role, env, label, ms) {
    const end = performance.now() + ms;
    while (performance.now() < end) {
      const { c, ended } = await attempt(role, env, label);
      if (ended.event === "ready") return { c };
      await wait(250);
    }
    assert.fail(`${label}: the lease was never taken`);
  }
  const leaseHolders = async () =>
    (
      await pool.query(
        `SELECT pid FROM pg_locks WHERE locktype='advisory' AND granted AND objsubid=1
           AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
           AND objid=hashtext('crewmunk-e3-worker-v1')::oid`,
      )
    ).rows.map((row) => row.pid);

  // ---- HTTP through whichever process is up ----
  async function http(origin, cookie, method, path, status, body) {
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
    assert.equal(response.status, status, JSON.stringify(result));
    return { result, response };
  }
  async function login(origin, { id, email, password }) {
    const { result, response } = await http(origin, undefined, "POST", "/api/e1/login", 200, {
      email,
      password,
    });
    assert.equal(result.user.id, id);
    return response.headers
      .getSetCookie()
      .map((item) => item.split(";", 1)[0])
      .join("; ");
  }

  // ---- A takes the exclusive lease ----
  const a = launch("a", { TWO_API_HANG_BEFORE_CLAIM: "handoff" });
  const aReady = await until(
    () => seen(a, "ready")[0] ?? seen(a, "start-refused")[0],
    Boolean,
    "The first API process did not start",
    30_000,
  );
  assert.equal(
    aReady.event,
    "ready",
    `TWO-API-01 the first API process was refused: ${aReady.message}`,
  );
  assert.deepEqual(
    await leaseHolders(),
    [aReady.leasePid],
    "TWO-API-01 the first API process does not hold the only worker lease",
  );

  const author = await login(aReady.origin, identities.a);
  const runnerA = await login(aReady.origin, identities.b);
  const project = `/api/e3/projects/${projects.a}`;
  const json = async (origin, cookie, ...args) => (await http(origin, cookie, ...args)).result;
  const { preview } = await json(
    aReady.origin,
    author,
    "POST",
    `${project}/submission-previews`,
    201,
    {
      requestKey: randomUUID(),
      source: {
        kind: "direct",
        target: { kind: "unqualified" },
        title: "Two API processes",
        objective: "One worker lease at a time across API processes",
        result: "Admitted work survives the loss of the lease holder",
        criteria: ["No admitted run executes twice"],
        impacts: "",
      },
    },
  );
  await json(
    aReady.origin,
    author,
    "POST",
    `${project}/submission-previews/${preview.id}/confirm`,
    200,
    {
      sha256: preview.sha256,
    },
  );
  let { request } = await json(aReady.origin, author, "POST", `${project}/requests`, 201, {
    requestKey: randomUUID(),
    previewId: preview.id,
    sha256: preview.sha256,
  });
  const detail = `${project}/requests/${request.id}`;
  async function change(cookie, method, route, status, fields) {
    ({ request } = await json(aReady.origin, cookie, method, `${detail}/${route}`, status, {
      requestKey: randomUUID(),
      expectedVersion: request.version,
      ...fields,
    }));
  }
  const task = (key) => ({
    key,
    maxCostEur: 1,
    title: key,
    deliverable: "A local accounting record",
    criteria: ["Run once under one claim"],
    dependencies: [],
  });
  await change(author, "PUT", "triage", 200, { channel: "application", risk: "low", priority: 4 });
  // D16: e, a manager who does not write the plan, sets its rule.
  const ruleManager = await login(aReady.origin, identities.e);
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
      budgetEur: 2,
      tasks: [task("handoff"), task("dispatched")],
    },
  });
  await change(runnerA, "POST", "decisions", 201, {
    basisHash: request.approvalBasisHash,
    choice: "approve",
    comment: "Approve the two takeover schedules",
  });
  async function admit(origin, cookie, taskKey) {
    const { request: view } = await json(origin, cookie, "GET", detail, 200);
    return (
      await json(origin, cookie, "POST", `${detail}/tasks/${taskKey}/runs`, 202, {
        requestKey: randomUUID(),
        expectedVersion: view.version,
        planRevision: view.plan.revision,
        basisHash: view.approvalBasisHash,
      })
    ).run;
  }
  async function facts(id) {
    const {
      rows: [row],
    } = await pool.query(
      `SELECT run.state, run.reason, run.receipt IS NOT NULL AS receipt,
              run.lease_owner AS owner, run.lease_generation::text AS generation, run.lease_until,
              run.local_dispatch_generation::text AS dispatched,
              run.local_stopped_at IS NOT NULL AS stopped,
              run.budget_reserved_cents AS held, run.budget_spent_cents AS spent,
              slot.resource AS slot, slot.lease_owner AS slot_owner,
              slot.lease_generation::text AS slot_generation,
              job.state AS job_state, job.retry_count, job.started_on
       FROM workflow_runs run LEFT JOIN workflow_reservations slot ON slot.run_id=run.id
       LEFT JOIN ${WORKFLOW_QUEUE_SCHEMA}.job job ON job.id=run.id AND job.name=$2
       WHERE run.id=$1`,
      [id, WORKFLOW_QUEUE],
    );
    assert(row, "Expected a run paired with its queue job");
    return row;
  }
  const intents = async (runId) =>
    (
      await pool.query(
        "SELECT id, state, observed_cost_cents FROM workflow_effect_intents WHERE run_id=$1 ORDER BY id",
        [runId],
      )
    ).rows;
  const executorCalls = (runId) =>
    allEvents.filter((event) => event.event === "executor" && event.id === runId);

  // ---- 1. the second process is refused while the lease is held ----
  const idleRefusal = await attempt("b", {}, "TWO-API-01 idle holder");
  assert.equal(
    idleRefusal.ended.event,
    "start-refused",
    "TWO-API-01 a second API process started while the exclusive lease was held",
  );
  assert.equal(idleRefusal.ended.message, "The exclusive workflow worker lease is occupied.");
  assert.equal(idleRefusal.c.process.exitCode, 3);

  // ---- 2a. R1: A fetches the job and is killed before any claim ----
  const handoff = await admit(aReady.origin, runnerA, "handoff");
  await until(
    () => seen(a, "held-before-claim")[0],
    Boolean,
    "The first process did not fetch the handoff job",
  );
  const heldFacts = await facts(handoff.id);
  assert.deepEqual(
    { state: heldFacts.state, job: heldFacts.job_state, retry: heldFacts.retry_count },
    { state: "queued", job: "active", retry: 0 },
  );
  assert.equal(heldFacts.generation, "0");
  const busyRefusal = await attempt("b", {}, "TWO-API-01 busy holder");
  assert.equal(
    busyRefusal.ended.event,
    "start-refused",
    "TWO-API-01 a second API process started while the holder had a job in hand",
  );
  assert.deepEqual(
    await facts(handoff.id),
    heldFacts,
    "TWO-API-01 a refused process changed the run or its job",
  );
  assert.deepEqual(await leaseHolders(), [aReady.leasePid]);

  const killedAt = performance.now();
  a.process.kill("SIGKILL");
  const aExit = await within(a.exited, "The first process did not die");
  assert.equal(aExit[1], "SIGKILL");
  // A killed process on a live host closes its sockets and PostgreSQL drops the advisory lock at
  // once. A host or network loss would hold it until the backend notices the dead connection.
  await until(leaseHolders, (holders) => holders.length === 0, "The dead holder kept the lease");
  const { c: b } = await startWhenFree("b", {}, "TWO-API-02 takeover", 30_000);
  const takeoverMs = Math.round(performance.now() - killedAt);
  const bReady = seen(b, "ready")[0];
  assert.deepEqual(await leaseHolders(), [bReady.leasePid], "TWO-API-02 B does not hold the lease");

  // The run is still the dead holder's: queued, with the admission's own 30 s lease live, and its
  // job still pg-boss's to redeliver. B's start recovery leaves it.
  const afterTakeover = await facts(handoff.id);
  assert.deepEqual(
    { state: afterTakeover.state, job: afterTakeover.job_state, retry: afterTakeover.retry_count },
    { state: "queued", job: "active", retry: 0 },
    "TWO-API-02 the new holder changed the run its predecessor left in hand",
  );
  assert.equal(executorCalls(handoff.id).length, 0);

  // Once that lease lapses, B's orphan sweep (a pass every 2 s) must keep leaving the run while
  // pg-boss owns its job. The redelivery is held back, deterministically, until the lease has
  // been lapsed for 6 s, three sweep passes, before the supervisor expires the job.
  const sweepWindowStart = performance.now();
  await until(
    async () =>
      (
        await pool.query(
          "SELECT clock_timestamp() >= $1::timestamptz + interval '6 seconds' AS lapsed",
          [heldFacts.lease_until],
        )
      ).rows[0].lapsed,
    Boolean,
    "The admission lease of the handoff run did not lapse",
    45_000,
  );
  const sweptFacts = await facts(handoff.id);
  assert.deepEqual(
    { state: sweptFacts.state, job: sweptFacts.job_state, retry: sweptFacts.retry_count },
    { state: "queued", job: "active", retry: 0 },
    "TWO-API-02 the orphan sweep recovered a run whose job pg-boss still owns",
  );
  assert.equal(executorCalls(handoff.id).length, 0);

  // ---- 2b. redelivery to B after the job's own expiry ----
  witness.mode = "ack";
  await startSupervisor();
  const supervisorStartedMs = Math.round(performance.now() - sweepWindowStart);
  const settled = await until(
    () => facts(handoff.id),
    (row) => row.state !== "queued" && row.state !== "running",
    "TWO-API-02 the handed-off run did not finish after the takeover",
    75_000,
  );
  // A run that would end `simulated` while it has effect intents is ended as an outcome to
  // review instead (worker.ts terminal), and its observed cost is settled.
  assert.deepEqual(
    { state: settled.state, reason: settled.reason, receipt: settled.receipt },
    { state: "uncertain", reason: "RECOVERY_REQUIRED", receipt: false },
    "TWO-API-02 the handed-off run did not end in the effect fixture's reviewed state",
  );
  const redelivery = seen(b, "delivery").filter((event) => event.id === handoff.id);
  assert.deepEqual(
    redelivery.map(({ retryCount }) => retryCount),
    [1],
    "TWO-API-02 the job was not redelivered to the new holder exactly once",
  );
  assert(
    new Date(redelivery[0].at) - heldFacts.started_on >= 30_000,
    "TWO-API-02 pg-boss redelivered before the job's own expiry",
  );
  assert.deepEqual(
    executorCalls(handoff.id).map(({ role }) => role),
    ["b"],
    "TWO-API-02 the handed-off run did not reach the executor exactly once, in B",
  );
  const handoffIntents = await intents(handoff.id);
  assert.equal(handoffIntents.length, 1, "TWO-API-02 more than one effect intent");
  assert.deepEqual(
    witness.posts,
    [handoffIntents[0].id],
    "TWO-API-02 the target did not receive exactly one write for the handed-off run",
  );
  assert.deepEqual(handoffIntents[0].state, "observed");
  assert.equal(
    settled.spent,
    measuredCents,
    "TWO-API-02 the hold was not settled to the observed cost",
  );
  assert.equal(settled.stopped, true);
  assert.equal(settled.slot, null, "TWO-API-02 the settled run kept its slot");

  // ---- 3 and 4. R2: B dispatches, the target accepts, B is killed; C is redelivered the job ----
  witness.mode = "lose-ack";
  const runnerB = await login(bReady.origin, identities.b);
  const dispatched = await admit(bReady.origin, runnerB, "dispatched");
  const unknown = await until(
    () => intents(dispatched.id),
    (rows) => rows[0]?.state === "unknown",
    "TWO-API-04 the dispatched effect did not reach its lost-acknowledgment state",
  );
  const claimed = await facts(dispatched.id);
  assert.deepEqual(
    { state: claimed.state, dispatched: claimed.dispatched === claimed.generation },
    { state: "running", dispatched: true },
  );
  assert.equal(witness.posts.length, 2);
  const bKilledAt = performance.now();
  b.process.kill("SIGKILL");
  assert.equal((await within(b.exited, "B did not die"))[1], "SIGKILL");
  await until(leaseHolders, (holders) => holders.length === 0, "The dead holder kept the lease");
  const { c } = await startWhenFree("c", {}, "TWO-API-03 takeover", 30_000);
  const cTakeoverMs = Math.round(performance.now() - bKilledAt);
  const cReady = seen(c, "ready")[0];
  assert.deepEqual(await leaseHolders(), [cReady.leasePid]);

  const claim = (row) => ({
    state: row.state,
    reason: row.reason,
    owner: row.owner,
    generation: row.generation,
    lease_until: row.lease_until,
    dispatched: row.dispatched,
    stopped: row.stopped,
    held: row.held,
    spent: row.spent,
    slot: row.slot,
    slot_owner: row.slot_owner,
    slot_generation: row.slot_generation,
  });
  const leaseLeftMs = async () =>
    (
      await pool.query(
        "SELECT extract(epoch FROM lease_until-clock_timestamp())*1000 AS ms FROM workflow_runs WHERE id=$1",
        [dispatched.id],
      )
    ).rows[0].ms;
  const before = await facts(dispatched.id);
  assert(
    (await leaseLeftMs()) > 10_000,
    "TWO-API-03 the dead holder's claim lapsed before the redelivery",
  );
  // pg-boss's expiry window for the job is shortened to 2 s; the claim itself is not touched. The
  // supervisor expires the job and puts it back; the new holder's own poll fetches it.
  const shortened = await pool.query(
    `UPDATE ${WORKFLOW_QUEUE_SCHEMA}.job SET expire_seconds=2
      WHERE id=$1 AND name=$2 AND state='active'`,
    [dispatched.id, WORKFLOW_QUEUE],
  );
  assert.equal(shortened.rowCount, 1);
  const outcome = () => ({
    deliveries: seen(c, "delivery").filter((event) => event.id === dispatched.id),
    refused: seen(c, "delivery-refused").filter((event) => event.id === dispatched.id),
    done: seen(c, "delivery-done").filter((event) => event.id === dispatched.id),
  });
  // The first redelivery is answered by a refusal; a missing guard shows as a finished handler
  // or as a second executor call instead.
  await until(
    () => {
      const { refused, done } = outcome();
      return refused.length || done.length || executorCalls(dispatched.id).length > 1;
    },
    Boolean,
    "TWO-API-03 pg-boss did not redeliver the job to the new holder",
  );
  assert.equal(
    executorCalls(dispatched.id).length,
    1,
    "TWO-API-04 a redelivery reached the executor again",
  );
  const { deliveries, refused, done } = outcome();
  for (const delivery of deliveries) {
    assert(delivery.retryCount >= 1, "TWO-API-03 the delivery was not a pg-boss redelivery");
    assert.equal(
      delivery.lease_live,
      true,
      "TWO-API-03 the redelivery arrived after the claim lapsed",
    );
  }
  assert(refused.length >= 1, "TWO-API-03 the new holder did not refuse the redelivered job");
  for (const event of refused)
    assert.match(
      event.message,
      /encore détenu/,
      `TWO-API-03 the new holder took a job whose lease was live: ${event.message}`,
    );
  assert.equal(done.length, 0, "TWO-API-03 the new holder accepted a job under a live claim");
  assert.deepEqual(
    claim(await facts(dispatched.id)),
    claim(before),
    "TWO-API-03 a redelivery changed the dead holder's live claim",
  );

  // The claim lapses. The two redeliveries inside it used up the job's retries, so recovery is the
  // orphan sweep's, not a redelivery's.
  const lapsed = await until(
    () => facts(dispatched.id),
    (row) => row.state !== "running",
    "TWO-API-04 the dead holder's run was not recovered after its claim lapsed",
    60_000,
  );
  assert.deepEqual(
    { state: lapsed.state, reason: lapsed.reason, receipt: lapsed.receipt },
    { state: "uncertain", reason: "RECOVERY_REQUIRED", receipt: false },
    "TWO-API-04 the recovered run is not an unknown outcome",
  );
  assert(
    !["created", "retry", "active"].includes(lapsed.job_state),
    "TWO-API-04 the run was recovered while pg-boss still owned its job",
  );
  // Every redelivery, read again now that the claim has lapsed, came inside the live claim and
  // was refused; none reached the executor.
  const all = outcome();
  assert.deepEqual(
    all.deliveries.map(({ retryCount }) => retryCount),
    [1, 2],
    "TWO-API-03 the job was not redelivered twice, inside the live claim",
  );
  for (const delivery of all.deliveries)
    assert.equal(
      delivery.lease_live,
      true,
      "TWO-API-03 a redelivery arrived after the claim lapsed",
    );
  assert.equal(
    all.refused.length,
    all.deliveries.length,
    "TWO-API-03 a redelivery was not refused",
  );
  for (const event of all.refused)
    assert.match(
      event.message,
      /encore détenu/,
      `TWO-API-03 the new holder took a job whose lease was live: ${event.message}`,
    );
  assert.equal(all.done.length, 0, "TWO-API-03 the new holder accepted a job under a live claim");
  assert.deepEqual(
    executorCalls(dispatched.id).map(({ role }) => role),
    ["b"],
    "TWO-API-04 the dispatched run reached the executor more than once",
  );
  assert.equal(witness.posts.length, 2, "TWO-API-04 the target received a second write");
  assert.deepEqual(
    (await intents(dispatched.id)).map(({ id, state }) => ({ id, state })),
    unknown.map(({ id, state }) => ({ id, state })),
    "TWO-API-04 the recovery changed the effect ledger",
  );
  // The dead executor left no stop witness: the hold stays whole until someone reconciles.
  assert.deepEqual(
    { held: lapsed.held, spent: lapsed.spent, stopped: lapsed.stopped },
    { held: maxAttemptCents, spent: null, stopped: false },
    "TWO-API-04 the hold of a run with an unknown effect was released",
  );

  // The effect is read back through the new holder, from the target, without a second write.
  const observer = await login(cReady.origin, identities.a);
  const observation = await json(
    cReady.origin,
    observer,
    "POST",
    `${detail}/runs/${dispatched.id}/effects/${unknown[0].id}/observe`,
    200,
    {},
  );
  assert.equal(observation.state, "observed");
  assert.equal(observation.costCents, measuredCents);
  assert.deepEqual(witness.reads, [unknown[0].id]);
  assert.equal(witness.posts.length, 2);
  assert.equal((await witness.journal()).length, 2);
  assert.deepEqual(witness.errors, []);

  return {
    scope: "LOCAL/SYNTHETIC",
    case: "COLLAB10",
    infrastructure: "Disposable PostgreSQL 18, real pg-boss, three successive API processes",
    leaseWhileHeld: {
      holders: 1,
      secondProcessStart: idleRefusal.ended.message,
      refusedWithJobInHandRunAndJobUnchanged: true,
    },
    takeover: {
      afterFirstSigkill: { holder: bReady.role, msToHoldingTheLease: takeoverMs },
      afterSecondSigkill: { holder: cReady.role, msToHoldingTheLease: cTakeoverMs },
      queuedRunKept: true,
    },
    handoff: {
      redeliveredRetryCount: redelivery[0].retryCount,
      msFromTakeoverToSupervisorStart: supervisorStartedMs,
      msAfterFirstFetch: new Date(redelivery[0].at) - heldFacts.started_on,
      executorCalls: executorCalls(handoff.id).length,
      targetWrites: 1,
      state: settled.state,
      reason: settled.reason,
      spentCents: settled.spent,
      slotFreed: settled.slot === null,
    },
    liveLeaseRedelivery: {
      redeliveredRetryCounts: all.deliveries.map(({ retryCount }) => retryCount),
      allRefused: all.refused.length === all.deliveries.length,
      claimUnchanged: true,
      leaseLeftAtFirstRefusalMs: Math.round(
        Math.min(...deliveries.map((d) => new Date(d.lease_until) - new Date(d.at))),
      ),
    },
    killedAfterDispatch: {
      executorCalls: 1,
      targetWrites: 1,
      afterLapse: {
        recoveredBy: "orphan sweep, job retries used up",
        jobState: lapsed.job_state,
        state: lapsed.state,
        reason: lapsed.reason,
        heldCents: lapsed.held,
      },
      readback: { state: observation.state, costCents: observation.costCents, writes: 2 },
    },
  };
}

if (process.argv[2] === "--child") await child();
else {
  const { runForgeLab } = await import("../e5/forge-lab.mjs");
  console.log(JSON.stringify(await runForgeLab("two-api-process", exercise), null, 2));
}
