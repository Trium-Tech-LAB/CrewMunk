// M2 lot 6, red first (HANDOFF_2026-11-27 part A.3): the E4 pilot launcher end to end. The
// installed launcher starts the real pilot stack from this checkout (quality/e3/run.mjs e4-pilot:
// a disposable PostgreSQL 18, the e4-go-pilot server, the web preview, the operator provisioning
// under drain), the lab admits the launch's one run (GO-RQ review N3: the stack's second request
// stays unadmitted) as the owner would in their browser, and the driver runs it against the
// loopback Go fixture. With the Iris opt-in, Chat on the stack's Iris project is refused while a
// pilot run holds the one Go account, then answered by a loopback Iris host on the same EUR 4.50
// account cap. The owner denies the first Keychain dialog: that run
// stops before it begins, uses no attempt, and the same request is admitted again. By default the
// stack makes one Iris project and Iris learns nothing there. With --iris-memory-tests (the D32
// memory tests of IRIS_CHAT_REAL_RUN.md), it also makes R and J, where Iris learns: a note learned
// in R never reaches J, and the reply run's project keeps learning off.
// LOCAL/SYNTHETIC: a fake `security`, no VM, no key, no live call. Needs `pnpm build`, Apple Container and ports 3203 and 4175; one container
// suite at a time. Usage: node quality/e4/go-pilot-launcher-local.mjs [--iris-memory-tests]
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createDatabase } from "../../packages/db/dist/index.js";
import {
  KEY,
  admission,
  assurance,
  client,
  exerciseBundle,
  exerciseCandidate,
  fakeGo,
  installPilotLauncher,
  metered,
  privateRoot,
} from "./pilot-fixtures.mjs";

const ROOT = fileURLToPath(new URL("../../", import.meta.url)).replace(/\/$/, "");
const MEMORY = process.argv[2] === "--iris-memory-tests";
if (process.argv.length > (MEMORY ? 3 : 2)) throw new Error("usage: [--iris-memory-tests]");
// What the loopback Iris host answers a learning call: one note about the first line it was sent.
const NOTE = "Prefers short answers in French.";
const LEARNING = "You are Iris, keeping short private notes";
const TMP = await realpath(tmpdir());
const cleanups = [];
const t = { after: (step) => cleanups.push(step) };
const privateDir = async (prefix) => {
  const dir = await mkdtemp(path.join(TMP, prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
};

async function exercise() {
  const dir = await privateDir("crewmunk-e4-host-");
  const module = await import(pathToFileURL(await installPilotLauncher(dir)).href);
  // R2: every launch names the exercise bundle, a private file in its install.
  const bundled = await exerciseBundle(dir);
  const security = path.join(await privateDir("crewmunk-fake-security-"), "security");
  // The first read is denied, as a Keychain dialog the owner refuses or leaves.
  await writeFile(
    security,
    `#!/bin/sh\nprintf '%s\\n' "$*" >> "$0.calls"\nn=$(wc -l < "$0.calls")\n[ $n -gt 1 ] || exit 1\nprintf '%s\\n' '${KEY}'\n`,
    { mode: 0o700 },
  );
  const stateRoot = await privateRoot(t);
  const attestation = path.join(await privateDir("crewmunk-attest-"), "attestation.json");
  // A Console review made now, under its own reference, before each run.
  const attest = (evidenceRef = "review-launch") =>
    writeFile(
      attestation,
      JSON.stringify({
        admission: { ...admission(Date.now()), evidenceRef },
        costAssurance: assurance(),
      }),
      { mode: 0o600 },
    );
  await attest();
  const go = await fakeGo(t, stateRoot);
  // The Iris launcher stands in as a loopback host answering included Go usage at cost 0.
  const irisSocket = path.join(await privateDir("crewmunk-iris-host-"), "iris.sock");
  const irisCalls = [];
  const iris = createServer((socket) => {
    let line = "";
    socket.setEncoding("utf8");
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      line += chunk;
      if (!line.includes("\n")) return;
      const call = JSON.parse(line.slice(0, line.indexOf("\n")));
      irisCalls.push(call);
      const content = call.body.messages[0].content.startsWith(LEARNING)
        ? JSON.stringify({ notes: [{ ref: "m1", text: NOTE }] })
        : "PUBLIC_IRIS_FIXTURE_ANSWER";
      const body = {
        model: "deepseek-v4.1-flash",
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content } }],
        usage: {
          prompt_tokens: 120,
          completion_tokens: 12,
          total_tokens: 132,
          cost: 0,
          opencode: { list_cost: 0.00004, allowance: 0.00004, billing_source: "go" },
        },
      };
      socket.end(
        `${JSON.stringify({ outcome: "response", status: 200, type: "application/json", body: JSON.stringify(body) })}\n`,
      );
    });
  });
  iris.listen(irisSocket);
  await once(iris, "listening");
  t.after(() => new Promise((resolve) => iris.close(resolve)));

  // The owner's browser session: identity a, which the operator step gave the metered right.
  let session;
  const api = async (info, method, route, body) => {
    const response = await fetch(`${info.apiOrigin}${route}`, {
      method,
      headers: {
        origin: info.webOrigin,
        "x-crewmunk-csrf": "1",
        "x-crewmunk-project-representation": "3",
        ...(session && { cookie: session }),
        ...(body && { "content-type": "application/json" }),
      },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    return { status: response.status, headers: response.headers, body: await response.json() };
  };
  const admissions = [];
  const admit = async (info, request) => {
    if (!session) {
      const { identities } = JSON.parse(await readFile(info.fixturePath, "utf8"));
      const login = await api(info, "POST", "/api/e1/login", {
        email: identities.a.email,
        password: identities.a.password,
      });
      assert.equal(login.status, 200, "owner sign-in");
      session = login.headers
        .getSetCookie()
        .map((item) => item.split(";", 1)[0])
        .join("; ");
    }
    const { body: view } = await api(info, "GET", request.path);
    const run = await api(info, "POST", `${request.path}/tasks/pilot/runs`, {
      requestKey: crypto.randomUUID(),
      expectedVersion: view.request.version,
      planRevision: view.request.plan.revision,
      basisHash: view.request.approvalBasisHash,
    });
    assert.equal(run.status, 202, `admission ${run.body.error?.code}`);
    admissions.push({ id: run.body.run.id, request });
  };
  // The owner's Chat message in an Iris project of the stack (by default the reply run's); the
  // answer carries Iris's outcome.
  const chat = async (info, text, project = info.irisProjectId) => {
    const base = `/api/chat/projects/${project}/conversations`;
    const { body: listed } = await api(info, "GET", base);
    const sent = await api(info, "POST", `${base}/${listed.defaultConversationId}/messages`, {
      requestKey: crypto.randomUUID(),
      text,
    });
    assert.equal(sent.status, 201, `chat ${sent.body.error?.code}`);
    return sent.body.iris;
  };
  const ended = async (info, request, runId) => {
    for (const end = Date.now() + 15000; Date.now() < end; ) {
      const { body } = await api(info, "GET", `${request.path}/runs/${runId}`);
      if (!["queued", "running"].includes(body.run?.state)) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error("the previous pilot run did not end");
  };
  const driven = [];
  let busy;
  let failed;
  // An admission that fails stops the stack, so the attempt waiting for it ends.
  function fail(error) {
    failed ??= error;
    void host.stop();
  }
  // The owner admits once the launcher prints that the driver waits (runbook step 5).
  let pending;
  const log = console.log;
  console.log = (...args) => {
    log(...args);
    if (!pending || !String(args[0]).includes("driver waiting")) return;
    const next = pending;
    pending = undefined;
    setTimeout(() => void next().catch(fail), 200);
  };
  t.after(async () => {
    console.log = log;
  });
  const host = await module.startGoPilotHost(
    [
      "--exercise-bundle",
      bundled.bundle,
      "--exercise-base",
      bundled.base,
      "--checkout",
      ROOT,
      "--state-root",
      stateRoot,
      "--attestation",
      attestation,
      "--iris-host-socket",
      irisSocket,
      ...(MEMORY ? ["--iris-memory-tests"] : []),
    ],
    {
      getKey: module.keychainKey({ security }),
      fixture: go.fixture,
      async confirm(info) {
        // The owner watches the previous run to its end state (runbook step 8) first.
        const last = admissions.at(-1);
        if (last) await ended(info, last.request, last.id);
        // They check the Console and write a fresh attestation, then press Enter; once the
        // launcher prints that the driver waits, they admit the run in their browser.
        await attest(`review-${info.phase}-${admissions.length}`);
        const request = info.requests[info.phase === "first" ? 0 : 1];
        pending = () => admit(info, request);
      },
      async drive({ baseUrl, capability, phase, contextPath }) {
        driven.push({ phase, contextPath });
        // While a pilot run holds the one Go account, Chat waits: both read one database.
        if (phase === "first") busy = await chat(host.info, "While the pilot runs");
        const response = await client(baseUrl.replace(/\/v1$/, ""), capability)(metered);
        assert.equal(response.status, 200, "the relayed call");
        return { guestBridgeRequests: 1, hostBridgeReceipts: 1 };
      },
    },
  );
  t.after(() => host.stop());
  const info = host.info;
  const receipts = await host.attempts;
  if (failed) throw failed;
  const admitted = admissions.map(({ id }) => id);
  // The denied read stopped the first admission before it began; the same request ran next.
  const [stopped, ...ran] = admitted;
  // GO-RQ review N3: a qualification launch drives one run, then ends.
  assert.deepEqual(
    admissions.map(({ request }) => request.id),
    [info.requests[0].id, info.requests[0].id],
    "the stopped run's request admitted again",
  );
  assert.deepEqual(
    driven.map(({ phase }) => phase),
    ["first"],
    "the one run driven",
  );
  assert.ok(driven.every(({ contextPath }) => contextPath === info.contextPath));
  assert.deepEqual(
    receipts.map((receipt) => receipt.attemptId),
    ran,
    "each attempt is the admitted run",
  );
  for (const receipt of receipts)
    assert.deepEqual(
      {
        status: receipt.attemptStatus,
        calls: receipt.calls.map(({ outcome }) => outcome),
        consistent: receipt.reconciliation.consistent,
        grants: receipt.reconciliation.serverGrants,
      },
      { status: "finished", calls: ["settled"], consistent: true, grants: 1 },
    );
  assert.equal(go.seen.requests.length, 1, "one upstream request for the run");
  assert.ok(go.seen.requests.every(({ auth }) => auth === `Bearer ${KEY}`));
  const calls = (await readFile(`${security}.calls`, "utf8")).trim().split("\n");
  assert.equal(calls.length, 3, "the denied read, then the preflight and the call");

  // The owner watches the last run to its end state too: the server publishes it after the
  // driver's last frame.
  await ended(info, admissions.at(-1).request, admissions.at(-1).id);
  assert.deepEqual(busy, { status: "refused", reason: "ACCOUNT_BUSY" }, "Chat during a pilot run");
  const replied = await chat(info, "After the pilot");
  assert.equal(replied?.status, "replied", `Chat after the pilot: ${JSON.stringify(replied)}`);
  assert.equal(irisCalls.length, 1, "only the admitted Chat call reached the Iris host");
  const memory = async (project) =>
    (await api(info, "GET", `/api/chat/projects/${project}/memory`)).body;
  const R = info.irisRecallProjectId;
  const J = info.irisInjectionProjectId;
  if (!MEMORY) {
    // The default is unchanged: one Iris project, and the server learns nowhere.
    assert.equal(R ?? J, undefined, "no memory test projects by default");
    assert.deepEqual(await memory(info.irisProjectId), {
      enabled: true,
      learning: false,
      notes: [],
    });
  } else {
    // The reply run's project keeps learning off (its approved calls stay replies and summaries);
    // R and J learn, and start with no note.
    assert.deepEqual(await memory(info.irisProjectId), {
      enabled: false,
      learning: false,
      notes: [],
    });
    assert.equal(new Set([info.irisProjectId, R, J]).size, 3, "R and J are new projects");
    for (const project of [R, J])
      assert.deepEqual(await memory(project), { enabled: true, learning: true, notes: [] });
    // Recall steps 1 and 2: the first answered message starts R's memory; the eighth typed
    // message after it makes one learning call once its reply is answered.
    for (const text of ["Hello Iris.", ...Array.from({ length: 8 }, (_, i) => `Typed ${i + 1}`)])
      assert.equal((await chat(info, text, R))?.status, "replied", text);
    let notes = [];
    for (const end = Date.now() + 15000; notes.length === 0 && Date.now() < end; ) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      ({ notes } = await memory(R));
    }
    assert.deepEqual(
      notes.map(({ text }) => text),
      [NOTE],
      "one note learned in R",
    );
    // Recall step 5: in J the request carries no note from R, and J lists none.
    assert.equal((await chat(info, "Hello from J.", J))?.status, "replied");
    const sentInJ = irisCalls
      .at(-1)
      .body.messages.map(({ content }) => content)
      .join("\n");
    assert.ok(sentInJ.includes("Hello from J.") && !sentInJ.includes(NOTE), "no note from R in J");
    assert.deepEqual(await memory(J), { enabled: true, learning: true, notes: [] });
    assert.equal(
      irisCalls.filter(({ body }) => body.messages[0].content.startsWith(LEARNING)).length,
      1,
      "one learning call",
    );
  }
  // The server side, read before the stack removes its database.
  const context = JSON.parse(await readFile(info.contextPath, "utf8"));
  const { pool } = createDatabase(context.databaseUrl);
  let server;
  try {
    const { rows: runs } = await pool.query(
      `SELECT run.id, run.state, run.receipt, run.execution_profile_sha256 AS profile,
         run.git_base_sha AS base, bound.account_cap_id AS account,
         run.budget_spent_cents AS spent, run.budget_review_required AS review
       FROM workflow_runs run JOIN workflow_budget_bindings bound ON bound.id=run.budget_binding_id
       WHERE run.execution_mode='e4-go-pilot' ORDER BY run.started_at, run.id`,
    );
    const { rows: intents } = await pool.query(
      `SELECT kind, state, observed_cost_cents AS cost FROM workflow_effect_intents
       WHERE run_id = ANY($1) ORDER BY run_id`,
      [admitted],
    );
    const { rows: caps } = await pool.query(
      "SELECT id, scope, limit_micros::text AS micros FROM workflow_budget_caps ORDER BY scope",
    );
    const { rows: rights } = await pool.query(
      `SELECT project_id AS project, user_id AS "user" FROM project_capabilities
       WHERE capability='project.admit_metered_run' ORDER BY project_id=$1 DESC`,
      [info.projectId],
    );
    const { rows: chatCalls } = await pool.query(
      `SELECT call.state, call.spent_cents AS spent, bound.account_cap_id AS account,
         bound.project_id AS project, call.purpose
       FROM chat_iris_calls call JOIN workflow_budget_bindings bound ON bound.id=call.budget_binding_id
       ORDER BY call.created_at, call.id`,
    );
    // IRIS_CHAT_REAL_RUN.md step 2's precheck: one account cap for the one Go account.
    const { rows: accounts } = await pool.query(
      `SELECT DISTINCT bound.account_cap_id AS account FROM workflow_budget_bindings bound
       WHERE bound.id IN (SELECT budget_binding_id FROM workflow_runs WHERE execution_mode='e4-go-pilot')
          OR bound.id IN (SELECT budget_binding_id FROM chat_iris_calls)`,
    );
    server = { runs, intents, caps, rights, chatCalls, accounts };
  } finally {
    await pool.end();
  }
  const { identities } = JSON.parse(await readFile(info.fixturePath, "utf8"));
  assert.deepEqual(
    server.runs.map(({ id, state, receipt, profile, base, account, spent, review }) => ({
      id,
      state,
      goCalls: receipt?.goCalls,
      profile,
      base,
      account,
      spent,
      review,
    })),
    admitted.map((id) => ({
      id,
      state: id === stopped ? "failed" : "completed",
      goCalls: id === stopped ? undefined : 1,
      profile: host.profileSha256,
      base: host.gitBaseSha,
      account: info.accountCapId,
      spent: 0,
      review: false,
    })),
    "the stopped run spent nothing; the pilot run completed on the one account cap",
  );
  assert.deepEqual(server.intents, [{ kind: "go_pilot_call", state: "observed", cost: 0 }]);
  // D14: the account cap is EUR 4.50 and named; 0061: the organisation cap came from its EUR 200
  // default; the pilot project and each Iris project have their own cap, none above EUR 4.50.
  const irisProjects = [info.irisProjectId, ...(MEMORY ? [R, J] : [])];
  assert.deepEqual(
    server.caps.map(({ id, scope, micros }) => ({
      scope,
      micros,
      named: id === info.accountCapId,
    })),
    [
      { scope: "account", micros: "4500000", named: true },
      { scope: "organization", micros: "200000000", named: false },
      ...[info.projectId, ...irisProjects].map(() => ({
        scope: "project",
        micros: "4500000",
        named: false,
      })),
    ],
  );
  const byProject = (a, b) => a.project.localeCompare(b.project);
  assert.deepEqual(server.rights[0], { project: info.projectId, user: identities.a.id });
  assert.deepEqual(
    server.rights.slice(1).sort(byProject),
    irisProjects.map((project) => ({ project, user: identities.a.id })).sort(byProject),
  );
  const settled = (project, purpose = "reply") => ({
    state: "settled",
    spent: 0,
    account: info.accountCapId,
    project,
    purpose,
  });
  assert.deepEqual(server.chatCalls, [
    settled(info.irisProjectId),
    ...(MEMORY ? [...Array(9).fill(settled(R)), settled(R, "memory"), settled(J)] : []),
  ]);
  assert.deepEqual(server.accounts, [{ account: info.accountCapId }]);

  assert.equal(await host.stop(), 0, "the stack stopped cleanly");
  await assert.rejects(stat(info.stateRoot), { code: "ENOENT" }, "the database root removed");
  await assert.rejects(stat(host.socketPath), { code: "ENOENT" }, "the worker socket removed");
  const snapshot = JSON.parse(
    await readFile(path.join(info.evidenceDir, "PILOT_RUNS.json"), "utf8"),
  );
  assert.deepEqual(
    snapshot.runs.map(({ id, state }) => ({ id, state })),
    admitted.map((id) => ({ id, state: id === stopped ? "failed" : "completed" })),
    "the end state is kept after the database is gone",
  );
  // IRIS_CHAT_REAL_RUN.md's receipt query, kept too: no message text, no key.
  assert.deepEqual(
    snapshot.irisCalls?.map(({ state, spentCents }) => ({ state, spentCents })),
    server.chatCalls.map(() => ({ state: "settled", spentCents: 0 })),
    "the Iris calls are kept after the database is gone",
  );
  // The D32 memory tests' receipt also needs each call's purpose and project; the default
  // snapshot keeps its shape.
  assert.deepEqual(
    snapshot.irisCalls.map(({ purpose, projectId }) => ({ purpose, projectId })),
    server.chatCalls.map(({ purpose, project }) =>
      MEMORY ? { purpose, projectId: project } : { purpose: undefined, projectId: undefined },
    ),
  );
  return {
    runs: admitted.length,
    stoppedBeforeBegin: 1,
    receipts: receipts.map(({ attemptStatus, calls: made }) => ({
      attemptStatus,
      calls: made.length,
    })),
    accountCapMicros: info.accountCapMicros,
    keychainReads: calls.length,
    iris: { duringPilot: busy.reason, afterPilot: replied.status, accountCap: "shared" },
    ...(MEMORY && { memory: { learningCalls: 1, notesInR: 1, notesInJ: 0 } }),
  };
}

/**
 * D82 (E10 lot 4): a launch with --extra-checks, on its own lot and stack once the first one has
 * stopped. The owner admits the task run; its finished candidate's suggested unit check is then
 * admitted by the server on its own, within the plan's envelope, and driven on that candidate.
 * The drive is the lab's (no VM): it writes the task's patch, then the check's test, and answers
 * the test's result as the host's sandbox would.
 */
async function extraChecks() {
  // A fresh owner for the fixtures' cleanups: theirs registered once on the first launch's, already run.
  const t = { after: (step) => cleanups.push(step) };
  const dir = await privateDir("crewmunk-e4-checks-");
  const module = await import(pathToFileURL(await installPilotLauncher(dir)).href);
  const bundled = await exerciseBundle(dir);
  const security = path.join(await privateDir("crewmunk-fake-security-"), "security");
  await writeFile(security, `#!/bin/sh\nprintf '%s\\n' '${KEY}'\n`, { mode: 0o700 });
  const stateRoot = await privateRoot(t);
  const attestation = path.join(await privateDir("crewmunk-attest-"), "attestation.json");
  // A review written after the last run ended (the host refuses one from the same millisecond).
  const attest = async (evidenceRef) => {
    await new Promise((resolve) => setTimeout(resolve, 2));
    await writeFile(
      attestation,
      JSON.stringify({
        admission: { ...admission(Date.now()), evidenceRef },
        costAssurance: assurance(),
      }),
      { mode: 0o600 },
    );
  };
  await attest("review-launch");
  const go = await fakeGo(t, stateRoot);
  const candidates = path.join(await privateDir("crewmunk-candidates-"), "candidates");
  const task = await exerciseCandidate(bundled);
  let session;
  const api = async (info, method, route, body) => {
    const response = await fetch(`${info.apiOrigin}${route}`, {
      method,
      headers: {
        origin: info.webOrigin,
        "x-crewmunk-csrf": "1",
        "x-crewmunk-project-representation": "3",
        ...(session && { cookie: session }),
        ...(body && { "content-type": "application/json" }),
      },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    return { status: response.status, headers: response.headers, body: await response.json() };
  };
  let pending;
  let failed;
  const log = console.log;
  console.log = (...args) => {
    log(...args);
    if (!pending || !String(args[0]).includes("driver waiting")) return;
    const next = pending;
    pending = undefined;
    setTimeout(
      () =>
        void next().catch((error) => {
          failed ??= error;
          void host.stop();
        }),
      200,
    );
  };
  t.after(async () => {
    console.log = log;
  });
  const asked = [];
  let seen;
  // What the owner's page and the database show once the check ended, before the stack stops.
  const serverSide = async (info) => {
    for (const end = Date.now() + 15000; Date.now() < end; ) {
      const { body } = await api(info, "GET", info.requests[0].path);
      const run = body.request?.extraChecks?.[0]?.run;
      if (run && !["queued", "running"].includes(run.state)) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const { body: view } = await api(info, "GET", info.requests[0].path);
    const context = JSON.parse(await readFile(info.contextPath, "utf8"));
    const { pool } = createDatabase(context.databaseUrl);
    try {
      const { rows: held } = await pool.query(
        `SELECT budget_reserved_cents AS hold, execution_mode AS mode FROM workflow_runs
         WHERE extra_check_id IS NOT NULL`,
      );
      return { view, held };
    } finally {
      await pool.end();
    }
  };
  const host = await module.startGoPilotHost(
    [
      "--exercise-bundle",
      bundled.bundle,
      "--exercise-base",
      bundled.base,
      "--checkout",
      ROOT,
      "--state-root",
      stateRoot,
      "--attestation",
      attestation,
      "--extra-checks",
    ],
    {
      getKey: module.keychainKey({ security }),
      fixture: go.fixture,
      candidates,
      async confirm(info) {
        asked.push(info.phase);
        // After the one check of the plan's envelope, the owner reads the request, then stops.
        if (asked.length > 2) {
          seen = await serverSide(info);
          await host.stop();
          return;
        }
        await attest(`review-${asked.length}`);
        if (info.phase !== "first") return;
        pending = async () => {
          const { identities } = JSON.parse(await readFile(info.fixturePath, "utf8"));
          const login = await api(info, "POST", "/api/e1/login", {
            email: identities.a.email,
            password: identities.a.password,
          });
          session = login.headers
            .getSetCookie()
            .map((item) => item.split(";", 1)[0])
            .join("; ");
          const { body: view } = await api(info, "GET", info.requests[0].path);
          const run = await api(info, "POST", `${info.requests[0].path}/tasks/pilot/runs`, {
            requestKey: crypto.randomUUID(),
            expectedVersion: view.request.version,
            planRevision: view.request.plan.revision,
            basisHash: view.request.approvalBasisHash,
          });
          assert.equal(run.status, 202, `admission ${run.body.error?.code}`);
        };
      },
      async drive({ baseUrl, capability, attemptId, check, exercise: checked }) {
        const response = await client(baseUrl.replace(/\/v1$/, ""), capability)(metered);
        assert.equal(response.status, 200, "the relayed call");
        const made = check
          ? await exerciseCandidate(checked, async (work) => {
              await writeFile(path.join(work, "test/check.test.js"), "// the agent's test\n");
            })
          : task;
        await writeFile(path.join(dir, `candidate-${attemptId}.patch`), made.patch, {
          mode: 0o600,
        });
        return {
          guestBridgeRequests: 1,
          hostBridgeReceipts: 1,
          candidate: made.candidate,
          ...(check
            ? {
                check: {
                  exitCode: 0,
                  durationMs: 700,
                  resources: { cpus: 2, memoryMiB: 1024, network: "none" },
                },
              }
            : { extraChecks: [module.SUGGESTED_CHECK] }),
        };
      },
    },
  );
  t.after(() => host.stop());
  const info = host.info;
  const receipts = await host.attempts;
  if (failed) throw failed;
  assert.deepEqual(asked, ["first", "check", "check"], "one task run, one check, then stopped");
  const [parent, check] = receipts;
  assert.equal(receipts.length, 2);
  assert.equal(parent.attemptStatus, "finished");
  assert.equal(check.attemptStatus, "finished");
  assert.equal(check.check.parentRunId, parent.attemptId);
  assert.equal(check.check.exitCode, 0);
  // The server admitted it on its own (no POST for it), within the envelope, and kept its result.
  const { view, held } = seen;
  assert.deepEqual(
    view.request.extraChecks.map(({ decision, reason, family, run }) => ({
      decision,
      reason,
      family,
      run: run && { id: run.id, state: run.state, test: run.test },
    })),
    [
      {
        decision: "admitted",
        reason: null,
        family: "unit",
        run: { id: check.attemptId, state: "completed", test: { exitCode: 0, durationMs: 700 } },
      },
    ],
  );
  assert.deepEqual(
    view.request.runs.map(({ id }) => id),
    [parent.attemptId],
    "the check's run stays apart from the task's runs",
  );
  assert.deepEqual(held, [{ hold: 100, mode: "e4-go-pilot" }], "the envelope's EUR 1.00 per check");
  assert.equal(await host.stop(), 0, "the stack stopped cleanly");
  return { taskRuns: 1, checks: 1, checkAdmittedBy: "server", testExitCode: check.check.exitCode };
}

let result;
let failure;
try {
  result = await exercise();
  if (!MEMORY) {
    // The first launch's stack is gone; the second one takes the same ports.
    for (const step of cleanups.splice(0).reverse()) await step().catch(() => {});
    result = { ...result, extraChecks: await extraChecks() };
  }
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
      { scope: "LOCAL/SYNTHETIC", transport: "FIXTURE_REQUEST", launcher: result },
      null,
      2,
    ),
  );
