// M2 lot 2 review item 2, red first: the trusted host sends Iris's Chat calls for the API (D15:
// the Go key stays with the host). The key is handed over only after an authorized TLS socket;
// only a text-only body for the pinned model leaves; "not_submitted" only when nothing left.
// The TLS transport is a fake: no network, and the key below is a test literal, not a real key.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { GO_TLS_TARGET } from "./go-tls-response.mjs";
import { IRIS_HOST_TIMEOUT_MS, sendIrisChat, serveIrisChat } from "./iris-chat-host.mjs";

const KEY = "test_only_fake_go_key_0123456789";
const body = () => ({
  model: "deepseek-v4.1-flash",
  messages: [
    { role: "system", content: "You are Iris." },
    { role: "user", content: "Hello" },
  ],
  max_tokens: 512,
  stream: false,
});
const reply = JSON.stringify({ model: "deepseek-v4.1-flash", choices: [] });

function transport({ authorized = true, status = 200 } = {}) {
  const seen = { calls: 0, keyAsked: 0 };
  const request = (url, options, callback) => {
    seen.calls++;
    seen.url = String(url);
    const req = new EventEmitter();
    req.setHeader = (name, value) => {
      seen.headers = { ...seen.headers, [name]: value };
    };
    req.destroy = () => {};
    queueMicrotask(() => {
      const socket = new EventEmitter();
      socket.encrypted = true;
      socket.authorized = authorized;
      req.emit("socket", socket);
      socket.emit("secureConnect");
    });
    req.end = (bytes) => {
      seen.bytes = bytes.toString();
      const response = Readable.from([Buffer.from(reply)]);
      response.statusCode = status;
      response.headers = { "content-type": "application/json; charset=utf-8" };
      queueMicrotask(() => callback(response));
    };
    return req;
  };
  const getKey = () => {
    seen.keyAsked++;
    return KEY;
  };
  return { seen, request, getKey };
}
const signal = () => AbortSignal.timeout(5000);

test("sends the body to the pinned Go route and relays the raw response", async () => {
  const t = transport();
  const callId = randomUUID();
  const answer = await sendIrisChat({ callId, body: body() }, { ...t, signal: signal() });
  assert.deepEqual(answer, {
    outcome: "response",
    status: 200,
    type: "application/json",
    body: reply,
  });
  assert.equal(t.seen.url, GO_TLS_TARGET);
  assert.equal(t.seen.bytes, JSON.stringify(body()));
  assert.equal(t.seen.headers.authorization, `Bearer ${KEY}`);
  assert.equal(t.seen.keyAsked, 1);
});

test("COLLAB23: sends a plan draft's 2048-token body", async () => {
  const t = transport();
  const plan = { ...body(), max_tokens: 2048 };
  const answer = await sendIrisChat(
    { callId: randomUUID(), body: plan },
    { ...t, signal: signal() },
  );
  assert.equal(answer.outcome, "response");
  assert.equal(t.seen.bytes, JSON.stringify(plan));
});

test("never asks for the key on a TLS socket that is not authorized", async () => {
  const t = transport({ authorized: false });
  const answer = await sendIrisChat(
    { callId: randomUUID(), body: body() },
    { ...t, signal: signal() },
  );
  assert.deepEqual(answer, { outcome: "not_submitted" });
  assert.equal(t.seen.keyAsked, 0);
  assert.equal(t.seen.bytes, undefined);
});

test("refuses tools, another model or an invalid call id without opening a connection", async () => {
  const bad = [
    { ...body(), tools: [] },
    { ...body(), tool_choice: "none" },
    { ...body(), model: "another-model" },
    // COLLAB23: 2048 tokens, a plan draft's bound, is the most any Iris call may ask.
    { ...body(), max_tokens: 2049 },
    { ...body(), stream: true },
    {
      ...body(),
      messages: [
        { role: "tool", content: "x" },
        { role: "user", content: "y" },
      ],
    },
  ];
  for (const candidate of bad) {
    const t = transport();
    assert.deepEqual(
      await sendIrisChat({ callId: randomUUID(), body: candidate }, { ...t, signal: signal() }),
      {
        outcome: "not_submitted",
      },
      // The failure names the body, for the fault control that lifts the token bound.
      `sent a refused body (max_tokens ${candidate.max_tokens})`,
    );
    assert.equal(t.seen.calls, 0);
  }
  const t = transport();
  assert.deepEqual(
    await sendIrisChat({ callId: "nope", body: body() }, { ...t, signal: signal() }),
    {
      outcome: "not_submitted",
    },
  );
  assert.equal(t.seen.calls, 0);
});

test("a submitted call the provider refuses comes back with no status, for an unknown cost", async () => {
  const t = transport({ status: 429 });
  assert.deepEqual(
    await sendIrisChat({ callId: randomUUID(), body: body() }, { ...t, signal: signal() }),
    {
      outcome: "response",
      status: 0,
      type: "",
      body: "",
    },
  );
  assert.equal(t.seen.keyAsked, 1);
});

test("serves one line per connection on a 0600 socket in a private directory", async (t) => {
  const parent = await mkdtemp(path.join(tmpdir(), "crewmunk-iris-host-"));
  t.after(() => rm(parent, { recursive: true }));
  const fake = transport();
  const socketPath = path.join(parent, "iris.sock");
  const host = await serveIrisChat({
    socketPath,
    getKey: fake.getKey,
    request: fake.request,
    idleMs: 200,
  });
  t.after(() => host.close());
  assert.equal((await stat(socketPath)).mode & 0o777, 0o600);
  // Resolves with the host's answer line, or what came instead (a cut connection, no answer).
  const ask = (line) =>
    new Promise((resolve) => {
      const socket = createConnection(socketPath);
      let text = "";
      const done = () => {
        try {
          resolve(JSON.parse(text));
        } catch {
          resolve({ raw: text });
        }
      };
      const silent = setTimeout(() => {
        socket.destroy();
        resolve({ raw: "no answer" });
      }, 3000);
      socket.setEncoding("utf8");
      socket.on("data", (chunk) => {
        text += chunk;
      });
      socket.on("error", () => {});
      socket.on("close", () => {
        clearTimeout(silent);
        done();
      });
      if (line) socket.write(line);
    });
  const callId = randomUUID();
  assert.deepEqual(await ask(`${JSON.stringify({ callId, body: body() })}\n`), {
    outcome: "response",
    status: 200,
    type: "application/json",
    body: reply,
  });
  assert.deepEqual(await ask("not json\n"), { outcome: "not_submitted" });
  // A line over the limit is answered, never cut: the API must not record an unknown cost.
  assert.deepEqual(await ask(`${"x".repeat(100 * 1024)}\n`), { outcome: "not_submitted" });
  // An idle connection is answered once the idle timeout passes.
  assert.deepEqual(await ask(""), { outcome: "not_submitted" });
  assert.equal(fake.seen.calls, 1);
  // The host gives up before the API does (60 s by default), so its answer always arrives.
  assert.ok(IRIS_HOST_TIMEOUT_MS < 60000);
  // A directory others can enter is refused before listening.
  await assert.rejects(
    serveIrisChat({ socketPath: `/tmp/iris-${randomUUID()}.sock`, getKey: fake.getKey }),
    /IRIS_HOST_SOCKET_DIRECTORY/,
  );
});
