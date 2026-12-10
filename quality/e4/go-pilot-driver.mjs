// Trusted-host driver for one admitted E4 pilot run (DECISIONS, option B). It connects to the
// worker's private socket, takes the run it is handed as its attempt, and asks the worker to
// authorize each Go call. It is the only key holder: no key, path or capability crosses the
// socket. Library only, like runGoPilotAttempt; the host script outside the checkout calls it.
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createConnection } from "node:net";
import { runGoRelayAttempt } from "./go-pilot-host.mjs";

const MAX_FRAME = 4096;
// R1 (Q-R1): the admitted task's brief, which the server bounds at admission.
const MAX_BRIEF = 3072;
const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const hex = (length) => new RegExp(`^[0-9a-f]{${length}}$`);

// D82: the families an extra check may have, and its title's bound (E3ExtraCheckTitleBytes).
const CHECK_FAMILIES = new Set(["unit", "integration", "browser", "accessibility"]);
const MAX_CHECK_TITLE = 200;

// An extra check's run names its check and the task run whose candidate it examines.
function validCheck(check) {
  return (
    typeof check === "object" &&
    check !== null &&
    !Array.isArray(check) &&
    Object.keys(check).length === 3 &&
    uuid.test(check.parentRunId) &&
    CHECK_FAMILIES.has(check.family) &&
    typeof check.title === "string" &&
    check.title.trim() !== "" &&
    Buffer.byteLength(check.title) <= MAX_CHECK_TITLE
  );
}

function validStart(frame) {
  return (
    frame?.type === "start" &&
    uuid.test(frame.runId) &&
    hex(64).test(frame.planHash) &&
    hex(64).test(frame.profileSha256) &&
    hex(40).test(frame.gitBaseSha) &&
    Number.isSafeInteger(frame.deadline) &&
    (frame.check === undefined || validCheck(frame.check)) &&
    typeof frame.brief === "string" &&
    Buffer.byteLength(frame.brief) <= MAX_BRIEF
  );
}

const code = (error) => {
  const match = /^(?:E4_HOST_)?([A-Z_]{1,64})$/.exec(error?.message ?? "");
  return match ? match[1] : "CHECK_REFUSED";
};

/**
 * The worker's per-call authority over the socket. Each request carries its own request ID and a
 * reply counts only for the request it answers; one request per call ID is in flight at a time.
 * A relay abort ends a pending decision, and close() rejects every pending request.
 */
export function workerAuthority(write) {
  const pending = new Map();
  // Authorizations the relay gave up on: a late grant reached no relay, so the call is unsent.
  const abandoned = new Map();
  let sequence = 0;
  let closed = false;
  const ask = (frame, signal) =>
    new Promise((resolve, reject) => {
      if (closed || signal?.aborted) return reject(new Error("AUTHORITY_UNAVAILABLE"));
      for (const entry of pending.values())
        if (entry.callId === frame.callId) return reject(new Error("CALL_ACTIVE"));
      const requestId = ++sequence;
      const finish = () => {
        pending.delete(requestId);
        signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        finish();
        if (frame.type === "authorize") abandoned.set(requestId, frame.callId);
        reject(new Error("ATTEMPT_CLOSED"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      pending.set(requestId, {
        callId: frame.callId,
        resolve(reply) {
          finish();
          resolve(reply);
        },
        reject(error) {
          finish();
          reject(error);
        },
      });
      write({ ...frame, requestId });
    });
  const decide = async (type, callId, signal) => {
    const reply = await ask({ type, callId }, signal);
    return reply.type === "grant" ? undefined : (reply.code ?? "AUTHORIZATION_REFUSED");
  };
  return {
    authority: {
      authorizeCall: ({ callId }, signal) => decide("authorize", callId, signal),
      recheckCall: ({ callId }, signal) => decide("recheck", callId, signal),
      async reportOutcome(callId, report) {
        const reply = await ask({ type: "outcome", callId, ...report });
        if (reply.type !== "recorded") throw new Error("OUTCOME_UNRECORDED");
      },
    },
    receive(frame) {
      const late = abandoned.get(frame?.requestId);
      if (late !== undefined && frame.callId === late) {
        abandoned.delete(frame.requestId);
        if (frame.type === "grant" && !closed)
          ask({ type: "outcome", callId: late, outcome: "unsent" }).catch(() => {});
        return;
      }
      const entry = pending.get(frame?.requestId);
      if (entry && frame.callId === entry.callId) entry.resolve(frame);
    },
    close() {
      closed = true;
      for (const entry of [...pending.values()]) entry.reject(new Error("AUTHORITY_UNAVAILABLE"));
    },
  };
}

/**
 * socketPath: the worker's private socket. profileSha256: the digest of the pilot profile this
 * host runs. lot: "e4" (OpenCode), "pi-go" (Pi-on-Go, which also needs profileRoot) or "e9"
 * (either harness in E9's own probed root). The rest are runGoRelayAttempt options without
 * attemptId, authority, notAfter or the brief, which come from the worker. The second parameter
 * is solely the relay's in-memory test fixture.
 *
 * D82: prepare(start) runs once the start frame is valid and its profile this host's, before any
 * attempt begins. It resolves with this run's own runGoRelayAttempt options (a check run's
 * shorter attempt, say), or rejects with a code: the run then stops with it, before the ledger
 * counts an attempt and with no Go call. A check run needs it: without one it stops
 * CHECK_UNSUPPORTED. startTimeoutMs: how long to wait for a start frame (default: until closed).
 * The drive gets the start frame's check, and a task run's drive may report `extraChecks`, the
 * checks it suggests, which go to the worker with the receipt.
 */
export async function runGoPilotDriver(
  { socketPath, profileSha256, lot = "e4", prepare, startTimeoutMs, ...host },
  fixture,
) {
  if (!hex(64).test(profileSha256 ?? "")) return { status: "STOP", reason: "PROFILE_REQUIRED" };
  if (
    ["check", "attemptId", "authority", "notAfter", "signal", "brief", "briefSha256"].some(
      (key) => key in host,
    )
  )
    return { status: "STOP", reason: "AUTHORITY_REQUIRED" };
  const socket = createConnection(socketPath);
  socket.on("error", () => {});
  try {
    await once(socket, "connect");
  } catch {
    return { status: "STOP", reason: "WORKER_UNAVAILABLE" };
  }
  // Closed by the worker (abort, revocation, lease loss) or lost: the attempt is cancelled and
  // every further authorization is refused.
  const closed = new AbortController();
  let started;
  const startFrame = new Promise((resolve) => {
    started = resolve;
  });
  const write = (frame) => {
    if (!socket.destroyed) socket.write(`${JSON.stringify(frame)}\n`);
  };
  const worker = workerAuthority(write);
  const close = () => {
    closed.abort();
    started(undefined);
    worker.close();
  };
  socket.on("close", close);
  let buffer = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk) => {
    buffer += chunk;
    if (buffer.length > MAX_FRAME * 4) return socket.destroy();
    for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
      let frame;
      try {
        frame = JSON.parse(buffer.slice(0, at));
      } catch {
        return socket.destroy();
      }
      buffer = buffer.slice(at + 1);
      if (frame?.type === "start") started(frame);
      else if (frame?.type === "abort") socket.destroy();
      else worker.receive(frame);
    }
  });
  const reports = [];
  const authority = {
    ...worker.authority,
    reportOutcome(callId, report) {
      const recorded = worker.authority.reportOutcome(callId, report);
      reports.push(recorded);
      return recorded;
    },
  };
  let waited;
  try {
    const start = await (startTimeoutMs === undefined
      ? startFrame
      : Promise.race([
          startFrame,
          new Promise((resolve) => {
            waited = setTimeout(resolve, startTimeoutMs, "NO_RUN");
          }),
        ]));
    if (start === "NO_RUN") return { status: "STOP", reason: "NO_RUN" };
    if (!validStart(start)) return { status: "STOP", reason: "WORKER_UNAVAILABLE" };
    // The server pins the profile at admission: a host running another profile never begins.
    if (start.profileSha256 !== profileSha256) {
      write({ type: "stopped", reason: "PROFILE_MISMATCH" });
      return { status: "STOP", reason: "PROFILE_MISMATCH" };
    }
    const stop = (reason) => {
      write({ type: "stopped", reason });
      return { status: "STOP", reason };
    };
    if (start.check && typeof prepare !== "function") return stop("CHECK_UNSUPPORTED");
    let own = {};
    if (typeof prepare === "function") {
      try {
        own = (await prepare(start)) ?? {};
      } catch (error) {
        return stop(code(error));
      }
      if (
        ["attemptId", "authority", "notAfter", "signal", "brief", "check"].some((key) => key in own)
      )
        return stop("AUTHORITY_REQUIRED");
    }
    let suggested;
    const drive = own.drive ?? host.drive;
    const receipt = await runGoRelayAttempt(
      lot,
      {
        ...host,
        ...own,
        // The drive sees the check it performs; a task run's drive may report suggestions.
        drive: async (sandbox) => {
          const reported = await drive({ ...sandbox, ...(start.check && { check: start.check }) });
          if (!start.check) suggested = reported?.extraChecks;
          return reported;
        },
        ...(start.check && { check: start.check }),
        attemptId: start.runId,
        authority,
        notAfter: start.deadline,
        signal: closed.signal,
        // The exact bytes the worker sent, and their digest for the guest's receipt.
        brief: start.brief,
        briefSha256: createHash("sha256").update(start.brief, "utf8").digest("hex"),
      },
      fixture,
    );
    // Every outcome reaches the worker before the receipt; a missing one stays unknown there.
    await Promise.allSettled(reports);
    write(
      receipt.status === "STOP"
        ? { type: "stopped", reason: receipt.reason }
        : {
            type: "finished",
            receipt,
            // Only with a candidate: a check examines one (the worker checks each suggestion).
            ...(receipt.candidate && Array.isArray(suggested) && suggested.length > 0
              ? { extraChecks: suggested }
              : {}),
          },
    );
    return receipt;
  } finally {
    clearTimeout(waited);
    socket.end();
  }
}
