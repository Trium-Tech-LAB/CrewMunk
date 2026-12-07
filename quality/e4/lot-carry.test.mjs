// D50 and D55, red first: a real E4 lot continues in a new root only by carrying the old root's
// accounting, read-only, and only once. Temporary fixture roots only; no key, no network: the
// probe's transport throws if it is ever called.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { test } from "node:test";
import * as budget from "./budget.mjs";
import { GO_PROBE_MARKER, consumedGoProbeDigest, openBudget } from "./budget.mjs";
import { inspectGoProbeState, persistGoProbeReceipt } from "./go-receipt.mjs";
import { runGoProbe } from "./go-transport.mjs";
import {
  KEY,
  MODEL,
  admission,
  assurance,
  defer,
  privateRoot,
  rootSnapshot,
  seedCarry,
  seedProbe,
} from "./pilot-fixtures.mjs";
import { GO_PILOT_QUOTE } from "./relay.mjs";

const CARRY = "lot-carry.json";

// The probe on its in-memory fixture: a request that never connects, and a counted key read.
async function probe(stateRoot) {
  const seen = { keyReads: 0, requests: 0 };
  const receipt = await runGoProbe(
    {
      stateRoot,
      admission: admission(),
      getKey: () => {
        seen.keyReads++;
        return KEY;
      },
      getCostAssurance: () => assurance(),
    },
    {
      request() {
        seen.requests++;
        throw new Error("NO_NETWORK");
      },
      now: () => Date.now(),
    },
  );
  return { receipt, ...seen };
}

// Refused before the key, the lock and the marker: nothing consumed, nothing left in the root.
async function refusedBeforeKey(stateRoot) {
  const before = await rootSnapshot(stateRoot);
  const { receipt, keyReads, requests } = await probe(stateRoot);
  assert.deepEqual(
    [receipt.status, receipt.reason, receipt.attemptConsumed],
    ["STOP", "CARRY_REQUIRED", false],
  );
  assert.deepEqual([keyReads, requests], [0, 0]);
  assert.equal(inspectGoProbeState(stateRoot).state, "NOT_ATTEMPTED");
  assert.deepEqual(await rootSnapshot(stateRoot), before);
  assert.equal(await lstat(`${stateRoot}.lock`).catch(() => null), null);
}

const openReal = (stateRoot) => openBudget({ stateRoot, priceQuote: GO_PILOT_QUOTE });

// The predecessor's marker as runGoProbe writes it; its digest.
async function writeMarker(root) {
  const bytes = JSON.stringify({
    format: GO_PROBE_MARKER.format,
    status: "consumed",
    createdAt: new Date(GO_PROBE_MARKER.firstAt + 1000).toISOString(),
    bodySha256: GO_PROBE_MARKER.bodySha256,
    sessionId: randomUUID(),
  });
  await writeFile(path.join(root, GO_PROBE_MARKER.fileName), bytes, { mode: 0o600 });
  return createHash("sha256").update(bytes).digest("hex");
}

const outcome = (fields) => ({
  attemptConsumed: true,
  admissionGranted: false,
  accountVerifiedByCode: false,
  pilotQualified: false,
  transport: "PINNED_TLS_REQUEST",
  ...fields,
});
const observed = (billingSource) => ({
  model: MODEL,
  promptTokens: 68,
  completionTokens: 36,
  costUsd: 0,
  listCostUsd: 0.0000636,
  allowanceUsd: 0.00003816,
  billingSource,
});

// Every file of the predecessor and the directory itself: bytes, modes and times.
const frozen = async (root) => ({
  files: await rootSnapshot(root),
  dir: (await lstat(root)).mtimeMs,
});

test("CARRY-01 a real E4 lot without its carry record neither probes nor opens its ledger", async (t) => {
  await refusedBeforeKey(await privateRoot(t, { seed: false }));
  // A probed root whose carry was never written: its ledger is refused, and nothing is created.
  const uncarried = await privateRoot(t, { carry: false });
  const before = await rootSnapshot(uncarried);
  assert.throws(() => openReal(uncarried), /STATE_INVALID/);
  assert.deepEqual(await rootSnapshot(uncarried), before);
  // A spoiled record is no record.
  const spoil = [
    (file) => chmod(file, 0o644),
    async (file) =>
      writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file)), carriedMicros: 0 })),
    async (file) =>
      writeFile(
        file,
        JSON.stringify({ ...JSON.parse(await readFile(file)), format: "crewmunk-e4-lot-carry-v0" }),
      ),
    async (file) =>
      writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file)), createdAt: "now" })),
  ];
  for (const change of spoil) {
    const root = await privateRoot(t, { seed: false, carry: true });
    await change(path.join(root, CARRY));
    assert.equal(budget.lotCarry(root), null);
    await refusedBeforeKey(root);
  }
  // With its carry and its own probe, the lot is the one D50 approved: the 21 Nov hold once,
  // 2 attempts and 18 calls, EUR 5 in all.
  const carried = await privateRoot(t);
  assert.notEqual(budget.lotCarry(carried), null);
  const ledger = openReal(carried);
  defer(t, () => ledger.close());
  assert.equal(ledger.snapshot().unrecordedTriggerHoldMicros, 500000);
  const [first, second] = [randomUUID(), randomUUID()];
  ledger.beginAttempt(first);
  for (let call = 0; call < 18; call++) ledger.settle(ledger.reserve(first), "failed");
  assert.throws(() => ledger.reserve(first), /CALL_LIMIT/);
  assert.equal(ledger.snapshot().reservedMicros + 500000, 5000000);
  ledger.endAttempt(first, "finished");
  ledger.beginAttempt(second);
  ledger.endAttempt(second, "finished");
  assert.throws(() => ledger.beginAttempt(randomUUID()), /ATTEMPT_LIMIT/);
});

test("CARRY-02 a second successor of the same predecessor gets no claim, no key read and no marker", async (t) => {
  const first = await privateRoot(t, { seed: false, carry: true });
  const { predecessorRoot } = JSON.parse(await readFile(path.join(first, CARRY), "utf8"));
  const claim = `${predecessorRoot}.successor`;
  const claimed = await readFile(claim, "utf8");
  // The same pair again changes nothing: the claim and the record are kept as they are.
  const record = await readFile(path.join(first, CARRY), "utf8");
  assert.equal(
    budget.carryLot({ stateRoot: first, predecessorRoot }).predecessorMarkerSha256,
    consumedGoProbeDigest(predecessorRoot),
  );
  assert.equal(await readFile(path.join(first, CARRY), "utf8"), record);
  const second = path.join(path.dirname(first), "second");
  await mkdir(second, { mode: 0o700 });
  assert.throws(() => budget.carryLot({ stateRoot: second, predecessorRoot }), /STATE_INVALID/);
  assert.deepEqual(await readdir(second), []);
  assert.equal(await readFile(claim, "utf8"), claimed);
  // A record copied from the first successor does not carry the lot into the second.
  await copyFile(path.join(first, CARRY), path.join(second, CARRY));
  await chmod(path.join(second, CARRY), 0o600);
  await refusedBeforeKey(second);
  assert.throws(() => openReal(second), /STATE_INVALID/);
  assert.notEqual(budget.lotCarry(first), null);
});

test("CARRY-03 a bad or used predecessor is refused and left byte- and time-identical", async (t) => {
  const cases = {
    "never probed": async () => {},
    "probe outcome unknown": writeMarker,
    "probe stopped": async (root) =>
      persistGoProbeReceipt(
        root,
        await writeMarker(root),
        outcome({ status: "STOP", reason: "REQUEST_TIMEOUT" }),
      ),
    "billed as go-plus": async (root) =>
      persistGoProbeReceipt(
        root,
        await writeMarker(root),
        outcome({
          status: "RECEIPT_SHAPE_OK",
          provenanceVerified: false,
          observed: observed("go-plus"),
        }),
      ),
  };
  for (const used of [
    "budget.json",
    "budget-journal.log",
    // A ledger write that stopped before its rename leaves only its temporary file.
    `.budget-${randomUUID()}`,
    "go-pilot-receipt-x.json",
    "iris-launch.json",
  ])
    cases[`used: ${used}`] = (root) => writeFile(path.join(root, used), "{}", { mode: 0o600 });
  for (const [label, prepare] of Object.entries(cases)) {
    const stateRoot = await privateRoot(t, { seed: false, carry: false });
    const predecessorRoot = path.join(path.dirname(stateRoot), "previous");
    await mkdir(predecessorRoot, { mode: 0o700 });
    if (label.startsWith("used")) await seedProbe(predecessorRoot);
    await prepare(predecessorRoot);
    const before = await frozen(predecessorRoot);
    assert.throws(() => budget.carryLot({ stateRoot, predecessorRoot }), /STATE_INVALID/, label);
    assert.deepEqual(await readdir(stateRoot), [], label);
    assert.equal(await lstat(`${predecessorRoot}.successor`).catch(() => null), null, label);
    assert.deepEqual(await frozen(predecessorRoot), before, label);
  }
  // A good predecessor paired wrongly: with itself, with a root inside it or not beside it, or
  // under another marker digest.
  const stateRoot = await privateRoot(t, { seed: false, carry: true });
  const record = JSON.parse(await readFile(path.join(stateRoot, CARRY), "utf8"));
  const before = await frozen(record.predecessorRoot);
  for (const pair of [
    { stateRoot, predecessorRoot: stateRoot },
    {
      stateRoot: path.join(record.predecessorRoot, "inner"),
      predecessorRoot: record.predecessorRoot,
    },
    { stateRoot, predecessorRoot: path.join(stateRoot, "previous") },
  ])
    assert.throws(() => budget.carryLot(pair), /STATE_INVALID/);
  await writeFile(
    path.join(stateRoot, CARRY),
    JSON.stringify({ ...record, predecessorMarkerSha256: "0".repeat(64) }),
    { mode: 0o600 },
  );
  await refusedBeforeKey(stateRoot);
  assert.deepEqual(await frozen(record.predecessorRoot), before);
});

test("CARRY-04 a root claimed as a predecessor no longer probes or opens its ledger", async (t) => {
  const superseded = await privateRoot(t);
  assert.notEqual(budget.lotCarry(superseded), null);
  const next = path.join(path.dirname(superseded), "next");
  await mkdir(next, { mode: 0o700 });
  // Probed at USD 0 and never used: a newer root may carry from it, which closes it. Carrying
  // writes nothing inside it: its files and its directory keep their bytes and times.
  const untouched = await frozen(superseded);
  const carry = budget.carryLot({ stateRoot: next, predecessorRoot: superseded });
  assert.deepEqual(await frozen(superseded), untouched);
  assert.equal(carry.predecessorMarkerSha256, consumedGoProbeDigest(superseded));
  assert.equal(budget.lotCarry(superseded), null);
  const before = await rootSnapshot(superseded);
  assert.throws(() => openReal(superseded), /STATE_INVALID/);
  const { receipt, keyReads } = await probe(superseded);
  assert.deepEqual([receipt.reason, keyReads], ["CARRY_REQUIRED", 0]);
  assert.deepEqual(await rootSnapshot(superseded), before);
  assert.notEqual(budget.lotCarry(next), null);
});

test("CARRY-05 a root carries from one predecessor only, and a predecessor into one root only", async (t) => {
  const stateRoot = await privateRoot(t, { seed: false, carry: true });
  const parent = path.dirname(stateRoot);
  const record = await readFile(path.join(stateRoot, CARRY), "utf8");
  const { predecessorRoot } = JSON.parse(record);
  // A re-run naming another good predecessor is refused before it claims anything.
  const other = path.join(parent, "other");
  await mkdir(other, { mode: 0o700 });
  await seedProbe(other);
  assert.throws(() => budget.carryLot({ stateRoot, predecessorRoot: other }), /STATE_INVALID/);
  assert.equal(await lstat(`${other}.successor`).catch(() => null), null);
  assert.equal(await readFile(path.join(stateRoot, CARRY), "utf8"), record);
  // A lost claim does not free the predecessor while a root beside it carries from it.
  await rm(`${predecessorRoot}.successor`);
  const second = path.join(parent, "second");
  await mkdir(second, { mode: 0o700 });
  assert.throws(() => budget.carryLot({ stateRoot: second, predecessorRoot }), /STATE_INVALID/);
  assert.equal(await lstat(`${predecessorRoot}.successor`).catch(() => null), null);
  assert.deepEqual(await readdir(second), []);
});

test("CARRY-07 a moved, copied or re-cased predecessor still carries into one root only", async (t) => {
  // Each dodge starts from a root carried from parent/previous, as the probe launcher leaves it.
  const carried = async () => {
    const stateRoot = await privateRoot(t, { seed: false, carry: true });
    const parent = path.dirname(stateRoot);
    const predecessorRoot = path.join(parent, "previous");
    const next = path.join(parent, "next");
    await mkdir(next, { mode: 0o700 });
    return { stateRoot, parent, predecessorRoot, next };
  };
  const refused = async ({ next }, predecessorRoot) => {
    assert.throws(() => budget.carryLot({ stateRoot: next, predecessorRoot }), /STATE_INVALID/);
    assert.equal(await lstat(`${predecessorRoot}.successor`).catch(() => null), null);
    assert.deepEqual(await readdir(next), []);
  };
  // Copied beside it: the copy holds the same probe marker.
  const copied = await carried();
  const copy = path.join(copied.parent, "previous-copy");
  await mkdir(copy, { mode: 0o700 });
  for (const name of await readdir(copied.predecessorRoot))
    await writeFile(
      path.join(copy, name),
      await readFile(path.join(copied.predecessorRoot, name)),
      { mode: 0o600 },
    );
  await refused(copied, copy);
  // Moved beside it: its claim stays under the old name.
  const moved = await carried();
  const renamed = path.join(moved.parent, "previous-old");
  await rename(moved.predecessorRoot, renamed);
  await refused(moved, renamed);
  // Named in another case on a case-insensitive volume, its claim removed.
  const cased = await carried();
  const upper = path.join(cased.parent, "PREVIOUS");
  if (await lstat(upper).catch(() => null)) {
    await rm(`${cased.predecessorRoot}.successor`);
    await refused(cased, upper);
  }
});

test("CARRY-06 a failed claim or carry write publishes nothing, and the same pair carries after", async (t) => {
  for (const failingWrite of [1, 2, 3]) {
    const stateRoot = await privateRoot(t, { seed: false, carry: false });
    const parent = path.dirname(stateRoot);
    const predecessorRoot = path.join(parent, "previous");
    await mkdir(predecessorRoot, { mode: 0o700 });
    await seedProbe(predecessorRoot);
    const listed = (await readdir(parent)).sort();
    // The first write is the old root's lock owner file, the second the claim's, the third the
    // carry's: any fails, as on a full disk.
    const write = fs.writeFileSync;
    let writes = 0;
    const failing = t.mock.method(fs, "writeFileSync", (...args) => {
      if (++writes === failingWrite) throw new Error("EIO");
      return write(...args);
    });
    syncBuiltinESMExports();
    try {
      assert.throws(() => budget.carryLot({ stateRoot, predecessorRoot }), /STATE_INVALID/);
    } finally {
      failing.mock.restore();
      syncBuiltinESMExports();
    }
    const claimed = failingWrite === 3 ? [`${path.basename(predecessorRoot)}.successor`] : [];
    assert.deepEqual((await readdir(parent)).sort(), [...listed, ...claimed].sort());
    assert.deepEqual(await readdir(stateRoot), []);
    assert.equal(budget.carryLot({ stateRoot, predecessorRoot }).predecessorRoot, predecessorRoot);
    assert.notEqual(budget.lotCarry(stateRoot), null);
  }
});

// D55: a lot root closed the way e4-go-2026-12-01 is. Its ledger, opened by the code, holds one
// attempt that ended with `calls` calls settled at Go zero; then a run receipt and the Iris launch
// that closed the root. With no call this is that root's ledger shape.
const spend = (ledger, attempt) =>
  ledger.settle(ledger.reserve(attempt, { meterGo: true }), "completed", observed("go"));
const markClosed = (root) =>
  writeFile(
    path.join(root, "iris-launch.json"),
    JSON.stringify({ format: "crewmunk-e4-iris-launch-v1", createdAt: new Date().toISOString() }),
    { mode: 0o600 },
  );
async function closeLot(root, calls) {
  const ledger = openReal(root);
  const attempt = randomUUID();
  ledger.beginAttempt(attempt);
  for (let call = 0; call < calls; call++) spend(ledger, attempt);
  ledger.endAttempt(attempt, "cancelled");
  ledger.close();
  await writeFile(path.join(root, `go-pilot-receipt-${attempt}.json`), "{}", { mode: 0o600 });
  await markClosed(root);
  return root;
}
const sibling = async (root, name) => {
  const next = path.join(path.dirname(root), name);
  await mkdir(next, { mode: 0o700 });
  return next;
};
// D64: a spent root, as e4-go-2026-12-01b: both attempts its probe left ran 2 calls each,
// settled at Go zero, and finished with their run receipts; no Iris launch.
async function spendLot(root) {
  const ledger = openReal(root);
  for (let run = 0; run < 2; run++) {
    const attempt = randomUUID();
    ledger.beginAttempt(attempt);
    spend(ledger, attempt);
    spend(ledger, attempt);
    ledger.endAttempt(attempt, "finished");
    await writeFile(path.join(root, `go-pilot-receipt-${attempt}.json`), "{}", { mode: 0o600 });
  }
  ledger.close();
  return root;
}
// The chain that left 12-01b: a probed root closed with no call (as 12-01), then the spent root
// carried from it (its own carry, 0) and probed.
async function spentChain(t) {
  const closed = await closeLot(await privateRoot(t), 0);
  const spent = await sibling(closed, "spent");
  budget.carryLot({ stateRoot: spent, predecessorRoot: closed });
  await seedProbe(spent);
  return spendLot(spent);
}
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const editLedger = async (root, change) => {
  const file = path.join(root, "budget.json");
  const state = JSON.parse(await readFile(file, "utf8"));
  change(state);
  await writeFile(file, JSON.stringify(state));
};

test("CARRY-08 a closed root carries its money, never its attempts, and the chain counts once", async (t) => {
  let previous;
  for (const calls of [0, 2]) {
    // previous (probed) -> closed -> next, as e4-go-2026-11-27 -> 12-01 -> 12-01b.
    const closed = await closeLot(await privateRoot(t), calls);
    if (!calls) {
      const ledger = JSON.parse(await readFile(path.join(closed, "budget.json"), "utf8"));
      assert.deepEqual(
        [
          ledger.seq,
          ledger.attempts.map((a) => a.status),
          ledger.calls,
          ledger.unrecordedTriggerHoldMicros,
          ledger.reservedMicros,
        ],
        [4, ["cancelled"], [], 500000, 0],
      );
    }
    const next = await sibling(closed, "next");
    const before = await frozen(closed);
    const carry = budget.carryLot({ stateRoot: next, predecessorRoot: closed });
    // Nothing is written inside the closed root; its claim sits beside it.
    assert.deepEqual(await frozen(closed), before);
    assert.deepEqual(carry, {
      format: "crewmunk-e4-lot-carry-v1",
      predecessorRoot: closed,
      predecessorMarkerSha256: consumedGoProbeDigest(closed),
      predecessorLedgerSha256: sha(await readFile(path.join(closed, "budget.json"))),
      carriedMicros: calls * 250000,
      createdAt: carry.createdAt,
    });
    assert.deepEqual(JSON.parse(await readFile(`${closed}.successor`, "utf8")), {
      format: "crewmunk-e4-lot-successor-v1",
      successorRoot: next,
    });
    // The same pair again changes nothing.
    const record = await readFile(path.join(next, CARRY), "utf8");
    assert.deepEqual(budget.carryLot({ stateRoot: next, predecessorRoot: closed }), carry);
    assert.equal(await readFile(path.join(next, CARRY), "utf8"), record);
    // Its own probe, then 2 attempts and 18 calls, within EUR 5 with the hold and what it carries.
    await seedProbe(next);
    const ledger = openReal(next);
    defer(t, () => ledger.close());
    assert.equal(ledger.snapshot().unrecordedTriggerHoldMicros, 500000);
    const [first, second] = [randomUUID(), randomUUID()];
    ledger.beginAttempt(first);
    for (let call = calls; call < 18; call++) spend(ledger, first);
    assert.throws(() => spend(ledger, first), calls ? /BUDGET_LIMIT/ : /CALL_LIMIT/);
    assert.equal(ledger.snapshot().reservedMicros, (18 - calls) * 250000);
    ledger.endAttempt(first, "finished");
    ledger.beginAttempt(second);
    ledger.endAttempt(second, "finished");
    assert.throws(() => ledger.beginAttempt(randomUUID()), /ATTEMPT_LIMIT/);
    ledger.close();
    previous = next;
  }
  // A third root carries the whole chain once: EUR 4.50 reserved over two roots, plus the hold.
  await markClosed(previous);
  const third = await sibling(previous, "third");
  assert.equal(
    budget.carryLot({ stateRoot: third, predecessorRoot: previous }).carriedMicros,
    4500000,
  );
  await seedProbe(third);
  const ledger = openReal(third);
  defer(t, () => ledger.close());
  const attempt = randomUUID();
  ledger.beginAttempt(attempt);
  assert.throws(() => spend(ledger, attempt), /BUDGET_LIMIT/);
  // A root carried and probed but never run forwards what it carried.
  const spent = await closeLot(await privateRoot(t), 2);
  const idle = await sibling(spent, "idle");
  budget.carryLot({ stateRoot: idle, predecessorRoot: spent });
  await seedProbe(idle);
  const after = await sibling(spent, "after");
  assert.equal(budget.carryLot({ stateRoot: after, predecessorRoot: idle }).carriedMicros, 500000);
});

// Each spoiled predecessor, built afresh, is refused before any claim or carry is written aside
// (nothing is ever linked into place), and it and its directory stay as they were.
async function refusedBeforeAnyWrite(t, build, cases) {
  for (const [label, spoil] of Object.entries(cases)) {
    const root = await build();
    const next = await sibling(root, "next");
    await spoil(root);
    const parent = await rootSnapshot(path.dirname(root));
    const before = await frozen(root);
    const links = t.mock.method(fs, "linkSync");
    syncBuiltinESMExports();
    try {
      assert.throws(
        () => budget.carryLot({ stateRoot: next, predecessorRoot: root }),
        /STATE_INVALID/,
        label,
      );
    } finally {
      links.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(links.mock.callCount(), 0, label);
    assert.deepEqual(await rootSnapshot(path.dirname(root)), parent, label);
    assert.deepEqual(await frozen(root), before, label);
    assert.deepEqual(await readdir(next), [], label);
  }
}

test("CARRY-09 a closed root that is open, in flight, of unknown cost or unbound is refused before any write", async (t) => {
  const cases = {
    "still open (no Iris launch)": (root) => rm(path.join(root, "iris-launch.json")),
    "an Iris launch not private": (root) => chmod(path.join(root, "iris-launch.json"), 0o644),
    "a call still reserved": (root) =>
      editLedger(root, (state) => Object.assign(state.calls[0], { status: "reserved" })),
    "a call of unknown cost": (root) =>
      editLedger(root, (state) =>
        Object.assign(state.calls[0], { status: "interrupted", goUsage: null }),
      ),
    "an attempt still active": (root) =>
      editLedger(root, (state) => Object.assign(state.attempts[0], { status: "active" })),
    "its money under-counted": (root) =>
      editLedger(root, (state) => Object.assign(state, { reservedMicros: 0 })),
    "no 21 Nov hold": (root) =>
      editLedger(root, (state) => Object.assign(state, { unrecordedTriggerHoldMicros: 0 })),
    "another probe's ledger": (root) =>
      editLedger(root, (state) => Object.assign(state, { probeMarkerSha256: "0".repeat(64) })),
    "a ledger ahead of its journal": (root) =>
      editLedger(root, (state) => Object.assign(state, { seq: state.seq + 1 })),
    "a ledger write left aside": (root) =>
      writeFile(path.join(root, `.budget-${randomUUID()}`), "{}", { mode: 0o600 }),
    "its lot marker gone": (root) => rm(path.join(root, "budget-lot.json")),
    "its own carry gone": (root) => rm(path.join(root, CARRY)),
    "claimed by another root": (root) =>
      writeFile(
        `${root}.successor`,
        JSON.stringify({
          format: "crewmunk-e4-lot-successor-v1",
          successorRoot: path.join(path.dirname(root), "other"),
        }),
        { mode: 0o600 },
      ),
    "its predecessor since used": (root) =>
      writeFile(path.join(path.dirname(root), "previous", "budget.json"), "{}", { mode: 0o600 }),
    "its predecessor's claim gone": (root) =>
      rm(path.join(path.dirname(root), "previous.successor")),
  };
  await refusedBeforeAnyWrite(t, async () => closeLot(await privateRoot(t), 1), cases);
  // Unspoiled, the same root carries.
  const closed = await closeLot(await privateRoot(t), 1);
  const next = await sibling(closed, "next");
  assert.equal(budget.carryLot({ stateRoot: next, predecessorRoot: closed }).carriedMicros, 250000);
});

test("CARRY-10 a closed root changed after the carry stops the new lot before its key", async (t) => {
  const tamper = {
    "its ledger rewritten": (root) =>
      editLedger(root, (state) => Object.assign(state, { calls: [], reservedMicros: 0 })),
    "its ledger's bytes changed": async (root) =>
      writeFile(
        path.join(root, "budget.json"),
        `${await readFile(path.join(root, "budget.json"))} `,
      ),
    "reopened (Iris launch gone)": (root) => rm(path.join(root, "iris-launch.json")),
    "its own carry gone": (root) => rm(path.join(root, CARRY)),
    "the carried figure forged": async (root) => {
      const file = path.join(path.dirname(root), "next", CARRY);
      await writeFile(
        file,
        JSON.stringify({ ...JSON.parse(await readFile(file)), carriedMicros: 0 }),
      );
    },
  };
  for (const [label, change] of Object.entries(tamper)) {
    const closed = await closeLot(await privateRoot(t), 1);
    const next = await sibling(closed, "next");
    budget.carryLot({ stateRoot: next, predecessorRoot: closed });
    assert.notEqual(budget.lotCarry(next), null, label);
    await change(closed);
    assert.equal(budget.lotCarry(next), null, label);
    await refusedBeforeKey(next);
    await seedProbe(next);
    assert.throws(() => openReal(next), /STATE_INVALID/, label);
  }
  // D64: the same for a spent root, carried and then changed.
  const spentTamper = {
    "a spent ledger's bytes changed": async (root) =>
      writeFile(
        path.join(root, "budget.json"),
        `${await readFile(path.join(root, "budget.json"))} `,
      ),
    "a third attempt": (root) =>
      editLedger(root, (state) =>
        state.attempts.push({ ...state.attempts[0], id: randomUUID(), status: "finished" }),
      ),
  };
  for (const [label, change] of Object.entries(spentTamper)) {
    const spent = await spentChain(t);
    const next = await sibling(spent, "next");
    budget.carryLot({ stateRoot: next, predecessorRoot: spent });
    assert.notEqual(budget.lotCarry(next), null, label);
    await change(spent);
    assert.equal(budget.lotCarry(next), null, label);
    await refusedBeforeKey(next);
    await seedProbe(next);
    assert.throws(() => openReal(next), /STATE_INVALID/, label);
  }
});

test("CARRY-11 a closed root carries into one root only, under any name", async (t) => {
  const carried = async () => {
    const closed = await closeLot(await privateRoot(t), 1);
    const parent = path.dirname(closed);
    const next = await sibling(closed, "next");
    budget.carryLot({ stateRoot: next, predecessorRoot: closed });
    return { closed, parent, next, other: await sibling(closed, "other") };
  };
  const refused = async ({ other }, predecessorRoot, claim = null) => {
    assert.throws(() => budget.carryLot({ stateRoot: other, predecessorRoot }), /STATE_INVALID/);
    assert.equal(await readFile(`${predecessorRoot}.successor`, "utf8").catch(() => null), claim);
    assert.deepEqual(await readdir(other), []);
  };
  // A second successor: the claim keeps naming the first.
  const twice = await carried();
  await refused(twice, twice.closed, await readFile(`${twice.closed}.successor`, "utf8"));
  // A re-run naming another closed root beside it claims nothing.
  const rerun = await carried();
  const another = await sibling(rerun.closed, "another");
  await seedCarry(another, path.join(rerun.parent, "another-previous"));
  await seedProbe(another);
  await closeLot(another, 0);
  const record = await readFile(path.join(rerun.next, CARRY), "utf8");
  assert.throws(
    () => budget.carryLot({ stateRoot: rerun.next, predecessorRoot: another }),
    /STATE_INVALID/,
  );
  assert.equal(await lstat(`${another}.successor`).catch(() => null), null);
  assert.equal(await readFile(path.join(rerun.next, CARRY), "utf8"), record);
  // Copied beside it.
  const copied = await carried();
  const copy = await sibling(copied.closed, "state-copy");
  for (const name of await readdir(copied.closed))
    await writeFile(path.join(copy, name), await readFile(path.join(copied.closed, name)), {
      mode: 0o600,
    });
  await refused(copied, copy);
  // Moved beside it.
  const moved = await carried();
  const renamed = path.join(moved.parent, "state-old");
  await rename(moved.closed, renamed);
  await refused(moved, renamed);
  // Named in another case on a case-insensitive volume, its claim removed.
  const cased = await carried();
  const upper = path.join(cased.parent, "STATE");
  if (await lstat(upper).catch(() => null)) {
    await rm(`${cased.closed}.successor`);
    await refused(cased, upper);
  }
});

test("CARRY-12 a reopened ledger still counts the money it carries", async (t) => {
  const closed = await closeLot(await privateRoot(t), 2);
  const next = await sibling(closed, "next");
  budget.carryLot({ stateRoot: next, predecessorRoot: closed });
  await seedProbe(next);
  const ledger = openReal(next);
  const attempt = randomUUID();
  ledger.beginAttempt(attempt);
  spend(ledger, attempt);
  ledger.close();
  // A ledger holding `calls` calls, as a writer that forgot the carry would leave it.
  const hold = (calls) =>
    editLedger(next, (state) => {
      while (state.calls.length < calls)
        state.calls.push({ ...state.calls[0], id: randomUUID(), requestKey: randomUUID() });
      state.reservedMicros = calls * 250000;
    });
  // EUR 0.50 hold + EUR 0.50 carried + 16 calls of EUR 0.25 = EUR 5: it reopens.
  await hold(16);
  openReal(next).close();
  // A 17th call is within EUR 5 without the carried money, beyond it with: refused.
  await hold(17);
  assert.throws(() => openReal(next), /STATE_INVALID/);
});

test("CARRY-13 a closed root whose ledger is still open is not carried until it is released", async (t) => {
  // The pilot's ledger stays open while its stack serves Iris: attempt ended, lot closed.
  const root = await privateRoot(t);
  const ledger = openReal(root);
  defer(t, () => ledger.close());
  const attempt = randomUUID();
  ledger.beginAttempt(attempt);
  spend(ledger, attempt);
  ledger.endAttempt(attempt, "cancelled");
  await markClosed(root);
  const next = await sibling(root, "next");
  const parent = await rootSnapshot(path.dirname(root));
  const before = await frozen(root);
  assert.throws(() => budget.carryLot({ stateRoot: next, predecessorRoot: root }), /STATE_INVALID/);
  assert.deepEqual(await rootSnapshot(path.dirname(root)), parent);
  assert.deepEqual(await frozen(root), before);
  assert.deepEqual(await readdir(next), []);
  // Released, it carries; its lock is gone again and nothing was written inside it.
  ledger.close();
  const released = await frozen(root);
  assert.equal(budget.carryLot({ stateRoot: next, predecessorRoot: root }).carriedMicros, 250000);
  assert.deepEqual(await frozen(root), released);
  assert.equal(await lstat(`${root}.lock`).catch(() => null), null);
});

test("CARRY-14 a spent root carries its money once, with nothing written inside it", async (t) => {
  const spent = await spentChain(t);
  const own = budget.lotCarry(spent).carriedMicros;
  assert.equal(own, 0);
  const next = await sibling(spent, "next");
  const before = await frozen(spent);
  const carry = budget.carryLot({ stateRoot: next, predecessorRoot: spent });
  // Nothing is written inside the spent root; its claim sits beside it.
  assert.deepEqual(await frozen(spent), before);
  assert.deepEqual(carry, {
    format: "crewmunk-e4-lot-carry-v1",
    predecessorRoot: spent,
    predecessorMarkerSha256: consumedGoProbeDigest(spent),
    predecessorLedgerSha256: sha(await readFile(path.join(spent, "budget.json"))),
    carriedMicros: own + 1000000,
    createdAt: carry.createdAt,
  });
  assert.deepEqual(JSON.parse(await readFile(`${spent}.successor`, "utf8")), {
    format: "crewmunk-e4-lot-successor-v1",
    successorRoot: next,
  });
  // Claimed, the spent root never spends again.
  assert.equal(budget.lotCarry(spent), null);
  assert.throws(() => openReal(spent), /STATE_INVALID/);
  // Its own probe, then EUR 0.50 hold + EUR 1.00 carried leave 14 calls of EUR 0.25.
  await seedProbe(next);
  const ledger = openReal(next);
  defer(t, () => ledger.close());
  const [first, second] = [randomUUID(), randomUUID()];
  ledger.beginAttempt(first);
  for (let call = 0; call < 14; call++) spend(ledger, first);
  assert.throws(() => spend(ledger, first), /BUDGET_LIMIT/);
  ledger.endAttempt(first, "finished");
  ledger.beginAttempt(second);
  ledger.endAttempt(second, "finished");
  ledger.close();
  // Spent in turn, it forwards the chain once: EUR 1.00 carried + EUR 3.50 of its own.
  const third = await sibling(spent, "third");
  assert.equal(budget.carryLot({ stateRoot: third, predecessorRoot: next }).carriedMicros, 4500000);
  await seedProbe(third);
  const last = openReal(third);
  defer(t, () => last.close());
  const attempt = randomUUID();
  last.beginAttempt(attempt);
  assert.throws(() => spend(last, attempt), /BUDGET_LIMIT/);
});

test("CARRY-15 a spent root that is not at rest, unbound or claimed is refused before any write", async (t) => {
  const cases = {
    "one attempt left": (root) =>
      editLedger(root, (state) => {
        const last = state.attempts.pop();
        state.calls = state.calls.filter((c) => c.attemptId !== last.id);
        state.reservedMicros = state.calls.reduce((sum, c) => sum + c.reservedMicros, 0);
      }),
    "an attempt still active": (root) =>
      editLedger(root, (state) => Object.assign(state.attempts[1], { status: "active" })),
    "a call still reserved": (root) =>
      editLedger(root, (state) => Object.assign(state.calls[0], { status: "reserved" })),
    "a call of unknown cost": (root) =>
      editLedger(root, (state) =>
        Object.assign(state.calls[0], { status: "interrupted", goUsage: null }),
      ),
    "a ledger ahead of its journal": (root) =>
      editLedger(root, (state) => Object.assign(state, { seq: state.seq + 1 })),
    "a ledger write left aside": (root) =>
      writeFile(path.join(root, `.budget-${randomUUID()}`), "{}", { mode: 0o600 }),
    "claimed by another root": (root) =>
      writeFile(
        `${root}.successor`,
        JSON.stringify({
          format: "crewmunk-e4-lot-successor-v1",
          successorRoot: path.join(path.dirname(root), "other"),
        }),
        { mode: 0o600 },
      ),
    "its own carry gone": (root) => rm(path.join(root, CARRY)),
    "an Iris launch not private": async (root) => {
      await markClosed(root);
      await chmod(path.join(root, "iris-launch.json"), 0o644);
    },
  };
  await refusedBeforeAnyWrite(t, () => spentChain(t), cases);
  // Unspoiled, the same root carries.
  const spent = await spentChain(t);
  const next = await sibling(spent, "next");
  assert.equal(budget.carryLot({ stateRoot: next, predecessorRoot: spent }).carriedMicros, 1000000);
});

test("CARRY-16 a root closed by its Iris launch before any ledger forwards exactly what it carried", async (t) => {
  // As the D32 launch leaves its root: carried (here EUR 0.50 from a closed root), probed, then
  // closed by its Iris launch with no ledger, since no pilot run opened one.
  const closed = await closeLot(await privateRoot(t), 2);
  const iris = await sibling(closed, "iris");
  budget.carryLot({ stateRoot: iris, predecessorRoot: closed });
  await seedProbe(iris);
  await markClosed(iris);
  const after = await sibling(closed, "after");
  const before = await frozen(iris);
  const carry = budget.carryLot({ stateRoot: after, predecessorRoot: iris });
  assert.deepEqual(await frozen(iris), before);
  assert.deepEqual(carry, {
    format: "crewmunk-e4-lot-carry-v1",
    predecessorRoot: iris,
    predecessorMarkerSha256: consumedGoProbeDigest(iris),
    carriedMicros: 500000,
    createdAt: carry.createdAt,
  });
  assert.equal(budget.lotCarry(iris), null);
  // EUR 0.50 hold + EUR 0.50 carried leave 16 calls of EUR 0.25.
  await seedProbe(after);
  const ledger = openReal(after);
  defer(t, () => ledger.close());
  const attempt = randomUUID();
  ledger.beginAttempt(attempt);
  for (let call = 0; call < 16; call++) spend(ledger, attempt);
  assert.throws(() => spend(ledger, attempt), /BUDGET_LIMIT/);
  // Its carry is what it forwards: gone, it would drop the chain's money; and the launch stays
  // private.
  const irisClosed = async () => {
    const root = await privateRoot(t);
    await markClosed(root);
    return root;
  };
  await refusedBeforeAnyWrite(t, irisClosed, {
    "its own carry gone": (root) => rm(path.join(root, CARRY)),
    "an Iris launch not private": (root) => chmod(path.join(root, "iris-launch.json"), 0o644),
  });
});
