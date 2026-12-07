import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter, getEventListeners, once } from "node:events";
import fs from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createSecureContext } from "node:tls";
import { openBudget } from "./budget.mjs";
import { createRelay } from "./relay.mjs";
const credential = "recipe-PUBLIC-upstream-sentinel-not-a-real-key";
const quote = { currency: "EUR", maxChargeMicros: 100000, source: "http-recipe-fixed-upper-bound" };
const payload = {
  model: "deepseek-v4.1-flash",
  messages: [{ role: "user", content: "Public recipe" }],
  max_tokens: 64,
  stream: false,
};
async function setup(t, options = {}, handler = null, tlsFixture = null) {
  const parent = await realpath(await mkdtemp(path.join(tmpdir(), "crewmunk-e4-relay-")));
  const root = path.join(parent, "state");
  await mkdir(root, { mode: 0o700 });
  let relay = null;
  const observed = [];
  const serve = async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    observed.push({
      path: req.url,
      auth: req.headers.authorization,
      cookie: req.headers.cookie,
      session: req.headers["x-opencode-session"],
      body: JSON.parse(raw.toString("utf8")),
      ...(tlsFixture && { bodySha256: createHash("sha256").update(raw).digest("hex") }),
    });
    res.setHeader("content-type", "application/json");
    if (handler) return handler(req, res, observed.at(-1));
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({ choices: [{ message: { role: "assistant", content: "Recipe success" } }] }),
    );
  };
  const upstream = tlsFixture ? createTlsServer(tlsFixture, serve) : createServer(serve);
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");

  t.after(async () => {
    await relay?.close();
    relay = null;
    upstream.closeAllConnections();
    await new Promise((resolve) => upstream.close(resolve));
    await rm(parent, { recursive: true });
  });
  relay = await createRelay({
    stateRoot: root,
    upstreamUrl: `${tlsFixture ? "https" : "http"}://127.0.0.1:${upstream.address().port}/inference/go/openai/v1/chat/completions`,
    ...(tlsFixture && { tlsRecipeCa: tlsFixture.cert }),
    credential,
    priceQuote: quote,
    ...options,
  });
  const { origin } = await relay.listen({ host: "127.0.0.1", port: 0 });
  const attempt = relay.beginAttempt({ id: randomUUID() });
  const send = (body = payload, extra = {}) =>
    new Promise((resolve, reject) => {
      const req = request(
        origin + (extra.path ?? "/v1/chat/completions"),
        {
          method: extra.method ?? "POST",
          headers: {
            "content-type": "application/json",
            "x-crewmunk-call-id": randomUUID(),
            authorization: `Bearer ${extra.capability ?? attempt.capability}`,
            ...extra.headers,
          },
        },
        (res) => {
          let text = "";
          res.on("data", (b) => {
            text += b;
            extra.onData?.(text);
          });
          res.on("end", () => resolve({ status: res.statusCode, text }));
          res.on("aborted", () => resolve({ status: res.statusCode, text, interrupted: true }));
          res.on("error", reject);
        },
      );
      req.on("error", reject);
      req.end(extra.raw ?? JSON.stringify(body));
    });
  return { relay, attempt, send, observed, root, origin, upstream };
}
test("real HTTP recipe forwards only the pinned model/path and keeps the upstream key outside the client", async (t) => {
  const { send, observed, root, attempt } = await setup(t);
  const response = await send(payload, { headers: { cookie: "PUBLIC-cookie-must-not-forward" } });
  assert.equal(response.status, 200);
  assert.match(response.text, /Recipe success/);
  assert.equal(observed.length, 1);
  assert.equal(observed[0].path, "/inference/go/openai/v1/chat/completions");
  assert.equal(observed[0].auth, `Bearer ${credential}`);
  assert.equal(observed[0].cookie, undefined);
  assert.equal(observed[0].session, attempt.id);
  const persisted = await readFile(path.join(root, "budget.json"), "utf8");
  assert.equal(persisted.includes(credential), false);
  assert.equal(persisted.includes(attempt.capability), false);
  assert.equal(response.text.includes(credential), false);
});
test("a host signal already cancelled cannot open an attempt or consume its budget", async (t) => {
  const { relay, attempt } = await setup(t);
  relay.finishAttempt(attempt.id);
  const before = relay.snapshot();
  const signal = AbortSignal.abort("private reason");
  assert.throws(() => relay.beginAttempt({ id: randomUUID(), signal }), {
    message: "ATTEMPT_CANCELLED",
  });
  assert.deepEqual(relay.snapshot(), before);
  assert.deepEqual(getEventListeners(signal, "abort"), []);
});
test("a host signal aborting during the durable admission cannot leave a usable attempt", async (t) => {
  const { relay, attempt, observed } = await setup(t);
  relay.finishAttempt(attempt.id);
  const controller = new AbortController();
  const id = randomUUID();
  const sentinel = fs.fsyncSync;
  const disk = t.mock.method(fs, "fsyncSync", (fd) => {
    sentinel(fd);
    controller.abort("private reason");
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => relay.beginAttempt({ id, signal: controller.signal }), {
      message: "ATTEMPT_CANCELLED",
    });
  } finally {
    disk.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(
    relay.snapshot().attempts.map(({ status }) => status),
    ["finished", "cancelled"],
  );
  assert.equal(observed.length, 0);
  assert.deepEqual(getEventListeners(controller.signal, "abort"), []);
});
test("a finished host attempt detaches its signal before admitting the next attempt", async (t) => {
  const { relay, attempt } = await setup(t);
  relay.finishAttempt(attempt.id);
  const controller = new AbortController();
  const first = relay.beginAttempt({ id: randomUUID(), signal: controller.signal });
  assert.equal(getEventListeners(controller.signal, "abort").length, 1);
  relay.finishAttempt(first.id);
  assert.deepEqual(getEventListeners(controller.signal, "abort"), []);
  const second = relay.beginAttempt({ id: randomUUID() });
  controller.abort();
  assert.equal(relay.snapshot().attempts.at(-1).id, second.id);
  assert.equal(relay.snapshot().attempts.at(-1).status, "active");
});
test("unknown price refuses before connecting to the HTTP recipe upstream", async (t) => {
  const { send, observed } = await setup(t, { priceQuote: null });
  assert.equal((await send()).status, 503);
  assert.equal(observed.length, 0);
});
test("capability, method, path, model, output bound and unknown fields cannot cause forwarding", async (t) => {
  const { send, observed } = await setup(t);
  for (const [body, extra, status] of [
    [payload, { capability: "PUBLIC-wrong-capability" }, 401],
    [payload, { method: "GET" }, 405],
    [payload, { path: "/v1/chat/completions?bypass=1" }, 404],
    [{ ...payload, model: "other-model" }, {}, 422],
    [{ ...payload, max_tokens: 513 }, {}, 422],
    [{ ...payload, provider: "other" }, {}, 422],
    [{ ...payload, messages: [] }, {}, 422],
  ])
    assert.equal((await send(body, extra)).status, status);
  assert.equal(observed.length, 0);
});
test("oversized input is rejected before any upstream connection", async (t) => {
  const { send, observed } = await setup(t);
  assert.equal(
    (await send({ ...payload, messages: [{ role: "user", content: "x".repeat(70000) }] })).status,
    413,
  );
  assert.equal(observed.length, 0);
});
test("all retries share the durable call ceiling left after the 21 Nov trigger even when upstream fails", async (t) => {
  const { send, observed, relay } = await setup(t, {}, (_req, res) => {
    res.statusCode = 429;
    res.end("PUBLIC error");
  });
  for (let i = 0; i < 19; i++) assert.equal((await send()).status, 429);
  assert.equal((await send()).status, 429);
  assert.equal(observed.length, 19);
  assert.equal(relay.snapshot().calls.length, 19);
});
test("parallel requests cannot both reserve/forward while one call is held", async (t) => {
  let release;
  let entered;
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  const { send, observed } = await setup(t, {}, async (_req, res) => {
    entered();
    await new Promise((resolve) => {
      release = resolve;
    });
    res.end('{"choices":[]}');
  });
  const first = send();
  await started;
  assert.equal((await send()).status, 409);
  assert.equal(observed.length, 1);
  release();
  assert.equal((await first).status, 200);
});
test("cancellation before a complete SSE frame leaves no partial bytes and revokes the capability", async (t) => {
  let entered;
  let disconnected;
  const started = new Promise((r) => {
    entered = r;
  });
  const closed = new Promise((r) => {
    disconnected = r;
  });
  const { send, relay, attempt, observed } = await setup(t, {}, (_req, res) => {
    res.on("close", disconnected);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('data: {"choices":[{"delta":{"content":"Public partial reply"}}]}\n', entered);
  });
  const pending = send({ ...payload, stream: true });
  await started;
  relay.cancelAttempt(attempt.id);
  const result = await pending;
  assert.equal(result.status, 503);
  assert.doesNotMatch(result.text, /Public partial reply/);
  await closed;
  assert.equal((await send()).status, 401);
  assert.equal(observed.length, 1);
  assert.equal(relay.snapshot().reservedMicros, 100000);
});
test("a shorter qualification deadline interrupts a held call without a fixed sleep", async (t) => {
  let entered;
  const started = new Promise((r) => {
    entered = r;
  });
  const { send, relay } = await setup(t, { attemptTimeoutMs: 200 }, () => {
    entered();
  });
  const pending = send();
  await started;
  assert.equal((await pending).status, 503);
  assert.equal(relay.snapshot().attempts[0].status, "expired");
});
test("expiry during budget fsync stops the outbound HTTP request and keeps its reservation", async (t) => {
  const { send, observed, relay, root, attempt } = await setup(t, { attemptTimeoutMs: 5000 });
  const realNow = Date.now;
  let now = realNow();
  assert.ok(now < attempt.deadline);
  const clock = t.mock.method(Date, "now", () => now);
  const realFsync = fs.fsyncSync;
  const disk = t.mock.method(fs, "fsyncSync", (fd) => {
    realFsync(fd);
    if (fs.fstatSync(fd).isDirectory()) now = attempt.deadline;
  });
  syncBuiltinESMExports();
  try {
    const reply = await send();
    assert.equal(observed.length, 0);
    assert.equal(reply.status, 503);
    assert.equal(JSON.parse(reply.text).error.code, "ATTEMPT_EXPIRED");
    const state = JSON.parse(await readFile(path.join(root, "budget.json"), "utf8"));
    assert.equal(state.attempts[0].status, "expired");
    assert.equal(state.calls[0].status, "interrupted");
    assert.equal(state.reservedMicros, quote.maxChargeMicros);
  } finally {
    await relay.close();
    disk.mock.restore();
    clock.mock.restore();
    syncBuiltinESMExports();
  }
});

test("upstream error/redirect/secret echoes do not expose headers or credentials", async (t) => {
  for (const kind of ["error", "redirect", "echo"]) {
    const { send, observed } = await setup(t, {}, (_req, res) => {
      res.setHeader("x-private", credential);
      if (kind === "error") res.statusCode = 500;
      if (kind === "redirect") {
        res.statusCode = 302;
        res.setHeader("location", "http://127.0.0.1:1/not-followed");
      }
      res.end(JSON.stringify({ secret: credential }));
    });
    const r = await send();
    assert.ok(r.status >= 400);
    assert.equal(r.text.includes(credential), false);
    assert.equal(observed.length, 1);
  }
});
test("server close aborts a held call and retains its budget before returning", async (t) => {
  let entered;
  const started = new Promise((r) => {
    entered = r;
  });
  const { send, relay } = await setup(t, {}, () => entered());
  const pending = send().catch(() => null);
  await started;
  await relay.close();
  await pending;
  assert.equal(relay.snapshot().calls[0].status, "interrupted");
  assert.equal(relay.snapshot().reservedMicros, 100000);
});
test("real Go/network destinations are rejected by this qualification-only tool", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "crewmunk-e4-no-live-"));
  t.after(() => rm(root, { recursive: true }));
  const { cert } = await loopbackCertificate(t);
  const route = "/inference/go/openai/v1/chat/completions";
  const create = (upstreamUrl, tlsRecipeCa) =>
    createRelay({ stateRoot: root, upstreamUrl, tlsRecipeCa, credential, priceQuote: quote });
  for (const origin of [
    "https://opencode.ai",
    "https://opencode.ai:65534",
    "https://127.0.0.1",
    "https://127.0.0.2:65534",
    "https://localhost:65534",
    "http://127.0.0.1:65534",
  ]) {
    await assert.rejects(() => create(origin + route, cert), /LIVE_UPSTREAM_NOT_AUTHORIZED/);
  }
  await assert.rejects(
    () => create(`https://127.0.0.1:65534${route}?unexpected=1`, cert),
    /LIVE_UPSTREAM_NOT_AUTHORIZED/,
  );
  await assert.rejects(() => create(`https://127.0.0.1:65534${route}`), /TLS_RECIPE_CA_REQUIRED/);
});

test("a replayed call identity never repeats a completed or unknown upstream effect", async (t) => {
  const { send, observed, relay } = await setup(t);
  const key = randomUUID();
  const extra = { headers: { "x-crewmunk-call-id": key } };
  assert.equal((await send(payload, extra)).status, 200);
  assert.equal((await send(payload, extra)).status, 409);
  assert.equal((await send({ ...payload, max_tokens: 65 }, extra)).status, 409);
  assert.equal(observed.length, 1);
  assert.equal(relay.snapshot().reservedMicros, 100000);
});
test("cancel closes an authenticated incomplete body before the request timeout", async (t) => {
  const { origin, attempt, relay, observed } = await setup(t);
  let req;
  const response = new Promise((resolve) => {
    req = request(
      `${origin}/v1/chat/completions`,
      {
        method: "POST",
        signal: AbortSignal.timeout(1000),
        headers: {
          expect: "100-continue",
          "content-length": "128",
          "content-type": "application/json",
          authorization: `Bearer ${attempt.capability}`,
          "x-crewmunk-call-id": randomUUID(),
        },
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve({ status: res.statusCode }));
      },
    );
    req.on("error", () => resolve({ status: null }));
    req.flushHeaders();
  });
  await once(req, "continue");
  relay.cancelAttempt(attempt.id);
  assert.equal((await response).status, 503);
  assert.equal(observed.length, 0);
});
test("bounded SSE from the HTTP recipe is carried once without claiming real OpenCode streaming", async (t) => {
  const { send, observed } = await setup(t, {}, (_req, res) => {
    res.setHeader("content-type", "text/event-stream");
    res.write('data: {"choices":[]}\n\n');
    res.end("data: [DONE]\n\n");
  });
  const r = await send({ ...payload, stream: true });
  assert.equal(r.status, 200);
  assert.match(r.text, /data: \[DONE\]/);
  assert.equal(observed.length, 1);
});

test("the first complete SSE frame is delivered while the upstream is waiting", async (t) => {
  let release;
  let end;
  let sawData;
  const events = new EventEmitter();
  const firstData = new Promise((resolve) => {
    sawData = resolve;
  });
  const frame = 'data: {"choices":[{"delta":{"content":"Public first frame"}}]}\r\n\r\n';
  const ending = "data: [DONE]\r\n\r\n";
  const { send, relay, root } = await setup(t, { attemptTimeoutMs: 2500 }, (_req, res) => {
    res.setHeader("content-type", "text/event-stream");
    res.write(frame.slice(0, -1));
    setImmediate(() => res.write(frame.slice(-1)));
    release = () => new Promise((resolve) => res.write(ending, resolve));
    end = () => res.end();
  });
  const pending = send(
    { ...payload, stream: true },
    {
      onData: (text) => {
        sawData(text);
        if (text.includes("[DONE]")) events.emit("terminal");
      },
    },
  );
  assert.equal(await firstData, frame);
  const observeEarly = assert.rejects(
    once(events, "terminal", { signal: AbortSignal.timeout(100) }),
    {
      name: "AbortError",
    },
  );
  await release();
  await observeEarly;
  assert.equal(relay.snapshot().calls[0].status, "reserved");
  end();
  assert.deepEqual(await pending, { status: 200, text: frame + ending });
  const durable = JSON.parse(await readFile(path.join(root, "budget.json"), "utf8"));
  assert.equal(durable.calls[0].status, "completed");
});

const meteredRequest = { ...payload, stream: true, stream_options: { include_usage: true } };
const goUsage = {
  prompt_tokens: 4,
  completion_tokens: 2,
  total_tokens: 6,
  cost: 0,
  opencode: { billing_source: "go", list_cost: 0.002, allowance: 0.003 },
};
const goFrame = (usage = goUsage, model = payload.model) =>
  `data: ${JSON.stringify({ model, choices: [], usage })}\n\n`;

const goDelta = `data: ${JSON.stringify({
  model: payload.model,
  choices: [{ index: 0, delta: { content: "Public first frame" }, finish_reason: null }],
})}\n\n`;
const goFinish = `data: ${JSON.stringify({
  model: payload.model,
  choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
})}\n\n`;

async function loopbackCertificate(t, name = "opencode.ai") {
  const dir = await mkdtemp(path.join(tmpdir(), "crewmunk-e4-relay-cert-"));
  t.after(() => rm(dir, { recursive: true }));
  const config = path.join(dir, "openssl.cnf");
  const keyFile = path.join(dir, "loopback.key");
  const certFile = path.join(dir, "loopback.pem");
  await writeFile(
    config,
    `[req]\nprompt=no\ndistinguished_name=subject\nx509_extensions=extensions\n[subject]\nCN=${name}\n[extensions]\nsubjectAltName=DNS:${name}\nbasicConstraints=critical,CA:TRUE\n`,
    { mode: 0o600 },
  );
  const generated = spawnSync("/usr/bin/openssl", [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "1",
    "-config",
    config,
    "-keyout",
    keyFile,
    "-out",
    certFile,
  ]);
  assert.equal(generated.status, 0, "temporary loopback certificate generation");
  const [key, cert] = await Promise.all([readFile(keyFile), readFile(certFile)]);
  return { key, cert };
}

test(
  "loopback TLS sends only a reserved metered stream and stores usage before DONE",
  { timeout: 5000 },
  async (t) => {
    const tls = await loopbackCertificate(t);
    const bodyHash = createHash("sha256").update(JSON.stringify(meteredRequest)).digest("hex");
    const done = "data: [DONE]\n\n";
    const { send, observed, relay, root, attempt } = await setup(
      t,
      {},
      async (req, res) => {
        assert.equal(req.socket.servername, "opencode.ai");
        const ledger = JSON.parse(await readFile(path.join(root, "budget.json"), "utf8"));
        assert.equal(ledger.calls.length, 1);
        assert.equal(ledger.calls[0].fingerprint, bodyHash);
        assert.equal(ledger.calls[0].status, "reserved");
        assert.equal(ledger.calls[0].goUsage, null);
        res.setHeader("content-type", "text/event-stream");
        res.end(goDelta + goFinish + goFrame() + done);
      },
      tls,
    );
    for (const invalid of [
      payload,
      { ...meteredRequest, stream_options: { include_usage: false } },
    ]) {
      assert.equal((await send(invalid)).status, 422);
    }
    assert.equal(observed.length, 0);
    assert.equal(relay.snapshot().calls.length, 0);
    const response = await send(meteredRequest, {
      raw: `${JSON.stringify(meteredRequest, null, 2)}\n`,
      onData(text) {
        if (text.includes("[DONE]")) assert.equal(relay.snapshot().calls[0].status, "completed");
      },
    });
    assert.deepEqual(response, { status: 200, text: goDelta + goFinish + goFrame() + done });
    assert.deepEqual(observed, [
      {
        path: "/inference/go/openai/v1/chat/completions",
        auth: `Bearer ${credential}`,
        cookie: undefined,
        session: attempt.id,
        body: meteredRequest,
        bodySha256: bodyHash,
      },
    ]);
    assert.equal(response.text.includes(credential), false);
    const durable = JSON.parse(await readFile(path.join(root, "budget.json"), "utf8"));
    assert.equal(durable.calls[0].status, "completed");
    assert.equal(durable.calls[0].goUsage.costUsd, 0);
    assert.equal(durable.calls[0].goUsage.billingSource, "go");
    assert.equal(durable.reservedMicros, quote.maxChargeMicros);
  },
);

test(
  "loopback TLS rejects a certificate for a different name without any HTTP request",
  { timeout: 5000 },
  async (t) => {
    const tls = await loopbackCertificate(t, "unrelated.invalid");
    const { send, observed, relay } = await setup(t, {}, null, tls);
    const refused = await send(meteredRequest);
    assert.equal(refused.status, 503);
    assert.equal(observed.length, 0);
    const budget = relay.snapshot();
    assert.equal(budget.calls[0].status, "failed");
    assert.equal(budget.calls[0].goUsage, null);
    assert.equal(budget.reservedMicros, quote.maxChargeMicros);
  },
);

test(
  "loopback TLS sends no HTTP when the attempt is cancelled or expires during ClientHello",
  { timeout: 5000 },
  async (t) => {
    const credentials = await loopbackCertificate(t);
    const context = createSecureContext(credentials);
    let clock = Date.now();
    t.mock.method(Date, "now", () => clock);
    for (const phase of ["cancel", "expire"]) {
      const hello = Promise.withResolvers();
      const closed = Promise.withResolvers();
      const tls = {
        ...credentials,
        SNICallback(name, done) {
          assert.equal(name, "opencode.ai");
          hello.resolve(() => done(null, context));
        },
      };
      const { send, observed, attempt, relay, upstream, root } = await setup(t, {}, null, tls);
      upstream.once("connection", (socket) => socket.once("close", closed.resolve));
      const pending = send(meteredRequest);
      const release = await hello.promise;
      const reserved = JSON.parse(await readFile(path.join(root, "budget.json"), "utf8"));
      assert.equal(reserved.calls[0].status, "reserved");
      if (phase === "cancel") relay.cancelAttempt(attempt.id);
      else clock = attempt.deadline;
      release();
      assert.equal((await pending).status, 503);
      await closed.promise;
      assert.equal(observed.length, 0);
      const budget = relay.snapshot();
      assert.equal(budget.attempts[0].status, phase === "cancel" ? "cancelled" : "expired");
      assert.equal(budget.calls[0].status, "interrupted");
      assert.equal(budget.calls[0].goUsage, null);
      assert.equal(budget.reservedMicros, quote.maxChargeMicros);
      await relay.close();
    }
  },
);

test(
  "loopback TLS interruption after the first complete delta preserves unknown usage across restart",
  { timeout: 5000 },
  async (t) => {
    const tls = await loopbackCertificate(t);
    const first = Promise.withResolvers();
    const closed = Promise.withResolvers();
    const { send, observed, attempt, relay, root } = await setup(
      t,
      {},
      (_req, res) => {
        res.once("close", closed.resolve);
        res.setHeader("content-type", "text/event-stream");
        res.write(goDelta);
      },
      tls,
    );
    const pending = send(meteredRequest, { onData: first.resolve });
    assert.equal(await first.promise, goDelta);
    relay.cancelAttempt(attempt.id);
    assert.deepEqual(await pending, { status: 200, text: goDelta, interrupted: true });
    await closed.promise;
    assert.equal(observed.length, 1);
    await relay.close();
    const reopened = openBudget({ stateRoot: root, priceQuote: quote });
    try {
      const budget = reopened.snapshot();
      assert.equal(budget.calls[0].status, "interrupted");
      assert.equal(budget.calls[0].goUsage, null);
      assert.equal(budget.reservedMicros, quote.maxChargeMicros);
      assert.throws(() => reopened.beginAttempt(randomUUID()), /GO_USAGE_UNCONFIRMED/);
    } finally {
      reopened.close();
    }
  },
);

test("Go usage and DONE only reach the client after the final usage is durable", async (t) => {
  const done = "data: [DONE]\n\n";
  let writeEnd;
  let end;
  let seenFirst;
  const firstData = new Promise((resolve) => {
    seenFirst = resolve;
  });
  const events = new EventEmitter();
  const { send, relay, root } = await setup(t, { attemptTimeoutMs: 2500 }, (_req, res) => {
    res.setHeader("content-type", "text/event-stream");
    res.write(goDelta);
    writeEnd = () => new Promise((resolve) => res.write(goFinish + goFrame() + done, resolve));
    end = () => res.end();
  });
  const pending = send(meteredRequest, {
    onData: (text) => {
      seenFirst(text);
      if (text.includes('finish_reason":"stop') || text.includes("billing_source"))
        events.emit("usage");
    },
  });
  assert.equal(await firstData, goDelta);
  const noEarlyUsage = assert.rejects(once(events, "usage", { signal: AbortSignal.timeout(100) }), {
    name: "AbortError",
  });
  await writeEnd();
  await noEarlyUsage;
  assert.equal(relay.snapshot().calls[0].goUsage, null);
  end();
  assert.deepEqual(await pending, { status: 200, text: goDelta + goFinish + goFrame() + done });
  const durable = JSON.parse(await readFile(path.join(root, "budget.json"), "utf8"));
  const observation = {
    model: payload.model,
    promptTokens: 4,
    completionTokens: 2,
    costUsd: 0,
    billingSource: "go",
    listCostUsd: 0.002,
    allowanceUsd: 0.003,
  };
  assert.equal(durable.format, "e4-qualification-budget-v2");
  assert.equal(durable.calls[0].status, "completed");
  assert.deepEqual(durable.calls[0].goUsage, observation);
  assert.equal(durable.reservedMicros, quote.maxChargeMicros);
  await relay.close();
  const reopened = openBudget({ stateRoot: root, priceQuote: quote });
  try {
    assert.deepEqual(reopened.snapshot().calls[0].goUsage, observation);
    assert.doesNotThrow(() => reopened.beginAttempt(randomUUID()));
  } finally {
    reopened.close();
  }
  durable.format = "e4-qualification-budget-v1";
  await writeFile(path.join(root, "budget.json"), JSON.stringify(durable));
  assert.throws(() => openBudget({ stateRoot: root, priceQuote: quote }), /STATE_INVALID/);
});

test("missing, misbilled or ambiguous Go usage retains the reservation and stops the lot across restart", async (t) => {
  const done = "data: [DONE]\n\n";
  for (const tail of [
    "",
    goFrame({
      ...goUsage,
      cost: 0.002,
      opencode: { ...goUsage.opencode, billing_source: "balance" },
    }),
    goFrame({ ...goUsage, opencode: { ...goUsage.opencode, estimated: true } }),
    goFrame({ ...goUsage, total_tokens: 7 }),
    goFrame(goUsage, "other-model"),
    goFrame() + goFrame(),
    goDelta + goFrame(),
  ]) {
    let finish;
    const { send, relay, attempt, observed, root } = await setup(t, {}, (_req, res) => {
      res.setHeader("content-type", "text/event-stream");
      res.write(goDelta);
      finish = () => res.end(goFinish + tail + done);
    });
    const reply = await send(meteredRequest, { onData: () => finish() });
    assert.equal(reply.text, goDelta);
    assert.equal(reply.interrupted, true);
    const state = relay.snapshot();
    assert.equal(state.format, "e4-qualification-budget-v2");
    assert.equal(state.calls[0].status, "failed");
    assert.equal(state.calls[0].goUsage, null);
    assert.equal(state.reservedMicros, quote.maxChargeMicros);
    const next = await send(meteredRequest);
    assert.equal(next.status, 503);
    assert.equal(JSON.parse(next.text).error.code, "GO_USAGE_UNCONFIRMED");
    assert.equal(observed.length, 1);
    relay.finishAttempt(attempt.id);
    assert.throws(() => relay.beginAttempt({ id: randomUUID() }), /GO_USAGE_UNCONFIRMED/);
    await relay.close();
    const reopened = openBudget({ stateRoot: root, priceQuote: quote });
    try {
      assert.equal(reopened.snapshot().calls[0].goUsage, null);
      assert.throws(() => reopened.beginAttempt(randomUUID()), /GO_USAGE_UNCONFIRMED/);
    } finally {
      reopened.close();
    }
  }
});

test("cancellation after the client saw an SSE frame closes both streams without completion", async (t) => {
  let sawData;
  let disconnected;
  const firstData = new Promise((resolve) => {
    sawData = resolve;
  });
  const closed = new Promise((resolve) => {
    disconnected = resolve;
  });
  const frame = 'data: {"choices":[{"delta":{"content":"Public first frame"}}]}\n\n';
  const { send, relay, attempt, observed } = await setup(
    t,
    { attemptTimeoutMs: 2500 },
    (_req, res) => {
      res.once("close", disconnected);
      res.setHeader("content-type", "text/event-stream");
      res.write(frame);
    },
  );
  const pending = send({ ...payload, stream: true }, { onData: sawData });
  assert.equal(await firstData, frame);
  relay.cancelAttempt(attempt.id);
  assert.deepEqual(await pending, { status: 200, text: frame, interrupted: true });
  await closed;
  assert.equal((await send()).status, 401);
  assert.equal(observed.length, 1);
  const { calls, reservedMicros } = relay.snapshot();
  assert.equal(calls[0].status, "interrupted");
  assert.equal(reservedMicros, 100000);
});

test("an incomplete or unsafe SSE never commits or forwards its terminal marker", async (t) => {
  const frame = 'data: {"choices":[{"delta":{"content":"Public first frame"}}]}\n\n';
  for (const tail of [
    "",
    "data: [DONE]\n\nextra bytes",
    `data: ${JSON.stringify({ secret: credential })}\n\ndata: [DONE]\n\n`,
    `data: ${JSON.stringify({ secret: credential }).replace("recipe-", "\\u0072ecipe-")}\n\ndata: [DONE]\n\n`,
  ]) {
    let release;
    const { send, relay } = await setup(t, { attemptTimeoutMs: 2500 }, (_req, res) => {
      res.setHeader("content-type", "text/event-stream");
      res.write(frame);
      release = () => res.end(tail);
    });
    const outcome = await send({ ...payload, stream: true }, { onData: () => release() });
    assert.deepEqual(outcome, { status: 200, text: frame, interrupted: true });
    assert.equal(relay.snapshot().calls[0].status, "failed");
    assert.equal(relay.snapshot().reservedMicros, 100000);
  }
});
test("the HTTP boundary requires a stable call identity instead of silently generating one", async (t) => {
  const { origin, attempt, observed } = await setup(t);
  const response = await new Promise((resolve, reject) => {
    const req = request(
      `${origin}/v1/chat/completions`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${attempt.capability}`,
        },
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      },
    );
    req.on("error", reject);
    req.end(JSON.stringify(payload));
  });
  assert.equal(response, 422);
  assert.equal(observed.length, 0);
});
test("the bridge listener refuses an RFC1918 bind before creating a non-loopback listener", async (t) => {
  const parent = await realpath(await mkdtemp(path.join(tmpdir(), "crewmunk-e4-bind-")));
  const stateRoot = path.join(parent, "state");
  await mkdir(stateRoot, { mode: 0o700 });
  const relay = await createRelay({
    stateRoot,
    upstreamUrl: "http://127.0.0.1:1/inference/go/openai/v1/chat/completions",
    credential,
    priceQuote: quote,
  });
  t.after(async () => {
    await relay.close();
    await rm(parent, { recursive: true });
  });
  await assert.rejects(
    () => relay.listen({ host: "10.254.254.254", port: 0 }),
    /LOOPBACK_BIND_REQUIRED/,
  );
});
