// D65 and E9_PATH_PLAN.md §2.1, red first: the `e9` ledger kind, E9's own counted envelope of
// EUR 25 for both harnesses in one probe-bound root. Its first root carries from the run-day E4
// root, so it takes that root's one exclusive `.successor` claim; the E4 chain's money is recorded
// in the carry, never counted; an e9 predecessor's is. The `e4` and `pi-go` kinds are unchanged:
// their suites (lot-carry, budget, pi-go-lot) run as they were. Temporary roots only; no key, no
// network.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { runPiGoAttempt } from "../pi-go/pi-go-host.mjs";
import { carryLot, lotCarry, lotCostKnown, openBudget } from "./budget.mjs";
import { runGoPilotDriver } from "./go-pilot-driver.mjs";
import { checkLot } from "./go-pilot-launcher.mjs";
import * as limits from "./go-pilot-limits.mjs";
import { GO_MODEL, GO_RELAY_LIMITS } from "./go-usage.mjs";
import {
  KEY,
  admission,
  assurance,
  client,
  fakeGo,
  fakeWorker,
  privateRoot,
  rootSnapshot,
  seedProbe,
  serverAuthority,
} from "./pilot-fixtures.mjs";
import { GO_PILOT_QUOTE, createRelay } from "./relay.mjs";

const E9_MICROS = 25000000;
const CALL = GO_PILOT_QUOTE.maxChargeMicros;
// A settled Go call at zero cost, its fields as long as they get: the ledger's size bound.
const usage = {
  model: "deepseek-v4.1-flash",
  promptTokens: 32768,
  completionTokens: 512,
  costUsd: 0,
  listCostUsd: 0.000123456789012345,
  allowanceUsd: 0.000123456789012345,
  billingSource: "go-plus",
};
const open = (stateRoot, lot) => openBudget({ stateRoot, priceQuote: GO_PILOT_QUOTE, lot });

// Attempts of `perAttempt` calls each, every call settled by Go at zero, every attempt finished.
function spend(stateRoot, lot, calls, perAttempt = 18) {
  const ledger = open(stateRoot, lot);
  try {
    for (let left = calls; left > 0; left -= perAttempt) {
      const attempt = randomUUID();
      ledger.beginAttempt(attempt);
      for (let call = 0; call < Math.min(left, perAttempt); call++)
        ledger.settle(
          ledger.reserve(attempt, {
            requestKey: randomUUID(),
            fingerprint: "f".repeat(64),
            meterGo: true,
          }),
          "completed",
          usage,
        );
      ledger.endAttempt(attempt, "finished");
    }
    return ledger.snapshot();
  } finally {
    ledger.close();
  }
}

// A new root beside `predecessor`, carried from it and probed, as the probe launcher makes it.
async function successor(predecessor, name) {
  const root = path.join(path.dirname(predecessor), name);
  await mkdir(root, { mode: 0o700 });
  const carry = carryLot({ stateRoot: root, predecessorRoot: predecessor });
  await seedProbe(root);
  return { root, carry };
}

// The run-day root: an E4 lot whose two attempts ran `calls` calls, so it carries their money.
async function runDay(t, calls = 2) {
  const root = await privateRoot(t);
  spend(root, "e4", calls, Math.ceil(calls / 2));
  return root;
}

test("E9-LOT-01 a real e9 lot needs its carry and its probe, and keeps its own kind", async (t) => {
  // A probed root never carried, and a carried root never probed: neither opens an e9 ledger.
  for (const root of [
    await privateRoot(t, { carry: false }),
    await privateRoot(t, { seed: false, carry: true }),
  ]) {
    const before = await rootSnapshot(root);
    assert.throws(() => open(root, "e9"), /STATE_INVALID/, "E9-LOT-01 a carry or a probe missing");
    assert.deepEqual(await rootSnapshot(root), before);
  }
  // Carried from the run-day root: it holds that root's one claim, so no second chain starts.
  const day = await runDay(t);
  const { root: e9 } = await successor(day, "e9-go");
  const claim = JSON.parse(await readFile(`${day}.successor`, "utf8"));
  assert.equal(claim.successorRoot, e9);
  await mkdir(path.join(path.dirname(day), "e9-other"), { mode: 0o700 });
  assert.throws(
    () => carryLot({ stateRoot: path.join(path.dirname(day), "e9-other"), predecessorRoot: day }),
    /STATE_INVALID/,
    "E9-LOT-01 a second chain carried from the run-day root",
  );
  const ledger = open(e9, "e9");
  ledger.close();
  assert.equal(
    JSON.parse(await readFile(path.join(e9, "budget-lot.json"), "utf8")).format,
    "crewmunk-e9-lot-v1",
  );
  // Once opened as e9, never as e4 or pi-go; an E4 lot never as e9.
  assert.throws(() => open(e9, "e4"), /STATE_INVALID/);
  assert.throws(() => open(e9, "pi-go"), /STATE_INVALID/);
  const e4 = await privateRoot(t);
  open(e4, "e4").close();
  assert.throws(() => open(e4, "e9"), /STATE_INVALID/, "E9-LOT-01 an E4 lot opened as e9");
});

test("E9-LOT-06 an e9 lot never opens on a root an Iris launch closed, fresh or already open", async (t) => {
  const { root: e9 } = await successor(await runDay(t), "e9-go");
  const closed = path.join(e9, "iris-launch.json");
  // Fresh: an Iris launch took the root while the e9 run waited for the owner's admission.
  await writeFile(closed, "{}", { mode: 0o600 });
  const before = await rootSnapshot(e9);
  assert.throws(() => open(e9, "e9"), /STATE_INVALID/, "E9-LOT-06 a fresh root closed by Iris");
  assert.deepEqual(await rootSnapshot(e9), before, "E9-LOT-06 a refused open wrote");
  // Already open: the same.
  await rm(closed);
  open(e9, "e9").close();
  await writeFile(closed, "{}", { mode: 0o600 });
  assert.throws(() => open(e9, "e9"), /STATE_INVALID/, "E9-LOT-06 an open lot closed by Iris");
  // An E4 lot may be the Iris launch's own: it still opens.
  const e4 = await privateRoot(t);
  await writeFile(path.join(e4, "iris-launch.json"), "{}", { mode: 0o600 });
  open(e4, "e4").close();
});

test("E9-LOT-02 the E4 chain's money is recorded in the carry, never counted; no 21 Nov hold", async (t) => {
  // Eighteen calls of the E4 lot: with its 21 Nov hold, an E4 successor would have nothing left.
  const day = await runDay(t, 18);
  const { root: e9, carry } = await successor(day, "e9-go");
  assert.equal(carry.carriedMicros, 18 * CALL, "E9-LOT-02 the E4 chain's money is not recorded");
  assert.deepEqual(lotCarry(e9), carry);
  const ledger = spend(e9, "e9", 100);
  assert.equal(ledger.unrecordedTriggerHoldMicros, 0, "E9-LOT-02 the E4 trigger hold counted");
  assert.equal(ledger.reservedMicros, E9_MICROS, "E9-LOT-02 the E4 chain's money counted");
  assert.equal(lotCostKnown(e9, "e9"), true);
});

test("E9-LOT-03 the EUR 25 cap and the 101st call are refused before anything is written", async (t) => {
  const day = await runDay(t);
  const { root: e9 } = await successor(day, "e9-go");
  // 100 calls over six attempts: the probe is the 101st call of the envelope, never a ledger one.
  const spent = spend(e9, "e9", 100);
  assert.equal(spent.calls.length, 100);
  // The ledger outgrows the E4 kinds' 32 KiB read bound and is read again whole, by the
  // launchers' lot check too.
  assert.ok((await lstat(path.join(e9, "budget.json"))).size > 32768);
  assert.doesNotThrow(() => checkLot(e9, "e9"), "E9-LOT-03 a 100-call e9 lot read as unknown");
  const ledger = open(e9, "e9");
  try {
    const attempt = randomUUID();
    ledger.beginAttempt(attempt);
    const before = await readFile(path.join(e9, "budget.json"), "utf8");
    const key = { requestKey: randomUUID(), fingerprint: "f".repeat(64), meterGo: true };
    assert.throws(() => ledger.check(attempt, key), /CALL_LIMIT/, "E9-LOT-03 a 101st call");
    assert.throws(() => ledger.reserve(attempt, key), /CALL_LIMIT/, "E9-LOT-03 a 101st call");
    assert.equal(await readFile(path.join(e9, "budget.json"), "utf8"), before);
    ledger.endAttempt(attempt, "cancelled");
  } finally {
    ledger.close();
  }
  // The probe and 29 runs: the 30th run is refused.
  const busy = open(e9, "e9");
  try {
    for (let n = busy.snapshot().attempts.length; n < 29; n++) {
      const attempt = randomUUID();
      busy.beginAttempt(attempt);
      busy.endAttempt(attempt, "cancelled");
    }
    assert.throws(() => busy.beginAttempt(randomUUID()), /ATTEMPT_LIMIT/, "E9-LOT-03 a 30th run");
  } finally {
    busy.close();
  }
});

test("E9-LOT-02 an e9 predecessor's money counts against the EUR 25", async (t) => {
  const day = await runDay(t, 18);
  const { root: first } = await successor(day, "e9-go-1");
  spend(first, "e9", 10);
  // A key rotation: a new e9 root carries from the first, whose reservations count here.
  const { root: second, carry } = await successor(first, "e9-go-2");
  assert.equal(carry.carriedMicros, 28 * CALL, "the carry records the whole chain");
  assert.throws(() => open(first, "e9"), /STATE_INVALID/, "a claimed e9 root opened again");
  const ledger = spend(second, "e9", 90);
  assert.equal(ledger.reservedMicros, 90 * CALL);
  const again = open(second, "e9");
  try {
    const attempt = randomUUID();
    again.beginAttempt(attempt);
    const key = { requestKey: randomUUID(), fingerprint: "f".repeat(64), meterGo: true };
    assert.throws(() => again.reserve(attempt, key), /BUDGET_LIMIT/, "E9-LOT-02 past EUR 25");
  } finally {
    again.close();
  }
});

test("E9-LOT-05 an E4 lot carried past an e9 root counts the whole chain: its EUR 5 still binds", async (t) => {
  const day = await runDay(t);
  const { root: e9 } = await successor(day, "e9-go");
  spend(e9, "e9", 20);
  const { root: e4 } = await successor(e9, "e4-after");
  const ledger = open(e4, "e4");
  try {
    const attempt = randomUUID();
    ledger.beginAttempt(attempt);
    assert.throws(
      () => ledger.reserve(attempt, { meterGo: true }),
      /BUDGET_LIMIT/,
      "E9-LOT-05 an E4 lot spent past its EUR 5",
    );
  } finally {
    ledger.close();
  }
});

// One Go call through the run's relay, as the sandbox's bridge makes it.
const oneCall = async (sandbox) => {
  await client(sandbox.baseUrl.replace(/\/v1$/, ""), sandbox.capability)();
  return { guestBridgeRequests: 1, hostBridgeReceipts: 1 };
};
const host = (stateRoot) => ({
  stateRoot,
  admission: admission(),
  getKey: () => KEY,
  getCostAssurance: () => assurance(),
  drive: oneCall,
});

test("E9-LOT-04 an OpenCode run and a Pi run spend from one e9 ledger, each with an e9 receipt", async (t) => {
  const day = await runDay(t);
  const { root } = await successor(day, "e9-go");
  const { seen, fixture } = await fakeGo(t, root);
  const runs = [];
  for (const [harness, run, profileSha256] of [
    ["opencode", runGoPilotDriver, "a".repeat(64)],
    ["pi", runPiGoAttempt, "c".repeat(64)],
  ]) {
    const worker = await fakeWorker(t, { profileSha256 });
    const receipt = await run(
      { ...host(root), socketPath: worker.socketPath, profileSha256, lot: "e9" },
      fixture,
    );
    assert.equal(receipt.format, "crewmunk-e9-receipt-v1", `E9-LOT-04 the ${harness} receipt`);
    assert.equal(receipt.lot, "e9", `E9-LOT-04 the ${harness} receipt's lot`);
    assert.equal(receipt.countsTowardE4, false);
    assert.equal(receipt.attemptId, worker.runId);
    assert.equal(receipt.reconciliation.consistent, true);
    runs.push(receipt);
  }
  // One ledger: the Pi run is its second attempt and second call.
  assert.deepEqual(
    runs[1].ledger,
    { attempts: 2, calls: 2, reservedMicros: 2 * CALL },
    "E9-LOT-04 the harnesses did not share one ledger",
  );
  assert.equal(seen.requests.length, 2);
  assert.deepEqual(
    (await readdir(root)).filter((name) => name.startsWith("e9-receipt-")).sort(),
    runs.map(({ attemptId }) => `e9-receipt-${attemptId}.json`).sort(),
  );
  // A Pi run never takes another lot than its own or e9, and an e9 run no profile root.
  const worker = await fakeWorker(t, { profileSha256: "c".repeat(64) });
  for (const [options, reason] of [
    [{ lot: "e4" }, "LOT_INVALID"],
    [{ lot: "e9", profileRoot: day }, "PROFILE_ROOT_INVALID"],
    // No worker: an e9 run is never offline.
    [{ lot: "e9", socketPath: undefined }, "AUTHORITY_REQUIRED"],
  ])
    assert.deepEqual(
      await runPiGoAttempt(
        { ...host(root), socketPath: worker.socketPath, profileSha256: "c".repeat(64), ...options },
        fixture,
      ),
      { status: "STOP", reason },
      `E9-LOT-04 a Pi run with ${JSON.stringify(options)}`,
    );
  assert.equal(seen.requests.length, 2);
});

test("E9-LOT-04 the relay opens an e9 lot only for an admitted run, in its own probed root", async (t) => {
  const day = await runDay(t);
  const { root } = await successor(day, "e9-go");
  const goPilot = {
    admission: admission(),
    getKey: () => KEY,
    getCostAssurance: () => assurance(),
  };
  const { authority } = serverAuthority();
  const before = await rootSnapshot(root);
  for (const [options, message, fixture] of [
    [{ goPilot }, "without the server's authority"],
    [{ goPilot }, "without the server's authority, on the fixture", { request: () => {} }],
    [{ goPilot: { ...goPilot, authority }, profileRoot: day }, "with a profile root"],
  ])
    await assert.rejects(
      createRelay({ stateRoot: root, lot: "e9", ...options }, fixture),
      /GO_PILOT_CONFIG_INVALID/,
      `E9-LOT-04 an e9 relay ${message}`,
    );
  assert.deepEqual(await rootSnapshot(root), before);
  const relay = await createRelay({
    stateRoot: root,
    lot: "e9",
    goPilot: { ...goPilot, authority },
  });
  await relay.close();
  assert.equal(
    JSON.parse(await readFile(path.join(root, "budget-lot.json"), "utf8")).format,
    "crewmunk-e9-lot-v1",
  );
});

test("E9-LOT-05 the relay's model, limits, effort and quote stay as E9_PATH_PLAN.md §2.3 fixes them", async () => {
  assert.equal(GO_MODEL, "deepseek-v4.1-flash");
  assert.deepEqual({ ...GO_RELAY_LIMITS }, { prompt: 32768, completion: 512 });
  assert.deepEqual(
    { ...GO_PILOT_QUOTE },
    { currency: "EUR", maxChargeMicros: 250000, source: "go-included-hold" },
  );
  const relay = await readFile(new URL("./relay.mjs", import.meta.url), "utf8");
  assert.equal(relay.split('body.reasoning_effort !== "low"').length, 2, "the effort rule moved");
});

// GO-RQ review B1 (E9_PATH_PLAN.md §2.6, Q-R2): a Pi run is held at 10 Go calls by the host. The
// e9 ledger bounds the root (100 calls) and the project cap only calls in flight (settled calls
// count 0), so nothing else stops one Pi attempt from taking every call the root has left.
test("RQ-CAP-01 a Pi e9 run sends 10 Go calls at most: the 11th is refused, named, before the server or Go sees it", async (t) => {
  assert.equal(limits.PI_RUN_MAX_CALLS, 10, "RQ-CAP-01 the Pi per-run bound is not 10");
  const day = await runDay(t);
  const { root } = await successor(day, "e9-go");
  const { seen, fixture } = await fakeGo(t, root);
  // A guest that keeps calling: eleven calls, one at a time, as Pi makes them.
  const calling = (results) => async (sandbox) => {
    const call = client(sandbox.baseUrl.replace(/\/v1$/, ""), sandbox.capability);
    for (let n = 0; n < 11; n++) results.push(await call());
    return { guestBridgeRequests: 11, hostBridgeReceipts: 11 };
  };
  const pi = [];
  const worker = await fakeWorker(t, { profileSha256: "c".repeat(64) });
  const receipt = await runPiGoAttempt(
    {
      ...host(root),
      drive: calling(pi),
      socketPath: worker.socketPath,
      profileSha256: "c".repeat(64),
      lot: "e9",
    },
    fixture,
  );
  assert.deepEqual(
    pi.map(({ status }) => status),
    [...Array(10).fill(200), 503],
    "RQ-CAP-01 the Pi run's calls",
  );
  assert.deepEqual(JSON.parse(pi[10].text), { error: { code: "RUN_CALL_LIMIT" } });
  assert.equal(seen.requests.length, 10, "RQ-CAP-01 Go saw an 11th Pi call");
  assert.equal(
    worker.frames.filter(({ type }) => type === "authorize").length,
    10,
    "RQ-CAP-01 the server was asked for an 11th Pi call",
  );
  assert.equal(receipt.calls.length, 10);
  assert.equal(receipt.ledger.calls, 10, "RQ-CAP-01 the ledger reserved an 11th Pi call");
  // A run held at the bound never qualifies: its counts disagree.
  assert.equal(receipt.reconciliation.consistent, false);
  // An OpenCode run in the same e9 root keeps its own bound, the recipe's 18: the host adds none.
  const opencode = [];
  const e4Worker = await fakeWorker(t, { profileSha256: "a".repeat(64) });
  await runGoPilotDriver(
    {
      ...host(root),
      drive: calling(opencode),
      socketPath: e4Worker.socketPath,
      profileSha256: "a".repeat(64),
      lot: "e9",
    },
    fixture,
  );
  assert.deepEqual(
    opencode.map(({ status }) => status),
    Array(11).fill(200),
    "RQ-CAP-01 the host bound an OpenCode run",
  );
  assert.equal(seen.requests.length, 21);
});

// GO-RQ delta review finding 5: a malformed bound would silently remove it (NaN >= n is false).
test("RQ-CAP-04 a run's call bound is undefined or a positive safe integer; any other is refused before the ledger, the key or Go", async (t) => {
  const day = await runDay(t);
  const { root } = await successor(day, "e9-go");
  const { seen, fixture } = await fakeGo(t, root);
  const before = await rootSnapshot(root);
  for (const maxRunCalls of [Number.NaN, 0, -1, 1.5, "10", Number.POSITIVE_INFINITY, null]) {
    const worker = await fakeWorker(t, { profileSha256: "c".repeat(64) });
    let reads = 0;
    const receipt = await runGoPilotDriver(
      {
        ...host(root),
        getKey: () => {
          reads++;
          return KEY;
        },
        drive: () => assert.fail("RQ-CAP-04 drive started"),
        socketPath: worker.socketPath,
        profileSha256: "c".repeat(64),
        lot: "e9",
        maxRunCalls,
      },
      fixture,
    );
    assert.deepEqual(
      receipt,
      { status: "STOP", reason: "RUN_CALL_LIMIT_INVALID" },
      `RQ-CAP-04 maxRunCalls ${String(maxRunCalls)} not refused`,
    );
    assert.equal(reads, 0, `RQ-CAP-04 maxRunCalls ${String(maxRunCalls)}: the key was read`);
    assert.ok(!worker.frames.some(({ type }) => type === "authorize"));
  }
  assert.deepEqual(await rootSnapshot(root), before, "RQ-CAP-04 the ledger was opened");
  assert.equal(seen.requests.length, 0);
  // 10 (a Pi run's) and undefined (an OpenCode run's: no bound of its own) both run.
  for (const maxRunCalls of [10, undefined]) {
    const worker = await fakeWorker(t, { profileSha256: "c".repeat(64) });
    const receipt = await runGoPilotDriver(
      {
        ...host(root),
        socketPath: worker.socketPath,
        profileSha256: "c".repeat(64),
        lot: "e9",
        maxRunCalls,
      },
      fixture,
    );
    assert.equal(receipt.attemptStatus, "finished", `RQ-CAP-04 maxRunCalls ${maxRunCalls}`);
    assert.equal(receipt.calls.length, 1);
  }
});
