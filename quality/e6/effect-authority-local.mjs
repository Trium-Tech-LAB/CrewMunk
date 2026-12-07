import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { open, readFile } from "node:fs/promises";
import { createServer, request as sendHttp } from "node:http";
import { createConnection, createServer as createTcpServer } from "node:net";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { buildApp } from "../../apps/api/dist/app.js";
import {
  readExecutionDrain,
  setExecutionDrain,
} from "../../apps/api/dist/execution-maintenance.js";
import { createFixtureE3 } from "../../apps/api/dist/fixture-e3.js";
import { observeEffectIntent } from "../../apps/api/dist/workflow/effect-ledger.js";
import { createGitHubReader } from "../../apps/api/dist/workflow/git-reader.js";
import { reserveSharedBudget } from "../../apps/api/dist/workflow/plan-budget.js";
import { deterministicExecutor } from "../../apps/api/dist/workflow/worker.js";
import { WORKFLOW_QUEUE, WORKFLOW_QUEUE_SCHEMA } from "../../packages/domain/dist/index.js";
import { runForgeLab } from "../e5/forge-lab.mjs";
import { asRuleManager } from "./rule-manager.mjs";

const rootMaximumCents = 100;
const witnessCostCents = 17;
const targetId = "fixture-ledger";
const witnessProtocol = "crewmunk-loopback-effect/v1";
const hex = /^[0-9a-f]{64}$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const timeout = 12000;
const postgresOutage = process.argv[2] === "--postgres-outage";
const workerLeaseLoss = process.argv[2] === "--worker-lease-loss";
const testsAuthorityLoss = postgresOutage || workerLeaseLoss;

async function bounded(promise, label) {
  const expired = Symbol(label);
  const result = await Promise.race([promise, wait(timeout, expired, { ref: false })]);
  assert.notEqual(result, expired, label);
  return result;
}

async function until(read, matches, label, timeoutMs = timeout) {
  const end = performance.now() + timeoutMs;
  do {
    const value = await read();
    if (matches(value)) return value;
    await wait(25);
  } while (performance.now() < end);
  assert.fail(label);
}

const digest = (value) => createHash("sha256").update(value).digest("hex");
const key = () => `local-${randomUUID()}`;

function expectedObservation({ costCents: _cost, ...witness }) {
  const canonical = Object.fromEntries(
    Object.keys(witness)
      .sort()
      .map((field) => [field, witness[field]]),
  );
  return digest(JSON.stringify(canonical));
}

// The admin pool and independent witness never use this API-only PostgreSQL transport.
async function openDatabaseProxy(databaseUrl, clean) {
  const target = new URL(databaseUrl);
  assert.equal(target.hostname, "127.0.0.1");
  assert.equal(target.pathname, "/crewmunk_test");
  const upstreamPort = Number(target.port);
  const sockets = new Set();
  let reachable = true;
  function cut() {
    reachable = false;
    for (const socket of sockets) socket.destroy();
  }
  const proxy = createTcpServer((client) => {
    if (!reachable) return client.destroy();
    const upstream = createConnection({ host: "127.0.0.1", port: upstreamPort });
    for (const [socket, peer] of [
      [client, upstream],
      [upstream, client],
    ]) {
      sockets.add(socket);
      socket.once("error", () => socket.destroy());
      socket.once("close", () => {
        sockets.delete(socket);
        peer.destroy();
      });
    }
    client.pipe(upstream);
    upstream.pipe(client);
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  clean.defer(async () => {
    cut();
    await new Promise((resolve) => proxy.close(resolve));
  });
  target.port = String(proxy.address().port);
  return {
    databaseUrl: target.href,
    cut,
    restore: () => {
      reachable = true;
    },
  };
}

async function stopWorkerLeaseConnection(pool, databaseUrl) {
  const target = new URL(databaseUrl);
  assert.equal(target.hostname, "127.0.0.1");
  assert.equal(target.pathname, "/crewmunk_test");
  const { rows } = await pool.query(
    `SELECT activity.pid FROM pg_locks locks JOIN pg_stat_activity activity ON activity.pid=locks.pid
     WHERE activity.datname=current_database() AND activity.usename=current_user
       AND locks.database=activity.datid AND locks.locktype='advisory' AND locks.granted
       AND locks.objsubid=1
       AND ((locks.classid::bigint << 32) | locks.objid::bigint)=hashtext('crewmunk-e3-worker-v1')::bigint`,
  );
  assert.equal(rows.length, 1, "The disposable database must have one worker lease holder");
  const {
    rows: [result],
  } = await pool.query("SELECT pg_terminate_backend($1, 5000) AS stopped", [rows[0].pid]);
  assert.equal(result.stopped, true, "The worker lease backend did not disconnect");
}

async function openWitness(stateRoot, clean) {
  const path = join(stateRoot, "independent-effect-journal.jsonl");
  const journal = await open(path, "ax", 0o600);
  const heldReply = Promise.withResolvers();
  const accepted = Promise.withResolvers();
  const operations = [];
  const errors = [];
  let heldRead;
  let nextReadOnlyCost;
  const readJournal = async () =>
    (await readFile(path, "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));

  const server = createServer(async (request, response) => {
    try {
      const match = /^\/effects\/([a-f0-9-]+)$/.exec(request.url);
      if (!match || !uuid.test(match[1]) || !["GET", "POST"].includes(request.method)) {
        response.writeHead(404).end();
        return;
      }
      const [, intentId] = match;
      operations.push({ method: request.method, intentId });
      if (request.method === "GET") {
        if (heldRead) {
          const gate = heldRead;
          heldRead = undefined;
          gate.started.resolve(intentId);
          await gate.release.promise;
        }
        const found = (await readJournal()).filter((entry) => entry.id === intentId);
        assert(found.length <= 1, "The simulator observed a duplicate acceptance");
        if (!found.length) response.writeHead(404).end();
        else
          response
            .writeHead(200, { "content-type": "application/json" })
            .end(JSON.stringify(found[0]));
        return;
      }

      request.setEncoding("utf8");
      let input = "";
      for await (const chunk of request) {
        input += chunk;
        assert(input.length <= 1024);
      }
      const command = JSON.parse(input);
      assert.deepEqual(Object.keys(command).sort(), [
        "id",
        "inputHash",
        "kind",
        "scopeHash",
        "targetHash",
        "targetId",
      ]);
      assert.equal(command.id, intentId);
      assert.equal(command.kind, "append_fixture_marker");
      assert.equal(command.targetId, targetId);
      assert(hex.test(command.scopeHash));
      assert(hex.test(command.inputHash));
      assert(hex.test(command.targetHash));
      const readOnlyCost = nextReadOnlyCost;
      nextReadOnlyCost = undefined;
      const receipt = {
        ...command,
        receiptHash: digest(`local-witness:${intentId}:${command.inputHash}`),
      };
      const observation = { ...receipt, costCents: readOnlyCost ?? witnessCostCents };
      await journal.writeFile(`${JSON.stringify(observation)}\n`);
      await journal.sync();
      if (readOnlyCost !== undefined) {
        response
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify(receipt));
        return;
      }
      accepted.resolve(observation);
      // This reply is deliberately lost after the independent acceptance is durable.
      await heldReply.promise;
      response.destroy();
    } catch (error) {
      errors.push(error);
      response.destroy();
    }
  });
  clean.defer(() => journal.close());
  clean.defer(async () => {
    heldReply.resolve();
    const closing = new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    server.closeAllConnections();
    await closing;
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  const witnessOrigin = `http://127.0.0.1:${port}`;

  function call(method, command, signal) {
    assert(uuid.test(command.id));
    return new Promise((resolve, reject) => {
      const body = method === "POST" ? JSON.stringify(command) : undefined;
      const request = sendHttp(
        {
          method,
          hostname: "127.0.0.1",
          port,
          path: `/effects/${command.id}`,
          agent: false,
          signal,
          ...(body && { headers: { "content-type": "application/json" } }),
        },
        async (response) => {
          try {
            let json = "";
            response.setEncoding("utf8");
            for await (const chunk of response) {
              json += chunk;
              assert(json.length <= 1024);
            }
            if (response.statusCode === 404) resolve(null);
            else {
              assert.equal(response.statusCode, 200);
              resolve(JSON.parse(json));
            }
          } catch (error) {
            reject(error);
          }
        },
      );
      request.once("error", reject);
      request.end(body);
    });
  }

  const adapter = {
    targetId,
    bindingSha256: digest(JSON.stringify([witnessProtocol, witnessOrigin])),
    start(command, signal) {
      return call("POST", command, signal);
    },
    observe(command, signal) {
      return call("GET", command, signal);
    },
  };
  return {
    adapter,
    wrongBinding: {
      ...adapter,
      bindingSha256: digest(JSON.stringify(["wrong-protocol", witnessOrigin])),
    },
    accepted: accepted.promise,
    dropReply: () => heldReply.resolve(),
    costOnlyOnNextRead(cents) {
      assert.equal(nextReadOnlyCost, undefined);
      nextReadOnlyCost = cents;
    },
    holdNextRead() {
      assert.equal(heldRead, undefined);
      heldRead = { started: Promise.withResolvers(), release: Promise.withResolvers() };
      const { started, release } = heldRead;
      clean.defer(() => release.resolve());
      return { started: started.promise, release: release.resolve };
    },
    operations,
    errors,
    readJournal,
  };
}

async function provisionBudget(pool, organization, projects) {
  const [orgCap, projectCap, peerCap, accountCap, account, binding, peerBinding] = Array.from(
    { length: 7 },
    () => randomUUID(),
  );
  await setExecutionDrain(pool, true);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO workflow_budget_caps(id,scope,scope_id,limit_micros)
       VALUES($1,'organization',$2,2000000),($3,'project',$4,2000000),($5,'account',$6,2000000),
             ($7,'project',$8,2000000)`,
      [orgCap, organization, projectCap, projects.a, accountCap, account, peerCap, projects.b],
    );
    await client.query(
      `INSERT INTO workflow_budget_bindings(id,project_id,organization_cap_id,project_cap_id,account_cap_id)
       VALUES($1,$2,$3,$4,$5),($6,$7,$3,$8,$5)`,
      [binding, projects.a, orgCap, projectCap, accountCap, peerBinding, projects.b, peerCap],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  await setExecutionDrain(pool, false);
  return { binding, peerBinding };
}

function scenario() {
  return {
    workerStarted: Promise.withResolvers(),
    begin: Promise.withResolvers(),
    readyToDispatch: Promise.withResolvers(),
    dispatch: Promise.withResolvers(),
    revocationObserved: Promise.withResolvers(),
    report: Promise.withResolvers(),
    stop: Promise.withResolvers(),
    effectKey: key(),
  };
}

// Wait after PostgreSQL acknowledges the durable send claim, before the worker can continue.
async function holdDispatchAcknowledgement(pool, clean) {
  const client = await pool.connect();
  const prototype = Object.getPrototypeOf(client);
  client.release();
  const query = prototype.query;
  let gate;
  let armed = false;
  let markedClient;
  prototype.query = function (...args) {
    const statement = typeof args[0] === "string" ? args[0].trim() : "";
    if (
      armed &&
      /UPDATE\s+workflow_effect_intents\s+SET\s+state\s*=\s*'sending'/i.test(statement)
    ) {
      markedClient = this;
      armed = false;
    }
    const result = Reflect.apply(query, this, args);
    if (this !== markedClient || statement !== "COMMIT") return result;
    markedClient = undefined;
    const { committed, release } = gate;
    return result.then(async (acknowledgement) => {
      committed.resolve(acknowledgement.command);
      await release.promise;
      return acknowledgement;
    });
  };
  function release() {
    gate?.release.resolve();
    gate = undefined;
    armed = false;
    markedClient = undefined;
  }
  clean.defer(() => {
    release();
    prototype.query = query;
  });
  return {
    arm: () => {
      assert.equal(gate, undefined);
      const committed = Promise.withResolvers();
      gate = { committed, release: Promise.withResolvers() };
      armed = true;
      return { committed: committed.promise, release };
    },
    release,
  };
}

async function exercise(config, pool, clean) {
  const { projects, identities, organizationId } = await createFixtureE3(config);
  const { binding } = await provisionBudget(pool, organizationId, projects);
  // Separate plan authorship and recovery from the runner. The plan cannot auto-admit.
  await pool.query(
    "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability='project.admit_recipe'",
    [projects.a, identities.a.id],
  );
  const witness = await openWitness(config.stateRoot, clean);
  const heldClaim = testsAuthorityLoss ? undefined : await holdDispatchAcknowledgement(pool, clean);
  const proxy = postgresOutage ? await openDatabaseProxy(config.databaseUrl, clean) : undefined;
  // The same manager genuinely has access to both projects. Swapped scope must still fail.
  await pool.query(
    "INSERT INTO project_memberships(project_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING",
    [projects.b, identities.a.id],
  );
  await pool.query(
    `INSERT INTO project_capabilities VALUES ($1,$2,'project.read'),($1,$2,'project.manage_workflow')
     ON CONFLICT DO NOTHING`,
    [projects.b, identities.a.id],
  );
  const revokeFirst = scenario();
  const sendFirst = scenario();
  const pendingTarget = scenario();
  const lateOverrun = { ...scenario(), firstEffectKey: key() };
  const authorityOutage = {
    ...scenario(),
    bridge: Promise.withResolvers(),
    returned: Promise.withResolvers(),
  };
  const overrunEffectLimit = 20;
  const overrunCharge = 45;
  const scenes = new Map([
    ["revoke-first", revokeFirst],
    ["send-first", sendFirst],
    ["pending-target", pendingTarget],
    ["late-overrun", lateOverrun],
  ]);
  if (testsAuthorityLoss) {
    scenes.clear();
    scenes.set("authority-outage", authorityOutage);
    scenes.set("pending-target", pendingTarget);
  }
  const started = [];

  const executor = {
    ...deterministicExecutor,
    async run(input, signal, bridge) {
      signal.throwIfAborted();
      const scene = scenes.get(input.task.key);
      assert(scene, "An unexpected task reached the executor");
      started.push(input.runId);
      const observe = () => scene.revocationObserved.resolve(input.runId);
      signal.addEventListener("abort", observe, { once: true });
      try {
        scene.workerStarted.resolve(input.runId);
        await scene.begin.promise;
        assert(bridge, "The worker did not expose its scoped local effect bridge");
        if (scene === authorityOutage) authorityOutage.bridge.resolve(bridge);
        let envelopeId;
        if (scene === revokeFirst) {
          await assert.rejects(
            async () => bridge.reserve({ key: key(), maxCents: 1, projectId: projects.b }),
            { code: "REQUEST_CONFLICT" },
          );
          await assert.rejects(
            async () => bridge.dispatch({ key: key(), maxCents: 1, targetId: "ungranted-target" }),
            { code: "REQUEST_CONFLICT" },
          );
          const requests = [key(), key()];
          const allocations = await Promise.allSettled(
            requests.map((key) => bridge.reserve({ key, maxCents: 60 })),
          );
          const winner = allocations.findIndex(({ status }) => status === "fulfilled");
          assert.notEqual(winner, -1);
          const loser = allocations[1 - winner];
          assert.equal(loser.status, "rejected");
          assert.equal(loser.reason.code, "BUDGET_EXHAUSTED");
          const parentId = allocations[winner].value;
          assert.equal(await bridge.reserve({ key: requests[winner], maxCents: 60 }), parentId);
          await assert.rejects(
            async () => bridge.reserve({ key: requests[winner], maxCents: 59 }),
            { code: "REQUEST_CONFLICT" },
          );
          await assert.rejects(async () => bridge.reserve({ key: key(), parentId, maxCents: 61 }), {
            code: "BUDGET_EXHAUSTED",
          });
          envelopeId = await bridge.reserve({ key: key(), parentId, maxCents: 35 });
          await assert.rejects(
            async () => bridge.dispatch({ key: key(), envelopeId, maxCents: 36 }),
            { code: "BUDGET_EXHAUSTED" },
          );
          scene.readyToDispatch.resolve({ parentId, envelopeId });
        } else if (scene === sendFirst) {
          const retired = await revokeFirst.readyToDispatch.promise;
          await assert.rejects(
            async () => bridge.reserve({ key: key(), parentId: retired.envelopeId, maxCents: 1 }),
            { code: "REVISION_CONFLICT" },
          );
          const parentId = await bridge.reserve({ key: key(), maxCents: 60 });
          envelopeId = await bridge.reserve({ key: key(), parentId, maxCents: 35 });
          scene.readyToDispatch.resolve({ envelopeId });
        } else if (scene === lateOverrun) {
          envelopeId = await bridge.reserve({ key: key(), maxCents: 80 });
          const firstObservation = await bridge.dispatch({
            key: scene.firstEffectKey,
            envelopeId,
            maxCents: overrunEffectLimit,
          });
          scene.readyToDispatch.resolve({ envelopeId, firstObservation });
        } else {
          envelopeId = await bridge.reserve({ key: key(), maxCents: 35 });
          scene.readyToDispatch.resolve({ envelopeId });
        }
        await scene.dispatch.promise;
        const effect = { key: scene.effectKey, envelopeId, maxCents: 35 };
        const requests = scene === sendFirst ? [effect, effect] : [effect];
        scene.report.resolve({
          results: await Promise.allSettled(requests.map((command) => bridge.dispatch(command))),
        });
        await scene.stop.promise;
      } catch (error) {
        scene.report.resolve({ error });
      } finally {
        signal.removeEventListener("abort", observe);
      }
      if (scene === authorityOutage) authorityOutage.returned.resolve(input.runId);
      return { text: "A stale result from the synthetic executor", costCents: 0 };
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
  clean.defer(() => {
    heldClaim?.release();
    witness.dropReply();
    for (const scene of scenes.values()) {
      scene.begin.resolve();
      scene.dispatch.resolve();
      scene.stop.resolve();
    }
  });
  async function start(adapter = witness.adapter) {
    const runtime = proxy ? { ...config, databaseUrl: proxy.databaseUrl } : config;
    app = buildApp(runtime, undefined, {
      ...runtime,
      executor,
      localEffects: adapter,
      gitReader: createGitHubReader(undefined, async () =>
        assert.fail("The effect authority fixture permits loopback only"),
      ),
    });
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
      signal: AbortSignal.timeout(timeout),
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

  const [manager, runnerOne, runnerTwo, outsider] = await Promise.all(
    [identities.a, identities.b, identities.b, identities.d].map(login),
  );
  assert.notEqual(runnerOne, runnerTwo);
  const projectPath = `/api/e3/projects/${projects.a}`;
  const { preview } = await json(manager, "POST", `${projectPath}/submission-previews`, 201, {
    requestKey: randomUUID(),
    source: {
      kind: "direct",
      target: { kind: "unqualified" },
      title: "Fence effects of a budgeted local attempt",
      objective: "Order revocation and effect delivery across the trusted server",
      result: "One durable reconciled observation under the original reservation",
      criteria: ["Reject unauthorized or duplicate effects and keep unknown commitments"],
      impacts: "",
    },
  });
  await json(manager, "POST", `${projectPath}/submission-previews/${preview.id}/confirm`, 200, {
    sha256: preview.sha256,
  });
  let { request } = await json(manager, "POST", `${projectPath}/requests`, 201, {
    requestKey: randomUUID(),
    previewId: preview.id,
    sha256: preview.sha256,
  });
  const path = `${projectPath}/requests/${request.id}`;
  const command = (view, fields) => ({
    requestKey: randomUUID(),
    expectedVersion: view.version,
    ...fields,
  });
  async function change(cookie, method, route, status, fields) {
    ({ request } = await json(
      cookie,
      method,
      `${path}/${route}`,
      status,
      command(request, fields),
    ));
  }

  await change(manager, "PUT", "triage", 200, { channel: "application", risk: "low", priority: 4 });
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
  await change(manager, "PUT", "plan", 200, {
    plan: {
      format: "e3-plan-v1",
      budgetEur: 2,
      tasks: [...scenes.keys()].map((key) => ({
        key,
        title: key,
        deliverable: "An exact local observation",
        criteria: ["Preserve the approved scope and original reservation"],
        dependencies: [],
        maxCostEur: rootMaximumCents / 100,
      })),
    },
  });
  await change(runnerOne, "POST", "decisions", 201, {
    choice: "approve",
    basisHash: request.approvalBasisHash,
    comment: "Approve the scoped, bounded synthetic effect scenario",
  });
  const detail = async (cookie) => (await json(cookie, "GET", path, 200)).request;
  const logout = async (cookie) => {
    assert.equal((await json(cookie, "POST", "/api/e1/logout", 200, {})).signedOut, true);
    await json(cookie, "GET", "/api/e1/session", 401, undefined, "UNAUTHENTICATED");
  };
  async function admit(cookie, key) {
    const view = await detail(cookie);
    const { run } = await json(
      cookie,
      "POST",
      `${path}/tasks/${key}/runs`,
      202,
      command(view, { planRevision: view.plan.revision, basisHash: view.approvalBasisHash }),
    );
    return run;
  }
  async function rootFacts(id) {
    return (
      await pool.query(
        `SELECT run.state, run.reason, run.receipt, run.budget_binding_id AS binding,
                run.budget_reserved_cents AS reserved, run.budget_spent_cents AS spent,
                run.budget_review_required AS review_required,
                run.local_stopped_at IS NOT NULL AS stopped,
                EXISTS (SELECT FROM workflow_reservations slot WHERE slot.run_id=run.id) AS slot
         FROM workflow_runs run WHERE run.id=$1`,
        [id],
      )
    ).rows[0];
  }

  async function effectRows(runId) {
    const { rows } = await pool.query(
      `SELECT id, effect_key, envelope_id, state, max_cents, observed_cost_cents, observation_hash,
              lease_generation, target_hash, scope_hash, input_hash
       FROM workflow_effect_intents WHERE run_id=$1 ORDER BY effect_key`,
      [runId],
    );
    return rows;
  }

  async function ready(scene, run) {
    assert.equal(
      await bounded(scene.workerStarted.promise, "The queue did not dispatch the parent"),
      run.id,
    );
    assert.equal((await rootFacts(run.id)).reserved, rootMaximumCents);
    scene.begin.resolve();
    return bounded(
      Promise.race([
        scene.readyToDispatch.promise,
        scene.report.promise.then(({ error }) => {
          if (error) throw error;
          assert.fail("The scoped effect completed before reporting the envelope");
        }),
      ]),
      "The worker did not reserve the child envelope",
    );
  }
  async function report(scene) {
    const { error, results } = await bounded(
      scene.report.promise,
      "The controlled call did not settle locally",
    );
    if (error) throw error;
    return results;
  }
  function assertNoObservation(results) {
    for (const result of results) {
      if (result.status === "fulfilled") assert.equal(result.value, undefined);
      else
        assert(["REVISION_CONFLICT", "FORBIDDEN", "UNAUTHENTICATED"].includes(result.reason.code));
    }
  }

  if (testsAuthorityLoss) {
    const view = await detail(runnerOne);
    const admission = command(view, {
      planRevision: view.plan.revision,
      basisHash: view.approvalBasisHash,
    });
    const runPath = `${path}/tasks/authority-outage/runs`;
    const deniedPath = `${path}/tasks/pending-target/runs`;
    const { run } = await json(runnerOne, "POST", runPath, 202, admission);
    await ready(authorityOutage, run);
    authorityOutage.dispatch.resolve();
    const accepted = await bounded(witness.accepted, "The target did not durably accept");
    const effectPath = `${path}/runs/${run.id}/effects/${accepted.id}/observe`;
    const heldView = await detail(runnerOne);
    const deniedAdmission = command(heldView, {
      planRevision: heldView.plan.revision,
      basisHash: heldView.approvalBasisHash,
    });
    const posts = [{ method: "POST", intentId: accepted.id }];
    const [intent] = await effectRows(run.id);
    assert.equal(intent.id, accepted.id);
    assert.equal(intent.state, "sending");
    assert.equal(intent.observed_cost_cents, null);
    assert.deepEqual(witness.operations, posts);
    assert.deepEqual(await witness.readJournal(), [accepted]);

    async function assertHeld() {
      const row = await rootFacts(run.id);
      assert.equal(row.binding, binding);
      assert.equal(row.reserved, rootMaximumCents);
      assert.equal(row.spent, null);
      assert.equal(row.receipt, null);
      assert.equal(row.stopped, false);
      assert.equal(row.slot, true);
      const { rows } = await pool.query(
        `SELECT cap.scope, COALESCE(run.budget_spent_cents,run.budget_reserved_cents) AS cents
         FROM workflow_runs run JOIN workflow_budget_bindings held ON held.id=run.budget_binding_id
         JOIN workflow_budget_caps cap
           ON cap.id IN(held.organization_cap_id,held.project_cap_id,held.account_cap_id)
         WHERE run.id=$1 ORDER BY cap.scope`,
        [run.id],
      );
      assert.deepEqual(
        rows,
        ["account", "organization", "project"].map((scope) => ({
          scope,
          cents: rootMaximumCents,
        })),
      );
    }
    async function denyNewAdmission() {
      const response = await call(runnerOne, "POST", deniedPath, deniedAdmission);
      const rejectedStatuses = proxy ? [401, 500, 503] : [500, 503];
      assert(
        rejectedStatuses.includes(response.status),
        `Unexpected admission status ${response.status}`,
      );
      assert.equal((await response.json()).run, undefined);
      assert.equal(
        (
          await pool.query("SELECT id FROM workflow_runs WHERE request_key=$1", [
            deniedAdmission.requestKey,
          ])
        ).rowCount,
        0,
      );
      return response.status;
    }

    async function authorityState() {
      const {
        rows: [state],
      } = await pool.query(
        `SELECT to_jsonb(run) AS run, request.version AS request_version,
                to_jsonb(slot) AS slot, run.lease_until<=clock_timestamp() AS lease_expired
         FROM workflow_runs run JOIN workflow_requests request ON request.id=run.request_id
         LEFT JOIN workflow_reservations slot ON slot.run_id=run.id AND slot.resource='local-simulation'
         WHERE run.id=$1`,
        [run.id],
      );
      assert(state, "The canonical run is missing");
      return state;
    }
    async function queueState() {
      const {
        rows: [job],
      } = await pool.query(
        `SELECT state FROM ${WORKFLOW_QUEUE_SCHEMA}.job WHERE id=$1 AND name=$2`,
        [run.id, WORKFLOW_QUEUE],
      );
      assert(job, "The live workflow delivery is missing");
      return job.state;
    }

    await assertHeld();
    const priorAuthority = workerLeaseLoss ? await authorityState() : undefined;
    if (workerLeaseLoss) {
      assert.equal(priorAuthority.run.state, "running");
      assert.equal(priorAuthority.lease_expired, false);
      assert.equal(await queueState(), "active");
      await stopWorkerLeaseConnection(pool, config.databaseUrl);
    } else proxy.cut();

    assert.equal(
      await bounded(
        authorityOutage.revocationObserved.promise,
        "The live worker did not abort on connection loss",
      ),
      run.id,
    );
    assert.deepEqual(await json(undefined, "GET", "/readyz", 503), { status: "not_ready" });
    await json(undefined, "GET", "/healthz", 200);
    if (workerLeaseLoss)
      assert.equal((await json(runnerOne, "GET", "/api/e1/session", 200)).user.id, identities.b.id);
    const deniedDuringOutage = await denyNewAdmission();
    witness.dropReply();
    const outcomes = await report(authorityOutage);
    assert(outcomes.every(({ status, value }) => status === "rejected" || value === undefined));
    assert.deepEqual(await effectRows(run.id), [intent]);
    await assertHeld();

    if (workerLeaseLoss) {
      // The executor stays held. The queue acknowledges the interrupted worker callback first.
      await until(
        queueState,
        (state) => state === "completed",
        "The queue did not acknowledge the interruption",
      );
      assert.deepEqual(
        await authorityState(),
        priorAuthority,
        "The retired worker changed the unexpired claim",
      );
    } else proxy.restore();

    assert.equal((await json(runnerOne, "GET", "/api/e1/session", 200)).user.id, identities.b.id);
    assert.deepEqual(await json(undefined, "GET", "/readyz", 503), { status: "not_ready" });
    const deniedOnRetiredApp = await denyNewAdmission();
    const oldBridge = await authorityOutage.bridge.promise;
    await assert.rejects(oldBridge.dispatch({ key: key(), maxCents: 10 }), (failure) =>
      ["RUN_NOT_ACTIVE", "FORBIDDEN", "REVISION_CONFLICT"].includes(failure.code),
    );
    assert.deepEqual(await effectRows(run.id), [intent]);
    assert.deepEqual(witness.operations, posts);
    await assertHeld();

    // The outage must not be simulated by editing the claim or expiring it early.
    await until(
      async () =>
        (
          await pool.query(
            "SELECT lease_until<=clock_timestamp() AS expired FROM workflow_runs WHERE id=$1",
            [run.id],
          )
        ).rows[0].expired,
      (expired) => expired === true,
      "The original lease did not expire",
      45_000,
    );
    const retired = { app, origin };
    async function stopRetired() {
      const running = retired.app;
      retired.app = undefined;
      authorityOutage.stop.resolve();
      await running?.close();
    }
    clean.defer(stopRetired);
    const { observe: _unsupported, ...sendOnly } = witness.adapter;
    await start(sendOnly);
    assert.deepEqual(await json(undefined, "GET", "/readyz", 200), { status: "ready" });
    await read(
      await fetch(`${retired.origin}/healthz`, { signal: AbortSignal.timeout(timeout) }),
      200,
    );
    await read(
      await fetch(`${retired.origin}/readyz`, { signal: AbortSignal.timeout(timeout) }),
      503,
    );
    const recovered = await rootFacts(run.id);
    assert.equal(recovered.state, "uncertain");
    assert.equal(recovered.reason, "RECOVERY_REQUIRED");
    await assertHeld();
    assert.deepEqual(await effectRows(run.id), [intent]);
    assert.equal((await detail(manager)).budget.reservedEur, rootMaximumCents / 100);

    await assert.rejects(oldBridge.dispatch({ key: key(), maxCents: 10 }), (failure) =>
      ["RUN_NOT_ACTIVE", "FORBIDDEN", "REVISION_CONFLICT"].includes(failure.code),
    );
    authorityOutage.stop.resolve();
    assert.equal(
      await bounded(authorityOutage.returned.promise, "The retired executor did not return"),
      run.id,
    );
    // Wait for all retired worker callbacks before comparing its durable effects.
    await stopRetired();
    assert.deepEqual(await rootFacts(run.id), recovered);
    assert.deepEqual(await effectRows(run.id), [intent]);
    assert.deepEqual(witness.operations, posts);

    const unsupportedObserver = await login(identities.a);
    const unresolved = await json(unsupportedObserver, "POST", effectPath, 200, {});
    assert.equal(unresolved.effectId, intent.id);
    assert.equal(unresolved.state, "unknown");
    assert.equal(unresolved.costCents, null);
    assert.deepEqual(witness.operations, posts);
    await assertHeld();
    const unresolvedLedger = await effectRows(run.id);
    assert.equal(unresolvedLedger[0].state, "unknown");

    await stop();
    await start();
    assert.deepEqual(await effectRows(run.id), unresolvedLedger);
    await assertHeld();

    const replay = await json(runnerOne, "POST", runPath, 200, admission);
    assert.equal(replay.run.id, run.id);
    assert.equal(replay.run.state, "uncertain");
    assert.equal(replay.run.receipt, null);
    assert.deepEqual(started, [run.id]);
    assert.deepEqual(witness.operations, posts);

    const observer = await login(identities.a);
    const observed = await json(observer, "POST", effectPath, 200, {});
    assert.deepEqual(observed, {
      effectId: intent.id,
      state: "observed",
      observationHash: expectedObservation(accepted),
      costCents: witnessCostCents,
    });
    assert.deepEqual(await json(observer, "POST", effectPath, 200, {}), observed);
    assert.deepEqual(witness.operations, [...posts, { method: "GET", intentId: intent.id }]);
    assert.deepEqual(await witness.readJournal(), [accepted]);
    assert.deepEqual(witness.errors, []);
    const settled = await rootFacts(run.id);
    assert.equal(settled.state, "uncertain");
    assert.equal(settled.receipt, null);
    // The observed effect cost does not settle the run while its process has no stop witness:
    // the executor can still spend, so the whole reservation stays committed (CLR-B7).
    assert.equal(settled.spent, null, "An observation refunded the reservation before the stop");
    assert.equal(settled.slot, true);
    assert.equal(settled.stopped, false);
    assert.equal((await detail(observer)).budget.reservedEur, rootMaximumCents / 100);

    return {
      scope: "LOCAL/SYNTHETIC",
      case: "COLLAB22",
      outage: workerLeaseLoss
        ? "Only the live worker PostgreSQL advisory lock connection ended after target fsync"
        : "API and live worker TCP connections cut after independent target fsync",
      ...(workerLeaseLoss && {
        authenticatedReadDuringLoss: true,
        interruptedDeliveryAcknowledgedBeforeClaimExpiry: true,
        canonicalClaimAndReservationUnchangedBeforeReplacement: true,
      }),
      deniedDuringOutage,
      deniedOnRetiredApp,
      staleEffectDenied: true,
      replacementFencedWhileOldAppLive: true,
      unsupportedObservationKeptHold: true,
      staleReceiptPublished: false,
      rootHoldThroughRestartCents: rootMaximumCents,
      activeSharedScopes: ["account", "organization", "project"],
      independentPosts: 1,
      reconciliationReads: 1,
      observedEffectCents: witnessCostCents,
      heldUntilStopCents: settled.reserved,
      physicalStopUnconfirmed: true,
    };
  }

  const first = await admit(runnerOne, "revoke-first");
  const nested = await ready(revokeFirst, first);
  const { rows: allocations } = await pool.query(
    `SELECT id,parent_id,max_cents FROM workflow_effect_envelopes
     WHERE run_id=$1 ORDER BY max_cents DESC`,
    [first.id],
  );
  assert.deepEqual(allocations, [
    { id: nested.parentId, parent_id: null, max_cents: 60 },
    { id: nested.envelopeId, parent_id: nested.parentId, max_cents: 35 },
  ]);
  assert.deepEqual(await effectRows(first.id), []);
  assert.equal((await detail(manager)).budget.reservedEur, 1);
  assert.deepEqual(witness.operations, []);

  const firstClaim = heldClaim.arm();
  revokeFirst.dispatch.resolve();
  assert.equal(
    await bounded(firstClaim.committed, "The controlled send intent was not durably committed"),
    "COMMIT",
  );
  const [pending] = await effectRows(first.id);
  assert.equal(pending.effect_key, revokeFirst.effectKey);
  assert.equal(pending.state, "sending");
  assert.equal(pending.envelope_id, nested.envelopeId);
  assert.equal(pending.max_cents, 35);
  await logout(runnerOne);
  assert.deepEqual(witness.operations, []);
  firstClaim.release();
  assertNoObservation(await report(revokeFirst));
  assert.equal(
    await bounded(
      revokeFirst.revocationObserved.promise,
      "Revocation did not reach the first executor",
    ),
    first.id,
  );
  revokeFirst.stop.resolve();
  const firstStopped = await until(
    () => rootFacts(first.id),
    ({ stopped, slot }) => stopped && !slot,
    "Revoked first executor did not record its stop",
  );
  assert.equal(firstStopped.reason, "SESSION_ENDED");
  assert.equal(firstStopped.receipt, null);
  const [unsent] = await effectRows(first.id);
  assert.equal(unsent.state, "not_sent");
  assert.deepEqual(witness.operations, []);
  assert.deepEqual(await witness.readJournal(), []);

  const second = await admit(runnerTwo, "send-first");
  const activeSlice = await ready(sendFirst, second);
  sendFirst.dispatch.resolve();
  const acceptedByWitness = await bounded(
    witness.accepted,
    "The loopback witness accepted no effect",
  );
  assert.deepEqual(witness.operations, [{ method: "POST", intentId: acceptedByWitness.id }]);
  const [sent] = await effectRows(second.id);
  assert.equal(sent.id, acceptedByWitness.id);
  assert.equal(sent.state, "sending");
  assert.equal(sent.envelope_id, activeSlice.envelopeId);
  assert.equal(sent.target_hash, acceptedByWitness.targetHash);
  assert.equal(sent.scope_hash, acceptedByWitness.scopeHash);
  assert.equal(sent.input_hash, acceptedByWitness.inputHash);
  await logout(runnerTwo);
  witness.dropReply();
  assertNoObservation(await report(sendFirst));
  assert.equal(
    await bounded(
      sendFirst.revocationObserved.promise,
      "Revocation did not reach the second executor",
    ),
    second.id,
  );
  sendFirst.stop.resolve();
  const unknown = await until(
    () => rootFacts(second.id),
    ({ stopped }) => stopped,
    "The second executor did not record its stop",
  );
  assert.equal(unknown.reason, "SESSION_ENDED");
  assert.equal(unknown.receipt, null);
  assert.equal(unknown.binding, binding);
  assert.equal(unknown.reserved, rootMaximumCents);
  assert.equal(unknown.spent, null);
  assert.equal(unknown.state, "failed");
  const unresolved = await effectRows(second.id);
  assert.equal(unresolved.length, 1);
  assert.equal(unresolved[0].state, "unknown");
  assert.equal(unresolved[0].observed_cost_cents, null);
  assert.deepEqual(await witness.readJournal(), [acceptedByWitness]);
  assert.deepEqual(started, [first.id, second.id]);

  const revokedView = await detail(manager);
  const { requests: summaries } = await json(manager, "GET", `${projectPath}/requests`, 200);
  assert.equal(
    summaries.find(({ id }) => id === revokedView.id)?.state,
    "uncertain",
    "Request summary hid the unresolved effect of an attempt revoked after dispatch",
  );
  assert.equal(revokedView.state, "uncertain");
  assert.equal(revokedView.runs.find(({ id }) => id === second.id)?.state, "failed");
  // Cancelling the request must not bury the unknown effect; reconciliation comes first.
  await json(
    manager,
    "POST",
    `${path}/cancel`,
    409,
    { requestKey: randomUUID(), expectedVersion: revokedView.version },
    "CAPACITY_BUSY",
  );
  assert.equal((await detail(manager)).state, "uncertain");

  const observe = `${path}/runs/${second.id}/effects/${sent.id}/observe`;
  await stop();
  await start(witness.wrongBinding);
  await json(manager, "GET", path, 200);
  assert.deepEqual(await json(manager, "POST", observe, 200, {}), {
    effectId: sent.id,
    state: "unknown",
    observationHash: unresolved[0].observation_hash,
    costCents: null,
  });
  assert.deepEqual(await effectRows(second.id), unresolved);
  assert.deepEqual(witness.operations, [{ method: "POST", intentId: sent.id }]);

  await stop();
  await start();
  assert.deepEqual(await rootFacts(second.id), unknown);
  assert.deepEqual(await effectRows(second.id), unresolved);
  const observer = await login(identities.a);
  const currentRunner = await login(identities.b);

  const blocked = await admit(currentRunner, "pending-target");
  await ready(pendingTarget, blocked);
  pendingTarget.dispatch.resolve();
  const [blockedEffect] = await report(pendingTarget);
  assert.equal(blockedEffect.status, "rejected");
  assert.equal(blockedEffect.reason.code, "CAPACITY_BUSY");
  const [blockedIntent] = await effectRows(blocked.id);
  assert.equal(blockedIntent.state, "prepared");
  assert.equal(blockedIntent.effect_key, pendingTarget.effectKey);
  assert.equal(blockedIntent.target_hash, unresolved[0].target_hash);
  assert.deepEqual(await effectRows(second.id), unresolved);
  assert.deepEqual(witness.operations, [{ method: "POST", intentId: sent.id }]);
  pendingTarget.stop.resolve();
  const blockedSettled = await until(
    () => rootFacts(blocked.id),
    ({ stopped, slot }) => stopped && !slot,
    "The blocked effect attempt did not record its stop",
  );
  assert.equal(blockedSettled.spent, 0);
  assert.equal(blockedSettled.receipt, null);

  await setExecutionDrain(pool, true);
  const pendingDrain = await until(
    () => readExecutionDrain(pool),
    ({ pending }) => !pending.queue && !pending.reservations,
    "A local process or active queue still owns the execution capacity",
  );
  assert.equal(pendingDrain.state, "draining");
  assert.deepEqual(
    Object.entries(pendingDrain.pending).filter(([, active]) => active),
    [["workflow", true]],
  );

  const wrongProject = observe.replace(projectPath, `/api/e3/projects/${projects.b}`);
  await json(observer, "GET", `/api/e3/projects/${projects.b}/config`, 200);
  await json(observer, "POST", wrongProject, 404, {}, "NOT_FOUND");
  await json(outsider, "POST", observe, 404, {}, "NOT_FOUND");
  await json(runnerTwo, "POST", observe, 401, {}, "UNAUTHENTICATED");
  await json(currentRunner, "POST", observe, 403, {}, "FORBIDDEN");
  await json(observer, "POST", observe, 400, { costCents: 0 }, "VALIDATION_ERROR");
  assert.deepEqual(witness.operations, [{ method: "POST", intentId: sent.id }]);
  const heldRead = witness.holdNextRead();
  const obsoleteObservation = call(observer, "POST", observe, {});
  assert.equal(
    await bounded(heldRead.started, "The authorized observer did not start a remote read"),
    sent.id,
  );
  await logout(observer);
  heldRead.release();
  await read(await obsoleteObservation, 401, "UNAUTHENTICATED");
  assert.deepEqual(await effectRows(second.id), unresolved);
  assert.equal((await rootFacts(second.id)).spent, null);
  const currentObserver = await login(identities.a);
  const receipt = await json(currentObserver, "POST", observe, 200, {});
  const observationHash = expectedObservation(acceptedByWitness);
  assert.deepEqual(receipt, {
    effectId: sent.id,
    state: "observed",
    observationHash,
    costCents: witnessCostCents,
  });
  assert.deepEqual(await json(currentObserver, "POST", observe, 200, {}), receipt);
  assert.deepEqual(witness.operations, [
    { method: "POST", intentId: sent.id },
    { method: "GET", intentId: sent.id },
    { method: "GET", intentId: sent.id },
  ]);
  assert.deepEqual(await witness.readJournal(), [acceptedByWitness]);
  assert.deepEqual(witness.errors, []);
  assert.deepEqual(
    (await effectRows(second.id)).map(({ state, observed_cost_cents, observation_hash }) => ({
      state,
      observed_cost_cents,
      observation_hash,
    })),
    [
      {
        state: "observed",
        observed_cost_cents: witnessCostCents,
        observation_hash: observationHash,
      },
    ],
  );
  const reconciled = await effectRows(second.id);
  const late = await pool.connect();
  try {
    await late.query("BEGIN");
    await late.query("SELECT id FROM projects WHERE id=$1 FOR UPDATE", [projects.a]);
    const result = await observeEffectIntent(late, second.id, sent.id, {
      state: "unknown",
      observationHash: unresolved[0].observation_hash,
    });
    assert.equal(result.observation_hash, observationHash);
    assert.equal(result.observed_cost_cents, witnessCostCents);
    assert.equal(result.state, "observed");
    await late.query("COMMIT");
  } catch (error) {
    await late.query("ROLLBACK");
    throw error;
  } finally {
    late.release();
  }
  assert.deepEqual(await effectRows(second.id), reconciled);
  const settled = await rootFacts(second.id);
  assert.equal(settled.spent, witnessCostCents);
  assert.equal(settled.receipt, null);
  assert.equal(settled.binding, binding);
  const budget = (await detail(currentObserver)).budget;
  assert.deepEqual(budget, { limitEur: 2, spentEur: 0.17, reservedEur: 0, availableEur: 1.83 });
  assert.deepEqual(started, [first.id, second.id, blocked.id]);
  const drained = await until(
    () => readExecutionDrain(pool),
    ({ state }) => state === "drained",
    "Reconciled effect and acknowledged queue did not complete drain",
  );
  assert.equal(Object.values(drained.pending).some(Boolean), false);

  await setExecutionDrain(pool, false);
  const previousCalls = [...witness.operations];
  // A new one-cent peer admission on the shared caps, rolled back. An admitted run's own
  // checks keep only its binding identity, so only admission sees the breach (CLR-B4).
  async function checkPeerBudget() {
    const client = await pool.connect();
    const [previewId, requestId, runId] = [randomUUID(), randomUUID(), randomUUID()];
    const actor = identities.a.id;
    const hash = "c".repeat(64);
    try {
      await client.query("BEGIN");
      await client.query("SELECT id FROM projects WHERE id=$1 FOR UPDATE", [projects.b]);
      await client.query(
        `INSERT INTO workflow_submission_previews(id,project_id,owner_id,request_key,fingerprint,
           source,source_kind,file_id,sha256,byte_length,prepared_session_id,generation,expires_at)
         VALUES($1,$2,$3,gen_random_uuid(),$4,'{}','direct',gen_random_uuid(),$4,1,'synthetic',1,now())`,
        [previewId, projects.b, actor, hash],
      );
      await client.query(
        `INSERT INTO workflow_requests(id,project_id,author_id,source_preview_id,request_key,fingerprint)
         VALUES($1,$2,$3,$4,gen_random_uuid(),$5)`,
        [requestId, projects.b, actor, previewId, hash],
      );
      await client.query(
        `INSERT INTO workflow_request_revisions(request_id,revision,author_id,title,content,file_id,file_hash,file_bytes)
         VALUES($1,1,$2,'Peer admission probe','{}',gen_random_uuid(),$3,1)`,
        [requestId, actor, hash],
      );
      await client.query(
        `INSERT INTO workflow_plans(request_id,revision,request_revision,author_id,payload,sha256)
         VALUES($1,1,1,$2,'{}',$3)`,
        [requestId, actor, hash],
      );
      await client.query("UPDATE workflow_requests SET plan_revision=1 WHERE id=$1", [requestId]);
      await client.query(
        `INSERT INTO workflow_runs(id,request_id,plan_revision,task_key,actor_id,admitted_session_id,
            request_key,fingerprint,basis_hash,budget_reserved_cents)
         VALUES($1,$2,1,'peer-probe',$3,'synthetic',gen_random_uuid(),$4,$4,1)`,
        [runId, requestId, actor, hash],
      );
      await reserveSharedBudget(client, projects.b, runId);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  }

  witness.costOnlyOnNextRead(overrunCharge);
  const overrun = await admit(currentRunner, "late-overrun");
  const overrunSlice = await ready(lateOverrun, overrun);
  const [firstEffect] = await effectRows(overrun.id);
  assert.deepEqual(
    [firstEffect.effect_key, firstEffect.envelope_id, firstEffect.state, firstEffect.max_cents],
    [lateOverrun.firstEffectKey, overrunSlice.envelopeId, "observed", overrunEffectLimit],
  );
  assert.equal(firstEffect.observed_cost_cents, null);
  const [, overrunWitness] = await witness.readJournal();
  assert.equal(overrunWitness.id, firstEffect.id);
  assert.equal(overrunWitness.costCents, overrunCharge);
  const overrunHash = expectedObservation(overrunWitness);
  assert.deepEqual(overrunSlice.firstObservation, {
    state: "observed",
    observationHash: overrunHash,
  });
  assert.equal(firstEffect.observation_hash, overrunHash);
  const firstOverrunPost = { method: "POST", intentId: firstEffect.id };
  assert.deepEqual(witness.operations, [...previousCalls, firstOverrunPost]);
  await checkPeerBudget();

  const overrunClaim = heldClaim.arm();
  lateOverrun.dispatch.resolve();
  assert.equal(
    await bounded(overrunClaim.committed, "The distinct second intent did not commit sending"),
    "COMMIT",
  );
  const claimedEffects = await effectRows(overrun.id);
  assert.equal(claimedEffects.length, 2);
  const denied = claimedEffects.find(({ effect_key }) => effect_key === lateOverrun.effectKey);
  assert.equal(denied.state, "sending");
  assert.equal(denied.observed_cost_cents, null);

  const enrich = `${path}/runs/${overrun.id}/effects/${firstEffect.id}/observe`;
  const enrichedReceipt = {
    effectId: firstEffect.id,
    state: "observed",
    observationHash: overrunHash,
    costCents: overrunCharge,
  };
  assert.deepEqual(await json(currentObserver, "POST", enrich, 200, {}), enrichedReceipt);
  const expectedCalls = [
    ...previousCalls,
    firstOverrunPost,
    { method: "GET", intentId: firstEffect.id },
  ];
  assert.deepEqual(witness.operations, expectedCalls);
  const active = await rootFacts(overrun.id);
  assert.equal(active.state, "running");
  assert.equal(active.review_required, false);
  assert.equal(active.spent, null);
  const peerBudgetError = await checkPeerBudget().catch((error) => error);
  overrunClaim.release();

  const [deniedEffect] = await report(lateOverrun);
  assert.deepEqual(
    witness.operations,
    expectedCalls,
    "The distinct second effect reached the witness",
  );
  if (deniedEffect.status === "fulfilled") assert.equal(deniedEffect.value, undefined);
  else assert.equal(deniedEffect.reason.code, "BUDGET_EXHAUSTED");
  const finishedEffects = await effectRows(overrun.id);
  assert.equal(finishedEffects.length, 2);
  const notSent = finishedEffects.find(({ id }) => id === denied.id);
  assert.equal(notSent.state, "not_sent");
  assert.equal(notSent.observed_cost_cents, null);
  assert(hex.test(notSent.observation_hash));
  assert.equal(peerBudgetError?.code, "BUDGET_EXHAUSTED");
  assert.deepEqual(
    finishedEffects.find(({ id }) => id === firstEffect.id),
    {
      ...firstEffect,
      observed_cost_cents: overrunCharge,
    },
  );
  assert.deepEqual(await witness.readJournal(), [acceptedByWitness, overrunWitness]);
  assert.deepEqual(witness.errors, []);

  lateOverrun.stop.resolve();
  const overrunSettled = await until(
    () => rootFacts(overrun.id),
    ({ stopped, slot }) => stopped && !slot,
    "The overrun attempt did not record containment and settle",
  );
  assert.deepEqual(overrunSettled, {
    state: "uncertain",
    reason: "RECOVERY_REQUIRED",
    receipt: null,
    binding,
    reserved: rootMaximumCents,
    spent: overrunCharge,
    review_required: true,
    stopped: true,
    slot: false,
  });
  assert.deepEqual(await json(currentObserver, "POST", enrich, 200, {}), enrichedReceipt);
  assert.deepEqual(await rootFacts(overrun.id), overrunSettled);
  assert.deepEqual(witness.operations, expectedCalls);
  assert.deepEqual((await detail(currentObserver)).budget, {
    limitEur: 2,
    spentEur: 0.62,
    reservedEur: 0,
    availableEur: 1.38,
  });
  await assert.rejects(checkPeerBudget, { code: "BUDGET_EXHAUSTED" });
  assert.deepEqual(started, [first.id, second.id, blocked.id, overrun.id]);

  return {
    scope: "LOCAL",
    transport:
      "real PostgreSQL, HTTP, pg-boss and fixed loopback effect with independent fsync journal",
    competingChildren: { parentCents: rootMaximumCents, requests: [60, 60], accepted: 1 },
    nestedSliceCents: 35,
    wideningDenied: true,
    crossProjectDenied: true,
    unsolicitedProjectAndTargetKeysDenied: true,
    distinctEffectWhileTargetUnknownDenied: true,
    wrongAdapterBindingDenied: true,
    unknownEffectAloneBlockedDrain: true,
    drainCompletedAfterReconciliation: true,
    predecessorEnvelopeDenied: true,
    revokedAfterClaimBeforeHandoff: { posts: 0, outcome: "not_sent" },
    acceptedBeforeRevocation: { posts: 1, lostReply: true, unknownAcrossRestart: true },
    reconciliation: {
      readOnlyCalls: 2,
      revokedObserverResultRejected: true,
      lateUnknownKeptObservedReceipt: true,
      repeatedReceipt: true,
      settledCents: settled.spent,
    },
    lateOverrun: {
      firstEffectLimitCents: overrunEffectLimit,
      firstEffectSettledCents: overrunSettled.spent,
      secondEffectPosts: 0,
      secondEffectOutcome: notSent.state,
      sharedBudgetDeniedWhileRunning: true,
      terminalBudgetReviewRequired: overrunSettled.review_required,
    },
    revokedResultPromoted: false,
    externalCalls: 0,
  };
}

const fixture = testsAuthorityLoss ? "effect-authority-outage" : "effect-authority";
console.log(JSON.stringify(await runForgeLab(fixture, exercise), null, 2));
