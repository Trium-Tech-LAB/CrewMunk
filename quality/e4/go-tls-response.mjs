import { addAbortListener } from "node:events";

export const GO_TLS_TARGET = "https://opencode.ai/inference/go/openai/v1/chat/completions";
const OPEN_TIMEOUT_MS = 30000;

export class GoTlsError extends Error {
  constructor(reason, submitted) {
    super(reason);
    this.reason = reason;
    this.submitted = submitted;
  }
}

// The host supplies the transport and keeps its signal valid for the whole response stream.
// Response errors after HTTP 200 always occur after submission.
export function openPinnedGoResponse({ request, signal, bytes, sessionId, userAgent, authorize }) {
  if (
    typeof request !== "function" ||
    !(signal instanceof AbortSignal) ||
    typeof authorize !== "function" ||
    !Buffer.isBuffer(bytes) ||
    bytes.length < 1 ||
    bytes.length > 65536 ||
    typeof sessionId !== "string" ||
    !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(sessionId) ||
    typeof userAgent !== "string" ||
    !/^[A-Za-z0-9_./-]{1,96}$/.test(userAgent)
  )
    return Promise.reject(new GoTlsError("TRANSPORT_ERROR", false));
  // Copy before waiting for TLS or host authorization to bind the sent bytes to this call.
  const body = Buffer.from(bytes);
  const deadline = performance.now() + OPEN_TIMEOUT_MS;
  const expired = () => performance.now() >= deadline;

  return new Promise((resolve, reject) => {
    const opening = new AbortController();
    let outbound;
    let response;
    let submitted = false;
    let stopped = false;
    const cleanup = () => {
      clearTimeout(timer);
      abortSubscription[Symbol.dispose]();
    };
    const stop = (reason) => {
      if (stopped) return;
      stopped = true;
      cleanup();
      const error = new GoTlsError(reason, submitted);
      reject(error);
      opening.abort();
      response?.destroy(error);
      outbound?.destroy();
    };
    const onAbort = () => stop("REQUEST_ABORTED");
    const timer = setTimeout(() => stop("REQUEST_TIMEOUT"), OPEN_TIMEOUT_MS);
    const abortSubscription = addAbortListener(signal, onAbort);
    if (signal.aborted) return onAbort();

    const submit = async (socket) => {
      if (stopped) return;
      if (expired()) return stop("REQUEST_TIMEOUT");
      if (socket?.encrypted !== true || socket.authorized !== true) return stop("TRANSPORT_ERROR");
      let key;
      try {
        const approval = authorize(opening.signal);
        key = typeof approval?.then === "function" ? await approval : approval;
      } catch {
        return stop("AUTHORIZATION_REFUSED");
      }
      if (stopped || signal.aborted) return;
      if (expired()) return stop("REQUEST_TIMEOUT");
      if (socket.destroyed) return stop("TRANSPORT_ERROR");
      if (typeof key !== "string") return stop("AUTHORIZATION_REFUSED");
      if (!/^[A-Za-z0-9_-]{24,512}$/.test(key)) return stop("TRANSPORT_ERROR");
      try {
        outbound.setHeader("authorization", `Bearer ${key}`);
        submitted = true;
        outbound.end(body);
      } catch {
        stop("TRANSPORT_ERROR");
      }
    };

    try {
      outbound = request(
        GO_TLS_TARGET,
        {
          method: "POST",
          agent: false,
          rejectUnauthorized: true,
          minVersion: "TLSv1.2",
          servername: "opencode.ai",
          maxHeaderSize: 16384,
          headers: {
            "content-type": "application/json",
            "content-length": body.length,
            "user-agent": userAgent,
            "x-opencode-session": sessionId,
          },
        },
        (incoming) => {
          // The stream may fail before the awaiting consumer has attached its own listener.
          incoming.on("error", () => {});
          if (stopped) return incoming.destroy();
          response = incoming;
          incoming.once("close", () => {
            stopped = true;
            cleanup();
          });
          if (!submitted) return stop("TRANSPORT_ERROR");
          if (expired()) return stop("REQUEST_TIMEOUT");
          if (incoming.statusCode >= 300 && incoming.statusCode < 400)
            return stop("REDIRECT_REFUSED");
          if (incoming.statusCode !== 200) return stop("HTTP_REJECTED");
          clearTimeout(timer);
          resolve(incoming);
        },
      );
      outbound.on("error", () => stop("TRANSPORT_ERROR"));
      if (stopped) outbound.destroy();
      // Waiting for TLS leaves the HTTP headers and body unsent.
      else outbound.once("socket", (socket) => socket.once("secureConnect", () => submit(socket)));
    } catch {
      stop("TRANSPORT_ERROR");
    }
  });
}
