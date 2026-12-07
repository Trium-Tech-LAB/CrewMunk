// Trusted-host side of Iris in Chat (M2 lot 2). Library only, like runGoPilotAttempt: the host
// script outside the checkout, which already holds the Go key for E4 (D15), calls it with getKey.
// The API admits and settles each reply; it writes one {callId, body} line to this private socket
// and never sees the key or its path. The host sends through the pinned Go route only.
import { lstat } from "node:fs/promises";
import { chmod } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { createServer } from "node:net";
import { dirname } from "node:path";
import { GoTlsError, openPinnedGoResponse } from "./go-tls-response.mjs";
import { GO_MODEL } from "./go-usage.mjs";

const MAX_LINE = 96 * 1024;
// The most completion tokens any Iris call may ask: a plan draft's (COLLAB23, iris.ts
// PLAN_COMPLETION); Chat replies, summaries and learning ask 512. The EUR 0.25 hold covers it.
export const IRIS_COMPLETION_LIMIT = 2048;
// Below the API's default 60 s, so the host's answer always arrives before the API gives up and
// records an unknown cost.
export const IRIS_HOST_TIMEOUT_MS = 50000;
const MAX_RESPONSE = 64 * 1024;
const uuid = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const plain = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const only = (value, keys) => plain(value) && Object.keys(value).every((key) => keys.includes(key));

// Text-only Chat Completions for the pinned model, as the API builds it: nothing else is sent.
function chatBody(body) {
  return (
    only(body, ["model", "messages", "max_tokens", "stream"]) &&
    body.model === GO_MODEL &&
    body.stream === false &&
    Number.isSafeInteger(body.max_tokens) &&
    body.max_tokens >= 1 &&
    body.max_tokens <= IRIS_COMPLETION_LIMIT &&
    Array.isArray(body.messages) &&
    body.messages.length >= 2 &&
    body.messages.every(
      (m) =>
        only(m, ["role", "content"]) &&
        ["system", "user", "assistant"].includes(m.role) &&
        typeof m.content === "string",
    )
  );
}

async function readBounded(incoming) {
  const chunks = [];
  let size = 0;
  for await (const chunk of incoming) {
    size += chunk.length;
    if (size > MAX_RESPONSE) throw new Error("RESPONSE_LIMIT");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** One call: "not_submitted" only when no byte reached the provider; else the raw response. */
export async function sendIrisChat({ callId, body }, { getKey, request = httpsRequest, signal }) {
  if (typeof callId !== "string" || !uuid.test(callId) || !chatBody(body))
    return { outcome: "not_submitted" };
  const bytes = Buffer.from(JSON.stringify(body));
  let incoming;
  try {
    incoming = await openPinnedGoResponse({
      request,
      signal,
      bytes,
      sessionId: callId,
      userAgent: "crewmunk-iris-chat/1",
      // openPinnedGoResponse asks for the key only once the TLS socket is authorized.
      authorize: () => getKey(),
    });
  } catch (error) {
    return error instanceof GoTlsError && !error.submitted
      ? { outcome: "not_submitted" }
      : // Submitted, then refused, redirected or cut: the API records the cost as unknown.
        { outcome: "response", status: 0, type: "", body: "" };
  }
  try {
    const type = String(incoming.headers["content-type"] ?? "")
      .split(";")[0]
      .trim()
      .toLowerCase();
    return {
      outcome: "response",
      status: incoming.statusCode,
      type,
      body: await readBounded(incoming),
    };
  } catch {
    incoming.destroy();
    return { outcome: "response", status: 0, type: "", body: "" };
  }
}

/** Listens on a socket in a directory private to this user; one request line per connection. */
export async function serveIrisChat({
  socketPath,
  getKey,
  request = httpsRequest,
  timeoutMs = IRIS_HOST_TIMEOUT_MS,
  idleMs = 10000,
}) {
  if (typeof getKey !== "function") throw new Error("IRIS_HOST_KEY_REQUIRED");
  const parent = await lstat(dirname(socketPath));
  if (
    !parent.isDirectory() ||
    parent.isSymbolicLink() ||
    (parent.mode & 0o077) !== 0 ||
    parent.uid !== process.getuid?.()
  )
    throw new Error("IRIS_HOST_SOCKET_DIRECTORY");
  const server = createServer((socket) => {
    let line = "";
    let taken = false;
    // A request the host will not send is always answered, so the API records not_sent.
    const refuse = () => {
      taken = true;
      socket.end(`${JSON.stringify({ outcome: "not_submitted" })}\n`);
    };
    socket.setEncoding("utf8");
    socket.on("error", () => {});
    // A connection that never completes its line is answered and closed, not kept open.
    socket.setTimeout(idleMs, () => {
      if (!taken) refuse();
    });
    socket.on("data", async (chunk) => {
      if (taken) return;
      line += chunk;
      if (line.length > MAX_LINE) return refuse();
      if (!line.includes("\n")) return;
      taken = true;
      socket.setTimeout(0);
      let call;
      try {
        call = JSON.parse(line.slice(0, line.indexOf("\n")));
      } catch {
        call = {};
      }
      const answer = await sendIrisChat(call ?? {}, {
        getKey,
        request,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!socket.destroyed) socket.end(`${JSON.stringify(answer)}\n`);
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  await chmod(socketPath, 0o600);
  return {
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
