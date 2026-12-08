// Running one fault control's command and judging its output.
import { spawn } from "node:child_process";

// spawnSync's result (status, signal, stdout, stderr, error) without blocking the other controls:
// the status is the child's own exit status, error is ETIMEDOUT past `timeout` and ENOBUFS past
// `maxBuffer` bytes (the child is killed in both cases).
export function run(command, args, { timeout, maxBuffer = 256 * 1024 * 1024, ...options }) {
  return new Promise((resolve) => {
    const out = { status: null, signal: null, stdout: "", stderr: "" };
    const child = spawn(command, args, options);
    let timer;
    let size = 0;
    let exited = false;
    let aborted = false;
    const end = () => {
      clearTimeout(timer);
      resolve(out);
    };
    const abort = (code) => {
      out.error ??= Object.assign(new Error(`${command} ${code}`), { code });
      if (exited) return end();
      aborted = true;
      child.kill();
      clearTimeout(timer);
      // A child that ignores SIGTERM, or a grandchild holding the pipes, must not hold the bench.
      timer = setTimeout(() => {
        out.signal ??= "SIGTERM";
        end();
      }, 5_000);
    };
    const collect = (key) => (chunk) => {
      if (aborted) return;
      size += Buffer.byteLength(chunk);
      if (size > maxBuffer) return abort("ENOBUFS");
      out[key] += chunk;
    };
    child.stdout?.setEncoding("utf8").on("data", collect("stdout"));
    child.stderr?.setEncoding("utf8").on("data", collect("stderr"));
    child.on("error", (error) => {
      out.error = error;
      end();
    });
    // The status comes from `exit`: `close` waits for pipes a grandchild may still hold.
    child.on("exit", (status, signal) => {
      exited = true;
      Object.assign(out, { status, signal });
      if (aborted) end();
    });
    child.on("close", end);
    if (timeout) timer = setTimeout(() => abort("ETIMEDOUT"), timeout);
  });
}

/**
 * Detection: the command failed and a failure line names the expected case. A timeout report or
 * an overflow is the machine being slow, not the guard being caught, unless the control opts in
 * with detectsHang (its guarded property is "no deadlock") and every timeout belongs to the FAIL
 * block of the expected test.
 */
export function judge(ran, processLogs, expect, { detectsHang = false } = {}) {
  const output = [ran.stdout, ran.stderr, ...processLogs].join("\n");
  // Only failure lines count: a passing test whose name matches is not detection. Judged without
  // colours, and without GitHub workflow commands (`::error ...`): on a GitHub runner vitest
  // repeats each failure there, outside its FAIL block, which the block itself already reports.
  const lines = output
    .replace(sgr, "")
    .split("\n")
    .filter((line) => !line.startsWith("::"));
  const failures = lines.filter((line) => failure.test(line));
  // Each timeout report is owned by the FAIL header above it, up to the next ⎯ rule.
  let owner = null;
  const stray = [];
  for (const line of lines) {
    if (/^\s*FAIL\s/.test(line)) owner = line;
    else if (/^\s*⎯/.test(line)) owner = null;
    else if (timeoutReport.test(line) && !(detectsHang && owner !== null && expect.test(owner)))
      stray.push(line);
  }
  const inconclusive = ran.error?.code === "ENOBUFS" || stray.length > 0;
  const detected = ran.status !== 0 && !inconclusive && failures.some((line) => expect.test(line));
  return { output, failures, detected };
}
// ANSI colour codes (SGR), built from a string so the source holds no control character.
const sgr = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
const timeoutReport = /\b(?:Test|Hook|test) timed out (?:in|after) \d+ ?ms/;
// Python unittest reports a test that raised as `ERROR: <test> (<subtest>)`, as vitest reports one
// under FAIL: on Linux, git refuses a nested .git with an error where macOS's git skips it.
const failure = new RegExp(`×|FAIL|AssertionError|!==|^ERROR: |${timeoutReport.source}`);
