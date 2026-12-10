// Trusted-host entry for one E4 Go pilot attempt. Library only, like runGoProbe: the host
// script outside the checkout supplies getKey, getCostAssurance and drive (the sandbox run).
// The key stays in host memory; the sandbox only receives the relay URL and capability.
import { createHash, randomUUID } from "node:crypto";
import { constants, closeSync, fsyncSync, openSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import { admitGoPilotCall } from "./go-transport.mjs";
import { createRelay, validAuthority } from "./relay.mjs";

// The receipt follows the ledger lot: a Pi-on-Go run can never write an E4 pilot receipt.
const KINDS = Object.freeze({
  e4: { format: "crewmunk-go-pilot-receipt-v1", file: "go-pilot-receipt-", fields: {} },
  "pi-go": {
    format: "crewmunk-pi-go-receipt-v1",
    file: "pi-go-receipt-",
    fields: { lot: "pi-go", countsTowardE4: false },
  },
  // D65: E9's own envelope, either harness, in one probed root.
  e9: {
    format: "crewmunk-e9-receipt-v1",
    file: "e9-receipt-",
    fields: { lot: "e9", countsTowardE4: false },
  },
});

function writeReceipt(stateRoot, kind, receipt) {
  const file = path.join(stateRoot, `${kind.file}${receipt.attemptId}.json`);
  const fd = openSync(
    file,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    writeFileSync(fd, JSON.stringify(receipt));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  const directory = openSync(stateRoot, constants.O_RDONLY);
  try {
    fsyncSync(directory);
  } finally {
    closeSync(directory);
  }
}

// The counts of one run must agree: any request that bypassed or skipped a hop shows up. An E4
// run adds the server's grants as a fifth count.
function reconcile(reported, ledgerCalls, relayRequests, serverGrants) {
  const count = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : null);
  const guestBridgeRequests = count(reported?.guestBridgeRequests);
  const hostBridgeReceipts = count(reported?.hostBridgeReceipts);
  return {
    guestBridgeRequests,
    hostBridgeReceipts,
    ledgerCalls,
    relayRequests,
    ...(serverGrants !== undefined && { serverGrants }),
    consistent:
      guestBridgeRequests !== null &&
      [hostBridgeReceipts, ledgerCalls, relayRequests, serverGrants ?? ledgerCalls].every(
        (value) => value === guestBridgeRequests,
      ),
  };
}

// R2 (STATE.md R1 residual N4): the drive's candidate in exactly the executor's shape
// (go-pilot-executor.ts), or null when it reports none; undefined when it reports anything else.
function checkedCandidate(reported) {
  const candidate = reported?.candidate;
  if (candidate === undefined || candidate === null) return null;
  const { baseSha, diffSha256, files, bytes } = candidate;
  const count = (value, max) => Number.isSafeInteger(value) && value >= 1 && value <= max;
  return typeof candidate === "object" &&
    !Array.isArray(candidate) &&
    Object.keys(candidate).length === 4 &&
    /^[0-9a-f]{40}$/.test(baseSha) &&
    /^[0-9a-f]{64}$/.test(diffSha256) &&
    count(files, 20) &&
    count(bytes, 65536)
    ? { baseSha, diffSha256, files, bytes }
    : undefined;
}

// D82: a check run's result as its drive reports it, on the run's own candidate (the test it
// wrote): the exit code of the test in the isolated sandbox, its wall time and that sandbox's
// resources. Undefined when it reports anything else.
function checkedResult(reported, candidate) {
  const result = reported?.check;
  if (typeof result !== "object" || result === null || Array.isArray(result) || !candidate)
    return undefined;
  const { exitCode, durationMs, resources } = result;
  const int = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
  return Object.keys(result).length === 3 &&
    int(exitCode, 0, 255) &&
    int(durationMs, 0, 7200000) &&
    typeof resources === "object" &&
    resources !== null &&
    Object.keys(resources).length === 3 &&
    int(resources.cpus, 1, 8) &&
    int(resources.memoryMiB, 64, 8192) &&
    resources.network === "none"
    ? {
        testSha256: candidate.diffSha256,
        exitCode,
        durationMs,
        resources: { cpus: resources.cpus, memoryMiB: resources.memoryMiB, network: "none" },
      }
    : undefined;
}

/**
 * R2: the patch a real-task recipe wrote beside the exercise bundle (candidate-<runId>.patch),
 * read once and checked against the candidate it reported on this run's base: a private regular
 * file of the owner's, its size, digest and `diff --git` count. Returns its bytes.
 */
export async function readCandidatePatch(file, candidate, base) {
  const invalid = () => new Error("CANDIDATE_INVALID");
  const checked = checkedCandidate({ candidate });
  if (!checked || checked.baseSha !== base) throw invalid();
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => {
    throw invalid();
  });
  try {
    const meta = await handle.stat();
    if (
      !meta.isFile() ||
      (meta.mode & 0o777) !== 0o600 ||
      meta.uid !== process.getuid() ||
      meta.nlink !== 1 ||
      meta.size !== checked.bytes
    )
      throw invalid();
    const patch = await handle.readFile();
    // Base85 lines of a binary patch hold no space, so only a file header starts with this.
    const files = patch.toString("latin1").match(/^diff --git /gm)?.length ?? 0;
    if (
      patch.length !== checked.bytes ||
      createHash("sha256").update(patch).digest("hex") !== checked.diffSha256 ||
      files !== checked.files
    )
      throw invalid();
    return patch;
  } finally {
    await handle.close();
  }
}

// Status and usage only: no prompt, output, key, prefix, capability or account reference. R1: the
// candidate patch's digest, checked here (R2), or null.
function normalize(kind, ledger, attemptId, transport, reconciliation, candidate, check) {
  return {
    format: kind.format,
    ...kind.fields,
    attemptId,
    attemptStatus: ledger.attempts.find(({ id }) => id === attemptId).status,
    transport,
    calls: ledger.calls
      .filter((call) => call.attemptId === attemptId)
      .map((call) =>
        call.status === "completed" && call.goUsage
          ? { outcome: "settled", usage: call.goUsage }
          : { outcome: call.status === "unsent" ? "unsent" : "unknown", usage: null },
      ),
    ledger: {
      attempts: ledger.attempts.length,
      calls: ledger.calls.length,
      reservedMicros: ledger.reservedMicros,
    },
    reconciliation,
    candidate,
    // D82: a check run's test result; a task run's receipt has none.
    ...(check && { check }),
    admissionGranted: false,
    pilotQualified: false,
  };
}

/**
 * drive({ baseUrl, capability, attemptId, deadline, signal, brief, briefSha256 }) runs the sandbox
 * against the loopback relay and resolves when it is done; a rejection cancels the attempt. brief
 * and its digest come from the worker's start frame (go-pilot-driver.mjs). The second parameter is
 * solely the relay's in-memory test fixture.
 */
export function runGoPilotAttempt(options, fixture) {
  return runGoRelayAttempt("e4", options, fixture);
}

/**
 * Same run for a named ledger lot. "pi-go" is the owner's separate Pi-on-Go qualification: it
 * needs profileRoot, the E4 root whose probe binding it reads without writing there. It runs live
 * only as a server-admitted run (attemptId, authority, notAfter), like E4 (DECISIONS D-A). "e9"
 * (D65) is either harness's admitted run in E9's own probed root: no profileRoot, never offline.
 */
export async function runGoRelayAttempt(lot, options, fixture) {
  if (!Object.hasOwn(KINDS, lot)) return { status: "STOP", reason: "LOT_INVALID" };
  const kind = KINDS[lot];
  const {
    stateRoot,
    profileRoot,
    admission,
    getKey,
    getCostAssurance,
    drive,
    attemptTimeoutMs = 600000,
    attemptId,
    authority,
    notAfter,
    signal: cancel,
    brief,
    briefSha256,
    // The Go calls this run may send (PI_RUN_MAX_CALLS for a Pi run); none: no bound of its own.
    maxRunCalls = Number.POSITIVE_INFINITY,
    // D82: the start frame's check, for a check run: its drive must report the test's result.
    check,
  } = options ?? {};
  if (typeof drive !== "function") return { status: "STOP", reason: "DRIVE_REQUIRED" };
  // Unset (no bound of its own) or a positive safe integer: any other value, NaN or a string,
  // would make the bound check false for every call and remove it silently.
  const limit = options?.maxRunCalls;
  if (limit !== undefined && !(Number.isSafeInteger(limit) && limit >= 1))
    return { status: "STOP", reason: "RUN_CALL_LIMIT_INVALID" };
  // The attempt is the server's admitted run, and the server authorizes each of its calls: always
  // for E4; for Pi-on-Go all three or none (offline, where the relay allows the fixture only).
  const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
  const offline = attemptId === undefined && authority === undefined && notAfter === undefined;
  if (
    !(lot === "pi-go" && offline) &&
    (typeof attemptId !== "string" ||
      !uuid.test(attemptId) ||
      !validAuthority(authority) ||
      !Number.isSafeInteger(notAfter))
  )
    return { status: "STOP", reason: "AUTHORITY_REQUIRED" };
  if ((lot === "pi-go") === (profileRoot === undefined))
    return { status: "STOP", reason: "PROFILE_ROOT_INVALID" };
  // A check runs only as a server-admitted run, on a task run's candidate it names.
  if (check !== undefined && (offline || !uuid.test(check?.parentRunId ?? "")))
    return { status: "STOP", reason: "CHECK_INVALID" };
  let serverGrants = 0;
  let asking = 0;
  const counted = authority && {
    // Every call of an admitted run is granted here before its reservation and its send: past
    // maxRunCalls grants, the next one is refused before the server or Go sees it. A grant later
    // unsent still counts, so at most maxRunCalls calls are ever sent.
    authorizeCall: async (call, signal) => {
      if (serverGrants + asking >= maxRunCalls) return "RUN_CALL_LIMIT";
      asking++;
      let refusal;
      try {
        refusal = await authority.authorizeCall(call, signal);
      } finally {
        asking--;
      }
      if (refusal === undefined) serverGrants++;
      return refusal;
    },
    recheckCall: (call, signal) => authority.recheckCall(call, signal),
    reportOutcome: (callId, report) => authority.reportOutcome(callId, report),
  };
  const goPilot = { admission, getKey, getCostAssurance, ...(counted && { authority: counted }) };
  // From now; the 5 s margin covers opening the ledger and the listener after the preflight.
  const coverUntil = () => Date.now() + attemptTimeoutMs + 5000;
  const keyExpiry =
    admission?.keyExpiresAt === "never"
      ? Number.POSITIVE_INFINITY
      : Date.parse(admission?.keyExpiresAt);
  // The review stays fresh for 15 minutes (go-transport); it and the key must outlast the attempt.
  const covered = (until) =>
    Date.parse(admission?.reviewedAt) + 900000 >= until && keyExpiry >= until;
  if (!covered(coverUntil())) return { status: "STOP", reason: "ADMISSION_REQUIRED" };
  // Preflight so a refused profile or cost assurance does not consume one of the two attempts. Its
  // key read may wait 20 s on a Keychain dialog: the cost assurance, then the review, must cover
  // the attempt from after it.
  const preflight = await admitGoPilotCall(
    { admission, getKey, getCostAssurance, stateRoot: profileRoot ?? stateRoot },
    coverUntil,
  );
  if (preflight.reason) return { status: "STOP", reason: preflight.reason };
  if (!covered(coverUntil())) return { status: "STOP", reason: "ADMISSION_REQUIRED" };
  // Ledger refusals (STATE_INVALID, ATTEMPT_LIMIT, GO_USAGE_UNCONFIRMED...) return STOP.
  const refused = (error) => ({
    status: "STOP",
    reason: /^[A-Z_]{1,64}$/.test(error?.message) ? error.message : "ATTEMPT_REFUSED",
  });
  let relay;
  try {
    const separate = lot === "e4" ? {} : lot === "e9" ? { lot } : { lot, profileRoot };
    relay = await createRelay({ stateRoot, goPilot, attemptTimeoutMs, ...separate }, fixture);
  } catch (error) {
    return refused(error);
  }
  try {
    const id = attemptId ?? randomUUID();
    let attempt;
    try {
      await relay.listen();
      // E4: the attempt must end by the server's deadline, its lease minus 120 s, or the lease
      // could lapse with a call in flight. 1 s covers the gap to beginAttempt's own clock read.
      if (notAfter !== undefined && Date.now() + attemptTimeoutMs + 1000 > notAfter)
        return { status: "STOP", reason: "DEADLINE_EXCEEDS_LEASE" };
      // A run the worker already ended (revocation, abort) is refused before the ledger counts it.
      attempt = relay.beginAttempt({ id, signal: cancel });
    } catch (error) {
      return refused(error);
    }
    // The driver's cancellation (socket closed, worker abort) ends the attempt like its deadline.
    const signal = AbortSignal.any([
      AbortSignal.timeout(Math.max(1, attempt.deadline - Date.now())),
      ...(cancel ? [cancel] : []),
    ]);
    const { baseUrl, capability, deadline } = attempt;
    let reported;
    let candidate = null;
    let result;
    const deadlineReached = new Promise((resolve) =>
      signal.addEventListener("abort", resolve, { once: true }),
    );
    try {
      const driving = Promise.resolve().then(() =>
        drive({
          baseUrl,
          capability,
          attemptId: id,
          deadline,
          signal,
          ...(brief !== undefined && { brief, briefSha256 }),
        }),
      );
      // A drive that ignores its signal must not hold the receipt or the relay past the deadline.
      driving.catch(() => {});
      reported = await Promise.race([driving, deadlineReached]);
      // A malformed candidate is no result: the attempt is cancelled, never finished. So is a
      // check run without its test's result.
      candidate = signal.aborted ? null : checkedCandidate(reported);
      result = check && !signal.aborted ? checkedResult(reported, candidate) : undefined;
      if (signal.aborted || candidate === undefined || (check && !result)) {
        relay.cancelAttempt(id);
        if (check) candidate = null;
      } else relay.finishAttempt(id);
    } catch {
      relay.cancelAttempt(id);
    }
    const ledger = relay.snapshot();
    const ledgerCalls = ledger.calls.filter((call) => call.attemptId === id).length;
    const receipt = normalize(
      kind,
      ledger,
      id,
      fixture ? "FIXTURE_REQUEST" : "PINNED_TLS_REQUEST",
      // The deadline won: whatever drive reports later is not part of this run.
      reconcile(
        signal.aborted ? undefined : reported,
        ledgerCalls,
        relay.requests(id),
        authority ? serverGrants : undefined,
      ),
      candidate ?? null,
      result && { parentRunId: check.parentRunId, family: check.family, ...result },
    );
    writeReceipt(stateRoot, kind, receipt);
    return receipt;
  } finally {
    await relay.close();
  }
}
