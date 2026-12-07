// PI-GO-PATH, container lab with no Go call: the real Pi path on a fixture relay. A worker socket
// (fakeWorker) hands its run to runPiGoQualification, which stages the pinned Pi runtime and runs
// its default drive: qualify_pi_go.py --relay in the no-network VM, both bridges, the tool screen,
// the Pi lot's ledger and the metered relay, to a loopback "opencode.ai" that answers like a model.
// 01: Pi's edit call under an id the model chose, then "done"; each turn ends with Go's usage-only
// frame, which has no choices. It records the request shape Pi sends. 02 (negative control): the
// model answers "done" without editing.
// Not in specs.txt: it needs the non-repo Pi 1.6.1 build (both pinned digests), Apple Container
// with the Pi image, and the container lock (a few minutes):
// `node quality/pi-go/pi-go-path-local.mjs --pi-package <pi-src>/packages/coding-agent`.
// When both cases pass it writes implementation/evidence/pi-go/PI_GO_PATH_LOCAL_<sha>_RESULT.json.
// R2, `--real-task` instead (E9_PATH_PLAN.md §2.5): the real task on the committed exercise
// fixture's bundle, with the re-qualification brief from the worker's start frame and the
// launcher's default drive. PI-RT-PATH-01: Pi reads todo.js, edits it and writes a test; the
// scope-checked export's digest reaches the server run. 02: Pi writes under .github/ (its tools
// have no path rules): the guest's scope check refuses the export and the attempt is cancelled.
// When both pass it writes implementation/evidence/pi-go/PI_GO_PATH_REAL_TASK_LOCAL_<sha>_RESULT.json.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import nodeTest, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { readExercise } from "../e4/go-pilot-launcher.mjs";
import { HOST_ATTEMPT_TIMEOUT_MS } from "../e4/go-pilot-limits.mjs";
import { requalificationTask } from "../e4/go-pilot-stack.mjs";
import {
  KEY,
  admission,
  assurance,
  done,
  exerciseBundle,
  fakeGo,
  fakeWorker,
  frame,
  privateRoot,
} from "../e4/pilot-fixtures.mjs";
import { PI_RUNTIME, piGoProfile, runPiGoQualification, stagePiRuntime } from "./pi-go-host.mjs";

const USAGE =
  "usage: node quality/pi-go/pi-go-path-local.mjs --pi-package <pi-src>/packages/coding-agent [--real-task]";
let piPackageDir;
let REAL_TASK;
try {
  const { values } = parseArgs({
    options: { "pi-package": { type: "string" }, "real-task": { type: "boolean" } },
  });
  piPackageDir = path.resolve(values["pi-package"]);
  REAL_TASK = values["real-task"] === true;
} catch {
  console.error(USAGE);
  process.exit(2);
}
// The witness cases run without --real-task, the real-task ones with it.
const test = REAL_TASK ? () => {} : nodeTest;
const realTaskTest = REAL_TASK ? nodeTest : () => {};
// The pinned build or nothing: any other tree stops here, before a VM, ledger or relay. The
// staged copy is owner-writable even from the read-only frozen build: no chmod before removal.
const check = await realpath(await mkdtemp(path.join(tmpdir(), "crewmunk-pi-path-check-")));
let refusal;
try {
  stagePiRuntime(piPackageDir, path.join(check, "runtime"));
} catch (error) {
  refusal = error.message;
}
await rm(check, { recursive: true });
if (refusal) {
  console.error(`pi-go-path-local: ${refusal}, not the pinned Pi 1.6.1 runtime; ${USAGE}`);
  process.exit(1);
}

// Go's usage-only final frame: no choices at all.
const usage = (prompt, completion) =>
  frame({
    usage: {
      prompt_tokens: prompt,
      completion_tokens: completion,
      total_tokens: prompt + completion,
      cost: 0,
      opencode: { billing_source: "go", list_cost: 0.002, allowance: 0.003 },
    },
  });
const choice = (delta, finish = null) =>
  frame({ choices: [{ index: 0, delta, finish_reason: finish }] });
const CALL_ID = "call_00_pi_model_chose_this";
// Pi 1.6.1's edit schema (qualify_pi_go.py): the absolute path, then edits[oldText, newText].
const EDIT_ARGUMENTS = JSON.stringify({
  path: "/state/work/witness.py",
  edits: [{ oldText: "    return 17", newText: "    return 23" }],
});
// As a streaming model sends it: the call's arguments in pieces.
const EDIT_TURN = [
  choice({
    role: "assistant",
    tool_calls: [
      { index: 0, id: CALL_ID, type: "function", function: { name: "edit", arguments: "" } },
    ],
  }),
  ...[EDIT_ARGUMENTS.slice(0, 30), EDIT_ARGUMENTS.slice(30, 70), EDIT_ARGUMENTS.slice(70)].map(
    (piece) => choice({ tool_calls: [{ index: 0, function: { arguments: piece } }] }),
  ),
  choice({}, "tool_calls"),
  usage(900, 60),
  done,
];
const toolResult = (body) =>
  body.messages.some(
    (m) => m.role === "assistant" && m.tool_calls?.some((call) => call.id === CALL_ID),
  ) && body.messages.some((m) => m.role === "tool" && m.tool_call_id === CALL_ID);
const DONE_TURN = [
  choice({ role: "assistant", content: "do" }),
  choice({ content: "ne" }),
  choice({}, "stop"),
  usage(1000, 2),
  done,
];
// What Pi sends for the fields the relay bounds, as sent ("absent" when left out); no content.
const shape = ({ body }) => ({
  keys: Object.keys(body).sort(),
  ...Object.fromEntries(
    ["max_tokens", "stream_options", "reasoning_effort", "thinking"].map((key) => [
      key,
      Object.hasOwn(body, key) ? body[key] : "absent",
    ]),
  ),
});

// One admitted run: an E4 root holding the probe binding, the Pi lot root beside it, the worker
// pinning this checkout's Pi profile. answer(body, res) plays the model for each relayed call.
// R2: with an exercise, the real task, on the brief the worker hands.
async function run(t, answer, exercise) {
  const e4Root = await privateRoot(t);
  const parent = path.dirname(e4Root);
  const stateRoot = path.join(parent, "pi-go");
  await mkdir(stateRoot, { mode: 0o700 });
  const { seen, fixture } = await fakeGo(t, stateRoot);
  seen.handler = (res) => {
    res.setHeader("content-type", "text/event-stream");
    answer(seen.requests.at(-1).body, res);
  };
  const worker = await fakeWorker(t, {
    profileSha256: piGoProfile().sha256,
    ...(exercise && { start: { brief: TASK_BRIEF } }),
  });
  const started = Date.now();
  const receipt = await runPiGoQualification(
    {
      socketPath: worker.socketPath,
      stateRoot,
      profileRoot: e4Root,
      piPackageDir,
      runtimeStaging: path.join(parent, "pi-runtime"),
      admission: admission(),
      getKey: () => KEY,
      getCostAssurance: () => assurance(),
      attemptTimeoutMs: HOST_ATTEMPT_TIMEOUT_MS,
      exercise,
    },
    fixture,
  );
  const seconds = Math.round((Date.now() - started) / 1000);
  const harness = await readFile(
    path.join(stateRoot, `pi-go-harness-${worker.runId}.json`),
    "utf8",
  ).then(JSON.parse, () => null);
  const facts = {
    seconds,
    attemptStatus: receipt.attemptStatus ?? receipt.reason,
    calls: receipt.calls?.map(({ outcome }) => outcome),
    reconciliation: receipt.reconciliation,
    passed: harness?.passed,
    failures: harness?.failures,
    declaredTools: harness?.declaredTools,
    requests: seen.requests.map(shape),
  };
  t.diagnostic(JSON.stringify(facts));
  assert.equal(receipt.format, "crewmunk-pi-go-receipt-v1", JSON.stringify(receipt));
  assert.equal(receipt.attemptId, worker.runId);
  assert.equal(receipt.transport, "FIXTURE_REQUEST");
  assert.ok(seconds * 1000 < HOST_ATTEMPT_TIMEOUT_MS);
  const ended = worker.frames.find(({ type }) => type === "finished" || type === "stopped");
  return { receipt, harness, seen, facts, ended, runId: worker.runId };
}

// Each case's facts, once all its assertions held.
const passed = {};

test("PI-GO-PATH-01: Pi's edit reaches the VM through the worker's grants and the metered relay", async (t) => {
  const { receipt, harness, seen, facts } = await run(t, (body, res) => {
    // A call that is neither the opening one nor the edit's follow-up ends the stream unsettled.
    if (!body.messages.some((m) => m.role === "tool")) res.end(EDIT_TURN.join(""));
    else if (toolResult(body)) res.end(DONE_TURN.join(""));
    else res.destroy();
  });
  assert.equal(receipt.attemptStatus, "finished");
  assert.deepEqual(
    receipt.calls.map(({ outcome }) => outcome),
    ["settled", "settled"],
  );
  // Guest bridge = host bridge = ledger = relay = server grants.
  assert.deepEqual(receipt.reconciliation, {
    guestBridgeRequests: 2,
    hostBridgeReceipts: 2,
    ledgerCalls: 2,
    relayRequests: 2,
    serverGrants: 2,
    consistent: true,
  });
  assert.equal(harness.passed, true, harness.failures?.join());
  assert.deepEqual(harness.declaredTools, ["read", "edit"]);
  assert.equal(seen.requests.length, 2);
  assert.ok(toolResult(seen.requests[1].body));
  passed["PI-GO-PATH-01"] = facts;
});

test("PI-GO-PATH-02: a model that answers done without editing leaves the attempt unfinished", async (t) => {
  const { receipt, harness, facts } = await run(t, (_body, res) => res.end(DONE_TURN.join("")));
  assert.equal(receipt.attemptStatus, "cancelled");
  // The recipe's whole result is still kept, with the failed file check.
  assert.equal(harness.passed, false);
  assert.ok(harness.failures.includes("files.targetChangedExactly"), harness.failures.join());
  assert.ok(receipt.calls.length > 0);
  assert.ok(receipt.calls.every(({ outcome }) => outcome === "settled"));
  passed["PI-GO-PATH-02"] = facts;
});

// Status, counts and the request shape only: no prompt, output, key or capability.
after(async () => {
  if (Object.keys(passed).length !== 2) return;
  const checkout = fileURLToPath(new URL("../../", import.meta.url));
  const git = (...args) =>
    execFileSync("/usr/bin/git", ["-C", checkout, ...args], { encoding: "utf8" });
  const sha = git("rev-parse", "HEAD").trim();
  // R2: the real-task cases have their own receipt.
  const kind = REAL_TASK ? "PI_GO_PATH_REAL_TASK_LOCAL" : "PI_GO_PATH_LOCAL";
  const file = path.join(
    checkout,
    `implementation/evidence/pi-go/${kind}_${sha.slice(0, 8)}_RESULT.json`,
  );
  const result = {
    format: REAL_TASK ? "crewmunk-pi-go-path-real-task-local-v1" : "crewmunk-pi-go-path-local-v1",
    scope: "LOCAL/SYNTHETIC",
    transport: "FIXTURE_REQUEST",
    checkout: sha,
    cleanCheckout: git("status", "--porcelain") === "",
    piProfileSha256: piGoProfile().sha256,
    piRuntime: PI_RUNTIME,
    ...(REAL_TASK && {
      briefSha256: createHash("sha256").update(TASK_BRIEF).digest("hex"),
      exercise: "quality/e4/exercise-fixture",
    }),
    cases: passed,
  };
  await writeFile(file, `${JSON.stringify(result, null, 2)}\n`, { flag: "wx" });
  console.log(`pi-go-path-local: receipt ${path.relative(checkout, file)}`);
});

// R2: the real task. The brief is the re-qualification task's, as the server hands it to the host.
const TASK = requalificationTask();
const TASK_BRIEF = JSON.stringify({ criteria: TASK.criteria, deliverable: TASK.deliverable });
// Pi 1.6.1's schemas (qualify_pi_go.py): absolute paths under the repository Pi is given.
const REPO = "/state/work";
const toolTurn = (id, name, args) => {
  const text = JSON.stringify(args);
  return [
    choice({
      role: "assistant",
      tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: "" } }],
    }),
    ...[text.slice(0, 30), text.slice(30)].map((piece) =>
      choice({ tool_calls: [{ index: 0, function: { arguments: piece } }] }),
    ),
    choice({}, "tool_calls"),
    usage(900, 60),
    done,
  ];
};
const READ = ["read", { path: `${REPO}/src/todo.js` }];
const EDIT = [
  "edit",
  {
    path: `${REPO}/src/todo.js`,
    edits: [{ oldText: "done: false }", newText: "done: false, dueDate: null }" }],
  },
];
const WRITE = ["write", { path: `${REPO}/test/due-date.test.js`, content: "// due date\n" }];
// The n-th call's step, then "done"; a step's tool result reaches the next call.
const scripted = (steps) => (body, res) => {
  const n = body.messages.filter((m) => m.role === "assistant").length;
  const next = steps[n];
  res.end((next ? toolTurn(`call_pi_rt_${n}`, ...next) : DONE_TURN).join(""));
};
// A private directory holding the exercise bundle, checked as the launcher checks it.
async function piExercise(t) {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "crewmunk-pi-real-task-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bundled = await exerciseBundle(dir);
  return readExercise(dir, bundled.bundle, bundled.base);
}

realTaskTest(
  "PI-RT-PATH-01: Pi reads, edits and writes; the export's digest reaches the server run",
  async (t) => {
    const exercise = await piExercise(t);
    const { receipt, harness, seen, facts, ended, runId } = await run(
      t,
      scripted([READ, EDIT, WRITE]),
      exercise,
    );
    assert.equal(receipt.attemptStatus, "finished", harness?.failures?.join());
    assert.equal(seen.requests.length, 4);
    assert.ok(receipt.calls.every(({ outcome }) => outcome === "settled"));
    assert.equal(receipt.reconciliation.consistent, true);
    assert.equal(harness.passed, true, harness.failures?.join());
    assert.equal(harness.realTask, true);
    assert.deepEqual(harness.declaredTools, ["read", "edit", "write"]);
    assert.equal(harness.guest.taskSha256, createHash("sha256").update(TASK_BRIEF).digest("hex"));
    const patch = await readFile(
      path.join(path.dirname(exercise.bundle), `candidate-${runId}.patch`),
    );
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
    assert.match(patch.toString(), /^diff --git a\/test\/due-date\.test\.js /m);
    passed["PI-RT-PATH-01"] = facts;
  },
);

realTaskTest(
  "PI-RT-PATH-02: a write under .github/ is refused by the guest's scope check",
  async (t) => {
    const exercise = await piExercise(t);
    const github = ["write", { path: `${REPO}/.github/workflows/ci.yml`, content: "on: push\n" }];
    const { receipt, harness, facts, ended, runId } = await run(
      t,
      scripted([EDIT, github]),
      exercise,
    );
    assert.equal(receipt.attemptStatus, "cancelled");
    assert.equal(harness.passed, false);
    assert.ok(harness.failures.includes("guest.scope: .github"), harness.failures.join());
    assert.equal(harness.candidate, null);
    assert.equal(receipt.candidate, null);
    // The driver's end frame carries every receipt, cancelled ones too: no candidate on the run.
    assert.equal(ended.receipt.attemptStatus, "cancelled");
    assert.equal(ended.receipt.candidate, null);
    await assert.rejects(
      readFile(path.join(path.dirname(exercise.bundle), `candidate-${runId}.patch`)),
      { code: "ENOENT" },
    );
    passed["PI-RT-PATH-02"] = facts;
  },
);
