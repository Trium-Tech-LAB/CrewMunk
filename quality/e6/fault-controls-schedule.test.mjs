// Self-check for the fault bench's schedule: no container, no build, no clone.
//   node --test quality/e6/fault-controls-schedule.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { isConcurrent, planSchedule, runPool } from "./fault-schedule.mjs";

// `--list` prints each control's id, command and env, before the build and the preflight.
const listed = spawnSync(
  process.execPath,
  [`${import.meta.dirname}/fault-controls-local.mjs`, "--list"],
  {
    encoding: "utf8",
  },
);
assert.equal(listed.status, 0, listed.stderr);
const controls = JSON.parse(listed.stdout);

// Independent oracle: whatever reaches the E3 stack or an E3-style lab may start a container.
const mayUseContainer = (c) =>
  /quality\/e3\/run\.mjs|quality\/e5\/forge|quality\/e6\/(?!fault-)[\w-]+-local\.mjs|restore-local|pi-go-stack-local/.test(
    c.command.join(" "),
  );

test("SCHED-01 no control that may use a container is ever concurrent", () => {
  const { parallel, serial } = planSchedule(controls, 3);
  for (const c of controls.filter(mayUseContainer))
    assert.ok(!isConcurrent(c), `${c.id} may start a container but is concurrent`);
  assert.ok(!parallel.some(mayUseContainer));
  assert.ok(parallel.length > 0 && serial.length > 0, "both phases must exist");
  assert.ok(
    !isConcurrent({ command: ["node", "quality/new-unlisted-lab.mjs"] }),
    "unknown is serial",
  );
  assert.ok(!isConcurrent({ command: ["node", "quality/e3/run.mjs", "api"], env: {} }));
});

test("SCHED-02 concurrency 1 keeps today's serial order, any other splits without loss", () => {
  const one = planSchedule(controls, 1);
  assert.deepEqual(one.parallel, []);
  assert.deepEqual(
    one.serial.map((c) => c.id),
    controls.map((c) => c.id),
  );
  const three = planSchedule(controls, 3);
  assert.equal(three.parallel.length + three.serial.length, controls.length);
  const order = new Map(controls.map((c, i) => [c.id, i]));
  for (const phase of [three.parallel, three.serial])
    assert.deepEqual(
      phase.map((c) => order.get(c.id)),
      phase.map((c) => order.get(c.id)).sort((a, b) => a - b),
    );
});

test("SCHED-03 runPool returns results in input order and never exceeds the limit", async () => {
  let inFlight = 0;
  let peak = 0;
  const items = Array.from({ length: 12 }, (_, i) => i);
  // Later items finish first, so a completion-ordered result would be reversed.
  const out = await runPool(items, 4, async (i) => {
    peak = Math.max(peak, ++inFlight);
    await new Promise((r) => setTimeout(r, (12 - i) * 5));
    inFlight--;
    return i * 10;
  });
  assert.deepEqual(
    out,
    items.map((i) => i * 10),
  );
  assert.ok(peak > 1 && peak <= 4, `peak ${peak}`);
  peak = 0;
  await runPool(items, 1, async () => {
    peak = Math.max(peak, ++inFlight);
    await new Promise((r) => setTimeout(r, 1));
    inFlight--;
  });
  assert.equal(peak, 1);
});

test("SCHED-04 a failing task lets the running ones finish and starts no new one", async () => {
  const started = [];
  const finished = [];
  await assert.rejects(
    runPool([0, 1, 2, 3, 4, 5], 2, async (i) => {
      started.push(i);
      await new Promise((r) => setTimeout(r, 10));
      if (i === 0) throw new Error("boom");
      finished.push(i);
    }),
    /boom/,
  );
  assert.deepEqual(started.slice().sort(), [0, 1], "no task starts after the failure");
  assert.deepEqual(finished, [1], "the task already running is awaited");
});

test("SCHED-05 only an empty env or CREWMUNK_PG_BIN_DIR keeps a listed command concurrent", () => {
  const listed = controls.find(isConcurrent);
  assert.ok(listed);
  assert.ok(isConcurrent({ ...listed, env: undefined }));
  assert.ok(isConcurrent({ ...listed, env: {} }));
  assert.ok(isConcurrent({ ...listed, env: { CREWMUNK_PG_BIN_DIR: "/x" } }));
  assert.ok(!isConcurrent({ ...listed, env: { CREWMUNK_E3_API_FILTER: "x" } }));
  assert.ok(
    !isConcurrent({
      ...listed,
      env: { CREWMUNK_PG_BIN_DIR: "/x", CREWMUNK_GO_PILOT_LABS: "clean" },
    }),
  );
});

test("SCHED-06 a control that detects a hang is serial whatever its command", () => {
  const listed = controls.find(isConcurrent);
  assert.ok(!isConcurrent({ ...listed, detectsHang: true }));
  assert.ok(isConcurrent({ ...listed, detectsHang: false }));
});

test("SCHED-07 exactly the controls read and confirmed to hang opt in to detectsHang", () => {
  assert.deepEqual(
    controls.filter((c) => c.detectsHang).map((c) => c.id),
    // P3 lot C: a Code Mode script past its time limit hangs until the test's own timeout.
    ["go-pilot-driver-busy", "r1-brief-executor", "codemode-time"],
  );
  assert.ok(controls.filter((c) => c.detectsHang).every((c) => !isConcurrent(c)));
});
