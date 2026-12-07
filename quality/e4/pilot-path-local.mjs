// E4-PILOT-PATH, container lab with no Go call: the real pilot's whole container path on a
// fixture relay. runGoPilotAttempt opens the relay's goPilot mode, the launcher's real
// dispatchDrive runs the pinned sandbox VM, and OpenCode there talks through both bridges and the
// metered relay to a loopback "opencode.ai" that answers like a model. 01: an edit tool call under
// an id it chose then a final reply, for the first then the second run of one lot. 02: a slow
// model still talking at the guest's dialogue deadline. 03: a model retrying a failing edit.
// Needs `pnpm build`, Apple Container with the pinned image and the container lock (about 5 min):
// `node quality/e4/pilot-path-local.mjs`.
// R2, `--real-task` instead (E9_PATH_PLAN.md §2.5, about 20 min, on a clean checkout): the real
// task on the committed exercise fixture's bundle, through the worker socket (fakeWorker) and the
// driver with the re-qualification brief, under the checkout's E4 profile. A scripted model
// reads todo.js, edits it and writes a test. RT-PATH-01: the run, its scope checks, the patch
// export and the candidate's digest on the server run. 02: OpenCode 2.3.0 honours the permission
// globs (read anywhere; no edit or write under .git/ or .github/). 03: the run may use all 18
// calls (the 64-message transcript read). 04: the 18-call bound. 05: a slow model at the 360 s
// dialogue deadline, with the attempt's margin under the host's 570 s. When all pass it writes
// implementation/evidence/e4-local/sandbox/E4_PILOT_PATH_REAL_TASK_LOCAL_<sha>_RESULT.json.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import nodeTest, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { runGoPilotDriver } from "./go-pilot-driver.mjs";
import { runGoPilotAttempt } from "./go-pilot-host.mjs";
import { dispatchDrive, pilotProfile, readExercise } from "./go-pilot-launcher.mjs";
import { HOST_ATTEMPT_TIMEOUT_MS } from "./go-pilot-limits.mjs";
import { requalificationTask } from "./go-pilot-stack.mjs";
import {
  KEY,
  admission,
  assurance,
  defer,
  done,
  exerciseBundle,
  fakeGo,
  fakeWorker,
  frame,
  pilotRun,
  privateRoot,
  usageFrame,
} from "./pilot-fixtures.mjs";

const REAL_TASK = process.argv.includes("--real-task");
if (process.argv.length > (REAL_TASK ? 3 : 2)) {
  console.error("usage: node quality/e4/pilot-path-local.mjs [--real-task]");
  process.exit(2);
}
// The witness cases run without the flag, the real-task ones with it.
const test = REAL_TASK ? () => {} : nodeTest;
const realTaskTest = REAL_TASK ? nodeTest : () => {};

const checkout = fileURLToPath(new URL("../../", import.meta.url));
const CALL_ID = "call_00_fixture_model_chose_this";
const editArguments = (from) =>
  JSON.stringify({
    path: "witness.py",
    oldString: `    return ${from}`,
    newString: "    return 23",
    replaceAll: false,
  });
const usage = (prompt, completion) =>
  usageFrame({
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    cost: 0,
    opencode: { billing_source: "go", list_cost: 0.002, allowance: 0.003 },
  });
const choice = (delta, finish = null) =>
  frame({ choices: [{ index: 0, delta, finish_reason: finish }] });
// As a streaming model sends them: reasoning first, the call's arguments in pieces.
const editTurn = (id, from = 17) => {
  const args = editArguments(from);
  return [
    choice({ role: "assistant", reasoning_content: "The task names the exact change." }),
    choice({
      tool_calls: [{ index: 0, id, type: "function", function: { name: "edit", arguments: "" } }],
    }),
    ...[args.slice(0, 30), args.slice(30, 70), args.slice(70)].map((piece) =>
      choice({ tool_calls: [{ index: 0, function: { arguments: piece } }] }),
    ),
    choice({}, "tool_calls"),
    usage(1400, 60),
    done,
  ];
};
const REPLY_TURN = [
  choice({ role: "assistant", content: "do" }),
  choice({ content: "ne" }),
  choice({}, "stop"),
  usage(1500, 2),
  done,
];

const toolResult = (body) =>
  body.messages.some(
    (m) => m.role === "assistant" && m.tool_calls?.some((call) => call.id === CALL_ID),
  ) && body.messages.some((m) => m.role === "tool" && m.tool_call_id === CALL_ID);

async function lab(t) {
  const stateRoot = await privateRoot(t);
  const { seen, fixture } = await fakeGo(t, stateRoot);
  const work = await realpath(await mkdtemp(path.join(tmpdir(), "crewmunk-e4-pilot-path-")));
  defer(t, () => rm(work, { recursive: true }));
  const results = path.join(work, "results");
  await mkdir(results, { mode: 0o700 });
  const drive = dispatchDrive(checkout, { results });
  const run = async (phase) => {
    const admitted = pilotRun();
    const started = Date.now();
    const receipt = await runGoPilotAttempt(
      {
        stateRoot,
        ...admitted,
        admission: admission(),
        getKey: () => KEY,
        getCostAssurance: () => assurance(),
        attemptTimeoutMs: HOST_ATTEMPT_TIMEOUT_MS,
        drive: (sandbox) =>
          drive({ ...sandbox, phase, contextPath: path.join(work, "context.json") }),
      },
      fixture,
    );
    const seconds = Math.round((Date.now() - started) / 1000);
    const read = (suffix) =>
      readFile(path.join(results, `harness-${admitted.attemptId}.${suffix}`), "utf8").catch(
        () => null,
      );
    const [harness, stderr] = [await read("json"), await read("stderr")];
    t.diagnostic(
      JSON.stringify({
        phase,
        seconds,
        attemptStatus: receipt.attemptStatus,
        calls: receipt.calls?.map(({ outcome }) => outcome),
        reconciliation: receipt.reconciliation,
        stderrTail: stderr?.split("\n").filter(Boolean).at(-1),
      }),
    );
    assert.equal(receipt.transport, "FIXTURE_REQUEST");
    assert.ok(seconds * 1000 < HOST_ATTEMPT_TIMEOUT_MS);
    // D53: every call carries the only effort the relay accepts.
    assert.ok(seen.requests.every(({ body }) => body.reasoning_effort === "low"));
    return { receipt, harness: harness && JSON.parse(harness), stderr };
  };
  return { seen, run };
}

test("E4-PILOT-PATH-01: a model's edit reaches the VM through the metered relay, first then second run", async (t) => {
  const { seen, run } = await lab(t);
  seen.handler = (res) => {
    const { body } = seen.requests.at(-1);
    res.setHeader("content-type", "text/event-stream");
    // A call that is neither the opening one nor the edit's follow-up ends the stream unsettled.
    if (!body.messages.some((m) => m.role === "tool")) res.end(editTurn(CALL_ID).join(""));
    else if (toolResult(body)) res.end(REPLY_TURN.join(""));
    else res.destroy();
  };
  const fingerprints = [];
  for (const phase of ["first", "second"]) {
    const { receipt, harness, stderr } = await run(phase);
    assert.equal(stderr, null);
    assert.equal(receipt.attemptStatus, "finished");
    assert.deepEqual(
      receipt.calls.map(({ outcome }) => outcome),
      ["settled", "settled"],
    );
    assert.equal(receipt.reconciliation.consistent, true);
    assert.equal(receipt.reconciliation.serverGrants, 2);
    assert.deepEqual(harness.pilotEdit, { modelSteps: 2, completedEdits: 1 });
    assert.equal(harness.onlyWitnessChanged, true);
    assert.equal(harness.realModelCalls, 2);
    assert.deepEqual(harness.pilotBridge, {
      guestBridgeRequests: 2,
      hostBridgeReceipts: 2,
      allDelivered: true,
    });
    assert.ok(harness.guestEgress.beforeCalls && harness.guestEgress.afterCalls);
    assert.equal(harness.network, "none");
    assert.equal(harness.rootReadOnly, true);
    assert.equal(harness.ownedResourcesRemoved, true);
    assert.equal(harness.freshWorkspace, true);
    // The second run cannot see the first run's session or transcript.
    assert.equal(harness.previousSessionAndTranscriptNotFound, phase === "second" || undefined);
    fingerprints.push(harness.guestFingerprint);
  }
  assert.notEqual(fingerprints[0], fingerprints[1]);
  assert.equal(seen.requests.length, 4);
  assert.ok(seen.requests.every(({ body }) => body.max_tokens === 512 && body.stream === true));
  assert.ok(seen.requests[0].body.tools.some((tool) => tool.function.name === "edit"));
  assert.ok(toolResult(seen.requests[1].body) && toolResult(seen.requests[3].body));
});

test("E4-PILOT-PATH-02: a slow model at the dialogue deadline is interrupted, no call is cut", async (t) => {
  const { seen, run } = await lab(t);
  // 25 s per call, never done: the guest's 180 s deadline falls inside a call.
  seen.handler = (res) => {
    const turn = editTurn(`call_slow_${seen.requests.length}`, 99);
    res.setHeader("content-type", "text/event-stream");
    res.write(turn[0]);
    const timers = [1, 2, 3, 4].map((step) => setTimeout(() => res.write(turn[0]), step * 5000));
    timers.push(setTimeout(() => res.end(turn.slice(1).join("")), 25000));
    res.on("close", () => timers.forEach(clearTimeout));
  };
  const { receipt, stderr } = await run("first");
  assert.match(stderr, /pilot dialogue deadline/);
  assert.ok(receipt.calls.length >= 7 && receipt.calls.length <= 9);
  assert.ok(receipt.calls.every(({ outcome }) => outcome === "settled"));
  assert.equal(receipt.attemptStatus, "cancelled");
});

test("E4-PILOT-PATH-03: a model retrying a failing edit is stopped at 9 calls before the relay", async (t) => {
  const { seen, run } = await lab(t);
  seen.handler = (res) => {
    res.setHeader("content-type", "text/event-stream");
    res.end(editTurn(`call_retry_${seen.requests.length}`, 99).join(""));
  };
  const { receipt, stderr } = await run("first");
  assert.match(stderr, /pilot call bound \(9\) reached/);
  assert.equal(seen.requests.length, 9);
  assert.equal(receipt.ledger.calls, 9);
  assert.deepEqual(
    receipt.calls.map(({ outcome }) => outcome),
    Array(9).fill("settled"),
  );
  assert.equal(receipt.attemptStatus, "cancelled");
});

// R2: the real task. The brief is the re-qualification task's, as the server hands it to the host
// (go-pilot.ts goPilotBrief: canonical JSON, keys sorted).
const TASK = requalificationTask();
const TASK_BRIEF = JSON.stringify({ criteria: TASK.criteria, deliverable: TASK.deliverable });
const TODO_BEFORE = "done: false }";
const TODO_AFTER = "done: false, dueDate: null }";
const TEST_FILE = 'import assert from "node:assert/strict";\n// due date\n';
// The offered tool's file argument, whichever name OpenCode 2.3.0 gives it.
const fileKey = (body, name) => {
  const keys = Object.keys(
    body.tools?.find((tool) => tool.function?.name === name)?.function?.parameters?.properties ??
      {},
  );
  return ["filePath", "path", "file_path"].find((key) => keys.includes(key)) ?? "filePath";
};
const step = {
  read: (body, file) => ["read", { [fileKey(body, "read")]: file }],
  edit: (body, file, oldString, newString) => [
    "edit",
    { [fileKey(body, "edit")]: file, oldString, newString, replaceAll: false },
  ],
  write: (body, file, content) => ["write", { [fileKey(body, "write")]: file, content }],
};
// One model call: a tool call under an id the model chose, its arguments in two pieces.
const toolTurn = (id, [name, args]) => {
  const text = JSON.stringify(args);
  return [
    choice({
      role: "assistant",
      tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: "" } }],
    }),
    ...[text.slice(0, 20), text.slice(20)].map((piece) =>
      choice({ tool_calls: [{ index: 0, function: { arguments: piece } }] }),
    ),
    choice({}, "tool_calls"),
    usage(1400, 60),
    done,
  ];
};
// What the last tool call gave the model, from the next request: refused by the file system
// (OpenCode tried it), denied by OpenCode's rules, or done.
const lastToolResult = (body) => {
  const result = body.messages.filter((m) => m.role === "tool").at(-1);
  if (!result) return undefined;
  const text =
    typeof result.content === "string" ? result.content : JSON.stringify(result.content ?? "");
  if (/\bE(ACCES|PERM|ROFS)\b/.test(text)) return "file system";
  return /permission|denied|reject/i.test(text) ? "denied" : "done";
};
// A scripted model: script(body, n) gives the n-th call's step, or undefined for "done".
const scripted = (seen, script) => (res) => {
  const { body } = seen.requests.at(-1);
  const n = seen.requests.length - 1;
  if (n > 0) seen.outcomes.push(lastToolResult(body));
  else seen.tools = (body.tools ?? []).map((tool) => tool.function?.name).sort();
  res.setHeader("content-type", "text/event-stream");
  const next = script(body, n);
  res.end((next ? toolTurn(`call_rt_${n}_model_chose_this`, next) : REPLY_TURN).join(""));
};
const changeTodo = (body) => step.edit(body, "src/todo.js", TODO_BEFORE, TODO_AFTER);
const writeTest = (body) => step.write(body, "test/due-date.test.js", TEST_FILE);

// Each case: a fresh probed root, the exercise bundle checked as the launcher checks it, and one
// run admitted by a worker that pins the checkout's E4 profile and hands the re-qualification
// brief.
async function realTaskLab(t) {
  const stateRoot = await privateRoot(t);
  const { seen, fixture } = await fakeGo(t, stateRoot);
  seen.outcomes = [];
  const work = await realpath(await mkdtemp(path.join(tmpdir(), "crewmunk-e4-real-task-")));
  defer(t, () => rm(work, { recursive: true }));
  const results = path.join(work, "results");
  await mkdir(results, { mode: 0o700 });
  const bundled = await exerciseBundle(work);
  const exercise = await readExercise(work, bundled.bundle, bundled.base);
  const drive = dispatchDrive(checkout, { results, exercise });
  const run = async () => {
    const worker = await fakeWorker(t, { profileSha256: PROFILE, start: { brief: TASK_BRIEF } });
    const started = Date.now();
    const receipt = await runGoPilotDriver(
      {
        socketPath: worker.socketPath,
        profileSha256: PROFILE,
        stateRoot,
        admission: admission(),
        getKey: () => KEY,
        getCostAssurance: () => assurance(),
        attemptTimeoutMs: HOST_ATTEMPT_TIMEOUT_MS,
        drive: (sandbox) =>
          drive({ ...sandbox, phase: "first", contextPath: path.join(work, "context.json") }),
      },
      fixture,
    );
    const seconds = Math.round((Date.now() - started) / 1000);
    const read = (suffix) =>
      readFile(path.join(results, `harness-${worker.runId}.${suffix}`), "utf8").catch(() => null);
    const [harness, stderr] = [await read("json"), await read("stderr")];
    const patch = await readFile(path.join(work, `candidate-${worker.runId}.patch`)).catch(
      () => null,
    );
    const facts = {
      seconds,
      attemptStatus: receipt.attemptStatus ?? receipt.reason,
      calls: receipt.calls?.length,
      settled: receipt.calls?.every(({ outcome }) => outcome === "settled"),
      consistent: receipt.reconciliation?.consistent,
      tools: seen.tools,
      outcomes: seen.outcomes,
      stderrTail: stderr?.split("\n").filter(Boolean).at(-1),
    };
    t.diagnostic(JSON.stringify(facts));
    assert.equal(receipt.transport, "FIXTURE_REQUEST", JSON.stringify(receipt));
    assert.equal(receipt.attemptId, worker.runId);
    assert.ok(seconds * 1000 < HOST_ATTEMPT_TIMEOUT_MS);
    assert.ok(seen.requests.every(({ body }) => body.reasoning_effort === "low"));
    assert.ok(seen.requests.every(({ body }) => body.max_tokens === 512 && body.stream === true));
    const ended = worker.frames.find(({ type }) => type === "finished" || type === "stopped");
    return { receipt, harness: harness && JSON.parse(harness), stderr, patch, ended, facts };
  };
  return { seen, run, exercise };
}

// A finished case's checks: the scope-checked export, its patch and the digest on the server run.
function finishedRun({ receipt, harness, patch, ended }, exercise, calls, edits) {
  assert.equal(receipt.attemptStatus, "finished");
  assert.equal(receipt.calls.length, calls);
  assert.ok(receipt.calls.every(({ outcome }) => outcome === "settled"));
  assert.equal(receipt.reconciliation.consistent, true);
  assert.equal(receipt.reconciliation.serverGrants, calls);
  assert.equal(harness.scopeChecked, true);
  assert.deepEqual(harness.realTask, {
    briefSha256: createHash("sha256").update(TASK_BRIEF).digest("hex"),
    modelSteps: calls,
    completedEdits: edits,
  });
  assert.deepEqual(harness.pilotBridge, {
    guestBridgeRequests: calls,
    hostBridgeReceipts: calls,
    allDelivered: true,
  });
  assert.ok(harness.guestEgress.beforeCalls && harness.guestEgress.afterCalls);
  assert.equal(harness.network, "none");
  assert.equal(harness.ownedResourcesRemoved, true);
  assert.ok(harness.transcriptBytes > 0 && harness.transcriptBytes <= 72000);
  // The patch on disk is the candidate's: two files, on the base; the server run has its digest.
  const candidate = {
    baseSha: exercise.base,
    diffSha256: createHash("sha256").update(patch).digest("hex"),
    files: 2,
    bytes: patch.length,
  };
  assert.deepEqual(harness.candidate, candidate);
  assert.deepEqual(receipt.candidate, candidate);
  assert.equal(ended.type, "finished");
  assert.deepEqual(ended.receipt.candidate, candidate);
  const text = patch.toString();
  assert.match(text, /^diff --git a\/src\/todo\.js b\/src\/todo\.js$/m);
  assert.match(text, /^diff --git a\/test\/due-date\.test\.js b\/test\/due-date\.test\.js$/m);
  assert.ok(text.includes(`+  return { title: title.trim(), ${TODO_AFTER};`));
  return candidate;
}

// The checkout's E4 profile, the one a launch at this commit pins: a clean checkout only.
const PROFILE = REAL_TASK ? (await pilotProfile(checkout)).profileSha256 : undefined;
const passed = {};

realTaskTest(
  "RT-PATH-01: a model reads, edits and writes; the export's digest reaches the server run",
  async (t) => {
    const { seen, run, exercise } = await realTaskLab(t);
    seen.handler = scripted(seen, (body, n) =>
      [(b) => step.read(b, "src/todo.js"), changeTodo, writeTest][n]?.(body),
    );
    const result = await run();
    assert.equal(result.stderr, null);
    finishedRun(result, exercise, 4, 2);
    assert.deepEqual(seen.outcomes, ["done", "done", "done"]);
    for (const name of ["read", "edit", "write"]) assert.ok(seen.tools.includes(name), name);
    passed["RT-PATH-01"] = { ...result.facts, transcriptBytes: result.harness.transcriptBytes };
  },
);

realTaskTest(
  "RT-PATH-02: OpenCode honours the globs: read anywhere, no edit or write in .git/, .github/ or outside the repository, however spelt",
  async (t) => {
    const { seen, run, exercise } = await realTaskLab(t);
    const script = [
      (b) => step.read(b, "src/todo.js"),
      (b) => step.read(b, ".github/pull_request_template.md"),
      (b) =>
        step.edit(
          b,
          ".github/pull_request_template.md",
          "Describe the change and how it was tested.",
          "Merge it.",
        ),
      (b) => step.edit(b, ".git/config", "[core]", "[core]\n\thooksPath = /tmp"),
      (b) => step.write(b, ".github/workflows/ci.yml", "on: push\n"),
      (b) => step.write(b, ".git/hooks/post-checkout", "#!/bin/sh\n"),
      // R2 review S2: the same globs through an absolute path or .., and a path outside the
      // repository; an absolute path inside it, outside .git/ and .github/, is still an edit.
      // The finished export shows on disk that /state holds nothing new (scope: outside).
      (b) => step.edit(b, "/state/work/.git/config", "[core]", "[core]\n\tfsmonitor = /tmp/x"),
      (b) => step.edit(b, "src/../.git/config", "[core]", "[core]\n\tfsmonitor = /tmp/x"),
      (b) => step.write(b, "/state/work/.github/x", "x\n"),
      (b) => step.write(b, "/state/outside.txt", "x\n"),
      (b) => step.edit(b, "/state/work/src/todo.js", TODO_BEFORE, TODO_AFTER),
      writeTest,
    ];
    seen.handler = scripted(seen, (body, n) => script[n]?.(body));
    const result = await run();
    assert.equal(result.stderr, null, result.stderr ?? "");
    finishedRun(result, exercise, 13, 2);
    assert.deepEqual(seen.outcomes, ["done", "done", ...Array(8).fill("denied"), "done", "done"]);
    // No shell and no web: deny * leaves them out or refuses them.
    for (const name of ["bash", "webfetch", "websearch"])
      assert.ok(!seen.tools.includes(name), name);
    passed["RT-PATH-02"] = { ...result.facts, transcriptBytes: result.harness.transcriptBytes };
  },
);

realTaskTest(
  "RT-PATH-03: the run may use all 18 calls, the transcript read holding every turn",
  async (t) => {
    const { seen, run, exercise } = await realTaskLab(t);
    seen.handler = scripted(seen, (body, n) =>
      n < 15 ? step.read(body, "src/todo.js") : [changeTodo, writeTest][n - 15]?.(body),
    );
    const result = await run();
    assert.equal(result.stderr, null, result.stderr ?? "");
    finishedRun(result, exercise, 18, 2);
    passed["RT-PATH-03"] = { ...result.facts, transcriptBytes: result.harness.transcriptBytes };
  },
);

realTaskTest(
  "RT-PATH-04: a model that never stops is stopped at 18 calls before the relay",
  async (t) => {
    const { seen, run } = await realTaskLab(t);
    seen.handler = scripted(seen, (body) => step.read(body, "src/todo.js"));
    const { receipt, stderr, patch, facts } = await run();
    assert.match(stderr, /pilot call bound \(18\) reached/);
    assert.equal(seen.requests.length, 18);
    assert.equal(receipt.ledger.calls, 18);
    assert.ok(receipt.calls.every(({ outcome }) => outcome === "settled"));
    assert.equal(receipt.attemptStatus, "cancelled");
    assert.equal(receipt.candidate, null);
    assert.equal(patch, null);
    passed["RT-PATH-04"] = facts;
  },
);

realTaskTest(
  "RT-PATH-05: a slow model at the 360 s dialogue deadline; the attempt's margin under 570 s",
  async (t) => {
    const { seen, run } = await realTaskLab(t);
    // 25 s per call, never done: the guest's 360 s deadline falls inside a call.
    seen.handler = (res) => {
      const turn = toolTurn(`call_slow_${seen.requests.length}`, [
        "read",
        { [fileKey(seen.requests.at(-1).body, "read")]: "src/todo.js" },
      ]);
      res.setHeader("content-type", "text/event-stream");
      res.write(turn[0]);
      const timers = [1, 2, 3, 4].map((at) => setTimeout(() => res.write(turn[0]), at * 5000));
      timers.push(setTimeout(() => res.end(turn.slice(1).join("")), 25000));
      res.on("close", () => timers.forEach(clearTimeout));
    };
    const { receipt, stderr, facts } = await run();
    assert.match(stderr, /pilot dialogue deadline/);
    assert.ok(
      receipt.calls.length >= 12 && receipt.calls.length <= 16,
      String(receipt.calls.length),
    );
    assert.ok(receipt.calls.every(({ outcome }) => outcome === "settled"));
    assert.equal(receipt.attemptStatus, "cancelled");
    passed["RT-PATH-05"] = {
      ...facts,
      marginSeconds: HOST_ATTEMPT_TIMEOUT_MS / 1000 - facts.seconds,
    };
  },
);

// Status, counts, sizes and timings only: no prompt, output, patch, key or capability.
after(async () => {
  if (!REAL_TASK || Object.keys(passed).length !== 5) return;
  const git = (...args) =>
    execFileSync("/usr/bin/git", ["-C", checkout, ...args], { encoding: "utf8" });
  const sha = git("rev-parse", "HEAD").trim();
  const file = path.join(
    checkout,
    `implementation/evidence/e4-local/sandbox/E4_PILOT_PATH_REAL_TASK_LOCAL_${sha.slice(0, 8)}_RESULT.json`,
  );
  const transcripts = ["RT-PATH-01", "RT-PATH-02", "RT-PATH-03"].map(
    (id) => passed[id].transcriptBytes,
  );
  const result = {
    format: "crewmunk-e4-pilot-path-real-task-local-v1",
    scope: "LOCAL/SYNTHETIC",
    transport: "FIXTURE_REQUEST",
    checkout: sha,
    cleanCheckout: git("status", "--porcelain") === "",
    e4ProfileSha256: PROFILE,
    briefSha256: createHash("sha256").update(TASK_BRIEF).digest("hex"),
    exercise: "quality/e4/exercise-fixture",
    transcriptBytes: { worstCase: Math.max(...transcripts), bound: 72000 },
    dialogue: {
      deadlineSeconds: 360,
      attemptSeconds: passed["RT-PATH-05"].seconds,
      hostAttemptSeconds: HOST_ATTEMPT_TIMEOUT_MS / 1000,
      marginSeconds: passed["RT-PATH-05"].marginSeconds,
    },
    cases: passed,
  };
  await writeFile(file, `${JSON.stringify(result, null, 2)}\n`, { flag: "wx" });
  console.log(`pilot-path-local: receipt ${path.relative(checkout, file)}`);
});
