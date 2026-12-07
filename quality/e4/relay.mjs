// Trusted qualification relay: a loopback recipe upstream, or the gated Go pilot route.
import { X509Certificate, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { addAbortListener, once } from "node:events";
import { realpathSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import path from "node:path";
import { openBudget } from "./budget.mjs";
import { GO_TLS_TARGET, GoTlsError, openPinnedGoResponse } from "./go-tls-response.mjs";
import { admitGoPilotCall } from "./go-transport.mjs";
import { GO_MODEL, GO_RELAY_LIMITS, inspectIncludedGoUsage } from "./go-usage.mjs";
const UPSTREAM_PATH = new URL(GO_TLS_TARGET).pathname;
const MAX_BODY = 65536;
const MAX_RESPONSE = 32768;
const MAX_FRAME = 16384;
// Keep-alive comments are not tokens: they get their own bound, besides the byte cap.
const MAX_IDLE_FRAMES = 1024;
// Metered streams scale with max_tokens: about 250 B per token chunk, bounded at 4x that.
const meteredLimits = (completion) => ({
  bytes: 16384 + completion * 1024,
  frames: completion + 64,
});
const SSE_END = /\r?\n\r?\n/;
const outputHeaders = (type) => ({ "content-type": type, "cache-control": "no-store" });
const userAgent = "crewmunk-e4-qualification/1";
// A pilot call needs the 30 s TLS open timeout plus a 30 s stream allowance before the
// attempt deadline: a call still running at expiry would close the whole lot as unknown.
const PILOT_CALL_MARGIN_MS = 60000;
// Accounting hold per pilot call: 18 calls stay within EUR 4.5 of the EUR 5 lot cap.
export const GO_PILOT_QUOTE = Object.freeze({
  currency: "EUR",
  maxChargeMicros: 250000,
  source: "go-included-hold",
});

// Nested request shape: text-only Chat Completions as sent by OpenCode and Pi, nothing else.
const text = (value) => typeof value === "string";
const plain = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const keys = (value, required, optional = []) =>
  plain(value) &&
  required.every((key) => Object.hasOwn(value, key)) &&
  Object.keys(value).every((key) => required.includes(key) || optional.includes(key));
const textPart = (part) => keys(part, ["type", "text"]) && part.type === "text" && text(part.text);
const toolCall = (call) =>
  keys(call, ["id", "type", "function"]) &&
  text(call.id) &&
  call.type === "function" &&
  keys(call.function, ["name", "arguments"]) &&
  text(call.function.name) &&
  text(call.function.arguments);
function validMessage(m) {
  if (!keys(m, ["role"], ["content", "tool_calls", "tool_call_id", "name", "reasoning_content"]))
    return false;
  const assistant = m.role === "assistant";
  return (
    ["system", "user", "assistant", "tool"].includes(m.role) &&
    (m.content == null
      ? assistant
      : text(m.content) || (Array.isArray(m.content) && m.content.every(textPart))) &&
    (m.tool_calls === undefined ||
      (assistant && Array.isArray(m.tool_calls) && m.tool_calls.every(toolCall))) &&
    (m.role === "tool" ? text(m.tool_call_id) : m.tool_call_id === undefined) &&
    (m.name === undefined || text(m.name)) &&
    (m.reasoning_content === undefined || (assistant && text(m.reasoning_content)))
  );
}
const validTool = (tool) =>
  keys(tool, ["type", "function"]) &&
  tool.type === "function" &&
  keys(tool.function, ["name"], ["description", "parameters", "strict"]) &&
  text(tool.function.name) &&
  (tool.function.description === undefined || text(tool.function.description)) &&
  (tool.function.parameters === undefined || plain(tool.function.parameters)) &&
  (tool.function.strict === undefined || typeof tool.function.strict === "boolean");
const validNested = (body) =>
  body.messages.every(validMessage) &&
  (body.tools === undefined || (Array.isArray(body.tools) && body.tools.every(validTool))) &&
  (body.tool_choice === undefined ||
    ["auto", "none", "required"].includes(body.tool_choice) ||
    (keys(body.tool_choice, ["type", "function"]) &&
      body.tool_choice.type === "function" &&
      keys(body.tool_choice.function, ["name"]) &&
      text(body.tool_choice.function.name))) &&
  (body.temperature === undefined ||
    (Number.isFinite(body.temperature) && body.temperature >= 0 && body.temperature <= 2));

async function forwardSse(upstream, client, assertActive, secrets, signal, goLimits) {
  const utf8 = new TextDecoder("utf-8", { fatal: true });
  const limits = goLimits
    ? meteredLimits(goLimits.completion)
    : { bytes: MAX_RESPONSE, frames: Number.POSITIVE_INFINITY };
  let buffered = Buffer.alloc(0);
  let bytes = 0;
  let frames = 0;
  let idleFrames = 0;
  let terminal;
  let finishFrame;
  let usageFrame;
  let usage;
  let sawModel = false;
  // Rolling tail per JSON path, so a secret split across frames of one field is still caught.
  const tails = new Map();
  const window = Math.max(...secrets.map((secret) => secret.length)) - 1;
  const scan = (value, at) => {
    if (typeof value === "string") {
      const joined = (tails.get(at) ?? "") + value;
      if (secrets.some((secret) => joined.includes(secret))) throw new Error("RESPONSE_REDACTED");
      tails.set(at, joined.slice(-window));
    } else if (value && typeof value === "object")
      for (const [key, item] of Object.entries(value)) scan(item, `${at}/${key}`);
  };
  for await (const chunk of upstream) {
    bytes += chunk.length;
    if (bytes > limits.bytes || terminal) throw new Error("RESPONSE_LIMIT_OR_TRAILING_DATA");
    buffered = Buffer.concat([buffered, chunk]);
    for (
      let boundary = SSE_END.exec(buffered.toString("latin1"));
      boundary;
      boundary = SSE_END.exec(buffered.toString("latin1"))
    ) {
      const offset = boundary.index + boundary[0].length;
      const frame = buffered.subarray(0, offset);
      const text = utf8.decode(buffered.subarray(0, boundary.index));
      buffered = buffered.subarray(offset);
      // Comments and id/retry lines are framing only; data lines carry the payload.
      const lines = [];
      for (const line of text.split(/\r?\n/)) {
        const colon = line.indexOf(":");
        if (colon === 0) continue;
        const field = colon < 0 ? line : line.slice(0, colon);
        const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
        if (field === "data") lines.push(value);
        else if (
          (field === "event" && value !== "message") ||
          !["event", "id", "retry"].includes(field)
        )
          throw new Error("INVALID_SSE_FRAME");
      }
      if (lines.length === 0) {
        if (++idleFrames > MAX_IDLE_FRAMES) throw new Error("RESPONSE_LIMIT");
        continue;
      }
      if (++frames > limits.frames) throw new Error("RESPONSE_LIMIT");
      const payload = lines.join("\n").trim();
      if (payload === "[DONE]") {
        if ((!client.headersSent && !finishFrame) || buffered.length)
          throw new Error("INVALID_SSE_TERMINAL");
        terminal = frame;
        break;
      }
      if (usageFrame) throw new Error("GO_USAGE_UNCONFIRMED");
      const data = JSON.parse(payload);
      if (!data || typeof data !== "object" || Array.isArray(data))
        throw new Error("INVALID_SSE_PAYLOAD");
      const decoded = JSON.stringify(data);
      if (secrets.some((secret) => text.includes(secret) || decoded.includes(secret)))
        throw new Error("RESPONSE_REDACTED");
      scan(data, "");
      assertActive();
      if (goLimits) {
        // The stream shape is not proven live: framing may vary, usage and billing may not. A
        // usage-only final frame may leave out choices.
        const choices = data.choices === undefined && data.usage != null ? [] : data.choices;
        if (
          (data.model !== undefined && data.model !== GO_MODEL) ||
          !Array.isArray(choices) ||
          choices.length > 1
        )
          throw new Error("GO_USAGE_UNCONFIRMED");
        sawModel ||= data.model === GO_MODEL;
        const [choice] = choices;
        if (choice !== undefined) {
          if (
            finishFrame ||
            choice?.index !== 0 ||
            !choice.delta ||
            typeof choice.delta !== "object"
          )
            throw new Error("GO_USAGE_UNCONFIRMED");
          if (choice.finish_reason != null) {
            if (
              !["stop", "tool_calls", "length", "content_filter", "function_call"].includes(
                choice.finish_reason,
              )
            )
              throw new Error("GO_USAGE_UNCONFIRMED");
            finishFrame = frame;
          }
        } else if (data.usage == null) throw new Error("GO_USAGE_UNCONFIRMED");
        if (data.usage != null) {
          if (!finishFrame) throw new Error("GO_USAGE_UNCONFIRMED");
          ({ observed: usage } = inspectIncludedGoUsage(data.usage, goLimits));
          if (!usage) throw new Error("GO_USAGE_UNCONFIRMED");
          usageFrame = frame;
        }
        // Finish and usage stay held until the usage is durable.
        if (finishFrame) continue;
      }
      if (!client.headersSent) client.writeHead(200, outputHeaders("text/event-stream"));
      if (!client.write(frame)) await once(client, "drain", { signal });
    }
    if (buffered.length > MAX_FRAME) throw new Error("RESPONSE_LIMIT");
  }
  if (!terminal || !upstream.complete) throw new Error("INCOMPLETE_SSE");
  if (goLimits && (!usageFrame || !sawModel)) throw new Error("GO_USAGE_UNCONFIRMED");
  const held = usageFrame === finishFrame ? [finishFrame] : [finishFrame, usageFrame];
  return { end: usageFrame ? Buffer.concat([...held, terminal]) : terminal, usage };
}

// The worker's per-call authority, relayed by the trusted-host driver (go-pilot-driver.mjs).
export const validAuthority = (authority) =>
  !!authority &&
  ["authorizeCall", "recheckCall", "reportOutcome"].every(
    (name) => typeof authority[name] === "function",
  ) &&
  Object.keys(authority).length === 3;
// A server refusal is relayed as a bare code; anything else is a generic refusal.
const refusalCode = (value) =>
  typeof value === "string" && /^[A-Z_]{1,64}$/.test(value) ? value : "AUTHORIZATION_REFUSED";

// A Pi-on-Go lot reads the probe binding of the E4 root it names; neither root holds the other.
// An e9 lot (D65) holds its own probe, as the E4 lot does.
function separateRoots(lot, profileRoot, stateRoot) {
  if (lot === undefined || lot === "e9") return profileRoot === undefined;
  const inside = (parent, child) => {
    const relative = path.relative(parent, child);
    return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`);
  };
  try {
    return (
      lot === "pi-go" &&
      typeof stateRoot === "string" &&
      typeof profileRoot === "string" &&
      path.isAbsolute(profileRoot) &&
      realpathSync(profileRoot) === profileRoot &&
      !inside(profileRoot, stateRoot) &&
      !inside(stateRoot, profileRoot)
    );
  } catch {
    return false;
  }
}

/**
 * goPilot ({admission, getKey, getCostAssurance}) selects the pinned Go route instead of the
 * recipe upstream. Its optional second parameter is solely a trusted in-memory test fixture
 * ({request}); when supplied it can never fall back to native HTTPS. lot "pi-go" with
 * profileRoot (the E4 root) opens the owner's separate Pi-on-Go ledger in stateRoot instead; it
 * runs live only with the server's per-call authority (ADMISSION_REQUIRED otherwise), and
 * without it only on the fixture, its one offline mode.
 */
export async function createRelay(options, fixture) {
  const { goPilot, ...recipe } = options;
  if (goPilot === undefined) {
    if (Object.hasOwn(recipe, "lot") || Object.hasOwn(recipe, "profileRoot"))
      throw new Error("GO_PILOT_CONFIG_INVALID");
    return startRelay(recipe);
  }
  const { stateRoot, attemptTimeoutMs, lot, profileRoot, ...rest } = recipe;
  if (
    Object.keys(rest).length ||
    !separateRoots(lot, profileRoot, stateRoot) ||
    !goPilot ||
    Object.keys(goPilot).some(
      (k) => !["admission", "getKey", "getCostAssurance", "authority"].includes(k),
    ) ||
    // The E4 and e9 lots send a call only after the server grants it; so does an admitted
    // Pi-on-Go lot.
    (lot !== "pi-go" && !validAuthority(goPilot.authority)) ||
    (goPilot.authority !== undefined && !validAuthority(goPilot.authority)) ||
    typeof goPilot.getKey !== "function" ||
    typeof goPilot.getCostAssurance !== "function" ||
    (fixture !== undefined &&
      (typeof fixture?.request !== "function" ||
        fixture.request === httpsRequest ||
        Object.keys(fixture).length !== 1))
  )
    throw new Error("GO_PILOT_CONFIG_INVALID");
  // DECISIONS D-A (Q-E4A-7): no live Pi-on-Go call outside server admission. A live lot needs
  // the worker's per-call authority, as E4 does; without it, only the in-memory fixture runs.
  if (lot === "pi-go" && fixture === undefined && goPilot.authority === undefined)
    throw new Error("ADMISSION_REQUIRED");
  return startRelay({
    stateRoot,
    attemptTimeoutMs,
    lot,
    priceQuote: GO_PILOT_QUOTE,
    // The admission is frozen so the host cannot refresh a stale review in place.
    pilot: {
      ...goPilot,
      stateRoot: profileRoot ?? stateRoot,
      admission: structuredClone(goPilot.admission),
    },
    send: fixture?.request ?? httpsRequest,
  });
}

async function startRelay({
  stateRoot,
  upstreamUrl,
  tlsRecipeCa,
  credential,
  priceQuote,
  attemptTimeoutMs = 600000,
  lot,
  pilot,
  send,
}) {
  const upstream = pilot ? new URL(GO_TLS_TARGET) : new URL(upstreamUrl);
  const tls = upstream.protocol === "https:";
  let ca;
  if (!pilot) {
    if (
      (!tls && (upstream.protocol !== "http:" || tlsRecipeCa !== undefined)) ||
      upstream.hostname !== "127.0.0.1" ||
      !upstream.port ||
      upstream.pathname !== UPSTREAM_PATH ||
      upstream.search ||
      upstream.hash ||
      upstream.username ||
      upstream.password
    )
      throw new Error("LIVE_UPSTREAM_NOT_AUTHORIZED");
    if (tls) {
      if (upstreamUrl !== `https://127.0.0.1:${upstream.port}${UPSTREAM_PATH}`)
        throw new Error("LIVE_UPSTREAM_NOT_AUTHORIZED");
      try {
        if (!Buffer.isBuffer(tlsRecipeCa) || tlsRecipeCa.length > 16384) throw new Error();
        const certificate = new X509Certificate(tlsRecipeCa);
        if (!certificate.ca) throw new Error();
        ca = certificate.toString();
      } catch {
        throw new Error("TLS_RECIPE_CA_REQUIRED");
      }
    }
    if (
      typeof credential !== "string" ||
      !credential.startsWith("recipe-") ||
      credential.length < 20 ||
      /[\r\n]/.test(credential) ||
      (tls && !/^[A-Za-z0-9_-]{24,512}$/.test(credential))
    )
      throw new Error("RECIPE_CREDENTIAL_REQUIRED");
  }
  const budget = openBudget({ stateRoot, priceQuote, attemptTimeoutMs, lot });
  let current;
  let origin;
  let closing = false;
  const pending = new Set();
  const clients = new Set();
  // Authenticated requests per attempt, refused or not, for the host's reconciliation.
  const requestsByAttempt = new Map();
  const hash = (token) => createHash("sha256").update(token).digest();
  const stopAttempt = (id, status) => {
    let failure;
    try {
      budget.endAttempt(id, status);
    } catch (error) {
      failure = error;
    }
    if (current?.id !== id) {
      if (failure) throw failure;
      return;
    }
    clearTimeout(current.timer);
    current.abortSubscription?.[Symbol.dispose]();
    current = undefined;
    for (const client of clients) {
      reply(client.res, 503, "ATTEMPT_CLOSED");
      client.req.resume();
    }
    for (const controller of pending) controller.abort();
    if (failure) throw failure;
  };
  const reply = (res, status, code) => {
    if (!res.destroyed && !res.writableEnded) {
      if (res.headersSent) return res.destroy();
      res.writeHead(status, outputHeaders("application/json"));
      res.end(JSON.stringify({ error: { code } }));
    }
  };
  const server = createServer(async (req, res) => {
    let call;
    let controller;
    let client;
    let pilotAttemptId;
    let granted;
    try {
      if (closing) return reply(res, 503, "RELAY_CLOSED");
      if (req.url !== "/v1/chat/completions") return reply(res, 404, "NOT_FOUND");
      if (req.method !== "POST") return reply(res, 405, "METHOD_NOT_ALLOWED");
      const token = req.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
      if (!current || !token || !timingSafeEqual(hash(token), current.digest))
        return reply(res, 401, "UNAUTHORIZED");
      if (
        typeof req.headers["x-crewmunk-call-id"] !== "string" ||
        !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(req.headers["x-crewmunk-call-id"])
      )
        return reply(res, 422, "CALL_ID_INVALID");
      const attempt = current;
      requestsByAttempt.set(attempt.id, (requestsByAttempt.get(attempt.id) ?? 0) + 1);
      client = { req, res };
      clients.add(client);
      budget.assertActive(attempt.id);
      if (req.headers["content-type"] !== "application/json")
        return reply(res, 415, "CONTENT_TYPE");
      if (
        req.headers["content-length"] &&
        (!/^\d+$/.test(req.headers["content-length"]) ||
          Number(req.headers["content-length"]) > MAX_BODY)
      )
        return reply(res, 413, "INPUT_LIMIT");
      let length = 0;
      const chunks = [];
      for await (const chunk of req) {
        length += chunk.length;
        if (length > MAX_BODY) {
          reply(res, 413, "INPUT_LIMIT");
          return;
        }
        chunks.push(chunk);
      }
      const raw = Buffer.concat(chunks);
      let body;
      try {
        body = JSON.parse(raw.toString("utf8"));
      } catch {
        return reply(res, 400, "INVALID_JSON");
      }
      const fields = [
        "model",
        "messages",
        "max_tokens",
        "stream",
        "stream_options",
        "tools",
        "tool_choice",
        "temperature",
        "reasoning_effort",
        "thinking",
      ];
      if (
        !body ||
        typeof body !== "object" ||
        Array.isArray(body) ||
        Object.keys(body).some((k) => !fields.includes(k)) ||
        body.model !== GO_MODEL ||
        !Array.isArray(body.messages) ||
        body.messages.length === 0 ||
        !Number.isSafeInteger(body.max_tokens) ||
        body.max_tokens < 1 ||
        body.max_tokens > GO_RELAY_LIMITS.completion ||
        (body.stream !== undefined && typeof body.stream !== "boolean") ||
        (body.stream_options !== undefined &&
          (body.stream !== true ||
            !body.stream_options ||
            typeof body.stream_options !== "object" ||
            Array.isArray(body.stream_options) ||
            Object.keys(body.stream_options).length !== 1 ||
            typeof body.stream_options.include_usage !== "boolean")) ||
        // Reasoning stays inside max_tokens; only the lowest effort is accepted.
        (body.reasoning_effort !== undefined && body.reasoning_effort !== "low") ||
        (body.thinking !== undefined && JSON.stringify(body.thinking) !== '{"type":"enabled"}') ||
        !validNested(body)
      )
        return reply(res, 422, "REQUEST_REFUSED");
      if (!current || current.id !== attempt.id) return reply(res, 401, "UNAUTHORIZED");
      const meterGo = body.stream_options?.include_usage === true;
      if (tls && !meterGo) return reply(res, 422, "REQUEST_REFUSED");
      const bytes = Buffer.from(JSON.stringify(body));
      const fingerprint = createHash("sha256")
        .update(tls ? bytes : raw)
        .digest("hex");
      controller = new AbortController();
      pending.add(controller);
      const gone = () => {
        if (!res.writableFinished) controller.abort();
      };
      res.on("close", gone);
      let gate;
      if (pilot) {
        if (attempt.deadline - Date.now() < PILOT_CALL_MARGIN_MS)
          return reply(res, 503, "ATTEMPT_ENDING");
        const requestKey = req.headers["x-crewmunk-call-id"];
        budget.check(attempt.id, { requestKey, fingerprint, meterGo });
        // Refusals here happen before any reservation or connection.
        gate = await admitGoPilotCall(pilot, attempt.deadline, controller.signal);
        if (gate.reason) return reply(res, 503, gate.reason);
        if (controller.signal.aborted) return reply(res, 503, "ATTEMPT_CLOSED");
        // The key and cost assurance reads can be slow: the margin must still hold at reservation.
        if (attempt.deadline - Date.now() < PILOT_CALL_MARGIN_MS)
          return reply(res, 503, "ATTEMPT_ENDING");
        pilotAttemptId = attempt.id;
        // PostgreSQL decides the call; the lot ledger below can only refuse it.
        if (pilot.authority) {
          const callId = req.headers["x-crewmunk-call-id"];
          const refusal = await pilot.authority.authorizeCall(
            { attemptId: attempt.id, callId },
            controller.signal,
          );
          if (refusal !== undefined) return reply(res, 503, refusalCode(refusal));
          granted = callId;
        }
      }
      const upstreamKey = pilot ? gate.secret : credential;
      call = budget.reserve(attempt.id, {
        meterGo,
        requestKey: req.headers["x-crewmunk-call-id"],
        fingerprint,
      }); // Synchronous fsync before constructing the upstream request.
      function assertActive() {
        budget.assertActive(attempt.id);
        if (!current || current.id !== attempt.id || controller.signal.aborted)
          throw new Error("ATTEMPT_CLOSED");
      }
      const result = tls
        ? await openPinnedGoResponse({
            request: pilot
              ? send
              : (url, options, onResponse) =>
                  httpsRequest(
                    url,
                    { ...options, hostname: "127.0.0.1", port: upstream.port, ca },
                    onResponse,
                  ),
            signal: controller.signal,
            bytes,
            sessionId: attempt.id,
            userAgent,
            authorize(tlsSignal) {
              const check = () => {
                assertActive();
                const reserved = budget.snapshot().calls.find(({ id }) => id === call);
                if (
                  reserved?.status !== "reserved" ||
                  reserved.attemptId !== attempt.id ||
                  reserved.fingerprint !== fingerprint ||
                  reserved.goUsage !== null
                )
                  throw new Error("ATTEMPT_CLOSED");
                return upstreamKey;
              };
              if (!pilot) return check();
              return gate
                .recheck(tlsSignal)
                .then((refusal) => {
                  if (refusal) throw new Error(refusal);
                  return pilot.authority?.recheckCall(
                    { attemptId: attempt.id, callId: granted },
                    tlsSignal,
                  );
                })
                .then((refusal) => {
                  // A refused server recheck adds neither key nor body.
                  if (refusal !== undefined) throw new Error(refusalCode(refusal));
                  return check();
                });
            },
          })
        : await new Promise((resolve, reject) => {
            const r = httpRequest(
              upstream,
              {
                method: "POST",
                agent: false,
                headers: {
                  authorization: `Bearer ${credential}`,
                  "content-type": "application/json",
                  "user-agent": userAgent,
                  "x-opencode-session": attempt.id,
                },
                signal: controller.signal,
              },
              resolve,
            );
            r.on("error", reject);
            r.end(bytes);
          });
      assertActive();
      if (result.statusCode < 200 || result.statusCode >= 300) {
        result.destroy();
        budget.settle(call, "failed");
        return reply(
          res,
          result.statusCode >= 400 && result.statusCode <= 599 ? result.statusCode : 502,
          "UPSTREAM_REJECTED",
        );
      }
      const type = result.headers["content-type"]?.split(";")[0];
      if (body.stream === true) {
        if (type !== "text/event-stream") throw new Error("RESPONSE_TYPE");
        const { end, usage } = await forwardSse(
          result,
          res,
          assertActive,
          [upstreamKey, token],
          controller.signal,
          meterGo ? { ...GO_RELAY_LIMITS, completion: body.max_tokens } : undefined,
        );
        // A complete stream has a known outcome even if the attempt closes right after it.
        budget.settle(call, "completed", usage);
        assertActive();
        if (!res.headersSent) res.writeHead(200, outputHeaders(type));
        res.end(end);
        return;
      }
      if (type !== "application/json") throw new Error("RESPONSE_TYPE");
      const received = [];
      let size = 0;
      for await (const chunk of result) {
        size += chunk.length;
        if (size > MAX_RESPONSE) throw new Error("RESPONSE_LIMIT");
        received.push(chunk);
      }
      assertActive();
      const output = Buffer.concat(received);
      if (output.includes(upstreamKey) || output.includes(token))
        throw new Error("RESPONSE_REDACTED");
      budget.settle(call, "completed");
      assertActive();
      res.writeHead(200, outputHeaders(type));
      res.end(output);
    } catch (error) {
      controller?.abort();
      if (call) {
        // Only a pilot call the TLS layer proves unsent leaves the lot open.
        const unsent = pilot && error instanceof GoTlsError && error.submitted === false;
        try {
          budget.settle(call, unsent ? "unsent" : "failed");
        } catch {}
      }
      const code = [
        "PRICE_UNKNOWN",
        "GO_USAGE_UNCONFIRMED",
        "CALL_LIMIT",
        "BUDGET_LIMIT",
        "CALL_ACTIVE",
        "CALL_REPLAY",
        "CALL_CONFLICT",
        "CALL_ID_INVALID",
        "ATTEMPT_EXPIRED",
        "ATTEMPT_CLOSED",
      ].includes(error.message)
        ? error.message
        : "FORWARD_REFUSED";
      reply(
        res,
        ["CALL_LIMIT", "BUDGET_LIMIT"].includes(code)
          ? 429
          : ["CALL_ACTIVE", "CALL_REPLAY", "CALL_CONFLICT"].includes(code)
            ? 409
            : 503,
        code,
      );
    } finally {
      if (controller) pending.delete(controller);
      if (client) clients.delete(client);
      // One report per granted call, from the lot ledger's final record for its call ID.
      if (granted) {
        const saved = budget
          .snapshot()
          .calls.find(
            (entry) => entry.attemptId === pilotAttemptId && entry.requestKey === granted,
          );
        const report =
          saved?.status === "completed" && saved.goUsage
            ? { outcome: "settled", usage: saved.goUsage }
            : !saved || saved.status === "unsent"
              ? { outcome: "unsent" }
              : { outcome: "unknown" };
        try {
          await pilot.authority.reportOutcome(granted, report);
        } catch {
          // An unrecorded outcome stays unknown on the server: the run cannot complete.
        }
      }
      // An unknown pilot outcome closes the attempt: no further call, retry or replay.
      const saved = pilotAttemptId && call && budget.snapshot().calls.find(({ id }) => id === call);
      if (saved && saved.goUsage === null && saved.status !== "unsent") {
        try {
          stopAttempt(pilotAttemptId, "interrupted");
        } catch {
          // A failed ledger write poisons the ledger, which then refuses every reservation.
        }
      }
    }
  });
  server.headersTimeout = 10000;
  server.requestTimeout = 10000;
  return {
    async listen({ host = "127.0.0.1", port = 0 } = {}) {
      if (origin || closing) throw new Error("LISTENER_STATE");
      if (host !== "127.0.0.1") throw new Error("LOOPBACK_BIND_REQUIRED");
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, resolve);
      });
      origin = `http://${host}:${server.address().port}`;
      return { origin };
    },
    beginAttempt({ id, signal }) {
      if (!origin || closing) throw new Error("LISTENER_STATE");
      if (signal !== undefined && !(signal instanceof AbortSignal))
        throw new Error("ATTEMPT_SIGNAL_INVALID");
      if (signal?.aborted) throw new Error("ATTEMPT_CANCELLED");
      if (tls && typeof id === "string" && id !== id.toLowerCase())
        throw new Error("ATTEMPT_INVALID");
      const deadline = budget.beginAttempt(id);
      if (signal?.aborted) {
        budget.endAttempt(id, "cancelled");
        throw new Error("ATTEMPT_CANCELLED");
      }
      const capability = randomBytes(32).toString("base64url");
      const interrupt = (status) => {
        try {
          stopAttempt(id, status);
        } catch {
          void this.close().catch(() => {});
        }
      };
      const timer = setTimeout(() => interrupt("expired"), Math.max(1, deadline - Date.now()));
      timer.unref();
      const abortSubscription = signal && addAbortListener(signal, () => interrupt("cancelled"));
      current = { id, deadline, digest: hash(capability), timer, abortSubscription };
      return { id, baseUrl: `${origin}/v1`, capability, deadline };
    },
    cancelAttempt: (id) => stopAttempt(id, "cancelled"),
    finishAttempt: (id) => stopAttempt(id, "finished"),
    snapshot: () => budget.snapshot(),
    requests: (id) => requestsByAttempt.get(id) ?? 0,
    async close() {
      if (closing) return;
      closing = true;
      try {
        try {
          if (current) stopAttempt(current.id, "interrupted");
        } finally {
          budget.close();
        }
      } finally {
        for (const controller of pending) controller.abort();
        if (origin) {
          await new Promise((resolve) => setImmediate(resolve));
          server.closeAllConnections();
          await new Promise((resolve) => server.close(resolve));
        }
      }
    },
  };
}
