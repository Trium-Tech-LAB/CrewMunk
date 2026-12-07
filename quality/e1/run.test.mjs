import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import test from "node:test";
import { childTimeoutMs, runRecipe, terminateChild, timedOutError } from "./run.mjs";

test("the child hang guard defaults well above the loaded e1-api run", () => {
  assert.equal(childTimeoutMs({}), 300_000);
});

test("CREWMUNK_E1_CHILD_TIMEOUT_MS overrides the bound", () => {
  assert.equal(childTimeoutMs({ CREWMUNK_E1_CHILD_TIMEOUT_MS: "1500" }), 1500);
});

test("an invalid override is refused instead of silently disabling the guard", () => {
  for (const bad of ["0", "-5", "abc", "", "1.5", "99999999999", "2147483648"]) {
    assert.throws(
      () => childTimeoutMs({ CREWMUNK_E1_CHILD_TIMEOUT_MS: bad }),
      /CREWMUNK_E1_CHILD_TIMEOUT_MS/,
    );
  }
});

test("the timeout failure names the child and says it was the timeout", () => {
  const error = timedOutError("e1-api", 300_000);
  assert.match(error.message, /e1-api/);
  assert.match(error.message, /timeout/i);
  assert.match(error.message, /300 s/);
});

test("the largest setTimeout delay is accepted", () => {
  assert.equal(childTimeoutMs({ CREWMUNK_E1_CHILD_TIMEOUT_MS: "2147483647" }), 2_147_483_647);
});

test("a bad override fails before any resource is created", async () => {
  const before = process.env.CREWMUNK_E1_CHILD_TIMEOUT_MS;
  process.env.CREWMUNK_E1_CHILD_TIMEOUT_MS = "abc";
  try {
    // validateMode passes, then the bound must be refused before the Node/prereq checks.
    await assert.rejects(runRecipe("api"), /CREWMUNK_E1_CHILD_TIMEOUT_MS/);
  } finally {
    if (before === undefined) Reflect.deleteProperty(process.env, "CREWMUNK_E1_CHILD_TIMEOUT_MS");
    else process.env.CREWMUNK_E1_CHILD_TIMEOUT_MS = before;
  }
});

test("terminateChild ends a run whose grandchild ignores SIGTERM and holds the pipe", async () => {
  const grandchild = "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)";
  const parent = `require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(grandchild)}],{stdio:['ignore','inherit','inherit']});process.on('SIGTERM',()=>process.exit(0));setInterval(()=>{},1000)`;
  const child = spawn(process.execPath, ["-e", parent], {
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const closed = new Promise((resolve) => child.once("close", resolve));
  child.stdout.resume();
  child.stderr.resume();
  await new Promise((resolve) => setTimeout(resolve, 500));
  await terminateChild(child);
  const outcome = await Promise.race([
    closed.then(() => "closed"),
    new Promise((resolve) => setTimeout(() => resolve("hung"), 9000)),
  ]);
  if (outcome === "hung") process.kill(-child.pid, "SIGKILL");
  assert.equal(outcome, "closed");
});

test("terminateChild still kills the group when the child already exited on its own", async () => {
  const grandchild = "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)";
  const parent = `require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(grandchild)}],{stdio:['ignore','inherit','inherit']});setTimeout(()=>process.exit(0),200)`;
  const child = spawn(process.execPath, ["-e", parent], {
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const closed = new Promise((resolve) => child.once("close", resolve));
  child.stdout.resume();
  child.stderr.resume();
  await new Promise((resolve) => child.once("exit", resolve));
  await terminateChild(child);
  const outcome = await Promise.race([
    closed.then(() => "closed"),
    new Promise((resolve) => setTimeout(() => resolve("hung"), 9000)),
  ]);
  if (outcome === "hung") process.kill(-child.pid, "SIGKILL");
  assert.equal(outcome, "closed");
});
