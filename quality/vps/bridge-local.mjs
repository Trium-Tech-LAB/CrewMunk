// VPS-BRIDGE-LOCAL (D65; E9_PATH_PLAN.md §1.6, VPS_DEPLOY_RUNBOOK.md §21): the staged API in its
// staging-go-pilot profile, provisioned by `vps.mjs go-provision`, its Go pilot worker reached by
// the Mac's driver through a stand-in for the owner's SSH tunnel. LOCAL/SYNTHETIC: PostgreSQL 18
// runs in the repo's container engine (runForgeLab); the API is the built main.js on loopback,
// reached directly with the HTTPS facade's headers (no edge Caddy); a Node forwarder stands in
// for `ssh -N -L` (200 ms each way, scripted cut); the real driver and relay call the loopback Go
// fixture from a fake drive. go-provision lists both profiles and one Pi project (B2): a Pi run
// is admitted there, and a Pi task on the EUR 4.50 project is refused. No key, no SSH, no paid
// call.
// Prerequisite: `pnpm build`. Run alone, under the container lock:
//   node quality/vps/bridge-local.mjs
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { createFixture, createFixtureBootstrap } from "../../apps/api/dist/fixture.js";
import { issueEnrolmentCode } from "../../apps/api/dist/second-factor.js";
import { createDatabase } from "../../packages/db/dist/index.js";
import { terminateChild } from "../e1/run.mjs";
import { totp } from "../e1/totp.mjs";
import { ROOT, availablePort, environmentFor } from "../e2/run.mjs";
import { runGoPilotDriver } from "../e4/go-pilot-driver.mjs";
import { GO_MODEL } from "../e4/go-usage.mjs";
import {
  KEY,
  admission,
  assurance,
  client,
  fakeGo,
  metered,
  privateRoot,
} from "../e4/pilot-fixtures.mjs";
import { runForgeLab } from "../e5/forge-lab.mjs";
import { asRuleManager } from "../e6/rule-manager.mjs";

const control = "VPS-BRIDGE-LOCAL";
const PROFILE = "a".repeat(64);
// The Pi profile, served second (T1's secondProfile); for an OpenCode run, the wrong harness.
const PI_PROFILE = "c".repeat(64);
const BASE = "b".repeat(40);
const webOrigin = "https://crewmunk.test";
const timeout = 60_000;
const COUNTED =
  "SELECT count(*)::int AS n FROM workflow_effect_intents WHERE kind='go_pilot_call' AND state<>'not_sent'";

async function until(read, label) {
  const end = performance.now() + timeout;
  do {
    const value = await read();
    if (value) return value;
    await wait(50);
  } while (performance.now() < end);
  assert.fail(label);
}

// Stands in for `ssh -N -L <mac>/worker.sock:<vps>/worker.sock`: each Mac connection gets its own
// connection to the API's socket, and every chunk waits `latency` each way, in order. Armed,
// `cutAtOutcome` drops the driver's first outcome frame and cuts both ends: a tunnel lost
// mid-call, after the grant and the Mac ledger's settlement, before the server records it.
async function tunnel(macSocket, apiSocket, latency = 200) {
  const state = { open: new Set(), cutAtOutcome: false, cuts: 0 };
  const server = createServer((mac) => {
    const api = createConnection(apiSocket);
    const pair = { mac, api };
    state.open.add(pair);
    const cut = () => {
      mac.destroy();
      api.destroy();
      state.open.delete(pair);
    };
    mac.on("error", cut);
    api.on("error", cut);
    mac.on("close", () => setTimeout(cut, latency));
    api.on("close", () => setTimeout(cut, latency));
    api.on("data", (chunk) => setTimeout(() => mac.destroyed || mac.write(chunk), latency));
    let buffer = "";
    mac.setEncoding("utf8");
    mac.on("data", (chunk) => {
      buffer += chunk;
      for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
        const line = buffer.slice(0, at + 1);
        buffer = buffer.slice(at + 1);
        if (state.cutAtOutcome && JSON.parse(line).type === "outcome") {
          state.cutAtOutcome = false;
          state.cuts++;
          cut();
          return;
        }
        setTimeout(() => api.destroyed || api.write(line), latency);
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(macSocket, resolve);
  });
  return {
    state,
    idle: () => until(() => state.open.size === 0, `${control} the tunnel kept a connection`),
    close() {
      for (const { mac, api } of state.open) {
        mac.destroy();
        api.destroy();
      }
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

async function exercise(config, pool, clean) {
  const results = {};
  const t = { after: (step) => clean.defer(step) };
  // Unix socket paths stay short (104 bytes on macOS): their own root under the temp directory.
  const root = await realpath(await mkdtemp(join(tmpdir(), "cm-br-")));
  clean.defer(() => rm(root, { recursive: true, force: true }));
  const dirs = Object.fromEntries(
    ["api", "mac", "go-pilot", "workflow", "logs"].map((name) => [name, join(root, name)]),
  );
  for (const dir of Object.values(dirs)) await mkdir(dir, { mode: 0o700 });
  const apiSocket = join(dirs.api, "worker.sock");
  const macSocket = join(dirs.mac, "worker.sock");
  const configFile = join(dirs["go-pilot"], "config.json");
  const inputFile = join(dirs["go-pilot"], "provision.json");

  // The staged instance's accounts: the E1 fixture (a, b) and a third member c, as the HTTPS lab.
  const apiPort = await availablePort();
  const apiOrigin = `http://127.0.0.1:${apiPort}`;
  const fixtureConfig = {
    databaseUrl: config.databaseUrl,
    authSecret: config.authSecret,
    apiOrigin,
    webOrigin,
    webTransport: "tls-proxy",
  };
  const fixture = await createFixture(fixtureConfig, join(root, "fixture.json"));
  const { identities, projects, organizationId } = fixture;
  const database = createDatabase(config.databaseUrl);
  clean.defer(() => database.pool.end());
  {
    const email = `c-${randomUUID()}@example.invalid`;
    const password = randomBytes(32).toString("base64url");
    const { user } = await createFixtureBootstrap(database.db, fixtureConfig).api.signUpEmail({
      body: { name: "Identité C", email, password },
    });
    identities.c = { id: user.id, email: user.email, password };
  }
  for (const key of ["b", "c"])
    await pool.query(
      "INSERT INTO organization_memberships(organization_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING",
      [organizationId, identities[key].id],
    );
  for (const key of ["b", "c"])
    await pool.query("INSERT INTO project_memberships(project_id,user_id) VALUES($1,$2)", [
      projects.a,
      identities[key].id,
    ]);
  // E9's Pi project: the same members and rights as project a.
  const piProject = randomUUID();
  await pool.query("INSERT INTO projects(id,organization_id,name) VALUES($1,$2,'E9 Pi')", [
    piProject,
    organizationId,
  ]);
  for (const key of ["a", "b", "c"])
    await pool.query("INSERT INTO project_memberships(project_id,user_id) VALUES($1,$2)", [
      piProject,
      identities[key].id,
    ]);
  for (const [project, key, capability] of [
    ...[projects.a, piProject].flatMap((project) => [
      [project, "a", "project.submit_requests"],
      [project, "a", "project.manage_workflow"],
      [project, "a", "project.admit_recipe"],
      [project, "b", "project.read"],
      [project, "b", "project.review_plans"],
      [project, "c", "project.read"],
    ]),
    [piProject, "a", "project.read"],
  ])
    await pool.query("INSERT INTO project_capabilities VALUES($1,$2,$3)", [
      project,
      identities[key].id,
      capability,
    ]);

  // The operator's steps, as on the VPS: the staged state root, then go-provision (§21).
  const init = spawnSync(process.execPath, [join(ROOT, "apps/api/dist/init-workflow-staging.js")], {
    cwd: ROOT,
    timeout: 30_000,
    stdio: "ignore",
    env: {
      ...environmentFor("base", {}),
      CREWMUNK_DATABASE_URL: config.databaseUrl,
      CREWMUNK_WORKFLOW_STATE_ROOT: dirs.workflow,
    },
  });
  assert.equal(init.status, 0, `${control} init-workflow-staging`);
  const vps = (args, input) => {
    const run = spawnSync(process.execPath, [join(ROOT, "infra/vps/vps.mjs"), ...args], {
      cwd: ROOT,
      input,
      encoding: "utf8",
      timeout: 60_000,
      env: {
        ...environmentFor("base", {}),
        CREWMUNK_DATABASE_URL: config.databaseUrl,
        CREWMUNK_GO_PILOT_CONFIG: configFile,
      },
    });
    return { status: run.status, out: run.stdout, err: run.stderr };
  };
  async function provision(envelopeCalls, piProjectIds = [piProject]) {
    await writeFile(
      inputFile,
      JSON.stringify({
        ownerEmail: identities.a.email,
        projectIds: [projects.a, piProject],
        piProjectIds,
        gitBaseSha: BASE,
        envelopeCalls,
        profiles: [
          {
            mode: "e4-go-pilot",
            profileSha256: PROFILE,
            model: GO_MODEL,
            receiptRef: "evidence/d65-lab/OPENCODE_RESULT.json",
          },
          {
            mode: "pi-go-qualification",
            profileSha256: PI_PROFILE,
            model: GO_MODEL,
            receiptRef: "evidence/d65-lab/PI_RESULT.json",
          },
        ],
      }),
      { mode: 0o600 },
    );
    return vps(["go-provision", inputFile, configFile]);
  }
  const first = await provision(72);
  assert.equal(first.status, 0, `${control} go-provision: ${first.err}`);
  const provisioned = JSON.parse(first.out);
  assert.equal(provisioned.status, "provisioned");
  assert.deepEqual(
    JSON.parse(await readFile(configFile, "utf8")).secondProfile,
    { mode: "pi-go-qualification", profileSha256: PI_PROFILE, maxRunCents: 250 },
    `${control} the config serves no Pi profile`,
  );
  results.provision = provisioned.status;

  // The API in the staging-go-pilot profile: api.env's three opt-in lines.
  const logs = [];
  let api;
  async function startApi() {
    api = spawn(process.execPath, [join(ROOT, "apps/api/dist/main.js")], {
      cwd: ROOT,
      detached: true,
      stdio: ["ignore", "ignore", "pipe"],
      env: {
        ...environmentFor("base", {}),
        NODE_ENV: "production",
        PORT: String(apiPort),
        CREWMUNK_DATABASE_URL: config.databaseUrl,
        CREWMUNK_AUTH_SECRET: config.authSecret,
        CREWMUNK_API_ORIGIN: apiOrigin,
        CREWMUNK_WEB_ORIGIN: webOrigin,
        CREWMUNK_WEB_TRANSPORT: "tls-proxy",
        CREWMUNK_WORKFLOW_MODE: "staging-go-pilot",
        CREWMUNK_WORKFLOW_STATE_ROOT: dirs.workflow,
        CREWMUNK_GO_PILOT_CONFIG: configFile,
        CREWMUNK_GO_PILOT_SOCKET: apiSocket,
      },
    });
    api.stderr.setEncoding("utf8");
    api.stderr.on("data", (chunk) => logs.push(chunk));
    const started = api;
    clean.defer(() => terminateChild(started));
    await until(async () => {
      assert.equal(started.exitCode, null, `${control} the API exited: ${logs.join("")}`);
      return (await fetch(`${apiOrigin}/readyz`).catch(() => undefined))?.status === 200;
    }, `${control} the API is not ready`);
  }
  async function stopApi() {
    await terminateChild(api);
    assert.equal(api.exitCode, 0, `${control} the API stopped badly: ${logs.join("")}`);
  }
  await startApi();
  const bridge = await tunnel(macSocket, apiSocket);
  clean.defer(() => bridge.close());

  // Requests as the HTTPS facade relays them (H1: one Cf-Connecting-Ip per member).
  const call = (cookie, method, path, body, ip = "203.0.113.50") =>
    fetch(apiOrigin + path, {
      method,
      headers: {
        origin: webOrigin,
        "x-crewmunk-csrf": "1",
        "x-crewmunk-project-representation": "3",
        "cf-connecting-ip": ip,
        ...(cookie ? { cookie } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
  async function json(cookie, method, path, status, body) {
    const response = await call(cookie, method, path, body);
    const value = await response.json();
    assert.equal(response.status, status, `${method} ${path}: ${value.error?.code}`);
    return value;
  }
  const cookies = (response) =>
    response.headers
      .getSetCookie()
      .map((line) => line.split(";", 1)[0])
      .join("; ");
  // D10: the facade requires TOTP; each member's first sign-in enrols with the operator's code.
  async function signIn(person, ip) {
    const { email, password } = person;
    const login = await call(undefined, "POST", "/api/e1/login", { email, password }, ip);
    assert.equal(login.status, 200, `${control} sign-in`);
    assert.equal((await login.json()).secondFactor, "enrolment_required");
    const pending = cookies(login);
    const { code: token } = await issueEnrolmentCode(pool, person.id);
    const enrolment = await call(
      pending,
      "POST",
      "/api/e1/second-factor/enrol",
      { password: person.password, token },
      ip,
    );
    assert.equal(enrolment.status, 200, `${control} enrolment`);
    const { totpUri } = await enrolment.json();
    const done = await call(
      pending,
      "POST",
      "/api/e1/second-factor/confirm",
      { code: totp(totpUri) },
      ip,
    );
    assert.equal(done.status, 200, `${control} second factor`);
    const session = done.headers
      .getSetCookie()
      .find((line) => line.startsWith("__Secure-crewmunk-e1.session_token="));
    assert.ok(session, `${control} no session cookie`);
    return session.split(";", 1)[0];
  }
  const a = await signIn(identities.a, "203.0.113.61");
  const b = await signIn(identities.b, "203.0.113.62");
  const c = await signIn(identities.c, "203.0.113.63");

  // An approved request whose only task is a metered pilot task (go-pilot-authority-local.mjs).
  async function approvedRequest(maxCostEur = 1, { project = projects.a, harness } = {}) {
    const projectPath = `/api/e3/projects/${project}`;
    const { preview } = await json(a, "POST", `${projectPath}/submission-previews`, 201, {
      requestKey: randomUUID(),
      source: {
        kind: "direct",
        target: { kind: "unqualified" },
        title: "Pilot a metered edit over the bridge",
        objective: "One admitted pilot run driven from the Mac through the tunnel",
        result: "A reconciled pilot receipt",
        criteria: ["Every Go call is authorized by the server"],
        impacts: "",
      },
    });
    await json(a, "POST", `${projectPath}/submission-previews/${preview.id}/confirm`, 200, {
      sha256: preview.sha256,
    });
    let { request } = await json(a, "POST", `${projectPath}/requests`, 201, {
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
    await change(a, "PUT", "triage", 200, { channel: "application", risk: "low", priority: 4 });
    await change(a, "PUT", "plan", 200, {
      plan: {
        format: "e3-plan-v1",
        budgetEur: maxCostEur,
        tasks: [
          {
            key: "pilot",
            title: "pilot",
            deliverable: "A witness edit",
            criteria: ["Stay inside the pinned profile"],
            dependencies: [],
            maxCostEur,
            ...(harness && { harness }),
          },
        ],
      },
    });
    await asRuleManager(pool, project, identities.c.id, () =>
      change(c, "PUT", "decision-rule", 200, {
        rule: {
          mode: "named",
          reviewerIds: [identities.b.id],
          businessReviewerIds: [],
          technicalReviewerIds: [],
          independent: true,
        },
      }),
    );
    await change(b, "POST", "decisions", 201, {
      choice: "approve",
      basisHash: request.approvalBasisHash,
      comment: "Approve the bounded pilot task",
    });
    const admit = async () => {
      const { request: view } = await json(a, "GET", path, 200);
      return call(a, "POST", `${path}/tasks/pilot/runs`, {
        requestKey: randomUUID(),
        expectedVersion: view.version,
        planRevision: view.plan.revision,
        basisHash: view.approvalBasisHash,
      });
    };
    return { path, requestId: request.id, admit };
  }
  async function admitted(request) {
    const response = await request.admit();
    const body = await response.json();
    assert.equal(response.status, 202, `${control} admission ${body.error?.code}`);
    return body.run.id;
  }
  const run = async (id) =>
    (
      await pool.query(
        `SELECT state, reason, receipt, budget_review_required AS review,
           budget_reserved_cents AS reserved, budget_spent_cents AS spent
         FROM workflow_runs WHERE id=$1`,
        [id],
      )
    ).rows[0];
  const terminal = (id, label) =>
    until(async () => {
      const row = await run(id);
      return !["queued", "running"].includes(row.state) && row;
    }, label);
  const intents = async (id) =>
    (
      await pool.query(
        `SELECT effect_key, state, observed_cost_cents AS cost FROM workflow_effect_intents
         WHERE run_id=$1 ORDER BY effect_key`,
        [id],
      )
    ).rows;
  const counted = async () => (await pool.query(COUNTED)).rows[0].n;
  const ledger = async (root) => JSON.parse(await readFile(join(root, "budget.json"), "utf8"));

  // The Mac's driver, on the tunnel's local socket; the drive sends one call per ID, in order.
  // The Pi lot ("pi-go") keeps its own root beside the E4 one, its profile root.
  async function driver({ profileSha256 = PROFILE, callIds = [], drive, lot = "e4" } = {}) {
    await bridge.idle();
    const e4Root = await privateRoot(t);
    const stateRoot = lot === "e4" ? e4Root : join(dirname(e4Root), lot);
    if (lot !== "e4") await mkdir(stateRoot, { mode: 0o700 });
    const go = await fakeGo(t, stateRoot);
    const statuses = [];
    const driving = runGoPilotDriver(
      {
        socketPath: macSocket,
        profileSha256,
        lot,
        stateRoot,
        ...(lot === "e4" ? {} : { profileRoot: e4Root }),
        admission: admission(),
        getKey: () => KEY,
        getCostAssurance: () => assurance(),
        // Inside the server's 600 s attempt deadline, which starts at the claim.
        attemptTimeoutMs: 590_000,
        drive:
          drive ??
          (async (sandbox) => {
            const send = client(sandbox.baseUrl.replace(/\/v1$/, ""), sandbox.capability);
            for (const callId of callIds)
              statuses.push((await send(metered, { callId }).catch(() => ({ status: 0 }))).status);
            return { guestBridgeRequests: callIds.length, hostBridgeReceipts: callIds.length };
          }),
      },
      go.fixture,
    );
    await until(() => bridge.state.open.size === 1, `${control} the driver did not connect`);
    // The forwarded connection reaches the executor before any admission.
    await wait(500);
    return { driving, go, stateRoot, statuses };
  }

  // Cases 1 and 5: a second connection is refused while the holder's driver waits; the holder
  // admits; the run completes and every count agrees.
  {
    const callIds = [randomUUID(), randomUUID()];
    const holder = await driver({ callIds });
    const second = createConnection(macSocket);
    second.on("error", () => {});
    await Promise.race([
      once(second, "close"),
      wait(10_000).then(() => assert.fail(`${control} CASE-5 a second driver was kept`)),
    ]);
    assert.equal(bridge.state.open.size, 1, `${control} CASE-5 the holder's driver was dropped`);
    const id = await admitted(await approvedRequest());
    const receipt = await holder.driving;
    const done = await terminal(id, `${control} CASE-1 the run did not end`);
    assert.equal(done.state, "completed", `${control} CASE-1 ${done.state} ${done.reason}`);
    assert.deepEqual(holder.statuses, [200, 200], `${control} CASE-1 a call failed`);
    assert.deepEqual(
      (await intents(id)).map(({ state, cost }) => [state, cost]),
      [
        ["observed", 0],
        ["observed", 0],
      ],
      `${control} CASE-1 server intents`,
    );
    const mac = (await ledger(holder.stateRoot)).calls.filter((entry) => entry.attemptId === id);
    assert.deepEqual(
      mac.map(({ status, goUsage }) => [status, goUsage?.billingSource]),
      [
        ["completed", "go"],
        ["completed", "go"],
      ],
      `${control} CASE-1 Mac ledger`,
    );
    assert.equal(holder.go.seen.requests.length, 2, `${control} CASE-1 Go requests`);
    assert.deepEqual(
      receipt.calls.map(({ outcome }) => outcome),
      ["settled", "settled"],
      `${control} CASE-1 driver receipt`,
    );
    assert.equal(await counted(), 2, `${control} CASE-1 the envelope count`);
    results.holder = { run: done.state, calls: 2, secondConnection: "refused" };
  }

  // Case 2, right after case 1: the tunnel is cut after a grant, in a run that reserves the
  // whole EUR 4.50 account cap, so nothing a failed run of cases 3 or 6 still holds can stand in
  // its way. The run is uncertain and the shared caps freeze; go-reconcile settles the call from the
  // Mac ledger's line, the budget owner records the settled cost, and the next EUR 4.50 run
  // completes: the cap never moves for E9 (plan §1.4).
  {
    const callId = randomUUID();
    bridge.state.cutAtOutcome = true;
    const cutDriver = await driver({ callIds: [callId] });
    const cutRequest = await approvedRequest(4.5);
    const id = await admitted(cutRequest);
    await cutDriver.driving.catch(() => undefined);
    const done = await terminal(id, `${control} CASE-2 the run did not end`);
    assert.equal(bridge.state.cuts, 1, `${control} CASE-2 the tunnel was not cut`);
    assert.deepEqual(
      {
        state: done.state,
        reason: done.reason,
        review: done.review,
        reserved: done.reserved,
        spent: done.spent,
      },
      { state: "uncertain", reason: "RECOVERY_REQUIRED", review: true, reserved: 450, spent: null },
      `${control} CASE-2 run outcome`,
    );
    assert.deepEqual(
      (await intents(id)).map(({ state }) => state),
      ["unknown"],
      `${control} CASE-2 the call is not unknown`,
    );
    const entry = (await ledger(cutDriver.stateRoot)).calls.find(
      (saved) => saved.attemptId === id && saved.requestKey === callId,
    );
    assert.equal(entry?.status, "completed", `${control} CASE-2 the Mac ledger lost the call`);
    const line = JSON.stringify(entry);

    // The next run: the unknown call's review freezes the shared account cap at admission.
    const next = await approvedRequest(4.5);
    const frozen = async (label) => {
      const refused = await next.admit();
      assert.equal(
        (await refused.json()).error?.code,
        "BUDGET_EXHAUSTED",
        `${control} CASE-2 ${label}`,
      );
    };
    await frozen("a run was admitted after the unknown call");

    // go-reconcile, the operator's command; a replay changes nothing.
    const reconciled = vps(["go-reconcile", id, callId, "-", identities.a.email], line);
    assert.equal(reconciled.status, 0, `${control} CASE-2 go-reconcile: ${reconciled.err}`);
    const evidence = JSON.parse(reconciled.out);
    assert.equal(evidence.status, "observed");
    assert.equal(evidence.costCents, 0);
    const replay = vps(["go-reconcile", id, callId, "-", identities.a.email], line);
    assert.equal(replay.status, 1, `${control} CASE-2 a replay was accepted`);
    assert.match(replay.err, /NOT_UNKNOWN/);
    assert.deepEqual(
      (await intents(id)).map(({ state, cost }) => [state, cost]),
      [["observed", 0]],
      `${control} CASE-2 go-reconcile left the call unknown`,
    );
    // The run's review still freezes admission until a budget owner other than its admitter
    // records its settled cost (0070): observed at 0, the evidence go-reconcile's event and digest.
    await frozen("go-reconcile alone reopened admission");
    await pool.query("INSERT INTO project_capabilities VALUES($1,$2,'project.manage_workflow')", [
      projects.a,
      identities.c.id,
    ]);
    await pool.query(
      "UPDATE organization_memberships SET can_reconcile_budget=true WHERE organization_id=$1 AND user_id=$2",
      [organizationId, identities.c.id],
    );
    const reconciliationPath = `${cutRequest.path}/runs/${id}/budget-reconciliations`;
    const view = await json(c, "GET", reconciliationPath, 200);
    assert.equal(view.canReconcile, true, `${control} CASE-2 the budget owner cannot reconcile`);
    const recorded = await json(c, "POST", reconciliationPath, 201, {
      kind: "observed_cost",
      requestKey: randomUUID(),
      expectedPositionHash: view.position.positionHash,
      amountCents: 0,
      evidenceSha256: evidence.evidenceSha256,
      evidenceRef: `go-reconcile:${evidence.intentId}`,
      rationale: "The Mac ledger shows the call completed, billed go at zero cost.",
    });
    assert.deepEqual(
      { committed: recorded.position.committedCents, openBreach: recorded.position.openBreach },
      { committed: 0, openBreach: false },
      `${control} CASE-2 the reservation stays committed on the account cap`,
    );

    const nextCall = randomUUID();
    const resumed = await driver({ callIds: [nextCall] });
    const nextId = await admitted(next);
    await resumed.driving;
    const after = await terminal(nextId, `${control} CASE-2 the next run did not end`);
    assert.equal(after.state, "completed", `${control} CASE-2 next run ${after.state}`);
    assert.equal(after.reserved, 450, `${control} CASE-2 the next run reserved less than EUR 4.50`);
    assert.deepEqual(resumed.statuses, [200], `${control} CASE-2 the next call failed`);
    results.cut = {
      run: done.state,
      nextAdmission: "BUDGET_EXHAUSTED",
      goReconcile: evidence.status,
      replay: "NOT_UNKNOWN",
      reserved: done.reserved,
      budgetOwner: "observed_cost",
      committedAfter: recorded.position.committedCents,
      nextRun: after.state,
      nextReserved: after.reserved,
    };
  }

  // Case 3: no driver on the tunnel: the run fails before any intent.
  {
    await bridge.idle();
    await wait(500);
    const id = await admitted(await approvedRequest());
    const done = await terminal(id, `${control} CASE-3 the run did not end`);
    assert.equal(done.state, "failed", `${control} CASE-3 ${done.state}`);
    assert.deepEqual(await intents(id), [], `${control} CASE-3 an intent was prepared`);
    results.noDriver = { run: done.state, reason: done.reason, intents: 0 };
  }

  // Case 6: the Mac runs another harness's profile: PROFILE_MISMATCH, nothing sent.
  {
    const mismatch = await driver({
      profileSha256: PI_PROFILE,
      drive: () => assert.fail(`${control} CASE-6 drive started under another profile`),
    });
    const id = await admitted(await approvedRequest());
    assert.deepEqual(await mismatch.driving, { status: "STOP", reason: "PROFILE_MISMATCH" });
    const done = await terminal(id, `${control} CASE-6 the run did not end`);
    assert.equal(done.state, "failed", `${control} CASE-6 ${done.state}`);
    assert.deepEqual(await intents(id), [], `${control} CASE-6 an intent was prepared`);
    assert.equal(mismatch.go.seen.connections, 0, `${control} CASE-6 Go was contacted`);
    results.wrongHarness = { driver: "PROFILE_MISMATCH", run: done.state };
  }

  // Case 7 (B2): on the Pi project (EUR 2.50 cap), a Pi task over the whole cap is admitted on
  // the Pi profile and completes through the Pi lot. On project a (EUR 4.50), where the owner
  // also allows Pi in Settings, the same Pi task is refused at admission (go-pilot.ts
  // assertGoPilotBinding): no run, no intent, no Go request.
  {
    const callId = randomUUID();
    const piDriver = await driver({ profileSha256: PI_PROFILE, callIds: [callId], lot: "pi-go" });
    const id = await admitted(await approvedRequest(2.5, { project: piProject, harness: "pi" }));
    const receipt = await piDriver.driving;
    const done = await terminal(id, `${control} CASE-7 the Pi run did not end`);
    assert.equal(done.state, "completed", `${control} CASE-7 ${done.state} ${done.reason}`);
    assert.equal(done.reserved, 250, `${control} CASE-7 the Pi run's reservation`);
    assert.equal(receipt.format, "crewmunk-pi-go-receipt-v1", `${control} CASE-7 the Pi lot`);
    const {
      rows: [pinned],
    } = await pool.query(
      "SELECT execution_mode AS mode, execution_profile_sha256 AS profile FROM workflow_runs WHERE id=$1",
      [id],
    );
    assert.deepEqual(
      pinned,
      { mode: "pi-go-qualification", profile: PI_PROFILE },
      `${control} CASE-7 the Pi run's pins`,
    );
    assert.deepEqual(
      (await intents(id)).map(({ state, cost }) => [state, cost]),
      [["observed", 0]],
      `${control} CASE-7 server intents`,
    );

    await json(a, "PUT", `/api/e1/projects/${projects.a}/harness`, 200, {
      defaultHarness: "opencode",
      allowed: ["opencode", "pi"],
    });
    const runs = async () =>
      (await pool.query("SELECT count(*)::int AS n FROM workflow_runs")).rows[0].n;
    const [runsBefore, countedBefore] = [await runs(), await counted()];
    const refused = await (await approvedRequest(2.5, { harness: "pi" })).admit();
    const code = (await refused.json()).error?.code;
    assert.equal(code, "COST_UNKNOWN", `${control} CASE-7 a Pi run on the EUR 4.50 project`);
    assert.equal(await runs(), runsBefore, `${control} CASE-7 a run was created`);
    assert.equal(await counted(), countedBefore, `${control} CASE-7 the count moved`);
    results.pi = { run: done.state, reserved: done.reserved, overCapProject: code };
  }

  // Case 4: the envelope pinned at the calls already counted: the next admission is refused,
  // before any run, intent or Go request. The operator reruns go-provision and recreates the
  // API (§21).
  {
    const before = await counted();
    await bridge.idle();
    await stopApi();
    // go-provision never moves a bound cap: project a (EUR 4.50) cannot become a Pi project.
    const raised = await provision(before, [projects.a, piProject]);
    assert.equal(raised.status, 1, `${control} CASE-7 project a became a Pi project`);
    assert.match(raised.err, /ALREADY_BOUND/);
    const again = await provision(before);
    assert.equal(again.status, 0, `${control} CASE-4 go-provision: ${again.err}`);
    const rerun = JSON.parse(again.out);
    assert.equal(rerun.status, "unchanged", `${control} CASE-4 go-provision changed the database`);
    assert.equal(JSON.parse(await readFile(configFile, "utf8")).envelopeCalls, before);
    await startApi();
    const runs = async () =>
      (await pool.query("SELECT count(*)::int AS n FROM workflow_runs")).rows[0].n;
    const runsBefore = await runs();
    const refused = await (await approvedRequest()).admit();
    const code = (await refused.json()).error?.code;
    assert.equal(refused.status, 409, `${control} CASE-4 admitted past the envelope`);
    assert.equal(code, "BUDGET_EXHAUSTED", `${control} CASE-4 ${code}`);
    assert.equal(await runs(), runsBefore, `${control} CASE-4 a run was created`);
    assert.equal(await counted(), before, `${control} CASE-4 the count moved`);
    results.envelope = { envelopeCalls: before, admission: code };
  }

  await stopApi();
  return results;
}

const receipt = { control, scope: "LOCAL/SYNTHETIC", status: "FAIL" };
try {
  Object.assign(receipt, await runForgeLab("vps-bridge", exercise), { status: "PASS" });
} catch (error) {
  receipt.error = String(error?.stack ?? error);
  process.exitCode = 1;
}
console.log(JSON.stringify(receipt, null, 2));
