// Local evidence only. A readable receipt never grants admission or proves the account.
import { randomUUID } from "node:crypto";
import {
  constants,
  closeSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { GO_PROBE_MARKER, GO_PROBE_RECEIPT_FILE, consumedGoProbeDigest } from "./budget.mjs";

import { GO_PROBE_LIMITS, validIncludedGoUsage } from "./go-usage.mjs";

const ROOT = fileURLToPath(new URL("../../", import.meta.url)).replace(/\/$/, "");
const FORMAT = "crewmunk-go-probe-receipt-v1";
export const BOUND_GO_PROBE_RECEIPT = "crewmunk-go-probe-receipt-v2";
const MAX_BYTES = 4096;
const STOP_REASONS = new Set([
  "ADMISSION_REQUIRED",
  "BILLING_UNCONFIRMED",
  "COST_ASSURANCE_REQUIRED",
  "HTTP_REJECTED",
  "PROBE_REFUSED",
  "REDIRECT_REFUSED",
  "REQUEST_TIMEOUT",
  "RESPONSE_AMBIGUOUS",
  "RESPONSE_INVALID",
  "RESPONSE_LIMIT",
  "TEXT_MISMATCH",
  "TOO_EARLY",
  "TRANSPORT_ERROR",
  "USAGE_AMBIGUOUS",
]);

export function goProbeStatePaths(stateRoot) {
  if (
    typeof stateRoot !== "string" ||
    !path.isAbsolute(stateRoot) ||
    path.resolve(stateRoot) !== stateRoot ||
    stateRoot === ROOT ||
    stateRoot.startsWith(ROOT + path.sep)
  )
    throw new Error("STATE_INVALID");
  for (const [directory, privateMode] of [
    [path.dirname(stateRoot), false],
    [stateRoot, true],
  ]) {
    const info = lstatSync(directory);
    if (
      !info.isDirectory() ||
      info.isSymbolicLink() ||
      info.uid !== process.getuid() ||
      (info.mode & (privateMode ? 0o077 : 0o022)) !== 0 ||
      realpathSync(directory) !== directory
    )
      throw new Error("STATE_INVALID");
  }
  return {
    marker: path.join(stateRoot, GO_PROBE_MARKER.fileName),
    receipt: path.join(stateRoot, GO_PROBE_RECEIPT_FILE),
  };
}

function hasKeys(value, keys) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

function validResult(result) {
  if (
    result?.attemptConsumed !== true ||
    result.admissionGranted !== false ||
    result.accountVerifiedByCode !== false ||
    result.pilotQualified !== false ||
    !["IN_MEMORY_FIXTURE", "PINNED_TLS_REQUEST"].includes(result.transport)
  )
    return false;
  const common = [
    "status",
    "attemptConsumed",
    "admissionGranted",
    "accountVerifiedByCode",
    "pilotQualified",
    "transport",
  ];
  if (result.status === "STOP")
    return hasKeys(result, [...common, "reason"]) && STOP_REASONS.has(result.reason);
  return (
    result.status === "RECEIPT_SHAPE_OK" &&
    result.provenanceVerified === false &&
    hasKeys(result, [...common, "provenanceVerified", "observed"]) &&
    validIncludedGoUsage(result.observed, GO_PROBE_LIMITS)
  );
}

function privateReceipt(info) {
  return (
    info.isFile() &&
    info.uid === process.getuid() &&
    (info.mode & 0o777) === 0o600 &&
    info.nlink === 1 &&
    info.size <= MAX_BYTES
  );
}

function readReceipt(file) {
  const entry = lstatSync(file, { throwIfNoEntry: false });
  if (!entry) return undefined;
  if (!privateReceipt(entry)) throw new Error("STATE_INVALID");

  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!privateReceipt(info) || entry.dev !== info.dev || entry.ino !== info.ino)
      throw new Error("STATE_INVALID");
    const bytes = Buffer.alloc(info.size + 1);
    if (readSync(fd, bytes) !== info.size) throw new Error("STATE_INVALID");
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, info.size)),
    );
  } finally {
    closeSync(fd);
  }
}

function bindable(result, profileProof) {
  return (
    result.status === "RECEIPT_SHAPE_OK" &&
    result.transport === "PINNED_TLS_REQUEST" &&
    typeof profileProof === "string" &&
    /^[a-f0-9]{64}$/.test(profileProof)
  );
}

// The transport calls this only as owner of the shared probe/budget lock.
export function persistGoProbeReceipt(stateRoot, markerSha256, result, profileProof) {
  const { receipt } = goProbeStatePaths(stateRoot);
  if (
    !markerSha256 ||
    consumedGoProbeDigest(stateRoot) !== markerSha256 ||
    !validResult(result) ||
    (profileProof !== undefined && !bindable(result, profileProof))
  )
    throw new Error("STATE_INVALID");

  const temporary = path.join(stateRoot, `.go-probe-receipt-${randomUUID()}`);
  const fd = openSync(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  let ownPath = temporary;
  let directory;
  try {
    const saved =
      profileProof === undefined
        ? { format: FORMAT, markerSha256, result }
        : { format: BOUND_GO_PROBE_RECEIPT, markerSha256, result, profileProof };
    writeFileSync(fd, JSON.stringify(saved));
    fsyncSync(fd);
    directory = openSync(stateRoot, constants.O_RDONLY | constants.O_NOFOLLOW);
    if (lstatSync(receipt, { throwIfNoEntry: false })) throw new Error("STATE_INVALID");
    renameSync(temporary, receipt);
    ownPath = receipt;
    fsyncSync(directory);
  } catch (error) {
    try {
      // The open descriptor pins the inode while the shared lock protects the pathname.
      const owned = fstatSync(fd, { bigint: true });
      const current = lstatSync(ownPath, { bigint: true, throwIfNoEntry: false });
      if (current?.dev === owned.dev && current.ino === owned.ino) {
        try {
          unlinkSync(ownPath);
        } catch (unlinkError) {
          if (ownPath !== receipt) throw unlinkError;
          ftruncateSync(fd, 0);
          fsyncSync(fd);
        }
        if (ownPath === receipt) fsyncSync(directory);
      }
    } catch {
      // The original write failure remains decisive even if cleanup also fails.
    }
    throw error;
  } finally {
    for (const descriptor of [fd, directory]) {
      if (descriptor === undefined) continue;
      try {
        closeSync(descriptor);
      } catch {
        // Both fsync results, rather than closing descriptors, decide publication.
      }
    }
  }
}

function inspection(state, markerSha256 = null, result = null) {
  return {
    state,
    markerSha256,
    result,
    costUsd: result?.observed?.costUsd ?? null,
    admissionGranted: false,
  };
}

function readProbeRecord(stateRoot) {
  const { receipt } = goProbeStatePaths(stateRoot);
  // The result is published after the marker, under the writer's lock.
  const saved = readReceipt(receipt);
  const markerSha256 = consumedGoProbeDigest(stateRoot);
  if (saved !== undefined) {
    const fields = ["format", "markerSha256", "result"];
    const bound = saved?.format === BOUND_GO_PROBE_RECEIPT;
    if (
      !markerSha256 ||
      !hasKeys(saved, bound ? [...fields, "profileProof"] : fields) ||
      (!bound && saved.format !== FORMAT) ||
      saved.markerSha256 !== markerSha256 ||
      !validResult(saved.result) ||
      (bound && !bindable(saved.result, saved.profileProof))
    )
      throw new Error("STATE_INVALID");
  }
  return { saved, markerSha256 };
}

export function inspectGoProbeState(stateRoot) {
  try {
    const { saved, markerSha256 } = readProbeRecord(stateRoot);
    if (saved) return inspection("CONSUMED_RESULT_PRESENT", markerSha256, saved.result);
    return markerSha256
      ? inspection("CONSUMED_RESULT_UNKNOWN", markerSha256)
      : inspection("NOT_ATTEMPTED");
  } catch {
    return inspection("STATE_INCONSISTENT");
  }
}

// Private host caller only. The public summary excludes the keyed proof.
export function readBoundGoProbeReceipt(stateRoot) {
  const { saved } = readProbeRecord(stateRoot);
  return saved?.format === BOUND_GO_PROBE_RECEIPT ? saved : null;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result =
    process.argv.length === 4 && process.argv[2] === "--read"
      ? inspectGoProbeState(process.argv[3])
      : inspection("STATE_INCONSISTENT");
  if (result.state === "STATE_INCONSISTENT") process.exitCode = 2;
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
