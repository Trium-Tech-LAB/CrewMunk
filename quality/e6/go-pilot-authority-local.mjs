// E4 pilot authority on disposable PG18 labs: the e4-go-pilot server mode, the go pilot
// executor, the trusted-host driver and the relay, with the loopback Go fixture standing in for
// opencode.ai. LOCAL/SYNTHETIC: no key, no VM, no external host, no live call.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { buildApp } from "../../apps/api/dist/app.js";
import { setExecutionDrain } from "../../apps/api/dist/execution-maintenance.js";
import { createFixtureE3 } from "../../apps/api/dist/fixture-e3.js";
import { createGoPilotExecutor } from "../../apps/api/dist/workflow/go-pilot-executor.js";
import {
  parseGoPilotConfig,
  registerExecutionProfile,
} from "../../apps/api/dist/workflow/go-pilot.js";
import { runGoPilotDriver } from "../e4/go-pilot-driver.mjs";
import { GO_MODEL } from "../e4/go-usage.mjs";
import {
  KEY,
  admission,
  assurance,
  client,
  delta,
  fakeGo,
  metered,
  privateRoot,
} from "../e4/pilot-fixtures.mjs";
import { runForgeLab } from "../e5/forge-lab.mjs";
import { piGoProfile, runPiGoAttempt } from "../pi-go/pi-go-host.mjs";
import { asRuleManager } from "./rule-manager.mjs";

const PROFILE = "a".repeat(64);
const BASE = "b".repeat(40);
const timeout = 15000;

async function until(read, matches, label) {
  const end = performance.now() + timeout;
  do {
    const value = await read();
    if (matches(value)) return value;
    await wait(25);
  } while (performance.now() < end);
  assert.fail(label);
}

async function provisionBudget(pool, organizationId, projectId, projectCapMicros) {
  const [orgCap, projectCap, accountCap, binding] = Array.from({ length: 4 }, () => randomUUID());
  await setExecutionDrain(pool, true);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO workflow_budget_caps(id,scope,scope_id,limit_micros)
       VALUES($1,'organization',$2,10000000),($3,'project',$4,$6),
             ($5,'account',gen_random_uuid(),4500000)`,
      [orgCap, organizationId, projectCap, projectId, accountCap, projectCapMicros],
    );
    await client.query(
      `INSERT INTO workflow_budget_bindings(id,project_id,organization_cap_id,project_cap_id,account_cap_id)
       VALUES($1,$2,$3,$4,$5)`,
      [binding, projectId, orgCap, projectCap, accountCap],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  await setExecutionDrain(pool, false);
  return accountCap;
}

// One pilot server per lab; each run gets its own E4 root and Go fixture, so each lot is fresh.
// A Pi-on-Go lab names its mode, with its own EUR 2.50 project cap and run bound.
async function openLab(
  config,
  pool,
  clean,
  {
    profileSha256 = PROFILE,
    mode = "e4-go-pilot",
    projectCapMicros = 10000000,
    maxRunCents = 450,
  } = {},
) {
  const { projects, identities, organizationId } = await createFixtureE3(config);
  const accountCapId = await provisionBudget(pool, organizationId, projects.a, projectCapMicros);
  // HAR01 (0064): the operator registers the server's profile, as the pilot stack does.
  await registerExecutionProfile(pool, { mode, profileSha256 }, GO_MODEL);
  const grant = () =>
    pool.query(
      "INSERT INTO project_capabilities VALUES($1,$2,'project.admit_metered_run') ON CONFLICT DO NOTHING",
      [projects.a, identities.a.id],
    );
  const revoke = () =>
    pool.query(
      "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability='project.admit_metered_run'",
      [projects.a, identities.a.id],
    );
  await grant();
  const t = { after: (step) => clean.defer(step) };
  const sockets = await realpath(await mkdtemp(join(tmpdir(), "cm-pilot-lab-")));
  await chmod(sockets, 0o700);
  clean.defer(() => rm(sockets, { recursive: true, force: true }));
  const server = { app: undefined, origin: undefined, socketPath: undefined };
  async function start() {
    server.socketPath = join(sockets, `${randomUUID().slice(0, 8)}.sock`);
    const executor = createGoPilotExecutor({ socketPath: server.socketPath });
    await executor.listen();
    const app = buildApp(config, undefined, {
      ...config,
      simulationOnly: false,
      goPilot: parseGoPilotConfig({
        mode,
        profileSha256,
        gitBaseSha: BASE,
        projectIds: [projects.a],
        maxRunCents,
        attemptTimeoutMs: 600000,
        accountCapId,
        // D33: as the pilot stack, which qualifies the profile it registers.
        qualifiesProfile: true,
      }),
      executor,
    });
    app.addHook("onClose", () => executor.close());
    server.app = app;
    server.origin = await app.listen({ host: "127.0.0.1", port: 0 });
  }
  async function stop() {
    await server.app?.close();
    server.app = undefined;
  }
  clean.defer(stop);
  await start();
  // A second pilot server on this database while the first runs, in either mode: its worker
  // takes the exclusive E3 worker lease (pilot servers have no parallel workers), or fails.
  async function startSecond(secondMode, secondProfile) {
    const executor = createGoPilotExecutor({
      socketPath: join(sockets, `${randomUUID().slice(0, 8)}.sock`),
    });
    await executor.listen();
    const app = buildApp(config, undefined, {
      ...config,
      simulationOnly: false,
      goPilot: parseGoPilotConfig({
        mode: secondMode,
        profileSha256: secondProfile,
        gitBaseSha: BASE,
        projectIds: [projects.a],
        maxRunCents: 250,
        attemptTimeoutMs: 600000,
        accountCapId,
        // D33: as the pilot stack, which qualifies the profile it registers.
        qualifiesProfile: true,
      }),
      executor,
    });
    app.addHook("onClose", () => executor.close());
    try {
      await app.listen({ host: "127.0.0.1", port: 0 });
      return "STARTED";
    } catch (error) {
      return error.message;
    } finally {
      await app.close().catch(() => {});
    }
  }

  const call = (cookie, method, path, body, headers = {}) =>
    fetch(server.origin + path, {
      method,
      headers: {
        origin: config.webOrigin,
        "x-crewmunk-csrf": "1",
        "x-crewmunk-project-representation": "3",
        ...(cookie ? { cookie } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    });
  async function json(cookie, method, path, status, body) {
    const response = await call(cookie, method, path, body);
    const value = await response.json();
    assert.equal(response.status, status, `${method} ${path}: ${value.error?.code}`);
    return value;
  }
  async function login({ id, email, password }) {
    const response = await call(undefined, "POST", "/api/e1/login", { email, password });
    assert.equal((await response.json()).user.id, id);
    return response.headers
      .getSetCookie()
      .map((item) => item.split(";", 1)[0])
      .join("; ");
  }
  const reviewer = await login(identities.b);
  // D16: a manager other than the plan author sets the rule.
  const ruleManager = await login(identities.c);

  // An approved request whose only task is a metered pilot task.
  async function approvedRequest(cookie, maxCostEur = 4.5, budgetEur = 4.5) {
    const projectPath = `/api/e3/projects/${projects.a}`;
    const { preview } = await json(cookie, "POST", `${projectPath}/submission-previews`, 201, {
      requestKey: randomUUID(),
      source: {
        kind: "direct",
        target: { kind: "unqualified" },
        title: "Pilot a metered edit",
        objective: "One admitted pilot run under server authority",
        result: "A reconciled pilot receipt",
        criteria: ["Every Go call is authorized by the server"],
        impacts: "",
      },
    });
    await json(cookie, "POST", `${projectPath}/submission-previews/${preview.id}/confirm`, 200, {
      sha256: preview.sha256,
    });
    let { request } = await json(cookie, "POST", `${projectPath}/requests`, 201, {
      requestKey: randomUUID(),
      previewId: preview.id,
      sha256: preview.sha256,
    });
    const path = `${projectPath}/requests/${request.id}`;
    const change = async (who, method, route, status, fields) => {
      ({ request } = await json(who, method, `${path}/${route}`, status, {
        requestKey: randomUUID(),
        expectedVersion: request.version,
        ...fields,
      }));
    };
    await change(cookie, "PUT", "triage", 200, {
      channel: "application",
      risk: "low",
      priority: 4,
    });
    await change(cookie, "PUT", "plan", 200, {
      plan: {
        format: "e3-plan-v1",
        budgetEur,
        tasks: [
          {
            key: "pilot",
            title: "pilot",
            deliverable: "A witness edit",
            criteria: ["Stay inside the pinned profile"],
            dependencies: [],
            maxCostEur,
          },
        ],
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
      comment: "Approve the bounded pilot task",
    });
    const admit = async () => {
      const { request: view } = await json(cookie, "GET", path, 200);
      return call(cookie, "POST", `${path}/tasks/pilot/runs`, {
        requestKey: randomUUID(),
        expectedVersion: view.version,
        planRevision: view.plan.revision,
        basisHash: view.approvalBasisHash,
      });
    };
    return { path, requestId: request.id, admit };
  }

  // Connects a driver to the worker, then admits; the driver runs the admitted run.
  // A Pi-on-Go host (pi) keeps its own lot root beside the E4 root whose probe binding it reads.
  async function pilot(
    cookie,
    { drive, profileSha256 = PROFILE, handler, assure, pi, maxCostEur = 4.5 } = {},
  ) {
    const e4Root = await privateRoot(t);
    const root = pi ? join(dirname(e4Root), "pi-go") : e4Root;
    if (pi) await mkdir(root, { mode: 0o700 });
    const go = await fakeGo(t, root);
    if (handler) go.seen.handler = handler;
    const request = await approvedRequest(cookie, maxCostEur, maxCostEur);
    const driving = (pi ? runPiGoAttempt : runGoPilotDriver)(
      {
        socketPath: server.socketPath,
        profileSha256,
        stateRoot: root,
        ...(pi && { profileRoot: e4Root }),
        admission: admission(),
        getKey: () => KEY,
        getCostAssurance: assure ?? (() => assurance()),
        // Inside the server's 600 s attempt deadline, which starts at the claim.
        attemptTimeoutMs: 590000,
        drive,
      },
      go.fixture,
    );
    await wait(100);
    const response = await request.admit();
    const body = await response.json();
    if (response.status !== 202) {
      const { request: view } = await json(cookie, "GET", request.path, 200);
      assert.fail(`pilot admission ${body.error?.code} ${JSON.stringify(view.taskEligibility)}`);
    }
    return { ...request, runId: body.run.id, driving, go, e4Root, root };
  }

  const run = async (id) =>
    (
      await pool.query(
        `SELECT state, reason, receipt, budget_review_required AS review, budget_spent_cents AS spent
         FROM workflow_runs WHERE id=$1`,
        [id],
      )
    ).rows[0];
  const intents = async (id) =>
    (
      await pool.query(
        `SELECT effect_key, kind, state, observed_cost_cents AS cost, target_hash
         FROM workflow_effect_intents WHERE run_id=$1 ORDER BY effect_key`,
        [id],
      )
    ).rows;
  const terminal = (id, label) =>
    until(
      () => run(id),
      (row) => !["queued", "running"].includes(row.state),
      label,
    );
  return {
    projects,
    identities,
    login,
    approvedRequest,
    pilot,
    run,
    intents,
    terminal,
    grant,
    revoke,
    start,
    stop,
    startSecond,
    server,
    pool,
  };
}

// A drive that sends one call, runs `between`, then tries a second call and keeps its outcome.
// The host cancels the attempt on a rejected drive without its reason: settled() rethrows it.
function twoCalls(between) {
  const seen = { first: undefined, second: undefined, done: undefined, error: undefined };
  let finish;
  seen.done = new Promise((resolve) => {
    finish = resolve;
  });
  const drive = async (sandbox) => {
    const send = client(sandbox.baseUrl.replace(/\/v1$/, ""), sandbox.capability);
    try {
      seen.first = await send(metered);
      await between(sandbox.attemptId);
      seen.second = await send(metered).catch((error) => ({ status: 0, error: error.code }));
      return { guestBridgeRequests: 2, hostBridgeReceipts: 2 };
    } catch (error) {
      seen.error = error;
      throw error;
    } finally {
      finish();
    }
  };
  const settled = async () => {
    await seen.done;
    if (seen.error) throw seen.error;
  };
  return { seen, drive, settled };
}

async function cleanLab(config, pool, clean) {
  const lab = await openLab(config, pool, clean);
  const a = await lab.login(lab.identities.a);
  const results = {};

  // GO-PILOT-INVALID-01: no metered right, a bound above the pilot's, a mismatched profile.
  await lab.revoke();
  const unpermitted = await lab.approvedRequest(a);
  const refused = await unpermitted.admit();
  // A WorkflowError FORBIDDEN is a 422 in the E3 error handler.
  assert.equal(
    (await refused.json()).error?.code,
    "FORBIDDEN",
    "GO-PILOT-INVALID-01 admitted without the metered right",
  );
  await lab.grant();
  const expensive = await lab.approvedRequest(a, 4.51, 5);
  const bounded = await expensive.admit();
  assert.equal(
    (await bounded.json()).error?.code,
    "BUDGET_EXHAUSTED",
    "GO-PILOT-INVALID-01 admitted a task above the pilot bound",
  );
  for (const request of [unpermitted, expensive])
    assert.equal(
      (
        await pool.query("SELECT count(*)::int n FROM workflow_runs WHERE request_id=$1", [
          request.requestId,
        ])
      ).rows[0].n,
      0,
      "GO-PILOT-INVALID-01 a refused admission left a run",
    );
  const mismatch = await lab.pilot(a, {
    profileSha256: "f".repeat(64),
    drive: () => assert.fail("GO-PILOT-INVALID-01 drive started under another profile"),
  });
  assert.deepEqual(await mismatch.driving, { status: "STOP", reason: "PROFILE_MISMATCH" });
  const stopped = await lab.terminal(mismatch.runId, "GO-PILOT-INVALID-01 run not stopped");
  assert.equal(
    stopped.state,
    "failed",
    "GO-PILOT-INVALID-01 a mismatched profile published a result",
  );
  assert.equal(stopped.receipt, null);
  assert.deepEqual(
    await lab.intents(mismatch.runId),
    [],
    "GO-PILOT-INVALID-01 an intent was recorded",
  );
  assert.equal(mismatch.go.seen.connections, 0, "GO-PILOT-INVALID-01 the upstream was contacted");
  results.invalid = { missingRight: "FORBIDDEN", overBound: "BUDGET_EXHAUSTED", profile: stopped };

  // GO-PILOT-REVOKE-01: the metered right is revoked between two calls.
  const revoked = twoCalls(async (runId) => {
    await lab.revoke();
    await lab.terminal(runId, "GO-PILOT-REVOKE-01 the revocation did not stop the run");
  });
  const revokedRun = await lab.pilot(a, { drive: revoked.drive });
  const revokedReceipt = await revokedRun.driving;
  await revoked.settled();
  assert.equal(revoked.seen.first.status, 200, "GO-PILOT-REVOKE-01 the first call failed");
  assert.notEqual(
    revoked.seen.second.status,
    200,
    "GO-PILOT-REVOKE-01 a call passed after revocation",
  );
  assert.equal(revokedRun.go.seen.requests.length, 1, "GO-PILOT-REVOKE-01 a new call reached Go");
  assert.equal(
    revokedReceipt.attemptStatus,
    "cancelled",
    "GO-PILOT-REVOKE-01 the attempt survived",
  );
  const afterRevoke = await lab.run(revokedRun.runId);
  assert.deepEqual(
    { state: afterRevoke.state, reason: afterRevoke.reason, review: afterRevoke.review },
    { state: "failed", reason: "AUTHORIZATION_CHANGED", review: false },
    "GO-PILOT-REVOKE-01 run outcome",
  );
  assert.deepEqual(
    (await lab.intents(revokedRun.runId)).map(({ state, cost }) => ({ state, cost })),
    [{ state: "observed", cost: 0 }],
    "GO-PILOT-REVOKE-01 intents",
  );
  await lab.grant();
  results.revokeBetweenCalls = { run: afterRevoke.reason, upstreamRequests: 1 };

  // GO-PILOT-REVOKE-02: revoked during the TLS handshake, after the grant, before any byte.
  let reads = 0;
  let armed = false;
  let handshakeResponse;
  const handshake = await lab.pilot(a, {
    assure: async () => {
      // Reads: the call's gate, then its recheck at TLS time; revoke on the recheck.
      if (armed && ++reads === 2) await lab.revoke();
      return assurance();
    },
    drive: async (sandbox) => {
      armed = true;
      handshakeResponse = await client(sandbox.baseUrl.replace(/\/v1$/, ""), sandbox.capability)();
      return { guestBridgeRequests: 1, hostBridgeReceipts: 1 };
    },
  });
  await handshake.driving;
  assert.notEqual(handshakeResponse?.status, 200, "GO-PILOT-REVOKE-02 the call passed the recheck");
  assert.equal(handshake.go.seen.requests.length, 0, "GO-PILOT-REVOKE-02 auth or body reached Go");
  const afterHandshake = await lab.terminal(handshake.runId, "GO-PILOT-REVOKE-02 run not stopped");
  assert.deepEqual(
    { state: afterHandshake.state, reason: afterHandshake.reason, review: afterHandshake.review },
    { state: "failed", reason: "AUTHORIZATION_CHANGED", review: false },
    "GO-PILOT-REVOKE-02 run outcome",
  );
  assert.deepEqual(
    (await lab.intents(handshake.runId)).map(({ state }) => state),
    ["not_sent"],
    "GO-PILOT-REVOKE-02 the refused call is not attested unsent",
  );
  await lab.grant();
  results.revokeAtTls = { intent: "not_sent", upstreamRequests: 0 };

  // GO-PILOT-LOGOUT-01: the admitting session logs out between two calls.
  const session = await lab.login(lab.identities.a);
  const loggedOut = twoCalls(async (runId) => {
    const response = await fetch(`${lab.server.origin}/api/e1/logout`, {
      method: "POST",
      headers: {
        origin: config.webOrigin,
        "x-crewmunk-csrf": "1",
        cookie: session,
        "content-type": "application/json",
      },
      body: "{}",
    });
    assert.equal(response.status, 200);
    await lab.terminal(runId, "GO-PILOT-LOGOUT-01 the logout did not stop the run");
  });
  const logoutRun = await lab.pilot(session, { drive: loggedOut.drive });
  const logoutReceipt = await logoutRun.driving;
  await loggedOut.settled();
  assert.notEqual(
    loggedOut.seen.second.status,
    200,
    "GO-PILOT-LOGOUT-01 a call passed after logout",
  );
  assert.equal(logoutRun.go.seen.requests.length, 1, "GO-PILOT-LOGOUT-01 a new call reached Go");
  assert.equal(logoutReceipt.attemptStatus, "cancelled");
  const afterLogout = await lab.run(logoutRun.runId);
  assert.equal(afterLogout.reason, "SESSION_ENDED", "GO-PILOT-LOGOUT-01 run outcome");
  results.logout = { run: afterLogout.reason, upstreamRequests: 1 };

  // GO-PILOT-LEASE-01: one delivery, a fixed lease, and a lost lease refuses publication.
  const lease = twoCalls(async (runId) => {
    const job = (
      await pool.query(
        `SELECT job.retry_limit, job.expire_seconds,
           extract(epoch FROM run.lease_until - run.started_at)::int AS lease_seconds
         FROM crewmunk_e3_jobs.job job JOIN workflow_runs run ON run.id=job.id WHERE job.id=$1`,
        [runId],
      )
    ).rows[0];
    assert.equal(job.retry_limit, 0, "GO-PILOT-LEASE-01 the pilot job can be retried");
    assert.equal(job.expire_seconds, 720, "GO-PILOT-LEASE-01 the job expiry is not the lease");
    assert.ok(Math.abs(job.lease_seconds - 720) <= 2, "GO-PILOT-LEASE-01 the lease is not 720 s");
    results.lease = { retryLimit: job.retry_limit, expireSeconds: job.expire_seconds };
    // The lease lapses while the attempt still runs.
    await pool.query(
      "UPDATE workflow_runs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",
      [runId],
    );
    await pool.query(
      "UPDATE workflow_reservations SET lease_until=clock_timestamp()-interval '1 second' WHERE run_id=$1",
      [runId],
    );
  });
  const leaseRun = await lab.pilot(a, { drive: lease.drive });
  await leaseRun.driving;
  await lease.settled();
  assert.notEqual(
    lease.seen.second.status,
    200,
    "GO-PILOT-LEASE-01 a call passed after lease loss",
  );
  assert.equal(leaseRun.go.seen.requests.length, 1, "GO-PILOT-LEASE-01 a new call reached Go");
  const afterLease = await lab.terminal(leaseRun.runId, "GO-PILOT-LEASE-01 run not fenced");
  assert.deepEqual(
    { state: afterLease.state, reason: afterLease.reason, receipt: afterLease.receipt },
    { state: "uncertain", reason: "LEASE_LOST", receipt: null },
    "GO-PILOT-LEASE-01 a lost lease published a result",
  );
  results.lease.lostLease = afterLease.reason;
  return results;
}

// GO-PILOT-UNKNOWN-01: the stream breaks after submission. Never zero, never replayed.
async function unknownLab(config, pool, clean) {
  const lab = await openLab(config, pool, clean);
  const a = await lab.login(lab.identities.a);
  let replay;
  const broken = await lab.pilot(a, {
    handler: (res) => {
      res.setHeader("content-type", "text/event-stream");
      res.write(delta());
      setTimeout(() => res.destroy(), 20);
    },
    drive: async (sandbox) => {
      const send = client(sandbox.baseUrl.replace(/\/v1$/, ""), sandbox.capability);
      await send();
      replay = await send().catch(() => ({ status: 0 }));
      return { guestBridgeRequests: 2, hostBridgeReceipts: 2 };
    },
  });
  const receipt = await broken.driving;
  assert.notEqual(replay?.status, 200, "GO-PILOT-UNKNOWN-01 a call passed after an unknown");
  assert.equal(broken.go.seen.requests.length, 1, "GO-PILOT-UNKNOWN-01 the call was retried");
  assert.equal(receipt.calls[0]?.outcome, "unknown", "GO-PILOT-UNKNOWN-01 the relay settled it");
  const after = await lab.terminal(broken.runId, "GO-PILOT-UNKNOWN-01 run not stopped");
  assert.deepEqual(
    { state: after.state, reason: after.reason, review: after.review, receipt: after.receipt },
    { state: "uncertain", reason: "RECOVERY_REQUIRED", review: true, receipt: null },
    "GO-PILOT-UNKNOWN-01 run outcome",
  );
  const [intent] = await lab.intents(broken.runId);
  assert.deepEqual(
    { state: intent?.state, cost: intent?.cost },
    { state: "unknown", cost: null },
    "GO-PILOT-UNKNOWN-01 the unknown call was settled",
  );
  // The review freezes the shared caps: no further metered admission.
  const next = await lab.approvedRequest(a);
  const blocked = await next.admit();
  assert.equal(
    (await blocked.json()).error?.code,
    "BUDGET_EXHAUSTED",
    "GO-PILOT-UNKNOWN-01 a new pilot run was admitted after an unknown outcome",
  );
  return {
    run: after.reason,
    budgetReview: after.review,
    intent: intent.state,
    nextAdmission: "BUDGET_EXHAUSTED",
  };
}

// GO-PILOT-LOST-01: the unknown outcome cannot be recorded, so the call stays 'sending' after the
// executor stopped. No driver can attest it any more: it counts as unknown.
async function lostLab(config, pool, clean) {
  const lab = await openLab(config, pool, clean);
  const a = await lab.login(lab.identities.a);

  // Synthetic fault: the ledger refuses every transition to 'unknown'.
  await pool.query(`CREATE FUNCTION lab_refuse_unknown() RETURNS trigger LANGUAGE plpgsql AS
    $$BEGIN IF NEW.state='unknown' THEN RAISE EXCEPTION 'lab: unknown not recorded'; END IF;
    RETURN NEW; END$$`);
  await pool.query(`CREATE TRIGGER lab_refuse_unknown BEFORE UPDATE ON workflow_effect_intents
    FOR EACH ROW EXECUTE FUNCTION lab_refuse_unknown()`);
  const lost = await lab.pilot(a, {
    handler: (res) => {
      res.setHeader("content-type", "text/event-stream");
      res.write(delta());
      setTimeout(() => res.destroy(), 20);
    },
    drive: async (sandbox) => {
      await client(sandbox.baseUrl.replace(/\/v1$/, ""), sandbox.capability)().catch(() => {});
      return { guestBridgeRequests: 1, hostBridgeReceipts: 1 };
    },
  });
  await lost.driving;
  const after = await lab.terminal(lost.runId, "GO-PILOT-LOST-01 run not stopped");
  assert.deepEqual(
    { state: after.state, review: after.review, receipt: after.receipt },
    { state: "uncertain", review: true, receipt: null },
    "GO-PILOT-LOST-01 a call left sending after the stop was not counted unknown",
  );
  assert.deepEqual(
    (await lab.intents(lost.runId)).map(({ state }) => state),
    ["sending"],
    "GO-PILOT-LOST-01 the fault did not leave the call sending",
  );
  return { run: after.reason, budgetReview: after.review, intent: "sending" };
}

async function replayLab(config, pool, clean) {
  const lab = await openLab(config, pool, clean);
  const a = await lab.login(lab.identities.a);
  // A raw socket stands in for the driver, so no relay ledger is involved. The worker closes it
  // when its run ends, so each run gets its own.
  async function rawDriver(label) {
    const socket = createConnection(lab.server.socketPath);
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
    const next = (...types) =>
      until(
        async () => {
          const index = frames.findIndex((frame) => types.includes(frame.type));
          return index < 0 ? undefined : frames.splice(index, 1)[0];
        },
        (frame) => frame !== undefined,
        `${label} no ${types.join(" or ")} frame`,
      );
    const send = (frame) => socket.write(`${JSON.stringify(frame)}\n`);
    return { socket, next, send };
  }

  // GO-PILOT-REPLAY-01: a call ID whose begin failed is refused if reused, by the server itself.
  let { socket, next, send } = await rawDriver("GO-PILOT-REPLAY-01");
  const replayRequest = await lab.approvedRequest(a);
  const admitted = await replayRequest.admit();
  assert.equal(admitted.status, 202, "GO-PILOT-REPLAY-01 not admitted");
  const replayRun = (await admitted.json()).run.id;
  await next("start");
  // Synthetic fault: the begin ('prepared' to 'sending') fails once.
  await pool.query(`CREATE FUNCTION lab_refuse_sending() RETURNS trigger LANGUAGE plpgsql AS
    $$BEGIN IF NEW.state='sending' THEN RAISE EXCEPTION 'lab: begin refused'; END IF;
    RETURN NEW; END$$`);
  await pool.query(`CREATE TRIGGER lab_refuse_sending BEFORE UPDATE ON workflow_effect_intents
    FOR EACH ROW EXECUTE FUNCTION lab_refuse_sending()`);
  const callId = randomUUID();
  send({ type: "authorize", callId, requestId: 1 });
  const first = await next("refuse");
  await pool.query("DROP TRIGGER lab_refuse_sending ON workflow_effect_intents");
  assert.deepEqual(
    (await lab.intents(replayRun)).map(({ state }) => state),
    ["prepared"],
    "GO-PILOT-REPLAY-01 the failed begin did not leave the intent prepared",
  );
  send({ type: "authorize", callId, requestId: 2 });
  const second = await next("refuse", "grant");
  assert.deepEqual(
    second,
    { type: "refuse", callId, requestId: 2, code: "CALL_REPLAY" },
    "GO-PILOT-REPLAY-01 a call ID whose begin failed was granted again",
  );
  send({ type: "stopped", reason: "LAB_DONE" });
  await lab.terminal(replayRun, "GO-PILOT-REPLAY-01 run not stopped");
  assert.deepEqual(
    (await lab.intents(replayRun)).map(({ state }) => state),
    ["prepared"],
    "GO-PILOT-REPLAY-01 the replayed call began",
  );
  // The worker ends a finished run's socket; a new one attaches once that close lands.
  const reconnect = async (label) => {
    if (!socket.closed) await once(socket, "close");
    await wait(200);
    ({ socket, next, send } = await rawDriver(label));
  };

  // GO-PILOT-REVOKE-03: the metered right is withdrawn after admission with the E3 generation
  // put back, so only the explicit metered check at claim and dispatch can stop the run.
  await reconnect("GO-PILOT-REVOKE-03");
  const quietRequest = await lab.approvedRequest(a);
  const quietAdmitted = await quietRequest.admit();
  assert.equal(quietAdmitted.status, 202, "GO-PILOT-REVOKE-03 not admitted");
  const quietRun = (await quietAdmitted.json()).run.id;
  await next("start");
  const quiet = await pool.connect();
  try {
    await quiet.query("BEGIN");
    await quiet.query(
      "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability='project.admit_metered_run'",
      [lab.projects.a, lab.identities.a.id],
    );
    await quiet.query(
      "UPDATE workflow_authority_versions SET generation=generation-1 WHERE project_id=$1 AND user_id=$2",
      [lab.projects.a, lab.identities.a.id],
    );
    await quiet.query("COMMIT");
  } finally {
    quiet.release();
  }
  send({ type: "authorize", callId: randomUUID(), requestId: 1 });
  const quietReply = await next("refuse", "grant");
  assert.equal(
    quietReply.type,
    "refuse",
    "GO-PILOT-REVOKE-03 a call was granted without the right",
  );
  const quietAfter = await lab.terminal(quietRun, "GO-PILOT-REVOKE-03 run not stopped");
  assert.notEqual(quietAfter.state, "completed", "GO-PILOT-REVOKE-03 the run completed");
  assert.deepEqual(
    (await lab.intents(quietRun)).map(({ state }) => state).filter((state) => state !== "prepared"),
    [],
    "GO-PILOT-REVOKE-03 a call began without the right",
  );
  await lab.grant();

  // GO-PILOT-COUNT-01: a driver receipt that disagrees with the server's intents never completes.
  await reconnect("GO-PILOT-COUNT-01");
  const countRequest = await lab.approvedRequest(a);
  const countAdmitted = await countRequest.admit();
  assert.equal(countAdmitted.status, 202, "GO-PILOT-COUNT-01 not admitted");
  const countRun = (await countAdmitted.json()).run.id;
  await next("start");
  const counted = randomUUID();
  send({ type: "authorize", callId: counted, requestId: 1 });
  assert.equal((await next("grant", "refuse")).type, "grant", "GO-PILOT-COUNT-01 refused");
  const usage = {
    model: "deepseek-v4.1-flash",
    promptTokens: 4,
    completionTokens: 2,
    costUsd: 0,
    listCostUsd: 0.002,
    allowanceUsd: 0.003,
    billingSource: "go",
  };
  send({ type: "outcome", callId: counted, requestId: 2, outcome: "settled", usage });
  await next("recorded");
  // The server recorded one settled call; the receipt claims two.
  send({
    type: "finished",
    receipt: {
      format: "crewmunk-go-pilot-receipt-v1",
      attemptId: countRun,
      attemptStatus: "finished",
      calls: [{ outcome: "settled" }, { outcome: "settled" }],
      reconciliation: { consistent: true },
    },
  });
  const countAfter = await lab.terminal(countRun, "GO-PILOT-COUNT-01 run not stopped");
  assert.deepEqual(
    { state: countAfter.state, receipt: countAfter.receipt },
    { state: "uncertain", receipt: null },
    "GO-PILOT-COUNT-01 a mismatched driver receipt completed the run",
  );
  socket.destroy();
  return {
    firstRefusal: first.code,
    replay: second.code,
    quietRevocation: quietReply.code,
    countMismatch: countAfter.state,
  };
}

// GO-PILOT-RESTART-01: the worker stops with a call in flight; the new worker never resumes it.
async function restartLab(config, pool, clean) {
  const lab = await openLab(config, pool, clean);
  const a = await lab.login(lab.identities.a);
  let release;
  clean.defer(() => release?.());
  const held = await lab.pilot(a, {
    handler: (res) => {
      res.setHeader("content-type", "text/event-stream");
      res.write(delta());
      release = () => res.destroy();
    },
    drive: async (sandbox) => {
      await client(sandbox.baseUrl.replace(/\/v1$/, ""), sandbox.capability)().catch(() => {});
      return { guestBridgeRequests: 1, hostBridgeReceipts: 1 };
    },
  });
  await until(
    () => held.go.seen.requests.length,
    (count) => count === 1,
    "GO-PILOT-RESTART-01 the call never reached Go",
  );
  await lab.stop();
  const receipt = await held.driving;
  assert.equal(
    receipt.attemptStatus,
    "cancelled",
    "GO-PILOT-RESTART-01 the attempt survived the stop",
  );
  await lab.start();
  // A fresh driver waits on the new worker: it must never be handed the old run.
  const e4Root = await privateRoot({ after: (step) => clean.defer(step) });
  const idle = runGoPilotDriver({
    socketPath: lab.server.socketPath,
    profileSha256: PROFILE,
    stateRoot: e4Root,
    admission: admission(),
    getKey: () => KEY,
    getCostAssurance: () => assurance(),
    attemptTimeoutMs: 590000,
    drive: () => assert.fail("GO-PILOT-RESTART-01 the new worker resumed the run"),
  });
  await wait(3000);
  const after = await lab.run(held.runId);
  assert.deepEqual(
    { state: after.state, reason: after.reason, review: after.review },
    { state: "uncertain", reason: "RECOVERY_REQUIRED", review: true },
    "GO-PILOT-RESTART-01 run outcome",
  );
  const job = (
    await pool.query("SELECT state, retry_count FROM crewmunk_e3_jobs.job WHERE id=$1", [
      held.runId,
    ])
  ).rows[0];
  assert.equal(job.retry_count, 0, "GO-PILOT-RESTART-01 the job was redelivered");
  assert.deepEqual(
    (await lab.intents(held.runId)).map(({ state }) => state),
    ["unknown"],
    "GO-PILOT-RESTART-01 the in-flight call is not unknown",
  );
  await lab.stop();
  assert.deepEqual(await idle, { status: "STOP", reason: "WORKER_UNAVAILABLE" });
  return { run: after.reason, intent: "unknown", jobRetries: job.retry_count, resumed: false };
}

// Pi-on-Go through the same workflow admission (DECISIONS D-A): a pilot server pinned to a Pi
// profile, the Pi host on the worker socket, and the Pi lot's own ledger and receipt.
const PI_PROFILE = piGoProfile().sha256;
async function piLab(config, pool, clean) {
  const lab = await openLab(config, pool, clean, {
    profileSha256: PI_PROFILE,
    mode: "pi-go-qualification",
    projectCapMicros: 2500000,
    maxRunCents: 250,
  });
  const a = await lab.login(lab.identities.a);
  const results = {};
  const attempts = async (root) =>
    JSON.parse(await readFile(join(root, "budget.json"), "utf8").catch(() => '{"attempts":[]}'))
      .attempts;

  // Cap changes are provisioning: the worker is drained and no reservation is held.
  const accountCap = async (micros) => {
    await setExecutionDrain(pool, true);
    await pool.query("UPDATE workflow_budget_caps SET limit_micros=$1 WHERE scope='account'", [
      micros,
    ]);
    await setExecutionDrain(pool, false);
  };

  // PI-GO-SERVER-01: the shared account cap cannot hold the run's reservation: no run at all.
  await accountCap(100000);
  const starved = await lab.approvedRequest(a, 0.25, 0.25);
  const starvedCode = (await (await starved.admit()).json()).error?.code;
  assert.equal(starvedCode, "BUDGET_EXHAUSTED", "PI-GO-SERVER-01 admitted over the shared cap");
  assert.equal(
    (
      await pool.query("SELECT count(*)::int n FROM workflow_runs WHERE request_id=$1", [
        starved.requestId,
      ])
    ).rows[0].n,
    0,
    "PI-GO-SERVER-01 a refused admission left a run",
  );
  await accountCap(4500000);
  results.budget = starvedCode;

  // PI-GO-SERVER-02: an admitted Pi run is the server's run, each call an intent, then completed.
  const admitted = await lab.pilot(a, {
    pi: true,
    profileSha256: PI_PROFILE,
    maxCostEur: 2.5,
    drive: async (sandbox) => {
      await client(sandbox.baseUrl.replace(/\/v1$/, ""), sandbox.capability)();
      return { guestBridgeRequests: 1, hostBridgeReceipts: 1 };
    },
  });
  const receipt = await admitted.driving;
  assert.equal(receipt.format, "crewmunk-pi-go-receipt-v1", "PI-GO-SERVER-02 receipt");
  assert.equal(receipt.attemptId, admitted.runId, "PI-GO-SERVER-02 not the server's run");
  assert.equal(receipt.reconciliation.serverGrants, 1, "PI-GO-SERVER-02 no server grant");
  const done = await lab.terminal(admitted.runId, "PI-GO-SERVER-02 run not finished");
  const {
    rows: [{ mode }],
  } = await pool.query("SELECT execution_mode AS mode FROM workflow_runs WHERE id=$1", [
    admitted.runId,
  ]);
  // Its own identity: run mode and receipt kind, never the E4 pilot's.
  assert.deepEqual(
    {
      state: done.state,
      mode,
      kind: done.receipt?.kind,
      goCalls: done.receipt?.goCalls,
      profile: done.receipt?.profileSha256,
    },
    {
      state: "completed",
      mode: "pi-go-qualification",
      kind: "pi-go-qualification",
      goCalls: 1,
      profile: PI_PROFILE,
    },
    "PI-GO-SERVER-02 run outcome",
  );
  const relabel = await pool
    .query(
      `UPDATE workflow_runs SET receipt=jsonb_set(receipt,'{kind}','"e4-go-pilot"') WHERE id=$1`,
      [admitted.runId],
    )
    .then(
      () => "UPDATED",
      (error) => error.constraint,
    );
  assert.equal(relabel, "workflow_run_outcome", "PI-GO-SERVER-02 a Pi run took an E4 receipt");
  assert.deepEqual(
    (await lab.intents(admitted.runId)).map(({ kind, state, cost }) => ({ kind, state, cost })),
    [{ kind: "go_pilot_call", state: "observed", cost: 0 }],
    "PI-GO-SERVER-02 intents",
  );
  results.admitted = { state: done.state, goCalls: 1 };

  // PI-GO-SERVER-03: the metered right is revoked after admission, before the host begins.
  let withdrawn = false;
  const revoked = await lab.pilot(a, {
    pi: true,
    profileSha256: PI_PROFILE,
    maxCostEur: 2.5,
    drive: () => assert.fail("PI-GO-SERVER-03 drive started after revocation"),
    async assure() {
      if (!withdrawn) {
        withdrawn = true;
        await lab.revoke();
        await until(
          async () =>
            (await pool.query("SELECT count(*)::int n FROM workflow_runs WHERE state='running'"))
              .rows[0].n,
          (n) => n === 0,
          "PI-GO-SERVER-03 the revocation did not stop the run",
        );
        // The worker's close reaches the host a moment after the run ends.
        await wait(200);
      }
      return assurance();
    },
  });
  assert.deepEqual(
    await revoked.driving,
    { status: "STOP", reason: "ATTEMPT_CANCELLED" },
    "PI-GO-SERVER-03 a withdrawn admission began",
  );
  assert.deepEqual(await attempts(revoked.root), [], "PI-GO-SERVER-03 a lot attempt was used");
  assert.equal(revoked.go.seen.connections, 0, "PI-GO-SERVER-03 the upstream was contacted");
  const afterRevoke = await lab.terminal(revoked.runId, "PI-GO-SERVER-03 run not stopped");
  assert.deepEqual(
    { state: afterRevoke.state, reason: afterRevoke.reason },
    { state: "failed", reason: "AUTHORIZATION_CHANGED" },
    "PI-GO-SERVER-03 run outcome",
  );
  assert.deepEqual(await lab.intents(revoked.runId), [], "PI-GO-SERVER-03 an intent was recorded");
  await lab.grant();
  results.revokedBeforeStart = afterRevoke.reason;

  // PI-GO-SERVER-04: one pilot server per database. While the Pi server runs, neither an E4 nor
  // another Pi server starts on its database.
  for (const [secondMode, secondProfile] of [
    ["e4-go-pilot", PROFILE],
    ["pi-go-qualification", PI_PROFILE],
  ])
    assert.equal(
      await lab.startSecond(secondMode, secondProfile),
      "The exclusive workflow worker lease is occupied.",
      `PI-GO-SERVER-04 a second ${secondMode} server started on the same database`,
    );
  results.secondServer = "refused";
  return results;
}

const labs = {
  clean: ["go-pilot-authority", cleanLab],
  unknown: ["go-pilot-unknown", unknownLab],
  restart: ["go-pilot-restart", restartLab],
  lost: ["go-pilot-lost", lostLab],
  replay: ["go-pilot-replay", replayLab],
  pi: ["go-pilot-pi", piLab],
};
// A fault control may run only the lab that owns its guard; an unknown name never passes.
const wanted = process.env.CREWMUNK_GO_PILOT_LABS?.split(",") ?? Object.keys(labs);
assert.ok(
  wanted.length && wanted.every((name) => Object.hasOwn(labs, name)),
  `unknown lab in ${wanted}`,
);
const result = { scope: "LOCAL/SYNTHETIC", transport: "FIXTURE_REQUEST" };
for (const name of wanted) result[name] = await runForgeLab(...labs[name]);
console.log(JSON.stringify(result, null, 2));
