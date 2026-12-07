// F2(b), code side, end to end: the real pilot stack from this checkout with the Pi opt-in
// (quality/e3/run.mjs e4-pilot, CREWMUNK_E4_PILOT_PI_CAP_CENTS): a disposable PostgreSQL 18, the
// server in its pi-go-qualification mode on the checkout's Pi profile, the "Pi qualification
// project" with its own EUR 2.50 cap bound to the one EUR 4.50 account cap, and its approved
// request. The owner admits it over HTTP; the Pi host's entry runs it on the worker socket against
// the loopback Go fixture (the Pi launcher never takes a fixture: its own tests use a fake stack).
// With --two-harness (T1, LAUNCHER_LOT_PLAN §2), the same stack serves both qualified profiles in
// project a (CREWMUNK_E4_PILOT_TWO_HARNESS): each request runs on the profile its task's harness
// picks, driven by that harness's own lot entry; the other harness's driver stops before any
// attempt (PROFILE_MISMATCH). Until the checkout's Pi profile is in T1's QUALIFIED (R2 moved it;
// GO-RQ's docs-plus-constant commit lists it), --two-harness runs in gate mode instead: the stack
// must refuse before it starts, with nothing admitted, run, reserved or called. The full
// two-harness path is not covered until GO-RQ.
// LOCAL/SYNTHETIC: no key, no VM, no live call. Needs `pnpm build`, Apple Container and ports
// 3203 and 4175; one container suite at a time.
// Usage: node quality/pi-go/pi-go-stack-local.mjs [--two-harness]
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { E3ErrorDetails } from "../../packages/contracts/dist/index.js";
import { createDatabase } from "../../packages/db/dist/index.js";
import { runGoPilotDriver } from "../e4/go-pilot-driver.mjs";
import { QUALIFIED, readPilotStackInputs } from "../e4/go-pilot-stack.mjs";
import {
  KEY,
  admission,
  assurance,
  client,
  fakeGo,
  metered,
  privateRoot,
} from "../e4/pilot-fixtures.mjs";
import { piGoProfile, runPiGoAttempt } from "./pi-go-host.mjs";

const ROOT = fileURLToPath(new URL("../../", import.meta.url)).replace(/\/$/, "");
const TMP = await realpath(tmpdir());
const cleanups = [];
const t = { after: (step) => cleanups.push(step) };
const PI_CAP_CENTS = "250";
// The reviewed E4 profile (go-pilot-stack.mjs QUALIFIED): the stack refuses one it does not list.
const E4_PROFILE = "35379d51d03395ed961d16f560304ee106781bee174df74cd7335d79959fb69e";
const twoHarness = process.argv[2] === "--two-harness";
if (process.argv.length > (twoHarness ? 3 : 2)) {
  console.error("Usage: node quality/pi-go/pi-go-stack-local.mjs [--two-harness]");
  process.exit(1);
}

function startStack(socketPath, extra = {}) {
  const stack = spawn(process.execPath, [path.join(ROOT, "quality/e3/run.mjs"), "e4-pilot"], {
    cwd: ROOT,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...Object.fromEntries(
        ["PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "LC_ALL"]
          .filter((name) => process.env[name] !== undefined)
          .map((name) => [name, process.env[name]]),
      ),
      CREWMUNK_E4_PILOT_GIT_BASE_SHA: execFileSync(
        "/usr/bin/git",
        ["-C", ROOT, "rev-parse", "HEAD"],
        {
          encoding: "utf8",
        },
      ).trim(),
      CREWMUNK_E4_PILOT_SOCKET: socketPath,
      CREWMUNK_E4_PILOT_PI_CAP_CENTS: PI_CAP_CENTS,
      ...extra,
    },
  });
  let stderr = "";
  stack.stderr.on("data", (chunk) => {
    stderr += chunk;
    process.stderr.write(chunk);
  });
  const exited = new Promise((resolve) => stack.once("exit", (code) => resolve(code ?? 1)));
  const ready = new Promise((resolve, reject) => {
    createInterface({ input: stack.stdout }).on("line", (line) => {
      let event;
      try {
        event = JSON.parse(line);
      } catch {}
      if (event?.event === "e4-local-ready") resolve(event);
      else console.log(line);
    });
    void exited.then((code) => reject(new Error(`stack exited ${code} before ready`)));
  });
  const stop = () => {
    if (stack.exitCode === null && stack.signalCode === null) stack.kill("SIGINT");
    return exited;
  };
  return { ready, stop, stderr: () => stderr };
}

// The owner's browser session as one fixture identity.
async function signIn(info, who) {
  const { identities } = JSON.parse(await readFile(info.fixturePath, "utf8"));
  const session = {};
  const api = async (method, route, body) => {
    const response = await fetch(`${info.apiOrigin}${route}`, {
      method,
      headers: {
        origin: info.webOrigin,
        "x-crewmunk-csrf": "1",
        "x-crewmunk-project-representation": "3",
        ...(session.cookie && { cookie: session.cookie }),
        ...(body && { "content-type": "application/json" }),
      },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    return { status: response.status, headers: response.headers, body: await response.json() };
  };
  const login = await api("POST", "/api/e1/login", {
    email: identities[who].email,
    password: identities[who].password,
  });
  assert.equal(login.status, 200, `${who} sign-in`);
  session.cookie = login.headers
    .getSetCookie()
    .map((item) => item.split(";", 1)[0])
    .join("; ");
  return api;
}

// The owner's « Lancer » on a request's one task, at its current version.
async function admit(api, request) {
  const { body: view } = await api("GET", request.path);
  return api("POST", `${request.path}/tasks/pilot/runs`, {
    requestKey: crypto.randomUUID(),
    expectedVersion: view.request.version,
    planRevision: view.request.plan.revision,
    basisHash: view.request.approvalBasisHash,
  });
}

async function ended(api, request, runId, label) {
  for (const end = Date.now() + 15000; ; ) {
    const { body } = await api("GET", `${request.path}/runs/${runId}`);
    if (!["queued", "running"].includes(body.run?.state)) return body.run;
    assert.ok(Date.now() < end, `${label} run did not end`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

// One relayed call through the sandbox capability, as a fake drive.
async function oneCall({ baseUrl, capability }) {
  const response = await client(baseUrl.replace(/\/v1$/, ""), capability)(metered);
  assert.equal(response.status, 200, "the relayed call");
  return { guestBridgeRequests: 1, hostBridgeReceipts: 1 };
}

async function exercise() {
  const sockets = await mkdtemp(path.join(TMP, "crewmunk-pi-host-"));
  t.after(() => rm(sockets, { recursive: true, force: true }));
  const socketPath = path.join(sockets, "worker.sock");
  const stack = startStack(socketPath);
  t.after(stack.stop);
  const info = await stack.ready;
  const profileSha256 = piGoProfile().sha256;
  // PI-GO-STACK-01: the Pi opt-in's server mode, profile, caps and single request.
  assert.deepEqual(
    {
      mode: info.mode,
      profile: info.profileSha256,
      account: info.accountCapMicros,
      pi: info.piProjectCapMicros,
      requests: info.requests.map(({ title }) => title),
    },
    {
      mode: "pi-go-qualification",
      profile: profileSha256,
      account: 4500000,
      pi: 2500000,
      requests: ["Pi qualification run"],
    },
    "PI-GO-STACK-01 ready line",
  );

  // The owner's browser session as identity a, who holds the metered right on the Pi project.
  const api = await signIn(info, "a");

  // PI-GO-STACK-02: the admitted Pi run, on the Pi lot, through the worker's grants.
  const e4Root = await privateRoot(t);
  const root = path.join(path.dirname(e4Root), "pi-go");
  await mkdir(root, { mode: 0o700 });
  const go = await fakeGo(t, root);
  const driving = runPiGoAttempt(
    {
      socketPath,
      profileSha256,
      stateRoot: root,
      profileRoot: e4Root,
      admission: admission(),
      getKey: () => KEY,
      getCostAssurance: () => assurance(),
      attemptTimeoutMs: 570000,
      drive: oneCall,
    },
    go.fixture,
  );
  await new Promise((resolve) => setTimeout(resolve, 200));
  const [request] = info.requests;
  const admitted = await admit(api, request);
  assert.equal(admitted.status, 202, `PI-GO-STACK-02 admission ${admitted.body.error?.code}`);
  const runId = admitted.body.run.id;
  const receipt = await driving;
  assert.deepEqual(
    {
      format: receipt.format,
      attemptId: receipt.attemptId,
      calls: receipt.calls?.map(({ outcome }) => outcome),
      grants: receipt.reconciliation?.serverGrants,
    },
    { format: "crewmunk-pi-go-receipt-v1", attemptId: runId, calls: ["settled"], grants: 1 },
    "PI-GO-STACK-02 Pi lot receipt",
  );
  await ended(api, request, runId, "PI-GO-STACK-02");

  // The server side, read before the stack removes its database.
  const context = JSON.parse(await readFile(info.contextPath, "utf8"));
  const { pool } = createDatabase(context.databaseUrl);
  let server;
  try {
    const { rows: runs } = await pool.query(
      `SELECT run.id, run.execution_mode AS mode, run.state, run.receipt->>'kind' AS kind,
         run.execution_profile_sha256 AS profile, bound.project_id AS project,
         bound.account_cap_id AS account, run.budget_spent_cents AS spent
       FROM workflow_runs run JOIN workflow_budget_bindings bound ON bound.id=run.budget_binding_id`,
    );
    const { rows: caps } = await pool.query(
      `SELECT cap.scope, cap.limit_micros::text AS micros, bound.project_id AS project,
         bound.account_cap_id AS account
       FROM workflow_budget_caps cap
       LEFT JOIN workflow_budget_bindings bound ON bound.project_cap_id=cap.id
       WHERE cap.scope IN ('account','project') ORDER BY cap.scope, cap.limit_micros`,
    );
    const { rows: projects } = await pool.query("SELECT name FROM projects WHERE id=$1", [
      info.piProjectId,
    ]);
    server = { runs, caps, projects };
  } finally {
    await pool.end();
  }
  // PI-GO-STACK-03: its own identity, and its own project cap under the one account cap.
  assert.deepEqual(
    server.runs,
    [
      {
        id: runId,
        mode: "pi-go-qualification",
        state: "completed",
        kind: "pi-go-qualification",
        profile: profileSha256,
        project: info.piProjectId,
        account: info.accountCapId,
        spent: 0,
      },
    ],
    "PI-GO-STACK-03 Pi run",
  );
  assert.deepEqual(server.projects, [{ name: "Pi qualification project" }]);
  assert.deepEqual(
    server.caps,
    [
      { scope: "account", micros: "4500000", project: null, account: null },
      {
        scope: "project",
        micros: "2500000",
        project: info.piProjectId,
        account: info.accountCapId,
      },
      { scope: "project", micros: "4500000", project: info.projectId, account: info.accountCapId },
    ],
    "PI-GO-STACK-03 one account cap; the Pi project's own EUR 2.50 cap bound to it",
  );

  assert.equal(await stack.stop(), 0, "the stack stopped cleanly");
  const snapshot = JSON.parse(
    await readFile(path.join(info.evidenceDir, "PILOT_RUNS.json"), "utf8"),
  );
  assert.deepEqual(
    snapshot.runs.map(({ id, mode, state }) => ({ id, mode, state })),
    [{ id: runId, mode: "pi-go-qualification", state: "completed" }],
    "PI-GO-STACK-03 the Pi run is kept after the database is gone",
  );
  return {
    mode: info.mode,
    piProjectCapMicros: info.piProjectCapMicros,
    accountCapMicros: info.accountCapMicros,
    run: { state: "completed", kind: "pi-go-qualification", goCalls: 1 },
  };
}

// R2: while the checkout's Pi profile is not in T1's QUALIFIED, the two-harness stack refuses it
// before it starts, for that reason alone, and nothing is admitted, run, reserved or called.
async function exerciseTwoHarnessGate(piProfile) {
  const sockets = await mkdtemp(path.join(TMP, "crewmunk-two-harness-"));
  t.after(() => rm(sockets, { recursive: true, force: true }));
  const socketPath = path.join(sockets, "worker.sock");
  const optIn = {
    CREWMUNK_E4_PILOT_TWO_HARNESS: "1",
    CREWMUNK_E4_PILOT_PROFILE_SHA256: E4_PROFILE,
  };
  // TWO-GATE-01: the stack's own inputs refuse this Pi profile, and pass once it is listed.
  const inputs = {
    ...optIn,
    CREWMUNK_E4_PILOT_PI_CAP_CENTS: PI_CAP_CENTS,
    CREWMUNK_E4_PILOT_GIT_BASE_SHA: execFileSync(
      "/usr/bin/git",
      ["-C", ROOT, "rev-parse", "HEAD"],
      {
        encoding: "utf8",
      },
    ).trim(),
    CREWMUNK_E4_PILOT_SOCKET: socketPath,
  };
  assert.throws(
    () => readPilotStackInputs(inputs),
    { message: "E4 pilot stack inputs invalid." },
    "TWO-GATE-01 the unqualified Pi profile was served",
  );
  const piEntry = Object.values(QUALIFIED).find(({ mode }) => mode === "pi-go-qualification");
  assert.equal(
    readPilotStackInputs(inputs, { ...QUALIFIED, [piProfile]: piEntry }).secondProfile
      ?.profileSha256,
    piProfile,
    "TWO-GATE-01 the refusal has another cause than QUALIFIED",
  );
  // Both lots and Go fixtures as the full path has them.
  const e4Root = await privateRoot(t);
  const piRoot = path.join(path.dirname(e4Root), "pi-go");
  await mkdir(piRoot, { mode: 0o700 });
  const [e4Go, piGo] = [await fakeGo(t, e4Root), await fakeGo(t, piRoot)];
  const lots = () =>
    Promise.all(
      [e4Root, piRoot].map((root) =>
        readFile(path.join(root, "budget.json"), "utf8").catch(() => null),
      ),
    );
  const before = await lots();
  // TWO-GATE-02: the stack exits before its ready line, with the documented refusal.
  const stack = startStack(socketPath, optIn);
  t.after(stack.stop);
  const started = await stack.ready.then(
    () => "ready",
    (error) => error.message,
  );
  assert.equal(started, "stack exited 1 before ready", "TWO-GATE-02 the stack started");
  assert.match(
    stack.stderr(),
    /^Recette E3 refusée avant démarrage ; aucune action globale\.$/m,
    "TWO-GATE-02 the documented refusal",
  );
  // TWO-GATE-03: no worker socket, so neither harness's driver gets a run; no lot reservation,
  // no Go call.
  const host = (stateRoot) => ({
    socketPath,
    stateRoot,
    admission: admission(),
    getKey: () => KEY,
    getCostAssurance: () => assurance(),
    attemptTimeoutMs: 570000,
    drive: () => assert.fail("TWO-GATE-03 a drive began"),
  });
  const unavailable = { status: "STOP", reason: "WORKER_UNAVAILABLE" };
  assert.deepEqual(
    await Promise.all([
      runGoPilotDriver({ ...host(e4Root), profileSha256: E4_PROFILE }, e4Go.fixture),
      runPiGoAttempt(
        { ...host(piRoot), profileSha256: piProfile, profileRoot: e4Root },
        piGo.fixture,
      ),
    ]),
    [unavailable, unavailable],
    "TWO-GATE-03 a driver got a run",
  );
  assert.deepEqual(await lots(), before, "TWO-GATE-03 a lot was reserved");
  assert.deepEqual(
    [e4Go.seen.connections, piGo.seen.connections],
    [0, 0],
    "TWO-GATE-03 a Go call was made",
  );
  return {
    twoHarness: "gate",
    piProfile,
    qualified: Object.keys(QUALIFIED),
    refusal: "Recette E3 refusée avant démarrage ; aucune action globale.",
    drivers: unavailable.reason,
    coverage:
      "gate only: the full two-harness path is not covered until GO-RQ lists the Pi profile in QUALIFIED",
  };
}

// T1: one server, both qualified profiles, one worker socket; the owner names the next run's
// harness by connecting its driver (the launcher's job in lot T2), and a run admitted for the
// other harness fails before any attempt.
async function exerciseTwoHarness() {
  const sockets = await mkdtemp(path.join(TMP, "crewmunk-two-harness-"));
  t.after(() => rm(sockets, { recursive: true, force: true }));
  const socketPath = path.join(sockets, "worker.sock");
  const stack = startStack(socketPath, {
    CREWMUNK_E4_PILOT_TWO_HARNESS: "1",
    CREWMUNK_E4_PILOT_PROFILE_SHA256: E4_PROFILE,
  });
  t.after(stack.stop);
  const info = await stack.ready;
  const piProfile = piGoProfile().sha256;
  // TWO-STACK-00: E4 first, the checkout's Pi profile second, one request per harness in
  // project a, under one EUR 2.50 project cap and the one EUR 4.50 account cap.
  assert.deepEqual(
    {
      mode: info.mode,
      profile: info.profileSha256,
      second: info.secondProfile,
      account: info.accountCapMicros,
      cap: info.piProjectCapMicros,
      piProject: info.piProjectId,
      requests: info.requests.map(({ harness }) => harness),
    },
    {
      mode: "e4-go-pilot",
      profile: E4_PROFILE,
      second: { mode: "pi-go-qualification", profileSha256: piProfile },
      account: 4500000,
      cap: 2500000,
      piProject: undefined,
      requests: ["opencode", "pi"],
    },
    "TWO-STACK-00 ready line",
  );
  const api = await signIn(info, "a");
  const request = Object.fromEntries(info.requests.map((item) => [item.harness, item]));
  // The E4 lot root (probed, carried) is also the Pi run's profile root; the Pi lot its own.
  const e4Root = await privateRoot(t);
  const piRoot = path.join(path.dirname(e4Root), "pi-go");
  await mkdir(piRoot, { mode: 0o700 });
  const e4Go = await fakeGo(t, e4Root);
  const piGo = await fakeGo(t, piRoot);
  // Each run's host: a fresh owner review, as the launcher asks before each run.
  const host = (stateRoot) => ({
    socketPath,
    stateRoot,
    admission: admission(),
    getKey: () => KEY,
    getCostAssurance: () => assurance(),
    attemptTimeoutMs: 570000,
  });
  const e4Driver = () =>
    runGoPilotDriver({ ...host(e4Root), profileSha256: E4_PROFILE, drive: oneCall }, e4Go.fixture);
  const piDriver = (drive = oneCall) =>
    runPiGoAttempt(
      { ...host(piRoot), profileSha256: piProfile, profileRoot: e4Root, drive },
      piGo.fixture,
    );
  // The driver holds the socket before the owner admits.
  const launch = async (driving, harness, label) => {
    await new Promise((resolve) => setTimeout(resolve, 200));
    const admitted = await admit(api, request[harness]);
    assert.equal(admitted.status, 202, `${label} admission ${admitted.body.error?.code}`);
    const runId = admitted.body.run.id;
    const receipt = await driving;
    const run = await ended(api, request[harness], runId, label);
    return { runId, receipt, run };
  };
  const attempts = async (root) =>
    JSON.parse(await readFile(path.join(root, "budget.json"), "utf8")).attempts.map(({ id }) => id);

  // TWO-HARNESS-01: the OpenCode request runs on the E4 profile, through the E4 lot.
  const e4First = await launch(e4Driver(), "opencode", "TWO-HARNESS-01");
  assert.deepEqual(
    [e4First.receipt.format, e4First.receipt.attemptId, e4First.run.state],
    ["crewmunk-go-pilot-receipt-v1", e4First.runId, "completed"],
    "TWO-HARNESS-01 the OpenCode run",
  );
  // TWO-HARNESS-02: the Pi request runs on the Pi profile, through the Pi lot.
  const pi = await launch(piDriver(), "pi", "TWO-HARNESS-02");
  assert.deepEqual(
    [pi.receipt.format, pi.receipt.attemptId, pi.run.state],
    ["crewmunk-pi-go-receipt-v1", pi.runId, "completed"],
    "TWO-HARNESS-02 the Pi run",
  );
  // TWO-HARNESS-03: the Pi driver gets an OpenCode run: it stops before any attempt and the run
  // fails; with the E4 driver, the same request is admitted again and completes.
  const [e4Before, piBefore] = [await attempts(e4Root), await attempts(piRoot)];
  const mismatch = await launch(
    piDriver(() => assert.fail("TWO-HARNESS-03 a drive began under the other profile")),
    "opencode",
    "TWO-HARNESS-03",
  );
  assert.deepEqual(
    [mismatch.receipt, mismatch.run.state, mismatch.run.receipt],
    [{ status: "STOP", reason: "PROFILE_MISMATCH" }, "failed", null],
    "TWO-HARNESS-03 the mismatched run",
  );
  assert.deepEqual(
    [await attempts(e4Root), await attempts(piRoot)],
    [e4Before, piBefore],
    "TWO-HARNESS-03 a lot attempt was used",
  );
  const e4Again = await launch(e4Driver(), "opencode", "TWO-HARNESS-03");
  assert.equal(e4Again.run.state, "completed", "TWO-HARNESS-03 the right driver's run");
  assert.deepEqual(
    [await attempts(e4Root), await attempts(piRoot)],
    [[e4First.runId, e4Again.runId], [pi.runId]],
    "TWO-HARNESS-03 each lot holds only its own harness's attempts",
  );
  // TWO-HARNESS-04: an access manager allows only OpenCode; a plan naming Pi is refused.
  const manager = await signIn(info, "accessOnly");
  const narrowed = await manager("PUT", `/api/e1/projects/${info.projectId}/harness`, {
    defaultHarness: "opencode",
    allowed: ["opencode"],
  });
  assert.equal(narrowed.status, 200, `TWO-HARNESS-04 narrowing ${narrowed.body.error?.code}`);
  const { body: view } = await api("GET", request.pi.path);
  const replanned = await api("PUT", `${request.pi.path}/plan`, {
    requestKey: crypto.randomUUID(),
    expectedVersion: view.request.version,
    plan: view.request.plan.payload,
  });
  assert.deepEqual(
    [replanned.status, replanned.body.error],
    [422, { code: "PROFILE_UNAVAILABLE", message: E3ErrorDetails.HARNESS_NOT_ALLOWED.message }],
    "TWO-HARNESS-04 a harness outside the allowed list was saved",
  );

  // The server side, read before the stack removes its database.
  const context = JSON.parse(await readFile(info.contextPath, "utf8"));
  const { pool } = createDatabase(context.databaseUrl);
  let runs;
  try {
    ({ rows: runs } = await pool.query(
      `SELECT id, execution_mode AS mode, execution_profile_sha256 AS profile, state,
         receipt->>'kind' AS kind, budget_spent_cents AS spent
       FROM workflow_runs ORDER BY queued_at, id`,
    ));
  } finally {
    await pool.end();
  }
  const e4Run = (id, state) => ({ id, mode: "e4-go-pilot", profile: E4_PROFILE, state });
  const expected = [
    e4Run(e4First.runId, "completed"),
    { id: pi.runId, mode: "pi-go-qualification", profile: piProfile, state: "completed" },
    e4Run(mismatch.runId, "failed"),
    e4Run(e4Again.runId, "completed"),
  ];
  assert.deepEqual(
    runs.map(({ id, mode, profile, state }) => ({ id, mode, profile, state })),
    expected,
    "TWO-HARNESS-05 each run pins its own profile",
  );
  assert.equal(await stack.stop(), 0, "the stack stopped cleanly");
  const snapshot = JSON.parse(
    await readFile(path.join(info.evidenceDir, "PILOT_RUNS.json"), "utf8"),
  );
  assert.deepEqual(
    snapshot.runs.map(({ id, mode, profileSha256, state }) => ({
      id,
      mode,
      profile: profileSha256,
      state,
    })),
    expected,
    "TWO-HARNESS-05 PILOT_RUNS.json lists both modes and digests",
  );
  return {
    twoHarness: "full",
    mode: info.mode,
    secondProfile: info.secondProfile,
    projectCapMicros: info.piProjectCapMicros,
    runs: runs.map(({ mode, state, kind, spent }) => ({ mode, state, kind, spent })),
    harnessNotAllowed: "PROFILE_UNAVAILABLE",
  };
}

let result;
let failure;
try {
  if (twoHarness) {
    const piProfile = piGoProfile().sha256;
    const full = Object.hasOwn(QUALIFIED, piProfile);
    console.log(
      `--two-harness: ${full ? "full" : "gate"} mode (Pi profile ${piProfile.slice(0, 8)} ${
        full ? "in" : "not in"
      } QUALIFIED)`,
    );
    result = await (full ? exerciseTwoHarness() : exerciseTwoHarnessGate(piProfile));
  } else result = await exercise();
} catch (error) {
  failure = error;
}
for (const step of cleanups.reverse()) await step().catch(() => {});
if (failure) {
  console.error(failure);
  process.exitCode = 1;
} else
  console.log(
    JSON.stringify(
      { scope: "LOCAL/SYNTHETIC", transport: "FIXTURE_REQUEST", stack: result },
      null,
      2,
    ),
  );
