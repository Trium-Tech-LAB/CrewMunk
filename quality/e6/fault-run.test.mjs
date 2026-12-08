// Self-check for the fault bench's runner and verdict: no container, no build, no clone.
//   node --test quality/e6/fault-run.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { judge, run } from "./fault-run.mjs";

const sh = (script, options = {}) =>
  run("sh", ["-c", script], { stdio: ["ignore", "pipe", "pipe"], ...options });

test("RUN-01 a child that exited keeps its status when a grandchild holds the pipes", async () => {
  const started = Date.now();
  // spawnSync said: status 0, signal null, ETIMEDOUT. Reading the status from `close` lost it.
  const ran = await sh("echo FAIL x; (sleep 4 &); exit 0", { timeout: 1000 });
  assert.equal(ran.status, 0);
  assert.equal(ran.signal, null);
  assert.equal(ran.error?.code, "ETIMEDOUT");
  assert.match(ran.stdout, /FAIL x/);
  assert.ok(Date.now() - started < 3500, "must not wait for the grandchild");
});

test("RUN-02 a plain run returns its exit code and both streams", async () => {
  const ran = await sh("echo out; echo err >&2; exit 3", { timeout: 5000 });
  assert.deepEqual([ran.status, ran.signal, ran.stdout, ran.stderr], [3, null, "out\n", "err\n"]);
  assert.equal(ran.error, undefined);
});

test("RUN-03 a child past the timeout is killed and says so", async () => {
  const ran = await sh("sleep 30", { timeout: 300 });
  assert.equal(ran.status, null);
  assert.equal(ran.signal, "SIGTERM");
  assert.equal(ran.error?.code, "ETIMEDOUT");
});

test("RUN-04 output past maxBuffer kills the child and fails loudly", async () => {
  const started = Date.now();
  const ran = await sh("exec yes xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx", {
    timeout: 20_000,
    maxBuffer: 1024 * 1024,
  });
  assert.equal(ran.error?.code, "ENOBUFS");
  assert.ok(ran.stdout.length <= 1024 * 1024, "the buffer stops growing");
  assert.ok(Date.now() - started < 10_000, "the child is killed, not run to its timeout");
  assert.equal(judge(ran, [], /x/).detected, false, "an overflow is never detection");
});

const vitestTimeout = [
  " FAIL  test/go-pilot.test.ts > go pilot > GO-PILOT-07 the relay refuses",
  "Error: Test timed out in 5000ms.",
  " × GO-PILOT-07 the relay refuses 5002ms",
].join("\n");

test("JUDGE-01 a test that timed out is not detection", () => {
  assert.equal(
    judge({ status: 1, stdout: vitestTimeout, stderr: "" }, [], /GO-PILOT-07/).detected,
    false,
  );
  const node = "✖ LAUNCH-05 the launcher refuses (1000ms)\n  'test timed out after 1000ms'";
  assert.equal(judge({ status: 1, stdout: node, stderr: "" }, [], /LAUNCH-05/).detected, false);
});

test("JUDGE-02 the rule is otherwise unchanged", () => {
  const failed =
    " FAIL  test/x.test.ts > GO-PILOT-07 the relay refuses\nAssertionError: expected 1 to be 2";
  assert.equal(judge({ status: 1, stdout: failed, stderr: "" }, [], /GO-PILOT-07/).detected, true);
  assert.equal(judge({ status: 0, stdout: failed, stderr: "" }, [], /GO-PILOT-07/).detected, false);
  assert.equal(judge({ status: 1, stdout: failed, stderr: "" }, [], /OTHER-01/).detected, false);
  assert.equal(
    judge({ status: 1, stdout: "ok GO-PILOT-07", stderr: "" }, [], /GO-PILOT-07/).detected,
    false,
  );
  // A timeout elsewhere in the run does not hide a real assertion on the expected case, only a
  // timeout report does: a log line mentioning a deadline is not one.
  const logged = `${failed}\nthe worker gave up after a deadline`;
  assert.equal(judge({ status: 1, stdout: logged, stderr: "" }, [], /GO-PILOT-07/).detected, true);
});

// vitest's default reporter: the × line carries the test, the FAIL block the timeout report.
const block = (name, error) =>
  [
    " ❯ test/go-pilot-executor.test.ts (20 tests | 1 failed) 5090ms",
    `     × ${name} 5004ms`,
    "",
    "⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯",
    "",
    ` FAIL  test/go-pilot-executor.test.ts > go pilot executor socket > ${name}`,
    error,
    " ❯ test/go-pilot-executor.test.ts:619:3",
    "",
    "⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯",
  ].join("\n");
const hung = block(
  "a run refused as already aborted leaves the driver free",
  "Error: Test timed out in 5000ms.",
);
const hang = { detectsHang: true };
const judged = (stdout, expect, options) =>
  judge({ status: 1, stdout, stderr: "" }, [], expect, options);

test("HANG-01 an opted-in control is detected by the timeout of its own expected test", () => {
  assert.equal(judged(hung, /already aborted/, hang).detected, true);
});

test("HANG-02 without the opt-in the same timeout is not detection", () => {
  assert.equal(judged(hung, /already aborted/).detected, false);
  assert.equal(judged(hung, /already aborted/, { detectsHang: false }).detected, false);
});

test("HANG-03 an opted-in control is not detected by another test's timeout", () => {
  const other = block("a different test", "Error: Test timed out in 5000ms.");
  assert.equal(judged(other, /already aborted/, hang).detected, false);
  // The expected test fails by assertion while another one hangs: not the proof it names.
  const both = `${block("a run refused as already aborted leaves the driver free", "AssertionError: expected 1 to be 2")}\n${other}`;
  assert.equal(judged(both, /already aborted/, hang).detected, false);
  // Its own timeout plus another test's: the stray timeout still voids it.
  assert.equal(judged(`${hung}\n${other}`, /already aborted/, hang).detected, false);
});

test("HANG-04 an opted-in control still needs a failing run and a bounded output", () => {
  assert.equal(
    judge({ status: 0, stdout: hung, stderr: "" }, [], /already aborted/, hang).detected,
    false,
  );
  const overflow = { status: null, stdout: hung, stderr: "", error: { code: "ENOBUFS" } };
  assert.equal(judge(overflow, [], /already aborted/, hang).detected, false);
});

// On GitHub runners vitest colours its output (FORCE_COLOR) and adds an `::error` workflow
// command per failed test, which repeats the timeout outside the FAIL block (CI-3).
test("HANG-05 colours and GitHub annotations neither hide nor void an opted-in hang", () => {
  const paint = (text) =>
    text
      .replace(" FAIL ", "\u001b[41m\u001b[1m FAIL \u001b[22m\u001b[49m")
      .replace("×", "\u001b[31m×\u001b[39m");
  const annotation =
    "::error file=/tmp/x/test/go-pilot-executor.test.ts,title=test/go-pilot-executor.test.ts > a run refused as already aborted leaves the driver free,line=619,column=3::Error: Test timed out in 5000ms.%0A";
  assert.equal(judged(`${paint(hung)}\n${annotation}`, /already aborted/, hang).detected, true);
  // The annotation of another test's timeout is still a stray timeout.
  const other = annotation.replace(
    "a run refused as already aborted leaves the driver free",
    "a different test",
  );
  assert.equal(judged(`${paint(hung)}\n${other}`, /already aborted/, hang).detected, true);
  const otherBlock = block("a different test", "Error: Test timed out in 5000ms.");
  assert.equal(
    judged(`${paint(hung)}\n${paint(otherBlock)}`, /already aborted/, hang).detected,
    false,
  );
});

test("JUDGE-03 a Python test that raised on the expected case is detection", () => {
  const raised = [
    "ERROR: test_rt_guest_02_each_scope_check_refuses_by_name (test_real_task.ScopeChecks.test_rt_guest_02_each_scope_check_refuses_by_name) (check='.git')",
    "subprocess.CalledProcessError: Command 'git add' returned non-zero exit status 128.",
    "FAILED (errors=1)",
  ].join("\n");
  const expect = /rt_guest_02.*\(check='\.git'\)$/;
  assert.equal(judged(raised, expect).detected, true);
  assert.equal(judged(raised.replace("'.git'", "'link'"), expect).detected, false);
  assert.equal(judged(`ok ${raised.split("\n")[0].slice(7)}`, expect).detected, false);
});
