import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { GO_PROBE_MARKER, openBudget } from "./budget.mjs";
const quote = { currency: "EUR", maxChargeMicros: 100000, source: "http-recipe-fixed-upper-bound" };
async function setup(t, options = {}) {
  const parent = await realpath(await mkdtemp(path.join(tmpdir(), "crewmunk-e4-budget-")));
  const root = path.join(parent, "state");
  await mkdir(root, { mode: 0o700 });
  const budget = openBudget({ stateRoot: root, priceQuote: quote, ...options });
  t.after(async () => {
    budget.close();
    await rm(parent, { recursive: true });
  });
  return { budget, root };
}
test("a reserved call is durable before a caller may perform an external effect", async (t) => {
  const { budget, root } = await setup(t);
  const id = randomUUID();
  budget.beginAttempt(id);
  budget.reserve(id);
  const saved = JSON.parse(await readFile(path.join(root, "budget.json"), "utf8"));
  assert.equal(saved.calls.length, 1);
  assert.equal(saved.reservedMicros, 100000);
  assert.equal(saved.calls[0].status, "reserved");
  assert.equal((await stat(path.join(root, "budget.json"))).mode & 0o777, 0o600);
});
test("unknown or unbounded prices refuse reservation without creating a call", async (t) => {
  for (const priceQuote of [
    null,
    { ...quote, maxChargeMicros: null },
    { ...quote, maxChargeMicros: -1 },
    { ...quote, currency: "USD" },
  ]) {
    const { budget } = await setup(t, { priceQuote });
    const id = randomUUID();
    budget.beginAttempt(id);
    assert.throws(() => budget.reserve(id), /PRICE_UNKNOWN/);
    assert.equal(budget.snapshot().calls.length, 0);
    budget.close();
  }
});
test("the twentieth call is refused after the unrecorded 21 Nov trigger and failed outcomes consume reservations", async (t) => {
  const { budget } = await setup(t);
  const a = randomUUID();
  budget.beginAttempt(a);
  for (let i = 0; i < 19; i++) {
    const call = budget.reserve(a);
    budget.settle(call, "failed");
  }
  assert.throws(() => budget.reserve(a), /CALL_LIMIT/);
  assert.equal(budget.snapshot().calls.length, 19);
});
test("a reservation that would cross five euros is rejected before an effect", async (t) => {
  const { budget } = await setup(t, { priceQuote: { ...quote, maxChargeMicros: 300000 } });
  const id = randomUUID();
  budget.beginAttempt(id);
  for (let i = 0; i < 16; i++) budget.settle(budget.reserve(id), "completed");
  assert.throws(() => budget.reserve(id), /BUDGET_LIMIT/);
  assert.equal(budget.snapshot().reservedMicros, 4800000);
});
test("one active attempt, at most three durable attempts after the 21 Nov trigger and no reused identities", async (t) => {
  const { budget } = await setup(t);
  const first = randomUUID();
  budget.beginAttempt(first);
  assert.throws(() => budget.beginAttempt(randomUUID()), /ATTEMPT_ACTIVE/);
  budget.endAttempt(first, "finished");
  assert.throws(() => budget.beginAttempt(first), /ATTEMPT_REUSED/);
  for (let i = 0; i < 2; i++) {
    const id = randomUUID();
    budget.beginAttempt(id);
    budget.endAttempt(id, "finished");
  }
  assert.throws(() => budget.beginAttempt(randomUUID()), /ATTEMPT_LIMIT/);
});
test("a concurrent owner and malformed or changed durable state refuse instead of resetting", async (t) => {
  const { budget, root } = await setup(t);
  assert.throws(() => openBudget({ stateRoot: root, priceQuote: quote }));
  budget.close();
  await writeFile(path.join(root, "budget.json"), "{}", { mode: 0o600 });
  assert.throws(() => openBudget({ stateRoot: root, priceQuote: quote }), /STATE_INVALID/);
});
test("restart of a legacy budget without a Go marker preserves used budget and closes the old attempt without replaying a reserved call", async (t) => {
  const { budget, root } = await setup(t);
  const old = randomUUID();
  budget.beginAttempt(old);
  budget.reserve(old);
  budget.close();
  const file = path.join(root, "budget.json");
  const legacy = JSON.parse(await readFile(file, "utf8"));
  legacy.probeMarkerSha256 = undefined;
  await writeFile(file, JSON.stringify(legacy));
  const next = openBudget({ stateRoot: root, priceQuote: quote });
  assert.equal(next.snapshot().reservedMicros, 100000);
  assert.equal(next.snapshot().calls[0].status, "interrupted");
  assert.throws(() => next.reserve(old), /ATTEMPT_CLOSED/);
  const id = randomUUID();
  next.beginAttempt(id);
  next.reserve(id);
  assert.equal(next.snapshot().calls.length, 2);
  next.close();
});
test("an orphaned Go receipt refuses fresh budget initialization without rewriting evidence", async (t) => {
  const parent = await realpath(await mkdtemp(path.join(tmpdir(), "crewmunk-e4-budget-")));
  const root = path.join(parent, "state");
  await mkdir(root, { mode: 0o700 });
  t.after(() => rm(parent, { recursive: true }));
  const file = path.join(root, "go-probe-receipt.json");
  await writeFile(file, "{}", { mode: 0o600 });
  assert.throws(() => openBudget({ stateRoot: root, priceQuote: quote }), /STATE_INVALID/);
  assert.deepEqual(await readdir(root), ["go-probe-receipt.json"]);
  assert.deepEqual(await readdir(parent), ["state"]);
  assert.equal(await readFile(file, "utf8"), "{}");
});
test("a stale owner lock is not stolen after its process is killed", async (t) => {
  const { spawn } = await import("node:child_process");
  const parent = await realpath(await mkdtemp(path.join(tmpdir(), "crewmunk-e4-crash-")));
  const root = path.join(parent, "state");
  await mkdir(root, { mode: 0o700 });
  t.after(() => rm(parent, { recursive: true }));
  const module = new URL("./budget.mjs", import.meta.url).href;
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import {openBudget} from ${JSON.stringify(module)};openBudget({stateRoot:process.argv[1],priceQuote:${JSON.stringify(quote)}});process.send({ready:true});setInterval(()=>{},1000);`,
      root,
    ],
    { stdio: ["ignore", "ignore", "ignore", "ipc"] },
  );
  t.after(() => {
    if (child.exitCode === null) child.kill("SIGKILL");
  });
  const { once } = await import("node:events");
  await once(child, "message");
  const closed = once(child, "close");
  child.kill("SIGKILL");
  await closed;
  assert.throws(() => openBudget({ stateRoot: root, priceQuote: quote }));
});

test("the trusted tariff is pinned even if its caller later mutates the original object", async (t) => {
  const priceQuote = { ...quote };
  const { budget } = await setup(t, { priceQuote });
  const id = randomUUID();
  budget.beginAttempt(id);
  priceQuote.maxChargeMicros = 1;
  budget.reserve(id);
  assert.equal(budget.snapshot().reservedMicros, 100000);
});

test("the consumed 27 Nov probe and the 21 Nov trigger leave the pilot two attempts and eighteen calls", async (t) => {
  const parent = await realpath(await mkdtemp(path.join(tmpdir(), "crewmunk-e4-budget-")));
  const root = path.join(parent, "state");
  await mkdir(root, { mode: 0o700 });
  const marker = {
    format: GO_PROBE_MARKER.format,
    status: "consumed",
    bodySha256: GO_PROBE_MARKER.bodySha256,
    sessionId: randomUUID(),
    createdAt: "2026-11-27T09:50:56.000Z",
  };
  await writeFile(path.join(root, GO_PROBE_MARKER.fileName), JSON.stringify(marker), {
    mode: 0o600,
  });
  const budget = openBudget({ stateRoot: root, priceQuote: quote });
  t.after(async () => {
    budget.close();
    await rm(parent, { recursive: true });
  });
  const a = randomUUID();
  budget.beginAttempt(a);
  for (let i = 0; i < 18; i++) budget.settle(budget.reserve(a), "failed");
  assert.throws(() => budget.reserve(a), /CALL_LIMIT/);
  budget.endAttempt(a, "finished");
  const b = randomUUID();
  budget.beginAttempt(b);
  budget.endAttempt(b, "finished");
  assert.throws(() => budget.beginAttempt(randomUUID()), /ATTEMPT_LIMIT/);
});
