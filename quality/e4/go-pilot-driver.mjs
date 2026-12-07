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

function validStart(frame) {
  return (
    frame?.type === "start" &&
    uuid.test(frame.runId) &&
    hex(64).test(frame.planHash) &&
    hex(64).test(frame.profileSha256) &&
    hex(40).test(frame.gitBaseSha) &&
    Number.isSafeInteger(frame.deadline) &&
    typeof frame.brief === "string" &&
    Buffer.byteLength(frame.brief) <= MAX_BRIEF
  );
}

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
 */
export async function runGoPilotDriver(
  { socketPath, profileSha256, lot = "e4", ...host },
  fixture,
) {
  if (!hex(64).test(profileSha256 ?? "")) return { status: "STOP", reason: "PROFILE_REQUIRED" };
  if (
    ["attemptId", "authority", "notAfter", "signal", "brief", "briefSha256"].some(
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
  try {
    const start = await startFrame;
    if (!validStart(start)) return { status: "STOP", reason: "WORKER_UNAVAILABLE" };
    // The server pins the profile at admission: a host running another profile never begins.
    if (start.profileSha256 !== profileSha256) {
      write({ type: "stopped", reason: "PROFILE_MISMATCH" });
      return { status: "STOP", reason: "PROFILE_MISMATCH" };
    }
    const receipt = await runGoRelayAttempt(
      lot,
      {
        ...host,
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
        : { type: "finished", receipt },
    );
    return receipt;
  } finally {
    socket.end();
  }
}
