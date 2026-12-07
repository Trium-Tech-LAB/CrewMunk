// Qualification ledger only: no provider/config/credential access, no inference implementation.
import { createHash, randomUUID } from "node:crypto";
import {
  constants,
  closeSync,
  existsSync,
  fsyncSync,
  ftruncateSync,
  linkSync,
  lstatSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { acquireRecipeLock } from "../e2/lifecycle-control.mjs";
import { inspectGoProbeState } from "./go-receipt.mjs";
import { validIncludedGoUsage } from "./go-usage.mjs";
const MAX_CALLS = 20;
const MAX_ATTEMPTS = 4;
// The 21 Nov 2026 trigger left no ledger; its attempt and call stay consumed.
const UNRECORDED_NOV21_TRIGGER = 1;
const MAX_MICROS = 5000000;
// The 21 Nov trigger has no known cost: real Go lots hold EUR 0.5 for it; fictive tariffs do not.
const NOV21_HOLD_MICROS = 500000;
// Written once per lot, and a sequence high-water mark: a deleted or older ledger is refused.
const LOT_FILE = "budget-lot.json";
// "pi-go" is the owner's separate Pi-on-Go qualification: its own root, limits and marker
// format, never an E4 attempt or call, and no E4 pre-count.
// "e9" is E9's own envelope (D65): both harnesses in one probed root, the probe and 29 runs, the
// probe and 100 calls, EUR 25 counted from this root and the e9 roots before it only. The 21 Nov
// trigger and its hold belong to the E4 chain: recorded in the carry, never counted here.
const LOTS = Object.freeze({
  e4: { format: "crewmunk-e4-lot-v1", maxAttempts: MAX_ATTEMPTS, maxCalls: MAX_CALLS, e4: true },
  "pi-go": { format: "crewmunk-pi-go-lot-v1", maxAttempts: 2, maxCalls: 10, e4: false },
  e9: { format: "crewmunk-e9-lot-v1", maxAttempts: 30, maxCalls: 101, e4: false, e9: true },
});
const E9_MAX_MICROS = 25000000;
// A 100-call ledger outgrows the E4 kinds' 32 KiB read bound; the e9 kind alone reads 64 KiB.
const ledgerBytes = (e9) => (e9 ? 65536 : 32768);
const JOURNAL_FILE = "budget-journal.log";
const legacyFormat = "e4-qualification-budget-v1";
const meteredFormat = "e4-qualification-budget-v2";
const uuid = (value) =>
  typeof value === "string" && /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
export const GO_PROBE_MARKER = Object.freeze({
  fileName: "go-probe.json",
  format: "crewmunk-go-probe-v1",
  firstAt: Date.parse("2026-11-21T18:00:00+01:00"),
  bodySha256: "5e7bc09f029362533e365582131df4d66eb488c976f627261ff099198eb8f1f5",
});
export const GO_PROBE_RECEIPT_FILE = "go-probe-receipt.json";

function readPrivateState(file, maxSize) {
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (!info) return null;
  if (
    !info.isFile() ||
    info.uid !== process.getuid() ||
    (info.mode & 0o777) !== 0o600 ||
    info.nlink !== 1 ||
    info.size > maxSize
  )
    throw new Error("STATE_INVALID");
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const bytes = Buffer.alloc(info.size + 1);
    if (readSync(fd, bytes) !== info.size) throw new Error("STATE_INVALID");
    return bytes.subarray(0, info.size);
  } finally {
    closeSync(fd);
  }
}

function writeDurable(file, text, flag) {
  const fd = openSync(
    file,
    constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | flag,
    0o600,
  );
  try {
    writeFileSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

// The ledger keeps the creation time, so a marker lost in a creation crash is rebuilt exactly.
const lotMarker = (format, probeMarkerSha256, createdAt) =>
  JSON.stringify({ format, probeMarkerSha256, createdAt });
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

export function consumedGoProbeDigest(stateRoot) {
  const bytes = readPrivateState(path.join(stateRoot, GO_PROBE_MARKER.fileName), 1024);
  if (!bytes) return null;
  const marker = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  const createdAt =
    typeof marker?.createdAt === "string" ? Date.parse(marker.createdAt) : Number.NaN;
  if (
    marker?.format !== GO_PROBE_MARKER.format ||
    Object.keys(marker).length !== 5 ||
    marker.status !== "consumed" ||
    marker.bodySha256 !== GO_PROBE_MARKER.bodySha256 ||
    !uuid(marker.sessionId) ||
    !(createdAt >= GO_PROBE_MARKER.firstAt) ||
    new Date(createdAt).toISOString() !== marker.createdAt
  )
    throw new Error("STATE_INVALID");
  return createHash("sha256").update(bytes).digest("hex");
}

// D50: a real E4 lot continues in a new root after a key rotation. The new root names the root
// it succeeds (lot-carry.json) and claims it beside it (<old root>.successor); nothing is ever
// written inside the old root. The predecessor has one probe billed by Go at USD 0, and either no
// ledger (it forwards what its own carry holds, if any; one an Iris launch closed has one: D64)
// or a closed one: closed by its Iris launch (D55) or spent, both its attempts ended (D64), with
// its own valid carry and a quiescent ledger of known cost. The carry then records
// `carriedMicros`, all its chain reserved, bound to its ledger's digest. The new root holds the
// 21 Nov hold once, as any real lot does, plus carriedMicros, and its own probe; the owner
// accepted that attempts and calls restart there.
export const LOT_CARRY_FILE = "lot-carry.json";
const CARRY_FORMAT = "crewmunk-e4-lot-carry-v1";
const SUCCESSOR_FORMAT = "crewmunk-e4-lot-successor-v1";
const successorClaim = (root) => `${root}.successor`;
const decode = (bytes) => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
const exactKeys = (value, keys) =>
  value !== null &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  Object.keys(value).length === keys.length &&
  keys.every((key) => Object.hasOwn(value, key));

// Written by the pilot launcher before a stack that serves Iris, whose calls this ledger never
// sees: that launch closes the lot.
export const IRIS_LAUNCH_FILE = "iris-launch.json";

// Read-only: what a carry from `root` into `successorRoot` records, or a refusal. A ledger (or
// its temporary file) or a pilot receipt means the root spent beyond its probe: it then carries
// only once closed, by its Iris launch or by both its attempts, with its ledger at rest.
// shortcut: a hand-made cycle of closed roots recurses until the stack overflows, which refuses;
// no real flow builds one.
function predecessorBinding(root, successorRoot) {
  const probe = inspectGoProbeState(root);
  if (
    probe.state !== "CONSUMED_RESULT_PRESENT" ||
    probe.result.status !== "RECEIPT_SHAPE_OK" ||
    probe.result.observed.billingSource !== "go" ||
    probe.costUsd !== 0
  )
    throw new Error("STATE_INVALID");
  const names = readdirSync(root);
  const iris = names.includes(IRIS_LAUNCH_FILE);
  const lot = names.includes(LOT_FILE) ? readPrivateState(path.join(root, LOT_FILE), 1024) : null;
  const e9 = lot !== null && decode(lot)?.format === LOTS.e9.format;
  const ledger = names.includes("budget.json")
    ? readPrivateState(path.join(root, "budget.json"), ledgerBytes(e9))
    : null;
  // D55: closed by its Iris launch, or D64 spent: both attempts its probe left ran (12-01b). An
  // e9 lot has no such count: at rest, it is closed by its successor's claim.
  const closed =
    ledger !== null &&
    (e9 || iris || decode(ledger).attempts?.length === MAX_ATTEMPTS - UNRECORDED_NOV21_TRIGGER - 1);
  if (
    (!closed &&
      names.some((name) => /^\.?budget/.test(name) || name.startsWith("go-pilot-receipt-"))) ||
    // An Iris launch that is present must still be private.
    (iris && !readPrivateState(path.join(root, IRIS_LAUNCH_FILE), 4096))
  )
    throw new Error("STATE_INVALID");
  // A root carried in turn forwards what its chain carried; a closed root, or one an Iris launch
  // closed (the launcher checked its carry first), always has a carry.
  const own =
    closed || iris || names.includes(LOT_CARRY_FILE)
      ? (validCarry(root, successorRoot).carriedMicros ?? 0)
      : 0;
  const binding = { predecessorMarkerSha256: probe.markerSha256 };
  if (!closed) return own ? { ...binding, carriedMicros: own } : binding;
  const state = decode(ledger);
  const marker = decode(lot);
  const journal = new TextDecoder("utf-8", { fatal: true })
    .decode(readPrivateState(path.join(root, JOURNAL_FILE), 65536))
    .split("\n");
  if (
    names.some((name) => name.startsWith(".budget")) ||
    marker?.format !== (e9 ? LOTS.e9 : LOTS.e4).format ||
    marker.probeMarkerSha256 !== probe.markerSha256 ||
    state?.lotSha256 !== sha256(lot) ||
    state.probeMarkerSha256 !== probe.markerSha256 ||
    ![legacyFormat, meteredFormat].includes(state.format) ||
    state.unrecordedTriggerHoldMicros !== (e9 ? 0 : NOV21_HOLD_MICROS) ||
    // At rest: the journal ends on the ledger's own write, and no attempt is active.
    journal.pop() !== "" ||
    !journal.every((entry) => /^[1-9][0-9]*$/.test(entry)) ||
    Number(journal.at(-1)) !== state.seq ||
    !state.attempts.every((a) =>
      ["finished", "cancelled", "expired", "interrupted"].includes(a.status),
    ) ||
    !state.calls.every((c) => Number.isSafeInteger(c.reservedMicros) && c.reservedMicros > 0) ||
    state.reservedMicros !== state.calls.reduce((sum, c) => sum + c.reservedMicros, 0) ||
    // Every call unsent or completed at a confirmed Go zero: none reserved, none unknown.
    !lotCostKnown(root, e9 ? "e9" : "e4")
  )
    throw new Error("STATE_INVALID");
  // All it reserved counts, settled or not: a reservation is never refunded.
  const carriedMicros = own + state.reservedMicros;
  return { ...binding, predecessorLedgerSha256: sha256(ledger), carriedMicros };
}

function readClaim(root) {
  const claim = decode(readPrivateState(successorClaim(root), 4096));
  if (!exactKeys(claim, ["format", "successorRoot"]) || claim.format !== SUCCESSOR_FORMAT)
    throw new Error("STATE_INVALID");
  return claim.successorRoot;
}

function siblings(stateRoot, predecessorRoot) {
  return (
    [stateRoot, predecessorRoot].every(
      (root) => typeof root === "string" && path.isAbsolute(root) && path.resolve(root) === root,
    ) &&
    stateRoot !== predecessorRoot &&
    path.dirname(stateRoot) === path.dirname(predecessorRoot)
  );
}

// The root's carry record, or a refusal: well formed, the predecessor's claim naming this root,
// the predecessor binding as recorded, and this root claimed by `successor` only, if by anyone.
function validCarry(stateRoot, successor) {
  const carry = decode(readPrivateState(path.join(stateRoot, LOT_CARRY_FILE), 1024));
  const { predecessorRoot, createdAt } = carry;
  if (
    typeof createdAt !== "string" ||
    new Date(Date.parse(createdAt)).toISOString() !== createdAt ||
    !siblings(stateRoot, predecessorRoot) ||
    // Redundant under lotCarry, whose caller already checks this claim names `successor`; under
    // carryLot it refuses a root claimed by another one before anything is written aside.
    (lstatSync(successorClaim(stateRoot), { throwIfNoEntry: false }) &&
      (successor === null || readClaim(stateRoot) !== successor)) ||
    readClaim(predecessorRoot) !== stateRoot
  )
    throw new Error("STATE_INVALID");
  const expected = {
    format: CARRY_FORMAT,
    predecessorRoot,
    ...predecessorBinding(predecessorRoot, stateRoot),
    createdAt,
  };
  if (
    !exactKeys(carry, Object.keys(expected)) ||
    Object.entries(expected).some(([key, value]) => carry[key] !== value)
  )
    throw new Error("STATE_INVALID");
  return carry;
}

/**
 * The carry that lets this root's lot spend, or null: a well-formed record, the predecessor's
 * claim naming this root, the predecessor unchanged, and this root not itself succeeded.
 */
export function lotCarry(stateRoot) {
  try {
    return validCarry(stateRoot, null);
  } catch {
    return null;
  }
}

// D65: what the e9 roots before this carried root reserved, read along its chain once lotCarry
// has checked every link (a cycle never gets here: its recursion refused it); E4 roots add nothing.
function e9Reserved(stateRoot) {
  let micros = 0;
  for (let root = stateRoot; ; ) {
    const carry = readPrivateState(path.join(root, LOT_CARRY_FILE), 1024);
    if (!carry) return micros;
    root = decode(carry).predecessorRoot;
    const lot = readPrivateState(path.join(root, LOT_FILE), 1024);
    if (lot && decode(lot).format === LOTS.e9.format)
      micros += decode(
        readPrivateState(path.join(root, "budget.json"), ledgerBytes(true)),
      ).reservedMicros;
  }
}

// Published whole or not at all: written durably aside in the same directory, linked into place
// (a link never replaces a file), then the aside name removed. An existing file is kept only if
// `same` accepts it, never rewritten. shortcut: a crash between the link and the removal leaves
// the file with two links, which every reader refuses until the owner removes the aside name.
function createOnce(file, text, same) {
  const directory = path.dirname(file);
  const aside = path.join(directory, `.${path.basename(file)}-${randomUUID()}`);
  try {
    writeDurable(aside, text, constants.O_EXCL);
    try {
      linkSync(aside, file);
    } catch (error) {
      if (error.code !== "EEXIST" || !same(decode(readPrivateState(file, 4096)))) throw error;
    }
  } finally {
    if (lstatSync(aside, { throwIfNoEntry: false })) unlinkSync(aside);
  }
  const handle = openSync(directory, constants.O_RDONLY);
  try {
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
}

// Another root beside stateRoot already carries from this probe, even if its claim is gone. The
// probe marker's digest, not the path, names it: a moved, copied or re-cased old root is the same
// one. shortcut: only the directory of stateRoot is read, so a copy carried from another
// directory is not seen; the owner keeps every E4 lot root in ~/.crewmunk-private.
function carriedBeside(stateRoot, predecessorMarkerSha256) {
  const parent = path.dirname(stateRoot);
  return readdirSync(parent, { withFileTypes: true }).some((entry) => {
    const root = path.join(parent, entry.name);
    if (!entry.isDirectory() || root === stateRoot) return false;
    const bytes = readPrivateState(path.join(root, LOT_CARRY_FILE), 1024);
    return bytes !== null && decode(bytes).predecessorMarkerSha256 === predecessorMarkerSha256;
  });
}

/**
 * The probe launcher's first write in a new real lot root: claims predecessorRoot for stateRoot
 * (beside the old root), then records the carry in stateRoot. Throws STATE_INVALID on a refused
 * predecessor, a claim held by another root, another root carrying from it, or a re-run naming
 * another predecessor; a repeat for the same pair changes nothing.
 */
export function carryLot({ stateRoot, predecessorRoot }) {
  try {
    if (siblings(stateRoot, predecessorRoot) && realpathSync(stateRoot) === stateRoot) {
      // Read before any write: a re-run keeps the predecessor it first recorded.
      const recorded = readPrivateState(path.join(stateRoot, LOT_CARRY_FILE), 1024);
      if (recorded && decode(recorded).predecessorRoot !== predecessorRoot) throw new Error();
      // The old root's lock (beside it): an open ledger or probe there refuses the carry, and
      // none opens until its claim is published, after which its own carry check refuses it.
      const lock = acquireRecipeLock(predecessorRoot);
      try {
        const binding = predecessorBinding(predecessorRoot, stateRoot);
        if (carriedBeside(stateRoot, binding.predecessorMarkerSha256)) throw new Error();
        createOnce(
          successorClaim(predecessorRoot),
          JSON.stringify({ format: SUCCESSOR_FORMAT, successorRoot: stateRoot }),
          (claim) => claim?.successorRoot === stateRoot,
        );
        createOnce(
          path.join(stateRoot, LOT_CARRY_FILE),
          JSON.stringify({
            format: CARRY_FORMAT,
            predecessorRoot,
            ...binding,
            createdAt: new Date().toISOString(),
          }),
          (carry) =>
            carry?.predecessorRoot === predecessorRoot &&
            Object.entries(binding).every(([key, value]) => carry[key] === value),
        );
      } finally {
        lock.release();
      }
      const carry = lotCarry(stateRoot);
      if (carry) return carry;
    }
  } catch {}
  throw new Error("STATE_INVALID");
}

/**
 * Read-only: true while the root holds no lot or one of this kind: its marker's format, or with
 * no marker, the marker digest its ledger binds.
 */
export function lotKindIs(stateRoot, lot) {
  try {
    const { format } = LOTS[lot];
    const bytes = readPrivateState(path.join(stateRoot, LOT_FILE), 1024);
    if (bytes) return decode(bytes).format === format;
    // A ledger whose marker a creation crash lost names its kind through the marker's digest.
    const ledger = readPrivateState(path.join(stateRoot, "budget.json"), ledgerBytes(lot === "e9"));
    if (!ledger) return true;
    const { probeMarkerSha256, lotCreatedAt, lotSha256 } = decode(ledger);
    return sha256(lotMarker(format, probeMarkerSha256, lotCreatedAt)) === lotSha256;
  } catch {
    return false;
  }
}

/** Read-only: false once the lot's ledger holds a call whose cost is not a confirmed Go zero. */
export function lotCostKnown(stateRoot, lot = "e4") {
  try {
    const bytes = readPrivateState(path.join(stateRoot, "budget.json"), ledgerBytes(lot === "e9"));
    return (
      !bytes ||
      decode(bytes).calls.every(
        (call) =>
          call.status === "unsent" ||
          (call.status === "completed" && validIncludedGoUsage(call.goUsage)),
      )
    );
  } catch {
    return false;
  }
}

export function openBudget({
  stateRoot,
  priceQuote: suppliedQuote,
  attemptTimeoutMs = 600000,
  lot: lotName = "e4",
}) {
  const info = lstatSync(stateRoot);
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    info.uid !== process.getuid() ||
    (info.mode & 0o777) !== 0o700 ||
    realpathSync(stateRoot) !== stateRoot
  )
    throw new Error("STATE_INVALID");
  if (!Number.isSafeInteger(attemptTimeoutMs) || attemptTimeoutMs < 1 || attemptTimeoutMs > 600000)
    throw new Error("DEADLINE_INVALID");
  if (!Object.hasOwn(LOTS, lotName)) throw new Error("STATE_INVALID");
  const kind = LOTS[lotName];
  const priceQuote = structuredClone(suppliedQuote ?? null);
  const quoteDigest = createHash("sha256").update(JSON.stringify(priceQuote)).digest("hex");
  const lock = acquireRecipeLock(stateRoot);
  const file = path.join(stateRoot, "budget.json");
  const lotFile = path.join(stateRoot, LOT_FILE);
  const journalFile = path.join(stateRoot, JOURNAL_FILE);
  // The marker is written last: once it exists, ledger writes may exist.
  const writeMarker = (bytes) => {
    // Complete or absent, never empty: written aside, then renamed under the lot lock.
    if (lstatSync(lotFile, { throwIfNoEntry: false })) throw new Error("STATE_INVALID");
    const temporary = path.join(stateRoot, `.budget-lot-${randomUUID()}`);
    try {
      writeDurable(temporary, bytes, constants.O_EXCL);
      renameSync(temporary, lotFile);
    } finally {
      if (existsSync(temporary)) unlinkSync(temporary);
    }
    const directory = openSync(stateRoot, constants.O_RDONLY);
    try {
      fsyncSync(directory);
    } finally {
      closeSync(directory);
    }
  };
  let closed = false;
  let poisoned = false;
  let state;
  let maxAttempts;
  let maxCalls;
  // D55: what the predecessor chain reserved counts here, beside the 21 Nov hold; for e9, what the
  // e9 roots of the chain reserved, against E9's own cap.
  let carriedMicros = 0;
  const maxMicros = kind.e9 ? E9_MAX_MICROS : MAX_MICROS;
  const persist = () => {
    if (poisoned) throw new Error("STATE_UNAVAILABLE");
    if (Date.now() < state.lastNow) throw new Error("CLOCK_ROLLBACK");
    state.lastNow = Date.now();
    state.seq += 1;
    const temporary = path.join(stateRoot, `.budget-${randomUUID()}`);
    let fd;
    try {
      fd = openSync(
        temporary,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      );
      writeFileSync(fd, JSON.stringify(state));
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      renameSync(temporary, file);
      const syncDirectory = () => {
        const directory = openSync(stateRoot, constants.O_RDONLY);
        try {
          fsyncSync(directory);
        } finally {
          closeSync(directory);
        }
      };
      // The rename is durable before the journal entry: a power loss leaves the ledger one step
      // ahead, never behind. The second sync covers a journal file created by this write.
      syncDirectory();
      writeDurable(journalFile, `${state.seq}\n`, constants.O_APPEND);
      syncDirectory();
    } catch {
      poisoned = true;
      throw new Error("STATE_UNAVAILABLE");
    } finally {
      if (fd !== undefined) closeSync(fd);
      if (existsSync(temporary)) unlinkSync(temporary);
    }
  };
  // A real Go lot (the relay's Go hold; a fictive tariff reaches only a loopback recipe).
  const real = (kind.e4 || kind.e9) && priceQuote?.source === "go-included-hold";
  try {
    // An Iris launch is never e9: a root it closed opens no e9 lot, whatever a launcher checked
    // before the owner's admission. An E4 lot may be that launch's own, so it is not refused here.
    if (kind.e9 && lstatSync(path.join(stateRoot, IRIS_LAUNCH_FILE), { throwIfNoEntry: false }))
      throw new Error();
    const carry = real && lotCarry(stateRoot);
    if (real && !carry) throw new Error();
    carriedMicros = kind.e9 && carry ? e9Reserved(stateRoot) : (carry?.carriedMicros ?? 0);
    const probeMarkerSha256 = consumedGoProbeDigest(stateRoot);
    const probeReceipt = lstatSync(path.join(stateRoot, GO_PROBE_RECEIPT_FILE), {
      throwIfNoEntry: false,
    });
    // A Pi lot never shares a root with the E4 probe: it reads that binding elsewhere, read-only.
    // An e9 lot is always probe-bound.
    if (
      ((!probeMarkerSha256 || !(kind.e4 || kind.e9)) && (probeMarkerSha256 || probeReceipt)) ||
      (kind.e9 && !probeMarkerSha256)
    )
      throw new Error("STATE_INVALID");
    const usedByProbe = kind.e4
      ? UNRECORDED_NOV21_TRIGGER + (probeMarkerSha256 ? 1 : 0)
      : kind.e9
        ? 1
        : 0;
    maxAttempts = kind.maxAttempts - usedByProbe;
    // shortcut: calls restart at 18 in each carried root (D55), so only money bounds the chain's
    // calls, at the fixed EUR 0.25 quote; carry a call count before the quote or a bound changes.
    maxCalls = kind.maxCalls - usedByProbe;
    const holdMicros = real && kind.e4 ? NOV21_HOLD_MICROS : 0;
    const bytes = readPrivateState(file, ledgerBytes(kind.e9));
    const lot = readPrivateState(lotFile, 1024);
    const journal = readPrivateState(journalFile, 65536);
    // One sequence per completed write; a missing journal is sequence 0. A final line without
    // its newline is a torn append.
    const journalText = journal ? new TextDecoder("utf-8", { fatal: true }).decode(journal) : "";
    const complete = journalText.slice(0, journalText.lastIndexOf("\n") + 1);
    const torn = journalText.slice(complete.length);
    const entries = complete.split("\n").filter(Boolean);
    if (entries.some((entry) => !/^[1-9][0-9]*$/.test(entry))) throw new Error();
    const last = entries.length ? Number(entries.at(-1)) : 0;
    const marker = lot && JSON.parse(lot.toString("utf8"));
    if (lot && (marker?.format !== kind.format || marker.probeMarkerSha256 !== probeMarkerSha256))
      throw new Error();
    if (bytes) {
      state = JSON.parse(bytes.toString("utf8"));
      if (
        (lot && (state.lotSha256 !== sha256(lot) || last < 1)) ||
        !Number.isSafeInteger(state.seq) ||
        state.seq < 1 ||
        // The ledger may be one write ahead of its journal, never behind; a torn line must be
        // the start of the ledger's own sequence.
        !(torn
          ? state.seq === last + 1 && String(state.seq).startsWith(torn)
          : [last, last + 1].includes(state.seq)) ||
        state.unrecordedTriggerHoldMicros !== holdMicros
      )
        throw new Error();
      if (torn) {
        const fd = openSync(journalFile, constants.O_WRONLY | constants.O_NOFOLLOW);
        try {
          ftruncateSync(fd, Buffer.byteLength(complete));
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
      }
      if (
        ![legacyFormat, meteredFormat].includes(state.format) ||
        state.quoteDigest !== quoteDigest ||
        (Object.hasOwn(state, "probeMarkerSha256") ? state.probeMarkerSha256 : null) !==
          probeMarkerSha256 ||
        !Array.isArray(state.attempts) ||
        state.attempts.length > maxAttempts ||
        !Array.isArray(state.calls) ||
        state.calls.length > maxCalls ||
        !Number.isSafeInteger(state.lastNow) ||
        Date.now() < state.lastNow
      )
        throw new Error();
      if (
        state.attempts.some(
          (a) =>
            !uuid(a.id) ||
            !["active", "finished", "cancelled", "expired", "interrupted"].includes(a.status) ||
            !Number.isSafeInteger(a.deadline),
        ) ||
        new Set(state.attempts.map((a) => a.id)).size !== state.attempts.length ||
        state.calls.some(
          (c) =>
            !uuid(c.id) ||
            !uuid(c.requestKey) ||
            !/^[a-f0-9]{64}$/.test(c.fingerprint) ||
            !state.attempts.some((a) => a.id === c.attemptId) ||
            !Number.isSafeInteger(c.reservedMicros) ||
            c.reservedMicros < 1 ||
            !["reserved", "completed", "failed", "interrupted", "unsent"].includes(c.status) ||
            (Object.hasOwn(c, "goUsage") &&
              (c.status === "completed" ? !validIncludedGoUsage(c.goUsage) : c.goUsage !== null)),
        ) ||
        (state.format === meteredFormat) !== state.calls.some((c) => Object.hasOwn(c, "goUsage")) ||
        state.reservedMicros !== state.calls.reduce((sum, c) => sum + c.reservedMicros, 0) ||
        state.unrecordedTriggerHoldMicros + carriedMicros + state.reservedMicros > maxMicros
      )
        throw new Error();
      if (!lot) {
        // Without a marker, only a crash during creation is finished: an untouched ledger at seq 1.
        const lotBytes =
          typeof state.lotCreatedAt === "string" &&
          lotMarker(kind.format, probeMarkerSha256, state.lotCreatedAt);
        if (
          state.seq !== 1 ||
          state.attempts.length ||
          state.calls.length ||
          !lotBytes ||
          state.lotSha256 !== sha256(lotBytes)
        )
          throw new Error();
        writeMarker(lotBytes);
      }
      // Restart cannot reactivate an old capability or retry an unknown external effect.
      for (const a of state.attempts) if (a.status === "active") a.status = "interrupted";
      for (const c of state.calls) if (c.status === "reserved") c.status = "interrupted";
    } else {
      // A marker or a journal without its ledger means the ledger was lost or removed.
      if (lot || journalText) throw new Error();
      const lotCreatedAt = new Date().toISOString();
      const lotBytes = lotMarker(kind.format, probeMarkerSha256, lotCreatedAt);
      state = {
        format: legacyFormat,
        quoteDigest,
        probeMarkerSha256,
        lotSha256: sha256(lotBytes),
        lotCreatedAt,
        seq: 0,
        attempts: [],
        calls: [],
        unrecordedTriggerHoldMicros: holdMicros,
        reservedMicros: 0,
        lastNow: Date.now(),
      };
      // Ledger seq 1 and its journal entry first, the marker last.
      persist();
      writeMarker(lotBytes);
    }
    if (bytes) {
      state.probeMarkerSha256 = probeMarkerSha256;
      persist();
    }
  } catch {
    lock.release();
    throw new Error("STATE_INVALID");
  }
  const closeAttempt = (attempt, status) => {
    attempt.status = status;
    for (const call of state.calls)
      if (call.attemptId === attempt.id && call.status === "reserved") call.status = "interrupted";
    persist();
  };
  const active = (id) => {
    if (closed || poisoned) throw new Error("STATE_UNAVAILABLE");
    const a = state.attempts.find((a) => a.id === id);
    if (!a || a.status !== "active") throw new Error("ATTEMPT_CLOSED");
    if (Date.now() < state.lastNow) throw new Error("CLOCK_ROLLBACK");
    if (Date.now() >= a.deadline) {
      closeAttempt(a, "expired");
      throw new Error("ATTEMPT_EXPIRED");
    }
    return a;
  };
  const requireKnownGoUsage = () => {
    if (
      state.calls.some(
        (call) => call.goUsage === null && !["reserved", "unsent"].includes(call.status),
      )
    )
      throw new Error("GO_USAGE_UNCONFIRMED");
  };
  // Every reservation guard, without writing: callers can refuse before any costly step.
  const admissible = (id, { requestKey, fingerprint, meterGo }) => {
    active(id);
    requireKnownGoUsage();
    if (
      priceQuote?.currency !== "EUR" ||
      !["http-recipe-fixed-upper-bound", "go-included-hold"].includes(priceQuote?.source) ||
      !Number.isSafeInteger(priceQuote?.maxChargeMicros) ||
      priceQuote.maxChargeMicros < 1 ||
      priceQuote.maxChargeMicros > MAX_MICROS
    )
      throw new Error("PRICE_UNKNOWN");
    if (typeof meterGo !== "boolean" || !uuid(requestKey) || !/^[a-f0-9]{64}$/.test(fingerprint))
      throw new Error("CALL_ID_INVALID");
    const prior = state.calls.find((c) => c.attemptId === id && c.requestKey === requestKey);
    if (prior) throw new Error(prior.fingerprint === fingerprint ? "CALL_REPLAY" : "CALL_CONFLICT");
    if (state.calls.length >= maxCalls) throw new Error("CALL_LIMIT");
    if (state.calls.some((c) => c.status === "reserved")) throw new Error("CALL_ACTIVE");
    if (
      state.unrecordedTriggerHoldMicros +
        carriedMicros +
        state.reservedMicros +
        priceQuote.maxChargeMicros >
      maxMicros
    )
      throw new Error("BUDGET_LIMIT");
  };
  return {
    beginAttempt(id) {
      if (closed || poisoned) throw new Error("STATE_UNAVAILABLE");
      requireKnownGoUsage();
      if (!uuid(id)) throw new Error("ATTEMPT_INVALID");
      if (state.attempts.some((a) => a.id === id)) throw new Error("ATTEMPT_REUSED");
      if (state.attempts.some((a) => a.status === "active")) throw new Error("ATTEMPT_ACTIVE");
      if (state.attempts.length >= maxAttempts) throw new Error("ATTEMPT_LIMIT");
      const deadline = Date.now() + attemptTimeoutMs;
      state.attempts.push({ id, deadline, status: "active" });
      persist();
      return deadline;
    },
    reserve(id, { requestKey = randomUUID(), fingerprint = "0".repeat(64), meterGo = false } = {}) {
      admissible(id, { requestKey, fingerprint, meterGo });
      const call = randomUUID();
      state.calls.push({
        id: call,
        attemptId: id,
        requestKey,
        fingerprint,
        status: "reserved",
        reservedMicros: priceQuote.maxChargeMicros,
        ...(meterGo && { goUsage: null }),
      });
      // Old readers must fail closed before reusing a metered lot that they cannot reconcile.
      if (meterGo) state.format = meteredFormat;
      state.reservedMicros += priceQuote.maxChargeMicros;
      persist();
      // The durable write can outlast the lease before the caller can send.
      active(id);
      return call;
    },
    settle(id, status, goUsage) {
      if (!["completed", "failed", "unsent"].includes(status)) throw new Error("OUTCOME_INVALID");
      const call = state.calls.find((c) => c.id === id);
      if (!call || closed || poisoned) return;
      // The transport can prove a call unsent after an attempt closure marked it interrupted.
      if (call.status !== "reserved" && !(status === "unsent" && call.status === "interrupted"))
        return;
      if (call.goUsage === null && status === "completed") {
        if (!validIncludedGoUsage(goUsage)) throw new Error("GO_USAGE_UNCONFIRMED");
        call.goUsage = structuredClone(goUsage);
      } else if (goUsage !== undefined) throw new Error("OUTCOME_INVALID");
      call.status = status;
      persist(); // Never refund an unknown/billable request.
    },
    endAttempt(id, status = "cancelled") {
      if (closed) return;
      if (!["finished", "cancelled", "expired", "interrupted"].includes(status))
        throw new Error("OUTCOME_INVALID");
      const a = state.attempts.find((a) => a.id === id);
      if (!a || a.status !== "active") return;
      closeAttempt(a, status);
    },
    assertActive: active,
    check: admissible,
    snapshot: () => structuredClone(state),
    close() {
      if (closed) return;
      try {
        for (const a of state.attempts) if (a.status === "active") a.status = "interrupted";
        for (const c of state.calls) if (c.status === "reserved") c.status = "interrupted";
        if (!poisoned) persist();
      } finally {
        closed = true;
        lock.release();
      }
    },
  };
}
