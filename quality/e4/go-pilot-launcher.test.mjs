// M2 lot 6, red first: the trusted-host launcher of the real E4 OpenCode Go pilot (HANDOFF_2026-11-27
// part A). It runs from a private copy outside the checkout, starts the pilot stack from the
// checkout and drives each admitted run with the Go key read from the Keychain per call (D15).
// Nothing here reads the real Keychain, starts a container or uses the network: `security` is a
// fake script, the stack a fake worker on the launcher's socket, and Go the loopback fixture.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { GO_PROBE_MARKER, carryLot, consumedGoProbeDigest, openBudget } from "./budget.mjs";
import {
  HOST_ATTEMPT_TIMEOUT_MS,
  REVIEW_WINDOW_MS,
  SERVER_ATTEMPT_TIMEOUT_MS,
} from "./go-pilot-limits.mjs";
import { persistGoProbeReceipt } from "./go-receipt.mjs";
import { checkGoPilotProfile } from "./go-transport.mjs";
import { KEYCHAIN_TIMEOUT_MS } from "./host-guards.mjs";
import {
  KEY,
  MODEL,
  admission,
  assurance,
  client,
  exerciseBundle,
  exerciseCandidate,
  fakeGo,
  installPilotLauncher,
  metered,
  privateRoot,
  rootSnapshot,
  seedProbe,
} from "./pilot-fixtures.mjs";
import { GO_PILOT_QUOTE } from "./relay.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "../..");
const LOOKUP = "find-generic-password -s crewmunk-opencode-go -a crewmunk-go-key -w";
const TMP = await realpath(tmpdir());

async function privateDir(t, prefix = "crewmunk-e4-host-") {
  const dir = await mkdtemp(path.join(TMP, prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

// R2: each install also holds the exercise bundle, which every launch names (args below): each
// test installs once, then builds its argv.
let installed;
async function install(t) {
  const dir = await privateDir(t);
  const launcher = await installPilotLauncher(dir);
  installed = await exerciseBundle(dir);
  return { dir, launcher, exercise: installed, module: await import(pathToFileURL(launcher).href) };
}

// A fake `security`: records its argv, prints the fixture key, exits 0.
async function fakeSecurity(t) {
  const bin = path.join(await privateDir(t, "crewmunk-fake-security-"), "security");
  await writeFile(bin, `#!/bin/sh\nprintf '%s\\n' "$*" >> "$0.calls"\nprintf '%s\\n' '${KEY}'\n`, {
    mode: 0o700,
  });
  const calls = async () =>
    (await readFile(`${bin}.calls`, "utf8").catch(() => "")).split("\n").filter(Boolean);
  return { bin, calls };
}

// The owner's private attestation: the Console review and the cost assurance, mode 0600.
async function attestation(t, value = { admission: admission(), costAssurance: assurance() }) {
  const file = path.join(await privateDir(t, "crewmunk-attest-"), "attestation.json");
  await writeFile(file, JSON.stringify(value), { mode: 0o600 });
  return file;
}

const git = (cwd, ...args) =>
  execFileSync(
    "/usr/bin/git",
    ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args],
    {
      cwd,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: TMP,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_NAME: "fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
        GIT_AUTHOR_DATE: "2026-11-29T00:00:00Z",
        GIT_COMMITTER_DATE: "2026-11-29T00:00:00Z",
      },
    },
  );

// The fake stack: a worker on the launcher's socket that grants every call and starts one run per
// connection, with the server's real deadline (the claim plus 600 s), then the ready line. It
// records the names of the environment it was given and the Iris socket, never other values.
const FAKE_STACK = `import { appendFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
const CAP = 4500000;
const MISMATCH_FIRST = false;
const env = process.env;
const log = (name, value) => appendFileSync(new URL(name, import.meta.url), JSON.stringify(value) + "\\n");
log("./stack.log", { argv: process.argv.slice(2), env: Object.keys(env).sort(), iris: env.CREWMUNK_E4_PILOT_IRIS_SOCKET, memory: env.CREWMUNK_E4_PILOT_IRIS_MEMORY_TESTS });
if (env.FAKE_STACK_FAIL || process.argv[2] !== "e4-pilot") process.exit(3);
const EXIT_AFTER_API_LINE = false;
// As quality/e3/run.mjs: one line right before the pilot API starts.
console.log(JSON.stringify({ event: "e4-pilot-api-starting" }));
if (EXIT_AFTER_API_LINE) process.exit(1);
let connections = 0;
const server = createServer((socket) => {
  connections++;
  log("./connections.log", connections);
  const write = (frame) => !socket.destroyed && socket.write(JSON.stringify(frame) + "\\n");
  let buffer = "";
  socket.setEncoding("utf8");
  socket.on("error", () => {});
  socket.on("data", (chunk) => {
    buffer += chunk;
    for (let at = buffer.indexOf("\\n"); at >= 0; at = buffer.indexOf("\\n")) {
      const frame = JSON.parse(buffer.slice(0, at));
      buffer = buffer.slice(at + 1);
      const { callId, requestId } = frame;
      if (frame.type === "authorize" || frame.type === "recheck") write({ type: "grant", callId, requestId });
      if (frame.type === "outcome") write({ type: "recorded", callId, requestId });
      if (frame.type === "finished" || frame.type === "stopped") socket.end();
    }
  });
  write({ type: "start", runId: randomUUID(), taskKey: "pilot", planHash: "e".repeat(64),
    profileSha256: MISMATCH_FIRST && connections === 1 ? "f".repeat(64) : env.CREWMUNK_E4_PILOT_PROFILE_SHA256,
    gitBaseSha: env.CREWMUNK_E4_PILOT_GIT_BASE_SHA, deadline: Date.now() + 600000,
    brief: '{"criteria":["c"],"deliverable":"d"}' });
});
server.listen(env.CREWMUNK_E4_PILOT_SOCKET, () => console.log(JSON.stringify({
  event: "e4-local-ready", webOrigin: "http://127.0.0.1:4175", fixturePath: "/fake/fixture.json",
  stateRoot: "/fake", contextPath: "/fake/context.json", projectId: randomUUID(),
  accountCapId: randomUUID(), accountCapMicros: CAP,
  ...(env.CREWMUNK_E4_PILOT_IRIS_SOCKET && { irisProjectId: randomUUID() }),
  ...(env.CREWMUNK_E4_PILOT_IRIS_MEMORY_TESTS && { irisRecallProjectId: randomUUID(), irisInjectionProjectId: randomUUID() }), requests: [{ id: randomUUID(), title: "E4 pilot, first run", path: "/first" }, { id: randomUUID(), title: "E4 pilot, second run", path: "/second" }],
})));
process.on("SIGINT", () => server.close(() => process.exit(0)));
`;

// A committed checkout: the fake stack as quality/e3/run.mjs, the harness tree and its baseline.
// R2 review N4: the requalification task a checkout holds, pinned unless a test says otherwise.
const taskText = (status) =>
  JSON.stringify({
    ...JSON.parse(readFileSync(path.join(ROOT, "quality/e4/requalification-task.json"), "utf8")),
    status,
  });

async function fakeCheckout(t, stack = FAKE_STACK, task = taskText("pinned")) {
  const dir = await privateDir(t, "crewmunk-fake-checkout-");
  for (const [file, text] of [
    ["quality/e3/run.mjs", stack],
    ...(task === null ? [] : [["quality/e4/requalification-task.json", task]]),
    ["quality/e4/sandbox/qualify_dispatch_recipe.py", "# fixture harness\n"],
    [
      "implementation/evidence/e4-local/sandbox/QUALIFICATION_RESULT.json",
      await readFile(
        path.join(ROOT, "implementation/evidence/e4-local/sandbox/QUALIFICATION_RESULT.json"),
        "utf8",
      ),
    ],
  ]) {
    await mkdir(path.join(dir, path.dirname(file)), { recursive: true });
    await writeFile(path.join(dir, file), text);
  }
  git(dir, "init", "-q", "--initial-branch=main");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "fixture");
  return dir;
}

const args = ({ checkout, stateRoot, file, iris, memory, exercise = installed }) => [
  ...(exercise ? ["--exercise-bundle", exercise.bundle, "--exercise-base", exercise.base] : []),
  "--checkout",
  checkout,
  "--state-root",
  stateRoot,
  "--attestation",
  file,
  ...(iris ? ["--iris-host-socket", iris] : []),
  ...(memory ? ["--iris-memory-tests"] : []),
];
const lines = async (file) =>
  (await readFile(file, "utf8").catch(() => ""))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
// The names a stack may receive: the launcher's inputs and the plain session variables it has.
const stackEnv = (...inputs) =>
  [
    ...["HOME", "LANG", "LC_ALL", "LOGNAME", "PATH", "TMPDIR", "USER"].filter(
      (name) => name in process.env,
    ),
    "CREWMUNK_E4_PILOT_GIT_BASE_SHA",
    "CREWMUNK_E4_PILOT_PROFILE_SHA256",
    "CREWMUNK_E4_PILOT_SOCKET",
    ...inputs,
  ].sort();
const writeAttestation = (file, review = admission(), cost = assurance()) =>
  writeFile(file, JSON.stringify({ admission: review, costAssurance: cost }), { mode: 0o600 });
// A Console review made now, under its own reference: what the owner writes before a run. The
// owner takes minutes; the 2 ms keep "now" after a run that ended within the same millisecond.
const freshReview = (evidenceRef) => ({ ...admission(Date.now()), evidenceRef });
const writeFresh = async (file, evidenceRef) => {
  await new Promise((resolve) => setTimeout(resolve, 2));
  await writeAttestation(file, freshReview(evidenceRef));
};
// Answers each prompt with the next step; the last one repeats.
const prompts = (steps) => {
  const asked = [];
  return {
    asked,
    confirm: async (info, signal) => {
      asked.push(info.phase);
      await steps[Math.min(asked.length, steps.length) - 1](info, signal);
    },
  };
};
const noKey = () => Promise.reject(new Error("TEST_NO_KEY"));
const refusal = (module, argv, options = {}) =>
  module.startGoPilotHost(argv, { getKey: noKey, ...options }).then(
    async (host) => {
      await host.stop();
      return "STARTED";
    },
    (error) => error.message,
  );

test("reads the Iris launcher's Keychain item through the shared lookup, once per call", async (t) => {
  const { module } = await install(t);
  const guards = await import(pathToFileURL(path.join(here, "host-guards.mjs")).href);
  const iris = await import("./iris-host-launcher.mjs");
  assert.equal(iris.KEYCHAIN_SERVICE, guards.KEYCHAIN_SERVICE);
  assert.equal(iris.KEYCHAIN_ACCOUNT, guards.KEYCHAIN_ACCOUNT);
  const fake = await fakeSecurity(t);
  const getKey = module.keychainKey({ security: fake.bin });
  assert.deepEqual(await fake.calls(), []);
  assert.equal(await getKey(), KEY);
  assert.deepEqual(await fake.calls(), [LOOKUP]);
  const missing = module.keychainKey({ security: path.join(path.dirname(fake.bin), "absent") });
  await assert.rejects(missing(), { message: "E4_HOST_KEY_UNAVAILABLE" });
});

test("reads the owner's attestation as a private file, and the cost assurance again per call", async (t) => {
  const { module } = await install(t);
  const file = await attestation(t);
  const first = await module.readAttestation(file);
  assert.deepEqual(first.costAssurance, assurance());
  const getCostAssurance = module.costAssuranceFrom(file);
  assert.deepEqual(await getCostAssurance(), assurance());
  // Withdrawn by the owner: the next read has no assurance, so the relay refuses the call.
  await rm(file);
  await assert.rejects(getCostAssurance(), { message: "E4_HOST_ATTESTATION_UNREADABLE" });
  const cases = [
    [async (f) => chmod(f, 0o644), "E4_HOST_ATTESTATION_NOT_PRIVATE"],
    [
      async (f) => writeFile(f, `{"admission":"${KEY}`, { mode: 0o600 }),
      "E4_HOST_ATTESTATION_INVALID",
    ],
    [async (f) => writeFile(f, "{}", { mode: 0o600 }), "E4_HOST_ATTESTATION_INVALID"],
  ];
  for (const [spoil, code] of cases) {
    const spoiled = await attestation(t);
    await spoil(spoiled);
    await assert.rejects(module.readAttestation(spoiled), (error) => {
      assert.equal(error.message, code);
      // A parse error quotes the input; only the code leaves the reader.
      assert.doesNotMatch(String(error.stack), /oc_sk_/);
      return true;
    });
  }
});

test("pins the profile to the harness tree and baseline of a clean checkout's commit", async (t) => {
  const { module } = await install(t);
  const checkout = await fakeCheckout(t);
  const profile = await module.pilotProfile(checkout);
  assert.match(profile.profileSha256, /^[0-9a-f]{64}$/);
  assert.equal(profile.gitBaseSha, git(checkout, "rev-parse", "HEAD").trim());
  assert.deepEqual(await module.pilotProfile(checkout), profile);
  // A harness change is another profile once committed, and a dirty checkout is refused.
  const harness = path.join(checkout, "quality/e4/sandbox/qualify_dispatch_recipe.py");
  await writeFile(harness, "# changed harness\n");
  await assert.rejects(module.pilotProfile(checkout), { message: "E4_HOST_CHECKOUT_DIRTY" });
  git(checkout, "commit", "-q", "-am", "change");
  const changed = await module.pilotProfile(checkout);
  assert.notEqual(changed.profileSha256, profile.profileSha256);
  // A commit elsewhere in the tree moves the Git base only.
  await writeFile(path.join(checkout, "README.md"), "unrelated\n");
  git(checkout, "add", "README.md");
  git(checkout, "commit", "-q", "-m", "unrelated");
  const moved = await module.pilotProfile(checkout);
  assert.equal(moved.profileSha256, changed.profileSha256);
  assert.notEqual(moved.gitBaseSha, changed.gitBaseSha);
  // The harness runs whatever its directory holds: an untracked or ignored file there, or a
  // change git was told to hide, is refused like a tracked change.
  const sandbox = path.join(checkout, "quality/e4/sandbox");
  await writeFile(path.join(checkout, ".gitignore"), "*.pyc\n");
  git(checkout, "add", ".gitignore");
  git(checkout, "commit", "-q", "-m", "ignore");
  for (const name of ["json.py", "cache.pyc"]) {
    await writeFile(path.join(sandbox, name), "# planted\n");
    await assert.rejects(module.pilotProfile(checkout), { message: "E4_HOST_CHECKOUT_DIRTY" });
    await rm(path.join(sandbox, name));
  }
  for (const flag of ["--assume-unchanged", "--skip-worktree"]) {
    git(checkout, "update-index", flag, "quality/e4/sandbox/qualify_dispatch_recipe.py");
    await assert.rejects(module.pilotProfile(checkout), { message: "E4_HOST_CHECKOUT_DIRTY" });
    git(
      checkout,
      "update-index",
      flag.replace("--", "--no-"),
      "quality/e4/sandbox/qualify_dispatch_recipe.py",
    );
  }
  assert.equal((await module.pilotProfile(checkout)).profileSha256, moved.profileSha256);
});

test("the dispatch drive hands the relay over stdin and returns the bridges' counts", async (t) => {
  const { module } = await install(t);
  const dir = await privateDir(t);
  const fake = path.join(dir, "fake-recipe.mjs");
  await writeFile(
    fake,
    `let input = "";
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  if (process.argv.includes("--hang")) {
    process.on("SIGINT", () => { console.log(JSON.stringify({ interrupted: true })); process.exit(0); });
    return setInterval(() => {}, 1000);
  }
  console.log(JSON.stringify({ argv: process.argv.slice(2), input, env: Object.keys(process.env).sort(),
    phase: process.env.CREWMUNK_E4_QUEUE_ISOLATION_PHASE, context: process.env.CREWMUNK_E3_CONTEXT_PATH,
    pilotRun: { attemptId: JSON.parse(input).attemptId }, pilotEdit: { modelSteps: 2, completedEdits: 1 },
    onlyWitnessChanged: true,
    pilotBridge: { guestBridgeRequests: 2, hostBridgeReceipts: 2, allDelivered: true } }, null, 2));
});
`,
  );
  const sandbox = {
    baseUrl: "http://127.0.0.1:43123/v1",
    capability: "c".repeat(43),
    attemptId: "00000000-0000-4000-8000-000000000001",
    deadline: Date.now() + 1000,
    signal: new AbortController().signal,
    phase: "second",
    contextPath: "/private/tmp/e3/context.json",
  };
  const results = path.join(dir, "results");
  await mkdir(results, { mode: 0o700 });
  const drive = module.dispatchDrive("/checkout", { command: [process.execPath, fake], results });
  assert.deepEqual(await drive(sandbox), { guestBridgeRequests: 2, hostBridgeReceipts: 2 });
  const saved = path.join(results, `harness-${sandbox.attemptId}.json`);
  assert.equal((await stat(saved)).mode & 0o777, 0o600);
  const result = JSON.parse(await readFile(saved, "utf8"));
  assert.deepEqual(result.argv, [
    "/checkout/quality/e4/sandbox/qualify_dispatch_recipe.py",
    "--workflow-queue",
    "--metered",
    "--pilot",
  ]);
  assert.deepEqual(JSON.parse(result.input), {
    baseUrl: sandbox.baseUrl,
    capability: sandbox.capability,
    attemptId: sandbox.attemptId,
  });
  assert.deepEqual(
    result.env.filter((name) => !name.startsWith("__CF")),
    ["CREWMUNK_E3_CONTEXT_PATH", "CREWMUNK_E4_QUEUE_ISOLATION_PHASE", "HOME", "PATH"],
  );
  assert.deepEqual([result.phase, result.context], ["second", sandbox.contextPath]);
  // An abort interrupts the recipe with SIGINT, so its cleanup still runs; no count is claimed.
  const controller = new AbortController();
  const hanging = module.dispatchDrive("/checkout", {
    command: [process.execPath, fake, "--hang"],
    results,
  })({ ...sandbox, attemptId: "00000000-0000-4000-8000-000000000002", signal: controller.signal });
  setTimeout(() => controller.abort(), 200);
  await assert.rejects(hanging, { message: "E4_HOST_RECIPE_RESULT_INVALID" });
});

test("a refused recipe keeps its stderr tail, private and without the capability", async (t) => {
  const { module } = await install(t);
  const dir = await privateDir(t);
  const fake = path.join(dir, "failing-recipe.mjs");
  // The capability straddles the 4 KiB tail: none of it may survive the cut.
  await writeFile(
    fake,
    `let input = "";
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  const { capability } = JSON.parse(input);
  const last = "\\nAssertionError: model limit\\n";
  process.stderr.write("x".repeat(6000) + capability + "y".repeat(4096 - 20 - last.length) + last);
  process.exit(1);
});
`,
  );
  const results = path.join(dir, "results");
  await mkdir(results, { mode: 0o700 });
  const sandbox = {
    baseUrl: "http://127.0.0.1:43123/v1",
    capability: "k".repeat(43),
    attemptId: "00000000-0000-4000-8000-000000000003",
    deadline: Date.now() + 1000,
    signal: new AbortController().signal,
    phase: "first",
    contextPath: "/private/tmp/e3/context.json",
  };
  const drive = module.dispatchDrive("/checkout", { command: [process.execPath, fake], results });
  await assert.rejects(drive(sandbox), { message: "E4_HOST_RECIPE_RESULT_INVALID" });
  const kept = path.join(results, `harness-${sandbox.attemptId}.stderr`);
  assert.equal((await stat(kept)).mode & 0o777, 0o600);
  const text = await readFile(kept, "utf8");
  assert.match(text, /AssertionError: model limit\n$/);
  assert.ok(text.length <= 4096 && !text.includes("k"));
  // A second refusal of the same attempt keeps the first file and still reports the refusal.
  await assert.rejects(drive(sandbox), { message: "E4_HOST_RECIPE_RESULT_INVALID" });
  assert.equal(await readFile(kept, "utf8"), text);
});

test("refuses before the stack starts and before any key read", async (t) => {
  const { dir, module } = await install(t);
  const fake = await fakeSecurity(t);
  const checkout = await fakeCheckout(t);
  const stateRoot = await privateRoot(t);
  const file = await attestation(t);
  const getKey = module.keychainKey({ security: fake.bin });
  const ok = { checkout, stateRoot, file };
  const cases = [
    [[], "E4_HOST_ARGUMENTS"],
    [args({ ...ok, checkout: "relative" }), "E4_HOST_ARGUMENTS"],
    [args({ ...ok, stateRoot: path.join(checkout, "quality") }), "E4_HOST_STATE_IN_CHECKOUT"],
    [args({ ...ok, stateRoot: path.join(stateRoot, "absent") }), "E4_HOST_STATE_NOT_PRIVATE"],
    [args({ ...ok, file: path.join(stateRoot, "absent.json") }), "E4_HOST_ATTESTATION_UNREADABLE"],
    [args({ ...ok, checkout: dir }), "E4_HOST_CHECKOUT_INVALID"],
    [args({ ...ok, iris: "iris.sock" }), "E4_HOST_ARGUMENTS"],
    // D32 memory tests: an Iris launch only, so the lot closes as for any Iris launch.
    [args({ ...ok, memory: true }), "E4_HOST_ARGUMENTS"],
  ];
  for (const [argv, code] of cases)
    assert.equal(await refusal(module, argv, { getKey }), code, argv.join(" "));
  await writeFile(path.join(checkout, "quality/e3/run.mjs"), "// edited\n");
  assert.equal(await refusal(module, args(ok), { getKey }), "E4_HOST_CHECKOUT_DIRTY");
  // Run from the checkout itself, or from an install another user could reach, it refuses.
  const fromCheckout = await import("./go-pilot-launcher.mjs");
  assert.equal(await refusal(fromCheckout, args(ok)), "E4_HOST_LAUNCHER_IN_CHECKOUT");
  await chmod(dir, 0o750);
  assert.equal(await refusal(module, args(ok)), "E4_HOST_LAUNCHER_NOT_PRIVATE");
  await chmod(dir, 0o700);
  assert.deepEqual(await fake.calls(), []);
  await assert.rejects(stat(path.join(checkout, "quality/e3/stack.log")), { code: "ENOENT" });
});

test("a stack that ends before it is ready refuses without a key read", async (t) => {
  const { dir, module } = await install(t);
  const fake = await fakeSecurity(t);
  const checkout = await fakeCheckout(t, FAKE_STACK.replace("env.FAKE_STACK_FAIL ||", "true ||"));
  const ok = { checkout, stateRoot: await privateRoot(t), file: await attestation(t) };
  const getKey = module.keychainKey({ security: fake.bin });
  assert.equal(await refusal(module, args(ok), { getKey }), "E4_HOST_STACK_FAILED");
  assert.deepEqual(await fake.calls(), []);
  await assert.rejects(stat(path.join(dir, "worker.sock")), { code: "ENOENT" });
});

test("a stack whose account cap is not the D14 EUR 4.50 is stopped before any run", async (t) => {
  const { module } = await install(t);
  const checkout = await fakeCheckout(
    t,
    FAKE_STACK.replace("const CAP = 4500000;", "const CAP = 5000000;"),
  );
  const ok = { checkout, stateRoot: await privateRoot(t), file: await attestation(t) };
  let asked = 0;
  const confirm = async () => {
    asked++;
  };
  assert.equal(await refusal(module, args(ok), { confirm }), "E4_HOST_ACCOUNT_CAP");
  assert.equal(asked, 0);
  assert.deepEqual(await lines(path.join(checkout, "quality/e3/connections.log")), []);
});

// GO-RQ review N3: every E4 launch is a profile qualification (its one-profile stack writes
// qualifiesProfile), so a run that qualifies ends the launch; a second attempt is a new launch.
test("RQ-CAP-02 a qualification launch drives its one admitted run, then ends: no second run is offered", async (t) => {
  const { dir, module } = await install(t);
  const fake = await fakeSecurity(t);
  const checkout = await fakeCheckout(t);
  const stateRoot = await privateRoot(t);
  const file = await attestation(t);
  const go = await fakeGo(t, stateRoot);
  const asked = [];
  const driven = [];
  const signals = process.listenerCount("SIGINT");
  const host = await module.startGoPilotHost(args({ checkout, stateRoot, file }), {
    getKey: module.keychainKey({ security: fake.bin }),
    fixture: go.fixture,
    async confirm({ phase, requests }) {
      asked.push({ phase, request: requests[asked.length].path });
      if (asked.length > 1) assert.fail("RQ-CAP-02 a second run was offered");
      await writeFresh(file, `review-${phase}`);
    },
    async drive({ baseUrl, capability, phase, contextPath }) {
      driven.push({ phase, contextPath });
      const response = await client(baseUrl.replace(/\/v1$/, ""), capability)(metered);
      assert.equal(response.status, 200);
      return { guestBridgeRequests: 1, hostBridgeReceipts: 1 };
    },
  });
  t.after(() => host.stop());
  assert.equal(host.socketPath, path.join(dir, "worker.sock"));
  assert.equal(process.listenerCount("SIGINT"), signals + 1);
  const receipts = await host.attempts;
  assert.deepEqual(asked, [{ phase: "first", request: "/first" }]);
  assert.deepEqual(driven, [{ phase: "first", contextPath: "/fake/context.json" }]);
  assert.equal(receipts.length, 1, "RQ-CAP-02 one run per qualification launch");
  const [receipt] = receipts;
  assert.equal(receipt.attemptStatus, "finished");
  assert.deepEqual(
    receipt.calls.map(({ outcome }) => outcome),
    ["settled"],
  );
  assert.equal(receipt.reconciliation.consistent, true);
  assert.equal(receipt.reconciliation.serverGrants, 1);
  assert.equal(go.seen.requests.length, 1);
  assert.equal(go.seen.requests[0].auth, `Bearer ${KEY}`);
  // One lookup for the run's preflight and one per call: the key is read only when asked.
  assert.deepEqual(await fake.calls(), [LOOKUP, LOOKUP]);
  // The stack got exactly the inputs it needs, by name, and nothing else of the key holder's.
  const [{ argv, env, iris }] = await lines(path.join(checkout, "quality/e3/stack.log"));
  assert.deepEqual(argv, ["e4-pilot"]);
  assert.deepEqual(
    env.filter((name) => !name.startsWith("__CF")),
    stackEnv(),
  );
  assert.equal(iris, undefined);
  assert.equal(await host.stop(), 0);
  assert.equal(process.listenerCount("SIGINT"), signals);
  await assert.rejects(stat(host.socketPath), { code: "ENOENT" });
});

test("a first run that does not qualify ends the pilot: no second run is asked for", async (t) => {
  const { module } = await install(t);
  const checkout = await fakeCheckout(t);
  const stateRoot = await privateRoot(t);
  const file = await attestation(t);
  const go = await fakeGo(t, stateRoot);
  const asked = [];
  const host = await module.startGoPilotHost(args({ checkout, stateRoot, file }), {
    getKey: () => KEY,
    fixture: go.fixture,
    confirm: async ({ phase }) => {
      asked.push(phase);
    },
    // No call at all: a run that made no Go call does not qualify the pilot.
    drive: async () => ({ guestBridgeRequests: 0, hostBridgeReceipts: 0 }),
  });
  t.after(() => host.stop());
  const receipts = await host.attempts;
  assert.deepEqual(asked, ["first"]);
  assert.equal(receipts.length, 1);
  assert.deepEqual(receipts[0].calls, []);
  assert.equal(await host.stop(), 0);
});

test("the server's real deadline leaves room for a 20 s Keychain dialog before the attempt", async (t) => {
  const { module } = await install(t);
  const checkout = await fakeCheckout(t);
  const stateRoot = await privateRoot(t);
  const file = await attestation(t);
  const go = await fakeGo(t, stateRoot);
  let reads = 0;
  const asked = [];
  const host = await module.startGoPilotHost(args({ checkout, stateRoot, file }), {
    // The first read is the run's preflight, between the claim and beginAttempt.
    getKey: async () => {
      if (++reads === 1) await new Promise((resolve) => setTimeout(resolve, KEYCHAIN_TIMEOUT_MS));
      return KEY;
    },
    fixture: go.fixture,
    confirm: async ({ phase }) => {
      asked.push(phase);
    },
    drive: async () => ({ guestBridgeRequests: 0, hostBridgeReceipts: 0 }),
  });
  t.after(() => host.stop());
  const receipts = await host.attempts;
  // The first admission ran: not a stop asked again and driven on a second connection.
  assert.deepEqual(asked, ["first"]);
  assert.deepEqual(await lines(path.join(checkout, "quality/e3/connections.log")), [1]);
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].status, undefined, receipts[0].reason);
  assert.equal(receipts[0].attemptStatus, "finished");
  assert.equal(await host.stop(), 0);
});

test("the review window leaves the attempt, its margin and the run-start key read in 15 minutes", () => {
  assert.ok(HOST_ATTEMPT_TIMEOUT_MS + KEYCHAIN_TIMEOUT_MS + 1000 <= SERVER_ATTEMPT_TIMEOUT_MS);
  assert.equal(REVIEW_WINDOW_MS + KEYCHAIN_TIMEOUT_MS + HOST_ATTEMPT_TIMEOUT_MS + 5000, 900000);
});

test("a stop no new review can lift ends the pilot instead of asking again", async (t) => {
  const { module } = await install(t);
  const checkout = await fakeCheckout(t);
  const stateRoot = await privateRoot(t);
  const file = await attestation(t);
  const go = await fakeGo(t, stateRoot);
  const asked = [];
  const host = await module.startGoPilotHost(args({ checkout, stateRoot, file }), {
    // Another key with the probe's prefix: the probe binding can never match it.
    getKey: () => `${KEY.slice(0, -1)}X`,
    fixture: go.fixture,
    confirm: async ({ phase }) => {
      asked.push(phase);
      if (asked.length > 2) throw new Error("asked again");
    },
    drive: async () => assert.fail("drive must not start"),
  });
  t.after(() => host.stop());
  assert.deepEqual(await host.attempts, []);
  assert.deepEqual(asked, ["first"]);
  assert.equal(go.seen.connections, 0);
  assert.equal(await host.stop(), 0);
});

test("a refusal before a run asks again for that run and uses none of the lot", async (t) => {
  const { module } = await install(t);
  const checkout = await fakeCheckout(
    t,
    FAKE_STACK.replace("const MISMATCH_FIRST = false;", "const MISMATCH_FIRST = true;"),
  );
  const stateRoot = await privateRoot(t);
  const file = await attestation(t);
  const go = await fakeGo(t, stateRoot);
  const firstRun = freshReview("review-first");
  const connected = () => lines(path.join(checkout, "quality/e3/connections.log"));
  const seen = [];
  const { asked, confirm } = prompts([
    // A typo in the file.
    async () => writeFile(file, "{", { mode: 0o600 }),
    // A review older than the window: refused here, before the driver connects.
    async () =>
      writeAttestation(file, {
        ...admission(Date.now() - REVIEW_WINDOW_MS - 5000),
        evidenceRef: "review-old",
      }),
    // A valid review, but the server pins another profile: the driver stops before beginAttempt.
    async () => {
      seen.push((await connected()).length);
      await writeAttestation(file, firstRun);
    },
    async () => {
      seen.push((await connected()).length);
      await writeAttestation(file, firstRun);
    },
  ]);
  const host = await module.startGoPilotHost(args({ checkout, stateRoot, file }), {
    getKey: () => KEY,
    fixture: go.fixture,
    confirm,
    async drive({ baseUrl, capability }) {
      await client(baseUrl.replace(/\/v1$/, ""), capability)(metered);
      return { guestBridgeRequests: 1, hostBridgeReceipts: 1 };
    },
  });
  t.after(() => host.stop());
  const receipts = await host.attempts;
  assert.deepEqual(asked, ["first", "first", "first", "first"]);
  // No connection for the typo or the stale review; one refused by the profile, then the run.
  assert.deepEqual(seen, [0, 1]);
  assert.deepEqual(
    receipts.map(({ attemptStatus, calls }) => [attemptStatus, calls.length]),
    [["finished", 1]],
  );
  // The profile stop began no attempt: the lot counts the run only.
  const { attempts } = JSON.parse(await readFile(path.join(stateRoot, "budget.json"), "utf8"));
  assert.deepEqual(
    attempts.map(({ id }) => id),
    receipts.map(({ attemptId }) => attemptId),
  );
  assert.equal(await host.stop(), 0);
});

test("a harness changed after the launch is refused until the reviewed commit is back", async (t) => {
  const { module } = await install(t);
  const checkout = await fakeCheckout(t);
  const reviewed = git(checkout, "rev-parse", "HEAD").trim();
  const stateRoot = await privateRoot(t);
  const file = await attestation(t);
  const go = await fakeGo(t, stateRoot);
  const harness = path.join(checkout, "quality/e4/sandbox/qualify_dispatch_recipe.py");
  const { asked, confirm } = prompts([
    async () => {
      await writeFile(harness, "# changed after the launch\n");
      git(checkout, "commit", "-q", "-am", "change");
      await writeFresh(file, "review-first");
    },
    async () => {
      git(checkout, "reset", "-q", "--hard", reviewed);
      await writeFresh(file, "review-first-again");
    },
  ]);
  const host = await module.startGoPilotHost(args({ checkout, stateRoot, file }), {
    getKey: () => KEY,
    fixture: go.fixture,
    confirm,
    async drive({ baseUrl, capability }) {
      await client(baseUrl.replace(/\/v1$/, ""), capability)(metered);
      return { guestBridgeRequests: 1, hostBridgeReceipts: 1 };
    },
  });
  t.after(() => host.stop());
  const receipts = await host.attempts;
  assert.deepEqual(asked, ["first", "first"]);
  assert.equal(receipts.length, 1);
  assert.equal(await host.stop(), 0);
});

test("an unexpected failure while it waits stops the stack", async (t) => {
  const { module } = await install(t);
  const checkout = await fakeCheckout(t);
  const signals = process.listenerCount("SIGINT");
  const host = await module.startGoPilotHost(
    args({ checkout, stateRoot: await privateRoot(t), file: await attestation(t) }),
    {
      getKey: noKey,
      confirm: async () => {
        throw new Error("TEST_CONFIRM_BROKEN");
      },
    },
  );
  await assert.rejects(host.attempts, { message: "TEST_CONFIRM_BROKEN" });
  assert.equal(await host.exited, 0);
  assert.equal(process.listenerCount("SIGINT"), signals);
  await assert.rejects(stat(host.socketPath), { code: "ENOENT" });
});

test("with the Iris opt-in the stack gets the Iris host's socket, and never more", async (t) => {
  const { module } = await install(t);
  const checkout = await fakeCheckout(t);
  const iris = path.join(await privateDir(t, "crewmunk-iris-host-"), "iris.sock");
  const host = await module.startGoPilotHost(
    args({ checkout, stateRoot: await privateRoot(t), file: await attestation(t), iris }),
    {
      getKey: noKey,
      confirm: (_, signal) =>
        new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
    },
  );
  assert.match(host.info.irisProjectId, /^[0-9a-f-]{36}$/);
  assert.equal(await host.stop(), 0);
  assert.deepEqual(await host.attempts, []);
  const [{ env, iris: passed, memory }] = await lines(path.join(checkout, "quality/e3/stack.log"));
  assert.deepEqual(
    env.filter((name) => !name.startsWith("__CF")),
    stackEnv("CREWMUNK_E4_PILOT_IRIS_SOCKET"),
  );
  assert.equal(passed, iris);
  // The default Iris launch is unchanged: no D32 memory tests, so no learning and one project.
  assert.equal(memory, undefined);
});

test("D32 memory tests: an explicit opt-in on an Iris launch, one more stack input, the lot closed as for Iris", async (t) => {
  const { module } = await install(t);
  const checkout = await fakeCheckout(t);
  const iris = path.join(await privateDir(t, "crewmunk-iris-host-"), "iris.sock");
  const stateRoot = await privateRoot(t);
  const printed = [];
  const log = t.mock.method(console, "log", (...line) => printed.push(line.join(" ")));
  const host = await module.startGoPilotHost(
    args({ checkout, stateRoot, file: await attestation(t), iris, memory: true }),
    {
      getKey: noKey,
      confirm: (_, signal) =>
        new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
    },
  );
  log.mock.restore();
  assert.equal(await host.stop(), 0);
  assert.deepEqual(await host.attempts, []);
  const [{ env, iris: passed, memory }] = await lines(path.join(checkout, "quality/e3/stack.log"));
  assert.deepEqual(
    env.filter((name) => !name.startsWith("__CF")),
    stackEnv("CREWMUNK_E4_PILOT_IRIS_SOCKET", "CREWMUNK_E4_PILOT_IRIS_MEMORY_TESTS"),
  );
  assert.equal(passed, iris);
  assert.equal(memory, "1");
  const { irisProjectId, irisRecallProjectId, irisInjectionProjectId } = host.info;
  const ready = printed.find((line) => line.startsWith("e4-host: stack ready at "));
  assert.ok(
    ready?.endsWith(
      `; Iris in Chat on project ${irisProjectId}; D32 memory tests on projects R ${irisRecallProjectId} and J ${irisInjectionProjectId}`,
    ),
    ready,
  );
  // The same lot rule as any Iris launch: this launch is the lot's last.
  assert.equal(
    JSON.parse(await readFile(path.join(stateRoot, "iris-launch.json"), "utf8")).format,
    "crewmunk-e4-iris-launch-v1",
  );
  assert.equal(
    await refusal(
      module,
      args({ checkout, stateRoot, file: await attestation(t), iris, memory: true }),
    ),
    "E4_HOST_LOT_CLOSED",
  );
});

// F3 (D32 run, 2026-12-03): an Iris-only launch (D64) serves Chat and drives no pilot run, so it
// shows no pilot prompt to press Enter at; without Iris the flag would only drop the one run.
test("IRIS-ONLY-01/02 an Iris-only launch asks no pilot prompt and drives no run", async (t) => {
  const { module } = await install(t);
  const checkout = await fakeCheckout(t);
  const iris = path.join(await privateDir(t, "crewmunk-iris-host-"), "iris.sock");
  const file = await attestation(t);
  const host = await module.startGoPilotHost(
    [
      ...args({ checkout, stateRoot: await privateRoot(t), file, iris, memory: true }),
      "--iris-only",
    ],
    {
      getKey: noKey,
      confirm: async () => assert.fail("IRIS-ONLY-02 an Iris-only launch showed the pilot prompt"),
    },
  );
  t.after(() => host.stop());
  assert.deepEqual(await host.attempts, []);
  assert.match(host.info.irisRecallProjectId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(await lines(path.join(checkout, "quality/e3/connections.log")), []);
  assert.equal(await host.stop(), 0);
  assert.equal(
    await refusal(module, [
      ...args({ checkout, stateRoot: await privateRoot(t), file }),
      "--iris-only",
    ]),
    "E4_HOST_ARGUMENTS",
    "IRIS-ONLY-01 --iris-only without --iris-host-socket is refused",
  );
});

// The runbooks' E4 and Pi launch commands, as written, pass their launcher's argument check (R2
// made the exercise mandatory). Variables and placeholders become absolute paths, and a cap
// placeholder a cap in range; run from the checkout, each must then stop at the install check.
// Only the runbooks published in this repository: E4_GO_RUNBOOK.md (its E4 and Pi commands) stays
// in the private project dossier, which checks it (owner's choice, 2026-12-07).
test("every runbook launch command passes its launcher's argument check", async () => {
  const launchers = {
    "go-pilot-launcher.mjs": ["./go-pilot-launcher.mjs", "startGoPilotHost", "E4_HOST"],
    "pi-go-launcher.mjs": ["../pi-go/pi-go-launcher.mjs", "startPiGoHost", "PI_HOST"],
  };
  const commands = [];
  for (const doc of ["IRIS_CHAT_REAL_RUN.md"]) {
    const text = readFileSync(path.join(ROOT, "implementation", doc), "utf8").replace(/\\\n/g, " ");
    for (const line of text.split("\n")) {
      const found =
        /node --disable-sigusr1 "[^"]*\/(go-pilot-launcher|pi-go-launcher)\.mjs"(.*)$/.exec(line);
      if (!found) continue;
      const argv = [
        ...found[2]
          .replace(/"<[^>]*>"/g, '"/placeholder"')
          .replace(/<25 (?:to|à) 250>/g, "100")
          .replace(/\$([A-Z_]+)/g, "/$1")
          .matchAll(/"([^"]*)"|(\S+)/g),
      ].map(([, quoted, bare]) => quoted ?? bare);
      commands.push({ doc, launcher: `${found[1]}.mjs`, argv });
    }
  }
  assert.ok(commands.length >= 1, JSON.stringify(commands));
  for (const { doc, launcher, argv } of commands) {
    const [file, start, prefix] = launchers[launcher];
    const module = await import(file);
    const code = await module[start](argv, { getKey: noKey }).then(
      () => "STARTED",
      (error) => error.message,
    );
    assert.equal(code, `${prefix}_LAUNCHER_IN_CHECKOUT`, `${doc}: ${launcher} ${argv.join(" ")}`);
  }
});

// The runbook's launch environment: no NODE_ or DYLD_ variable and no OPENSSL_CONF.
const cleanEnv = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !/^NODE_|^DYLD_|^OPENSSL_CONF$/.test(name)),
);

test("the command line refuses before starting anything and prints only a code", async (t) => {
  const { launcher } = await install(t);
  const cli = (argv, { flags = ["--disable-sigusr1"], env = {} } = {}) =>
    new Promise((resolve) =>
      execFile(
        process.execPath,
        [...flags, launcher, ...argv],
        { env: { ...cleanEnv, ...env }, timeout: 5000 },
        (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr }),
      ),
    );
  const refused = (code) => ({ code: 1, stdout: "", stderr: `e4-host: refused (${code})\n` });
  assert.deepEqual(await cli(["--checkout", "relative"]), refused("E4_HOST_ARGUMENTS"));
  // A key pasted as an argument by mistake is not echoed back.
  assert.deepEqual(await cli([KEY]), refused("ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL"));
  for (const runtime of [
    { flags: [] },
    { flags: ["--disable-sigusr1", "--no-warnings"] },
    { env: { NODE_OPTIONS: "--no-warnings" } },
    { env: { DYLD_FALLBACK_LIBRARY_PATH: TMP } },
    { env: { OPENSSL_CONF: "/absent.cnf" } },
  ]) {
    const { code, stdout, stderr } = await cli([], runtime);
    assert.deepEqual({ code, stdout }, { code: 1, stdout: "" }, JSON.stringify(runtime));
    assert.ok(stderr.split("\n").includes("e4-host: refused (E4_HOST_NODE_RUNTIME)"), stderr);
  }
});

// D50: the lot a launch may spend from, checked before the stack starts and before any key read.
const untilStopped = (_info, signal) =>
  new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
const probeObserved = {
  model: MODEL,
  promptTokens: 68,
  completionTokens: 36,
  costUsd: 0,
  listCostUsd: 0.0000636,
  allowanceUsd: 0.00003816,
  billingSource: "go",
};

test("LAUNCH-01 a root without its carry or a probe bound over TLS is refused before the stack", async (t) => {
  const { module } = await install(t);
  const fake = await fakeSecurity(t);
  const checkout = await fakeCheckout(t);
  const file = await attestation(t);
  const superseded = await privateRoot(t);
  await writeFile(`${superseded}.successor`, "{}", { mode: 0o600 });
  // Carried, then probed on the in-memory fixture: a receipt with no TLS binding.
  const simulated = await privateRoot(t, { seed: false, carry: true });
  const markerBytes = JSON.stringify({
    format: GO_PROBE_MARKER.format,
    status: "consumed",
    createdAt: new Date(GO_PROBE_MARKER.firstAt + 1000).toISOString(),
    bodySha256: GO_PROBE_MARKER.bodySha256,
    sessionId: randomUUID(),
  });
  await writeFile(path.join(simulated, GO_PROBE_MARKER.fileName), markerBytes, { mode: 0o600 });
  persistGoProbeReceipt(simulated, createHash("sha256").update(markerBytes).digest("hex"), {
    status: "RECEIPT_SHAPE_OK",
    attemptConsumed: true,
    admissionGranted: false,
    accountVerifiedByCode: false,
    pilotQualified: false,
    transport: "IN_MEMORY_FIXTURE",
    provenanceVerified: false,
    observed: probeObserved,
  });
  for (const [label, stateRoot] of [
    ["probed, no carry", await privateRoot(t, { carry: false })],
    ["carried, not probed", await privateRoot(t, { seed: false, carry: true })],
    ["claimed by a newer root", superseded],
    ["probe without TLS binding", simulated],
  ])
    assert.equal(
      await refusal(module, args({ checkout, stateRoot, file }), {
        getKey: module.keychainKey({ security: fake.bin }),
        confirm: untilStopped,
      }),
      "E4_HOST_PROBE_UNQUALIFIED",
      label,
    );
  assert.deepEqual(await fake.calls(), []);
  await assert.rejects(stat(path.join(checkout, "quality/e3/stack.log")), { code: "ENOENT" });
});

test("LAUNCH-02 a ledger holding a call of unknown cost is refused before the stack", async (t) => {
  const { module } = await install(t);
  const checkout = await fakeCheckout(t);
  const file = await attestation(t);
  const unknown = await privateRoot(t);
  const ledger = openBudget({ stateRoot: unknown, priceQuote: GO_PILOT_QUOTE });
  const attempt = randomUUID();
  ledger.beginAttempt(attempt);
  // Reserved for Go, then the host stopped: the call's outcome and cost stay unknown.
  ledger.reserve(attempt, { meterGo: true });
  ledger.close();
  assert.equal(
    await refusal(module, args({ checkout, stateRoot: unknown, file }), { confirm: untilStopped }),
    "E4_HOST_LOT_UNKNOWN",
  );
  await assert.rejects(stat(path.join(checkout, "quality/e3/stack.log")), { code: "ENOENT" });
  // A call proved unsent and a call settled by Go at USD 0 leave the lot open.
  const known = await privateRoot(t);
  const settled = openBudget({ stateRoot: known, priceQuote: GO_PILOT_QUOTE });
  const run = randomUUID();
  settled.beginAttempt(run);
  settled.settle(settled.reserve(run, { meterGo: true }), "unsent");
  settled.settle(settled.reserve(run, { meterGo: true }), "completed", probeObserved);
  settled.endAttempt(run, "finished");
  settled.close();
  assert.equal(
    await refusal(module, args({ checkout, stateRoot: known, file }), { confirm: untilStopped }),
    "STARTED",
  );
});

test("LAUNCH-03 a launch that served Iris closes the lot to any later launch", async (t) => {
  const { module } = await install(t);
  const checkout = await fakeCheckout(t);
  const file = await attestation(t);
  const iris = path.join(await privateDir(t, "crewmunk-iris-host-"), "iris.sock");
  const stateRoot = await privateRoot(t);
  const closed = path.join(stateRoot, "iris-launch.json");
  const launch = (extra = {}) =>
    refusal(module, args({ checkout, stateRoot, file, ...extra }), { confirm: untilStopped });
  // Without Iris, a launch leaves the lot open.
  assert.equal(await launch(), "STARTED");
  await assert.rejects(stat(closed), { code: "ENOENT" });
  assert.equal(await launch({ iris }), "STARTED");
  assert.equal((await stat(closed)).mode & 0o777, 0o600);
  assert.equal(JSON.parse(await readFile(closed, "utf8")).format, "crewmunk-e4-iris-launch-v1");
  const stacks = (await lines(path.join(checkout, "quality/e3/stack.log"))).length;
  for (const extra of [{}, { iris }]) assert.equal(await launch(extra), "E4_HOST_LOT_CLOSED");
  assert.equal((await lines(path.join(checkout, "quality/e3/stack.log"))).length, stacks);
});

test("LAUNCH-04 an Iris launch whose stack ends before its API could serve Iris leaves the lot open", async (t) => {
  const { module } = await install(t);
  const file = await attestation(t);
  const iris = path.join(await privateDir(t, "crewmunk-iris-host-"), "iris.sock");
  const launch = async (stateRoot, stack) =>
    refusal(module, args({ checkout: await fakeCheckout(t, stack), stateRoot, file, iris }), {
      confirm: untilStopped,
    });
  // A container, port or database failure: the stack ends before it starts the Iris API.
  const failedEarly = await privateRoot(t);
  const before = FAKE_STACK.replace("env.FAKE_STACK_FAIL ||", "true ||");
  assert.equal(await launch(failedEarly, before), "E4_HOST_STACK_FAILED");
  await assert.rejects(stat(path.join(failedEarly, "iris-launch.json")), { code: "ENOENT" });
  assert.equal(await launch(failedEarly, FAKE_STACK), "STARTED");
  // Once the stack said it starts the API, the lot stays closed, even if it then fails.
  const failedLate = await privateRoot(t);
  const after = FAKE_STACK.replace("EXIT_AFTER_API_LINE = false", "EXIT_AFTER_API_LINE = true");
  assert.equal(await launch(failedLate, after), "E4_HOST_STACK_FAILED");
  assert.equal((await stat(path.join(failedLate, "iris-launch.json"))).mode & 0o777, 0o600);
  assert.equal(await launch(failedLate, FAKE_STACK), "E4_HOST_LOT_CLOSED");
});

test("LAUNCH-05 the pilot stack writes its API line right before it spawns the API", async () => {
  // The launcher's only proof that no API served Iris: quality/e3/run.mjs needs a container to
  // run, so its source is pinned instead. The line is synchronous, unconditional for the pilot,
  // and the statement just before the spawn.
  const source = await readFile(path.join(ROOT, "quality/e3/run.mjs"), "utf8");
  const from = source.indexOf('phase = "api-ready";');
  const spawn = source.indexOf("const api = commands.start(");
  assert.ok(from > 0 && spawn > from);
  assert.match(
    source.slice(from, spawn),
    /^phase = "api-ready";\s*(\/\/[^\n]*\n\s*)*if \(e4Pilot\)\s*writeFileSync\(1, `\$\{JSON\.stringify\(\{ event: "e4-pilot-api-starting" \}\)\}\\n`\);\s*$/,
  );
  assert.equal(source.split('"e4-pilot-api-starting"').length, 2);
});

test("LAUNCH-06 an Iris launch that cannot make its lot file durable starts nothing and leaves the lot open", async (t) => {
  const { module } = await install(t);
  const checkout = await fakeCheckout(t);
  const file = await attestation(t);
  const iris = path.join(await privateDir(t, "crewmunk-iris-host-"), "iris.sock");
  const stateRoot = await privateRoot(t);
  const launch = () =>
    refusal(module, args({ checkout, stateRoot, file, iris }), { confirm: untilStopped });
  // A full disk: the launch file is created, then its fsync fails.
  const probe = await open(file, "r");
  const handles = Object.getPrototypeOf(probe);
  await probe.close();
  const full = t.mock.method(handles, "sync", async () => {
    throw Object.assign(new Error("no space left"), { code: "ENOSPC" });
  });
  try {
    assert.equal(await launch(), "E4_HOST_IRIS_LAUNCH_FAILED");
  } finally {
    full.mock.restore();
  }
  await assert.rejects(stat(path.join(stateRoot, "iris-launch.json")), { code: "ENOENT" });
  await assert.rejects(stat(path.join(checkout, "quality/e3/stack.log")), { code: "ENOENT" });
  assert.equal(await launch(), "STARTED");
});

test("LAUNCH-07 a root carried from a spent root launches; the spent root, once claimed, does not", async (t) => {
  const { module } = await install(t);
  const checkout = await fakeCheckout(t);
  const file = await attestation(t);
  // D64: both attempts its probe left ran 2 calls each, settled at Go zero, and finished.
  const spent = await privateRoot(t);
  const ledger = openBudget({ stateRoot: spent, priceQuote: GO_PILOT_QUOTE });
  for (let run = 0; run < 2; run++) {
    const attempt = randomUUID();
    ledger.beginAttempt(attempt);
    for (let call = 0; call < 2; call++)
      ledger.settle(ledger.reserve(attempt, { meterGo: true }), "completed", probeObserved);
    ledger.endAttempt(attempt, "finished");
  }
  ledger.close();
  const next = path.join(path.dirname(spent), "next");
  await mkdir(next, { mode: 0o700 });
  assert.equal(carryLot({ stateRoot: next, predecessorRoot: spent }).carriedMicros, 1000000);
  await seedProbe(next);
  const launch = (stateRoot) =>
    refusal(module, args({ checkout, stateRoot, file }), { confirm: untilStopped });
  assert.equal(await launch(spent), "E4_HOST_PROBE_UNQUALIFIED");
  assert.equal(await launch(next), "STARTED");
});

// The probe's answer as Go gives it: the pinned text, billed by Go at USD 0.
const PROBE_ANSWER = {
  model: MODEL,
  choices: [
    {
      finish_reason: "stop",
      message: { role: "assistant", content: "function add(a, b) { return a + b; }" },
    },
  ],
  usage: {
    prompt_tokens: 50,
    completion_tokens: 15,
    total_tokens: 65,
    cost: 0,
    opencode: { billing_source: "go", list_cost: 0.00003, allowance: 0.00003 },
  },
};

// An in-memory TLS peer in place of https.request: an authorized socket, then the probe's
// answer. No socket is ever opened.
function inMemoryGo() {
  const seen = { calls: 0, bodies: 0 };
  const request = (_url, _options, callback) => {
    seen.calls++;
    const req = new EventEmitter();
    req.setHeader = () => {};
    req.destroy = () => {};
    req.end = () => {
      seen.bodies++;
      const response = Readable.from([Buffer.from(JSON.stringify(PROBE_ANSWER))]);
      response.statusCode = 200;
      response.headers = { "content-type": "application/json" };
      queueMicrotask(() => callback(response));
    };
    queueMicrotask(() => {
      const socket = Object.assign(new EventEmitter(), { encrypted: true, authorized: true });
      req.emit("socket", socket);
      socket.emit("secureConnect");
    });
    return req;
  };
  return { seen, request };
}

test("PROBE-ENTRY-01 the probe launcher guards the host, carries the lot, probes once and prints no secret", async (t) => {
  const { dir } = await install(t);
  const entry = path.join(dir, "quality/e4/go-probe-launcher.mjs");
  const probe = await import(pathToFileURL(entry).href);
  // The command line: the runtime guard first, then a code only.
  const cli = (flags) =>
    new Promise((resolve) =>
      execFile(
        process.execPath,
        [...flags, entry],
        { env: cleanEnv, timeout: 5000 },
        (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr }),
      ),
    );
  for (const [flags, code] of [
    [[], "E4_HOST_NODE_RUNTIME"],
    [["--disable-sigusr1"], "E4_HOST_ARGUMENTS"],
  ])
    assert.deepEqual(await cli(flags), {
      code: 1,
      stdout: "",
      stderr: `e4-probe: refused (${code})\n`,
    });
  // The Iris launcher's Keychain item, through the shared lookup.
  const fake = await fakeSecurity(t);
  assert.equal(await probe.keychainKey({ security: fake.bin })(), KEY);
  assert.deepEqual(await fake.calls(), [LOOKUP]);

  // A root probed over TLS and never used, and the new roots beside it.
  const predecessor = await privateRoot(t, { carry: false });
  const parent = path.dirname(predecessor);
  // The old root's files and its directory: carrying the lot writes nothing inside it.
  const frozen = async () => ({
    files: await rootSnapshot(predecessor),
    dir: (await stat(predecessor)).mtimeMs,
  });
  const before = await frozen();
  const fresh = async (name, mode = 0o700) => {
    const root = path.join(parent, name);
    await mkdir(root);
    await chmod(root, mode);
    return root;
  };
  const stateRoot = await fresh("next");
  const second = await fresh("other");
  const littered = await fresh("littered");
  await writeFile(path.join(littered, "note.txt"), "", { mode: 0o600 });
  const file = await attestation(t);
  let keyReads = 0;
  const getKey = () => {
    keyReads++;
    return KEY;
  };
  const argv = (values) => Object.entries(values).flatMap(([name, value]) => [`--${name}`, value]);
  const run = (values, entryModule = probe) =>
    entryModule.runGoProbeHost(argv(values), { getKey }).catch((error) => error.message);
  const ok = { "state-root": stateRoot, predecessor, attestation: file };
  for (const [values, code] of [
    [{ ...ok, "state-root": "relative" }, "E4_HOST_ARGUMENTS"],
    [{ ...ok, "state-root": await fresh("shared", 0o750) }, "E4_HOST_STATE_NOT_PRIVATE"],
    [{ ...ok, "state-root": littered }, "E4_HOST_STATE_NOT_EMPTY"],
    [{ ...ok, attestation: path.join(parent, "absent.json") }, "E4_HOST_ATTESTATION_UNREADABLE"],
    [{ ...ok, predecessor: await fresh("unprobed") }, "E4_HOST_CARRY_REFUSED"],
  ])
    assert.equal(await run(values), code, JSON.stringify(values));
  // Run from the checkout itself, it refuses.
  assert.equal(
    await run(ok, await import("./go-probe-launcher.mjs")),
    "E4_HOST_LAUNCHER_IN_CHECKOUT",
  );
  assert.equal(keyReads, 0);
  assert.deepEqual(await readdir(stateRoot), []);

  // The one probe, on the native route with https.request kept in memory.
  const go = inMemoryGo();
  const patch = t.mock.method(https, "request", go.request);
  syncBuiltinESMExports();
  let summary;
  try {
    assert.equal((await import("node:https")).request, https.request);
    summary = await run(ok);
  } finally {
    patch.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(summary, {
    status: "RECEIPT_SHAPE_OK",
    attemptConsumed: true,
    observed: {
      ...probeObserved,
      promptTokens: 50,
      completionTokens: 15,
      listCostUsd: 0.00003,
      allowanceUsd: 0.00003,
    },
    predecessorMarkerSha256: consumedGoProbeDigest(predecessor),
  });
  const review = admission();
  for (const secret of [
    KEY,
    review.keyPrefix,
    review.evidenceRef,
    review.workspaceRef,
    review.memberRef,
  ])
    assert.equal(JSON.stringify(summary).includes(secret), false, secret);
  assert.deepEqual([go.seen.calls, go.seen.bodies, keyReads], [1, 1, 1]);
  assert.deepEqual(await frozen(), before);
  // The pilot's check matches on the same root string only: the receipt is bound to it.
  const check = (root) =>
    checkGoPilotProfile({ stateRoot: root, admission: review, getKey: () => KEY });
  assert.deepEqual(await check(stateRoot), { status: "PROFILE_MATCH", admissionGranted: false });
  const copy = await fresh("copy");
  for (const name of ["go-probe.json", "go-probe-receipt.json"])
    await writeFile(path.join(copy, name), await readFile(path.join(stateRoot, name)), {
      mode: 0o600,
    });
  assert.equal((await check(copy)).reason, "PROFILE_BINDING_FAILED");
  // Never twice: the probed root is no longer empty, and the predecessor has its successor.
  assert.equal(await run(ok), "E4_HOST_STATE_NOT_EMPTY");
  assert.equal(await run({ ...ok, "state-root": second }), "E4_HOST_CARRY_REFUSED");
  assert.deepEqual(await readdir(second), []);
  assert.deepEqual([go.seen.calls, keyReads], [1, 1]);
});

test("E9-LAUNCH-01 --lot e9 drives its run on its root's e9 lot; another lot or Iris is refused first", async (t) => {
  const { module } = await install(t);
  const fake = await fakeSecurity(t);
  const checkout = await fakeCheckout(t);
  const stateRoot = await privateRoot(t);
  const file = await attestation(t);
  const getKey = module.keychainKey({ security: fake.bin });
  const ok = args({ checkout, stateRoot, file });
  // An e9 lot never serves Iris: an Iris launch would close it.
  for (const argv of [
    [...ok, "--lot", "e4"],
    [...ok, "--lot", "pi-go"],
    [
      ...args({ checkout, stateRoot, file, iris: path.join(stateRoot, "iris.sock") }),
      "--lot",
      "e9",
    ],
  ])
    assert.equal(
      await refusal(module, argv, { getKey }),
      "E4_HOST_ARGUMENTS",
      `E9-LAUNCH-01 ${argv.slice(-3).join(" ")}`,
    );
  assert.deepEqual(await fake.calls(), []);
  await assert.rejects(stat(path.join(checkout, "quality/e3/stack.log")), { code: "ENOENT" });
  const go = await fakeGo(t, stateRoot);
  const printed = [];
  t.mock.method(console, "log", (...line) => printed.push(line.join(" ")));
  const host = await module.startGoPilotHost([...ok, "--lot", "e9"], {
    getKey,
    fixture: go.fixture,
    confirm: ({ phase }) => writeFresh(file, `review-${phase}`),
    async drive({ baseUrl, capability }) {
      await client(baseUrl.replace(/\/v1$/, ""), capability)(metered);
      return { guestBridgeRequests: 1, hostBridgeReceipts: 1 };
    },
  });
  t.after(() => host.stop());
  const receipts = await host.attempts;
  assert.deepEqual(
    receipts.map(({ format, lot, attemptStatus }) => [format, lot, attemptStatus]),
    [["crewmunk-e9-receipt-v1", "e9", "finished"]],
    "E9-LAUNCH-01 not its run on the e9 lot",
  );
  const ledger = JSON.parse(await readFile(path.join(stateRoot, "budget.json"), "utf8"));
  assert.deepEqual(
    ledger.attempts.map(({ id }) => id),
    receipts.map(({ attemptId }) => attemptId),
  );
  assert.equal(
    JSON.parse(await readFile(path.join(stateRoot, "budget-lot.json"), "utf8")).format,
    "crewmunk-e9-lot-v1",
  );
  // Each run's summary names the receipt file the e9 lot wrote.
  for (const { attemptId } of receipts)
    assert.ok(
      printed.some((line) => line.endsWith(`receipt e9-receipt-${attemptId}.json`)),
      "E9-LAUNCH-01 the e9 receipt's file not named",
    );
  assert.equal(await host.stop(), 0);
});

test("E9-LAUNCH-03 a root holding the other kind of lot is refused before the stack: no Iris launch closes an e9 lot", async (t) => {
  const { module } = await install(t);
  const checkout = await fakeCheckout(t);
  const file = await attestation(t);
  const iris = path.join(await privateDir(t, "crewmunk-iris-host-"), "iris.sock");
  const e9 = await privateRoot(t);
  openBudget({ stateRoot: e9, lot: "e9" }).close();
  const e4 = await privateRoot(t);
  openBudget({ stateRoot: e4 }).close();
  // The marker names the kind, whatever the ledger's size.
  assert.throws(
    () => module.checkLot(e9),
    /^Error: E4_HOST_LOT_MISMATCH$/,
    "E9-LAUNCH-03 checkLot",
  );
  assert.throws(() => module.checkLot(e4, "e9"), /^Error: E4_HOST_LOT_MISMATCH$/);
  assert.doesNotThrow(() => module.checkLot(e9, "e9"));
  assert.doesNotThrow(() => module.checkLot(e4));
  for (const [argv, label] of [
    [args({ checkout, stateRoot: e9, file, iris }), "an Iris launch on an e9 root"],
    [args({ checkout, stateRoot: e9, file }), "an E4 launch on an e9 root"],
    [[...args({ checkout, stateRoot: e4, file }), "--lot", "e9"], "an e9 launch on an E4 root"],
  ])
    assert.equal(
      await refusal(module, argv, { confirm: untilStopped }),
      "E4_HOST_LOT_MISMATCH",
      `E9-LAUNCH-03 ${label}`,
    );
  await assert.rejects(
    stat(path.join(e9, "iris-launch.json")),
    { code: "ENOENT" },
    "E9-LAUNCH-03 the e9 lot was closed",
  );
  await assert.rejects(stat(path.join(checkout, "quality/e3/stack.log")), { code: "ENOENT" });
});

test("E9-LAUNCH-06 a root an Iris launch closed after this launch's check refuses the next run, asked again", async (t) => {
  const { module } = await install(t);
  const fake = await fakeSecurity(t);
  const checkout = await fakeCheckout(t);
  // A fresh carried root: no marker yet, so an Iris launch could still take it.
  const stateRoot = await privateRoot(t);
  const file = await attestation(t);
  const errors = t.mock.method(console, "error", () => {});
  const asked = [];
  let second;
  const reached = new Promise((resolve) => {
    second = resolve;
  });
  const host = await module.startGoPilotHost(
    [...args({ checkout, stateRoot, file }), "--lot", "e9"],
    {
      getKey: module.keychainKey({ security: fake.bin }),
      async confirm({ phase }, signal) {
        asked.push(phase);
        if (asked.length > 2) assert.fail("E9-LAUNCH-06 asked a third time");
        if (asked.length === 2) {
          second();
          return untilStopped(undefined, signal);
        }
        await writeFresh(file, `review-${phase}`);
        // An Iris launch on the same root, between this launch's check and its first run.
        await writeFile(path.join(stateRoot, "iris-launch.json"), "{}", { mode: 0o600 });
      },
      drive: async () => assert.fail("E9-LAUNCH-06 the drive started"),
    },
  );
  t.after(() => host.stop());
  await Promise.race([reached, host.attempts]);
  assert.deepEqual(asked, ["first", "first"], "E9-LAUNCH-06 the first run was not asked again");
  assert.equal(await host.stop(), 0);
  assert.deepEqual(await host.attempts, []);
  assert.ok(
    errors.mock.calls.some(({ arguments: [line] }) =>
      line.includes("first run not started (E4_HOST_LOT_CLOSED)"),
    ),
    "E9-LAUNCH-06 E4_HOST_LOT_CLOSED not refused",
  );
  await assert.rejects(
    stat(path.join(stateRoot, "budget.json")),
    { code: "ENOENT" },
    "E9-LAUNCH-06 the e9 lot was opened",
  );
  assert.deepEqual(await fake.calls(), [], "E9-LAUNCH-06 the key was read");
});

test("E9-LAUNCH-07 a ledger whose marker a creation crash lost keeps its kind", async (t) => {
  const { module } = await install(t);
  const e9 = await privateRoot(t);
  // The crash: the untouched ledger (seq 1) and its journal are written, the marker is not.
  const budget = openBudget({ stateRoot: e9, lot: "e9" });
  const ledger = await readFile(path.join(e9, "budget.json"));
  const journal = await readFile(path.join(e9, "budget-journal.log"));
  budget.close();
  await rm(path.join(e9, "budget-lot.json"));
  await writeFile(path.join(e9, "budget.json"), ledger);
  await writeFile(path.join(e9, "budget-journal.log"), journal);
  assert.throws(() => module.checkLot(e9), /^Error: E4_HOST_LOT_MISMATCH$/, "E9-LAUNCH-07 e4");
  assert.doesNotThrow(() => module.checkLot(e9, "e9"), "E9-LAUNCH-07 its own kind refused");
  // Its own kind's next open finishes the creation.
  openBudget({ stateRoot: e9, lot: "e9" }).close();
  assert.equal(
    JSON.parse(await readFile(path.join(e9, "budget-lot.json"), "utf8")).format,
    "crewmunk-e9-lot-v1",
  );
  // The other way: an E4 ledger without its marker is no e9 lot.
  const e4 = await privateRoot(t);
  const opened = openBudget({ stateRoot: e4 });
  const e4Ledger = await readFile(path.join(e4, "budget.json"));
  const e4Journal = await readFile(path.join(e4, "budget-journal.log"));
  opened.close();
  await rm(path.join(e4, "budget-lot.json"));
  await writeFile(path.join(e4, "budget.json"), e4Ledger);
  await writeFile(path.join(e4, "budget-journal.log"), e4Journal);
  assert.throws(
    () => module.checkLot(e4, "e9"),
    /^Error: E4_HOST_LOT_MISMATCH$/,
    "E9-LAUNCH-07 e9",
  );
  assert.doesNotThrow(() => module.checkLot(e4));
  // A ledger that does not parse names no kind.
  await writeFile(path.join(e4, "budget.json"), "{");
  for (const lot of ["e4", "e9"])
    assert.throws(() => module.checkLot(e4, lot), /^Error: E4_HOST_LOT_MISMATCH$/, lot);
});

// R2 (E9_PATH_PLAN.md §2.2, launchers): the exercise bundle, the real-task drive and the
// candidate's local commit. The candidates repository is always a temporary directory here.
const BRIEF = '{"criteria":["c"],"deliverable":"d"}';
const BRIEF_SHA256 = createHash("sha256").update(BRIEF).digest("hex");
const bareGit = (dir, ...argv) =>
  execFileSync("/usr/bin/git", ["-C", dir, ...argv], {
    encoding: "utf8",
    env: { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  });

test("RT-LAUNCH-01 the exercise bundle is a private file in the install, verified, at the base", async (t) => {
  const { dir, exercise, module } = await install(t);
  assert.deepEqual(await module.readExercise(dir, exercise.bundle, exercise.base), exercise);
  await chmod(exercise.bundle, 0o400);
  assert.deepEqual(await module.readExercise(dir, exercise.bundle, exercise.base), exercise);
  await chmod(exercise.bundle, 0o600);
  const elsewhere = await privateDir(t, "crewmunk-exercise-elsewhere-");
  const outside = await exerciseBundle(elsewhere);
  const other = path.join(dir, "other.bundle");
  const code = (bundle, base = exercise.base) =>
    module.readExercise(dir, bundle, base).then(
      () => "ACCEPTED",
      (error) => error.message,
    );
  assert.equal(await code(outside.bundle), "E4_HOST_EXERCISE_INVALID", "RT-LAUNCH-01 outside");
  assert.equal(await code("exercise.bundle"), "E4_HOST_EXERCISE_INVALID", "RT-LAUNCH-01 relative");
  assert.equal(
    await code(exercise.bundle, "A".repeat(40)),
    "E4_HOST_EXERCISE_INVALID",
    "RT-LAUNCH-01 base form",
  );
  assert.equal(
    await code(exercise.bundle, "a".repeat(40)),
    "E4_HOST_EXERCISE_BASE",
    "RT-LAUNCH-01 another base",
  );
  await chmod(exercise.bundle, 0o644);
  assert.equal(await code(exercise.bundle), "E4_HOST_EXERCISE_NOT_PRIVATE", "RT-LAUNCH-01 mode");
  await chmod(exercise.bundle, 0o600);
  execFileSync("/bin/ln", [exercise.bundle, other]);
  assert.equal(await code(exercise.bundle), "E4_HOST_EXERCISE_NOT_PRIVATE", "RT-LAUNCH-01 link");
  await rm(other);
  execFileSync("/bin/ln", ["-s", exercise.bundle, other]);
  assert.equal(await code(other), "E4_HOST_EXERCISE_INVALID", "RT-LAUNCH-01 symlink");
  await rm(other);
  await writeFile(other, "not a bundle\n", { mode: 0o600 });
  assert.equal(await code(other), "E4_HOST_EXERCISE_INVALID", "RT-LAUNCH-01 not a bundle");
  await rm(other);
  // A second head not at the base: the bundle is not the pinned base alone.
  const source = await privateDir(t, "crewmunk-exercise-source-");
  git(
    source,
    "-c",
    "protocol.file.allow=always",
    "clone",
    "-q",
    "-b",
    "main",
    exercise.bundle,
    ".",
  );
  git(source, "commit", "-q", "--allow-empty", "-m", "later");
  git(source, "branch", "-q", "base", exercise.base);
  git(source, "bundle", "create", "-q", other, "main", "base");
  await chmod(other, 0o600);
  assert.equal(await code(other), "E4_HOST_EXERCISE_BASE", "RT-LAUNCH-01 two heads");
  // A thin bundle lacks history git verify needs in an empty repository: refused before its heads.
  await rm(other);
  git(source, "bundle", "create", "-q", other, "base..main");
  await chmod(other, 0o600);
  assert.equal(await code(other), "E4_HOST_EXERCISE_INVALID", "RT-LAUNCH-01 thin");
});

test("RT-LAUNCH-02 the real-task drive gives the recipe its task and re-checks the patch", async (t) => {
  const { dir, exercise, module } = await install(t);
  const { patch, candidate } = await exerciseCandidate(exercise);
  const fake = path.join(dir, "fake-real-task-recipe.mjs");
  await writeFile(
    fake,
    `import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
const PATCH = Buffer.from(${JSON.stringify(patch.toString("base64"))}, "base64");
const CANDIDATE = ${JSON.stringify(candidate)};
const flag = process.argv[2];
let input = "";
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  const env = process.env;
  const written = flag === "--tamper" ? Buffer.concat([PATCH, Buffer.from(" ")])
    : flag === "--flip" ? PATCH.map((byte, i) => (i === PATCH.length - 2 ? byte ^ 1 : byte)) : PATCH;
  if (flag !== "--no-patch")
    writeFileSync(env.CREWMUNK_CANDIDATE_PATCH, written, { flag: "wx", mode: flag === "--open" ? 0o644 : 0o600 });
  const brief = flag === "--brief" ? "another" : env.CREWMUNK_TASK_BRIEF;
  console.log(JSON.stringify({ argv: process.argv.slice(2), env: Object.keys(env).sort(),
    task: { brief: env.CREWMUNK_TASK_BRIEF, bundle: env.CREWMUNK_EXERCISE_BUNDLE, base: env.CREWMUNK_EXERCISE_BASE, patch: env.CREWMUNK_CANDIDATE_PATCH },
    pilotRun: { attemptId: JSON.parse(input).attemptId }, scopeChecked: true,
    realTask: { briefSha256: createHash("sha256").update(brief).digest("hex"), modelSteps: 4, completedEdits: 2 },
    candidate: flag === "--files" ? { ...CANDIDATE, files: 1 } : CANDIDATE,
    pilotBridge: { guestBridgeRequests: 4, hostBridgeReceipts: 4, allDelivered: true } }));
});
`,
  );
  const results = path.join(dir, "results");
  await mkdir(results, { mode: 0o700 });
  let n = 0;
  const sandbox = () => ({
    baseUrl: "http://127.0.0.1:43123/v1",
    capability: "c".repeat(43),
    attemptId: `00000000-0000-4000-8000-00000000010${n++}`,
    deadline: Date.now() + 1000,
    signal: new AbortController().signal,
    brief: BRIEF,
    briefSha256: BRIEF_SHA256,
    phase: "first",
    contextPath: "/private/tmp/e3/context.json",
  });
  const drive = (flag) =>
    module.dispatchDrive("/checkout", {
      command: [process.execPath, fake, ...(flag ? [flag] : [])],
      results,
      exercise,
    });
  const run = sandbox();
  assert.deepEqual(await drive()(run), {
    guestBridgeRequests: 4,
    hostBridgeReceipts: 4,
    candidate,
  });
  const result = JSON.parse(await readFile(path.join(results, `harness-${run.attemptId}.json`)));
  assert.deepEqual(result.argv, [
    "/checkout/quality/e4/sandbox/qualify_dispatch_recipe.py",
    "--workflow-queue",
    "--metered",
    "--pilot",
    "--real-task",
  ]);
  const patchFile = path.join(dir, `candidate-${run.attemptId}.patch`);
  assert.deepEqual(result.task, {
    brief: BRIEF,
    bundle: exercise.bundle,
    base: exercise.base,
    patch: patchFile,
  });
  assert.deepEqual(
    result.env.filter((name) => !name.startsWith("__CF")),
    [
      "CREWMUNK_CANDIDATE_PATCH",
      "CREWMUNK_E3_CONTEXT_PATH",
      "CREWMUNK_E4_QUEUE_ISOLATION_PHASE",
      "CREWMUNK_EXERCISE_BASE",
      "CREWMUNK_EXERCISE_BUNDLE",
      "CREWMUNK_TASK_BRIEF",
      "HOME",
      "PATH",
    ],
  );
  assert.deepEqual(await readFile(patchFile), patch);
  // The patch the recipe wrote is re-read here: its digest, size, file count and mode.
  for (const [flag, expected] of [
    ["--tamper", "E4_HOST_CANDIDATE_INVALID"],
    ["--flip", "E4_HOST_CANDIDATE_INVALID"],
    ["--no-patch", "E4_HOST_CANDIDATE_INVALID"],
    ["--open", "E4_HOST_CANDIDATE_INVALID"],
    ["--files", "E4_HOST_CANDIDATE_INVALID"],
    ["--brief", "E4_HOST_RECIPE_RESULT_INVALID"],
  ])
    await assert.rejects(drive(flag)(sandbox()), { message: expected }, `RT-LAUNCH-02 ${flag}`);
  // A real-task drive runs only on the run's brief.
  const { brief: _brief, briefSha256: _sha, ...noBrief } = sandbox();
  await assert.rejects(
    drive()(noBrief),
    { message: "E4_HOST_RECIPE_RESULT_INVALID" },
    "RT-LAUNCH-02 no brief",
  );
});

// A new file in the exercise work tree, with its mode.
const write = (name, mode) => async (work) => {
  await mkdir(path.dirname(path.join(work, name)), { recursive: true });
  await writeFile(path.join(work, name), "on: push\n", { mode });
};

test("RT-LAUNCH-03 a candidate is committed on crewmunk/<runId> in a private repository, never pushed", async (t) => {
  const { dir, exercise, module } = await install(t);
  const { patch, candidate } = await exerciseCandidate(exercise);
  const candidates = path.join(await privateDir(t, "crewmunk-candidates-"), "candidates");
  const runId = "00000000-0000-4000-8000-000000000201";
  const patchFile = path.join(dir, `candidate-${runId}.patch`);
  await writeFile(patchFile, patch, { mode: 0o600 });
  const kept = await module.commitCandidate({ candidates, exercise, runId, candidate });
  assert.equal(kept.branch, `crewmunk/${runId}`);
  assert.equal((await stat(candidates)).mode & 0o777, 0o700);
  assert.equal(bareGit(candidates, "rev-parse", "--is-bare-repository").trim(), "true");
  assert.equal(bareGit(candidates, "remote"), "");
  assert.equal(bareGit(candidates, "rev-parse", `${kept.branch}^`).trim(), exercise.base);
  assert.equal(bareGit(candidates, "rev-parse", kept.branch).trim(), kept.commit);
  assert.deepEqual(
    bareGit(candidates, "diff", "--name-only", exercise.base, kept.branch)
      .split("\n")
      .filter(Boolean),
    ["src/todo.js", "test/due-date.test.js"],
  );
  assert.match(
    bareGit(candidates, "show", `${kept.branch}:src/todo.js`),
    /done: false, dueDate: null \}/,
  );
  // Create-only: the same run is never committed twice, nor a second run over a kept branch.
  const code = (input) =>
    module.commitCandidate(input).then(
      () => "COMMITTED",
      (error) => error.message,
    );
  assert.equal(
    await code({ candidates, exercise, runId, candidate }),
    "E4_HOST_CANDIDATE_EXISTS",
    "RT-LAUNCH-03 twice",
  );
  // A patch that changed after its check, or one that does not apply on the base, is no commit.
  const second = "00000000-0000-4000-8000-000000000202";
  await writeFile(
    path.join(dir, `candidate-${second}.patch`),
    Buffer.concat([patch, Buffer.from("x")]),
    { mode: 0o600 },
  );
  assert.equal(
    await code({ candidates, exercise, runId: second, candidate }),
    "E4_HOST_CANDIDATE_INVALID",
    "RT-LAUNCH-03 changed",
  );
  const third = "00000000-0000-4000-8000-000000000203";
  const broken = Buffer.from(patch.toString().replace("createTodo", "createTask"));
  const brokenCandidate = {
    ...candidate,
    diffSha256: createHash("sha256").update(broken).digest("hex"),
    bytes: broken.length,
  };
  await writeFile(path.join(dir, `candidate-${third}.patch`), broken, { mode: 0o600 });
  assert.equal(
    await code({ candidates, exercise, runId: third, candidate: brokenCandidate }),
    "E4_HOST_CANDIDATE_APPLY",
    "RT-LAUNCH-03 apply",
  );
  assert.throws(() => bareGit(candidates, "rev-parse", "--verify", "-q", `crewmunk/${third}`));
  // R2 review S1: what the patch does on the base is in the guest's scope, whatever its digest.
  const outside = Buffer.from(
    patch.toString().replaceAll("test/due-date.test.js", "../due-date.js"),
  );
  for (const [index, [name, made, expected]] of [
    ["workflow", write(".github/workflows/x.yml", 0o644), "E4_HOST_CANDIDATE_SCOPE"],
    ["executable", write("run.sh", 0o755), "E4_HOST_CANDIDATE_SCOPE"],
    [
      "mode change",
      (work) => chmod(path.join(work, "src/todo.js"), 0o755),
      "E4_HOST_CANDIDATE_SCOPE",
    ],
    [
      "link",
      (work) => symlink("todo.js", path.join(work, "src/alias.js")),
      "E4_HOST_CANDIDATE_SCOPE",
    ],
    [
      "submodule",
      // The directory keeps git add -A from staging the gitlink's removal.
      async (work, git) => {
        await mkdir(path.join(work, "vendor/lib"), { recursive: true });
        git("update-index", "--add", "--cacheinfo", `160000,${exercise.base},vendor/lib`);
      },
      "E4_HOST_CANDIDATE_SCOPE",
    ],
    ["attributes", write(".gitattributes", 0o644), "E4_HOST_CANDIDATE_SCOPE"],
    ["outside the repository", outside, "E4_HOST_CANDIDATE_APPLY"],
  ].entries()) {
    const hostile = Buffer.isBuffer(made)
      ? {
          patch: made,
          candidate: {
            ...candidate,
            diffSha256: createHash("sha256").update(made).digest("hex"),
            bytes: made.length,
          },
        }
      : await exerciseCandidate(exercise, made);
    const run = `00000000-0000-4000-8000-00000000021${index}`;
    await writeFile(path.join(dir, `candidate-${run}.patch`), hostile.patch, { mode: 0o600 });
    assert.equal(
      await code({ candidates, exercise, runId: run, candidate: hostile.candidate }),
      expected,
      `RT-LAUNCH-03 ${name}`,
    );
    assert.throws(() => bareGit(candidates, "rev-parse", "--verify", "-q", `crewmunk/${run}`));
  }
  // A directory that is not the launcher's own private bare repository is refused.
  const shared = await privateDir(t, "crewmunk-candidates-shared-");
  await chmod(shared, 0o755);
  assert.equal(
    await code({ candidates: shared, exercise, runId, candidate }),
    "E4_HOST_CANDIDATES_NOT_PRIVATE",
    "RT-LAUNCH-03 shared",
  );
  const busy = await privateDir(t, "crewmunk-candidates-busy-");
  await writeFile(path.join(busy, "notes.txt"), "mine\n");
  assert.equal(
    await code({ candidates: busy, exercise, runId, candidate }),
    "E4_HOST_CANDIDATES_INVALID",
    "RT-LAUNCH-03 busy",
  );
  bareGit(candidates, "remote", "add", "origin", "https://example.invalid/exercise.git");
  assert.equal(
    await code({ candidates, exercise, runId, candidate }),
    "E4_HOST_CANDIDATES_INVALID",
    "RT-LAUNCH-03 a remote",
  );
  // The default place is the owner's ~/crewmunk-exercise-candidates.
  assert.equal(module.CANDIDATES_DIR, "crewmunk-exercise-candidates");
});

// R2 delta review: the re-check on diff-index lines as git prints them with -z. git refuses to
// stage a .git path, so a commit never shows these: they reach inScope only as lines.
test("RT-LAUNCH-07 the candidate re-check reads paths in any case, printable ASCII only", async (t) => {
  const { module } = await install(t);
  const line = (file, status = "A", modes = "000000 100644") =>
    `:${modes} ${"0".repeat(40)} ${"1".repeat(40)} ${status}\0${file}\0`;
  assert.equal(
    module.inScope(line("src/todo.js", "M", "100644 100644")),
    true,
    "RT-LAUNCH-07 edit",
  );
  for (const [name, file] of [
    ["lower .git", "src/.git/config"],
    ["upper .GIT", "src/.GIT/config"],
    ["mixed .GitHub", ".GitHub/workflows/x.yml"],
    ["tab byte", "src/a\tb.js"],
    ["accented byte", "src/caf\u00e9.js"],
    ["attributes", "src/.GitAttributes"],
    ["modules", ".gitmodules"],
  ])
    assert.equal(module.inScope(line(file)), false, `RT-LAUNCH-07 ${name}`);
});

// R2 review N4: a paid launch (no loopback Go) refuses a requalification task the owner has not
// pinned, before its stack starts; a loopback launch may still run it.
test("RT-LAUNCH-06 a paid launch refuses a requalification task still pending the owner's pin", async (t) => {
  const { module } = await install(t);
  const stateRoot = await privateRoot(t);
  const file = await attestation(t);
  for (const [name, task] of [
    ["pending", taskText("pending-owner-pin")],
    ["missing", null],
    ["unreadable", "{"],
  ]) {
    const checkout = await fakeCheckout(t, FAKE_STACK, task);
    assert.equal(
      await refusal(module, args({ checkout, stateRoot, file })),
      "E4_HOST_TASK_NOT_PINNED",
      `RT-LAUNCH-06 ${name}`,
    );
    await assert.rejects(stat(path.join(checkout, "quality/e3/stack.log")), { code: "ENOENT" });
  }
  const checkout = await fakeCheckout(t, FAKE_STACK, taskText("pending-owner-pin"));
  const go = await fakeGo(t, stateRoot);
  assert.equal(
    await refusal(module, args({ checkout, stateRoot, file }), {
      fixture: go.fixture,
      confirm: (_, signal) =>
        new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
    }),
    "STARTED",
    "RT-LAUNCH-06 loopback",
  );
});

test("RT-LAUNCH-04 a launch names the exercise, and its finished run's candidate is committed", async (t) => {
  const { dir, exercise, module } = await install(t);
  const checkout = await fakeCheckout(t);
  const stateRoot = await privateRoot(t);
  const file = await attestation(t);
  const ok = { checkout, stateRoot, file };
  for (const [argv, expected] of [
    [args({ ...ok, exercise: null }), "E4_HOST_ARGUMENTS"],
    [
      args({ ...ok, exercise: { ...exercise, base: "" } })
        .slice(0, 2)
        .concat(args({ ...ok, exercise: null })),
      "E4_HOST_ARGUMENTS",
    ],
    [args({ ...ok, exercise: { ...exercise, base: "a".repeat(40) } }), "E4_HOST_EXERCISE_BASE"],
  ])
    assert.equal(await refusal(module, argv), expected, `RT-LAUNCH-04 ${argv.join(" ")}`);
  await assert.rejects(stat(path.join(checkout, "quality/e3/stack.log")), { code: "ENOENT" });
  const go = await fakeGo(t, stateRoot);
  const candidates = path.join(await privateDir(t, "crewmunk-candidates-"), "candidates");
  const { patch, candidate } = await exerciseCandidate(exercise);
  const briefs = [];
  const host = await module.startGoPilotHost(args(ok), {
    getKey: () => KEY,
    fixture: go.fixture,
    candidates,
    async confirm({ phase }) {
      await writeFresh(file, `review-${phase}`);
    },
    async drive({ baseUrl, capability, attemptId, brief, briefSha256 }) {
      briefs.push([brief, briefSha256]);
      const response = await client(baseUrl.replace(/\/v1$/, ""), capability)(metered);
      assert.equal(response.status, 200);
      await writeFile(path.join(dir, `candidate-${attemptId}.patch`), patch, { mode: 0o600 });
      return { guestBridgeRequests: 1, hostBridgeReceipts: 1, candidate };
    },
  });
  t.after(() => host.stop());
  const receipts = await host.attempts;
  assert.equal(receipts.length, 1);
  assert.deepEqual(briefs, [[BRIEF, BRIEF_SHA256]]);
  for (const receipt of receipts) {
    assert.equal(receipt.attemptStatus, "finished");
    assert.deepEqual(receipt.candidate, candidate);
    assert.equal(
      bareGit(candidates, "rev-parse", `crewmunk/${receipt.attemptId}^`).trim(),
      exercise.base,
    );
  }
  assert.equal(bareGit(candidates, "remote"), "");
  assert.equal(await host.stop(), 0);
});

// D82: a finished task run as this host keeps it: its receipt in the lot, its patch beside the
// bundle and its candidate committed in the candidates repository.
async function finishedParent(t, { dir, exercise, module }, receiptOver = {}) {
  const stateRoot = await privateRoot(t);
  const candidates = path.join(await privateDir(t, "crewmunk-candidates-"), "candidates");
  const { patch, candidate } = await exerciseCandidate(exercise);
  const parentRunId = randomUUID();
  await writeFile(path.join(dir, `candidate-${parentRunId}.patch`), patch, { mode: 0o600 });
  const kept = await module.commitCandidate({
    candidates,
    exercise,
    runId: parentRunId,
    candidate,
  });
  await writeFile(
    path.join(stateRoot, `go-pilot-receipt-${parentRunId}.json`),
    JSON.stringify({
      attemptId: parentRunId,
      attemptStatus: "finished",
      candidate,
      ...receiptOver,
    }),
    { mode: 0o600 },
  );
  return { stateRoot, candidates, parentRunId, kept, candidate };
}
const checkStart = (parentRunId, deadline = Date.now() + 9 * 60000) => ({
  runId: randomUUID(),
  deadline,
  check: { parentRunId, family: "unit", title: "Le total reste juste" },
});

test("D82-LAUNCH-01 a check run starts on its task run's committed candidate, or not at all", async (t) => {
  const installation = await install(t);
  const { dir, exercise, module } = installation;
  const parent = await finishedParent(t, installation);
  const runs = new Map();
  const prepare = module.prepareCheck({
    stateRoot: parent.stateRoot,
    exercise,
    candidates: parent.candidates,
    runs,
  });
  const start = checkStart(parent.parentRunId);
  const { attemptTimeoutMs, exercise: checked } = await prepare(start);
  // The check's 9 minutes less the run-start key read and the margin.
  assert.ok(attemptTimeoutMs <= 9 * 60000 - KEYCHAIN_TIMEOUT_MS - 2000, `${attemptTimeoutMs}`);
  assert.ok(attemptTimeoutMs > 9 * 60000 - KEYCHAIN_TIMEOUT_MS - 4000, `${attemptTimeoutMs}`);
  assert.deepEqual(checked, {
    bundle: path.join(dir, `check-${start.runId}.bundle`),
    base: parent.kept.commit,
  });
  assert.equal((await stat(checked.bundle)).mode & 0o777, 0o600);
  assert.deepEqual(runs.get(start.runId), checked);
  // The check bundle holds main only, at the committed candidate, whose parent is the base.
  const empty = await privateDir(t, "crewmunk-check-verify-");
  bareGit(empty, "init", "-q", "--bare");
  assert.deepEqual(
    bareGit(empty, "bundle", "list-heads", checked.bundle).trim().split("\n").sort(),
    [`${parent.kept.commit} HEAD`, `${parent.kept.commit} refs/heads/main`],
  );
  const refusedWith = (promise) =>
    promise.then(
      () => "PREPARED",
      (error) => error.message,
    );
  // A task run's start, a run this host never finished, a deadline the check cannot use.
  assert.equal(
    await refusedWith(prepare({ ...start, runId: randomUUID(), check: undefined })),
    "E4_HOST_CHECK_EXPECTED",
  );
  assert.equal(
    await refusedWith(prepare(checkStart(randomUUID()))),
    "E4_HOST_CANDIDATE_UNAVAILABLE",
  );
  assert.equal(
    await refusedWith(prepare(checkStart(parent.parentRunId, Date.now() + 60000))),
    "E4_HOST_CHECK_DEADLINE_TOO_SHORT",
  );
  // A receipt that is not a finished task run's with this candidate.
  for (const over of [
    { attemptStatus: "cancelled" },
    { candidate: null },
    { check: { exitCode: 0 } },
    { candidate: { ...parent.candidate, baseSha: "a".repeat(40) } },
  ]) {
    const other = await finishedParent(t, installation, over);
    const label = `D82-LAUNCH-01 ${JSON.stringify(over).slice(0, 60)}`;
    assert.equal(
      await refusedWith(
        module.prepareCheck({ ...other, exercise, runs })(checkStart(other.parentRunId)),
      ),
      "E4_HOST_CANDIDATE_UNAVAILABLE",
      label,
    );
  }
  // A candidate branch moved to another tree, or a patch changed beside the bundle.
  const moved = await finishedParent(t, installation);
  const tree = bareGit(moved.candidates, "rev-parse", `${exercise.base}^{tree}`).trim();
  const other = execFileSync(
    "/usr/bin/git",
    ["-C", moved.candidates, "commit-tree", tree, "-p", exercise.base, "-m", "other"],
    {
      encoding: "utf8",
      env: {
        PATH: "/usr/bin:/bin",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "x",
        GIT_AUTHOR_EMAIL: "x@example.invalid",
        GIT_COMMITTER_NAME: "x",
        GIT_COMMITTER_EMAIL: "x@example.invalid",
      },
    },
  ).trim();
  bareGit(moved.candidates, "update-ref", `refs/heads/crewmunk/${moved.parentRunId}`, other);
  assert.equal(
    await refusedWith(
      module.prepareCheck({ ...moved, exercise, runs })(checkStart(moved.parentRunId)),
    ),
    "E4_HOST_CANDIDATE_UNAVAILABLE",
  );
  const changed = await finishedParent(t, installation);
  await writeFile(path.join(dir, `candidate-${changed.parentRunId}.patch`), "x", {
    mode: 0o600,
  }).catch(() => {});
  await rm(path.join(dir, `candidate-${changed.parentRunId}.patch`));
  assert.equal(
    await refusedWith(
      module.prepareCheck({ ...changed, exercise, runs })(checkStart(changed.parentRunId)),
    ),
    "E4_HOST_CANDIDATE_UNAVAILABLE",
  );
  // No refused check leaves a bundle behind.
  assert.deepEqual(
    (await readdir(dir)).filter((name) => name.startsWith("check-")),
    [`check-${start.runId}.bundle`],
  );
});

test("D82-LAUNCH-02 a task run's drive suggests its check; a check run's drive runs its test in the sandbox", async (t) => {
  const installation = await install(t);
  const { dir, exercise, module } = installation;
  const parent = await finishedParent(t, installation);
  const runs = new Map();
  const start = checkStart(parent.parentRunId);
  const { exercise: checked } = await module.prepareCheck({
    stateRoot: parent.stateRoot,
    exercise,
    candidates: parent.candidates,
    runs,
  })(start);
  // The agent's test, on the committed candidate.
  const { patch, candidate } = await exerciseCandidate(checked, async (work) => {
    await writeFile(path.join(work, "test/check.test.js"), 'import test from "node:test";\n');
  });
  const fake = path.join(dir, "fake-check-recipe.mjs");
  await writeFile(
    fake,
    `import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
const PATCH = Buffer.from(${JSON.stringify(patch.toString("base64"))}, "base64");
const CANDIDATE = ${JSON.stringify(candidate)};
let input = "";
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  const env = process.env;
  writeFileSync(env.CREWMUNK_CANDIDATE_PATCH, PATCH, { flag: "wx", mode: 0o600 });
  console.log(JSON.stringify({ pilotRun: { attemptId: JSON.parse(input).attemptId }, scopeChecked: true,
    task: { bundle: env.CREWMUNK_EXERCISE_BUNDLE, base: env.CREWMUNK_EXERCISE_BASE },
    realTask: { briefSha256: createHash("sha256").update(env.CREWMUNK_TASK_BRIEF).digest("hex"), completedEdits: 1 },
    candidate: CANDIDATE, pilotBridge: { guestBridgeRequests: 2, hostBridgeReceipts: 2, allDelivered: true } }));
});
`,
  );
  const results = path.join(dir, "results");
  await mkdir(results, { mode: 0o700 });
  const seen = [];
  const recette = async (input) => {
    seen.push(input);
    return {
      exitCode: 0,
      durationMs: 1200,
      resources: { cpus: 2, memoryMiB: 1024, network: "none" },
    };
  };
  const sandbox = {
    baseUrl: "http://127.0.0.1:43123/v1",
    capability: "c".repeat(43),
    attemptId: start.runId,
    deadline: Date.now() + 1000,
    signal: new AbortController().signal,
    brief: BRIEF,
    briefSha256: BRIEF_SHA256,
    phase: "check",
    contextPath: "/private/tmp/e3/context.json",
    check: start.check,
  };
  const checkDrive = module.dispatchDrive("/checkout", {
    command: [process.execPath, fake],
    results,
    exercise: checked,
    recette,
  });
  assert.deepEqual(await checkDrive(sandbox), {
    guestBridgeRequests: 2,
    hostBridgeReceipts: 2,
    candidate,
    check: {
      exitCode: 0,
      durationMs: 1200,
      resources: { cpus: 2, memoryMiB: 1024, network: "none" },
    },
  });
  const result = JSON.parse(await readFile(path.join(results, `harness-${start.runId}.json`)));
  assert.deepEqual(result.task, { bundle: checked.bundle, base: checked.base });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].bundle, checked.bundle);
  assert.equal(seen[0].base, checked.base);
  assert.deepEqual(seen[0].patch, patch);
  assert.equal(seen[0].runId, start.runId);
  assert.equal(seen[0].outputFile, path.join(results, `check-${start.runId}.out`));
  // A task run's drive, with the opt-in, suggests the one unit check; without it, none.
  const taskRun = { ...sandbox, attemptId: randomUUID(), phase: "first", check: undefined };
  const suggesting = module.dispatchDrive("/checkout", {
    command: [process.execPath, fake],
    results,
    exercise: checked,
    suggest: true,
    recette: () => assert.fail("a task run runs no test"),
  });
  const reported = await suggesting(taskRun);
  assert.deepEqual(reported.extraChecks, [module.SUGGESTED_CHECK]);
  assert.equal(reported.check, undefined);
  assert.equal(module.SUGGESTED_CHECK.family, "unit");
  assert.ok(Buffer.byteLength(module.SUGGESTED_CHECK.title) <= 200);
});

test("D82-LAUNCH-03 --extra-checks: the stack is told, and the server's check of a finished run is driven on its candidate", async (t) => {
  const { dir, exercise, module } = await install(t);
  // The fake stack's second connection is the check of the first run, as the server sends it.
  const stack = FAKE_STACK.replace(
    "let connections = 0;",
    "let connections = 0; let parentRunId;",
  ).replace(
    `  write({ type: "start", runId: randomUUID(), taskKey: "pilot", planHash: "e".repeat(64),`,
    `  const runId = randomUUID();
  if (connections === 1) parentRunId = runId;
  socket.on("data", (chunk) => { for (const line of chunk.split("\\n").filter(Boolean)) { const f = JSON.parse(line); if (f.type === "finished" || f.type === "stopped") log("./finished.log", f); } });
  write({ type: "start", runId, taskKey: "pilot", planHash: "e".repeat(64),
    ...(connections > 1 && { check: { parentRunId, family: "unit", title: "Le total reste juste" } }),`,
  );
  const checkout = await fakeCheckout(t, stack);
  const stateRoot = await privateRoot(t);
  const file = await attestation(t);
  const go = await fakeGo(t, stateRoot);
  const candidates = path.join(await privateDir(t, "crewmunk-candidates-"), "candidates");
  const { patch, candidate } = await exerciseCandidate(exercise);
  const asked = [];
  const refusals = [];
  const error = console.error;
  console.error = (...items) => refusals.push(items.join(" "));
  t.after(() => {
    console.error = error;
  });
  const host = await module.startGoPilotHost(
    [...args({ checkout, stateRoot, file }), "--extra-checks"],
    {
      getKey: () => KEY,
      fixture: go.fixture,
      candidates,
      async confirm({ phase }) {
        asked.push(phase);
        // The task run's review does not cover the check: the owner reviews again, then one check
        // runs and the owner stops the launch.
        if (asked.length > 3) {
          await host.stop();
          return;
        }
        if (asked.length !== 2) await writeFresh(file, `review-${asked.length}`);
      },
      async drive({ baseUrl, capability, attemptId, check, exercise: checked }) {
        const response = await client(baseUrl.replace(/\/v1$/, ""), capability)(metered);
        assert.equal(response.status, 200);
        if (!check) {
          await writeFile(path.join(dir, `candidate-${attemptId}.patch`), patch, { mode: 0o600 });
          return {
            guestBridgeRequests: 1,
            hostBridgeReceipts: 1,
            candidate,
            extraChecks: [module.SUGGESTED_CHECK],
          };
        }
        const test = await exerciseCandidate(checked, async (work) => {
          await writeFile(path.join(work, "test/check.test.js"), "// check\n");
        });
        await writeFile(path.join(dir, `candidate-${attemptId}.patch`), test.patch, {
          mode: 0o600,
        });
        return {
          guestBridgeRequests: 1,
          hostBridgeReceipts: 1,
          candidate: test.candidate,
          check: {
            exitCode: 0,
            durationMs: 900,
            resources: { cpus: 2, memoryMiB: 1024, network: "none" },
          },
        };
      },
    },
  );
  const receipts = await host.attempts;
  assert.deepEqual(
    // macOS adds __CF_USER_TEXT_ENCODING to every process, as the other stack checks allow.
    (await lines(path.join(checkout, "quality/e3/stack.log")))[0].env.filter(
      (name) => !name.startsWith("__CF"),
    ),
    stackEnv("CREWMUNK_E4_PILOT_EXTRA_CHECKS"),
  );
  assert.equal(receipts.length, 2);
  const [task, check] = receipts;
  assert.equal(task.attemptStatus, "finished");
  assert.equal(check.attemptStatus, "finished");
  assert.deepEqual(check.check, {
    parentRunId: task.attemptId,
    family: "unit",
    testSha256: check.candidate.diffSha256,
    exitCode: 0,
    durationMs: 900,
    resources: { cpus: 2, memoryMiB: 1024, network: "none" },
  });
  // The task run's suggestion reached the server with its receipt; the check's test is committed
  // on the task run's candidate, and its bundle is gone.
  const finished = await lines(path.join(checkout, "quality/e3/finished.log"));
  assert.deepEqual(finished[0].extraChecks, [module.SUGGESTED_CHECK]);
  assert.equal(finished[1].receipt.check.exitCode, 0);
  assert.equal(
    bareGit(candidates, "rev-parse", `crewmunk/${check.attemptId}^`).trim(),
    bareGit(candidates, "rev-parse", `crewmunk/${task.attemptId}`).trim(),
  );
  assert.deepEqual(
    (await readdir(dir)).filter((name) => name.startsWith("check-")),
    [],
  );
  assert.deepEqual(asked, ["first", "check", "check", "check"]);
  assert.deepEqual(
    refusals.filter((line) => line.includes("check not started")),
    ["e4-host: check not started (E4_HOST_REVIEW_REUSED); fix it, then press Enter again"],
  );
  await host.stop();
});
