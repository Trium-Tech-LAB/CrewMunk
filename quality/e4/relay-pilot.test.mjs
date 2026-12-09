// Go pilot relay over fixtures only: an in-process HTTPS server stands in for opencode.ai.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { request } from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { createSecureContext } from "node:tls";
import { openBudget } from "./budget.mjs";
import { runGoPilotAttempt } from "./go-pilot-host.mjs";
import {
  KEY,
  MODEL,
  PREFIX,
  admission,
  assurance,
  client,
  defer,
  delta,
  done,
  fakeGo,
  finish,
  frame,
  goUsage,
  loopbackCertificate,
  metered,
  pilotRun,
  privateRoot,
  serverAuthority,
  setup,
  success,
  usageFrame,
} from "./pilot-fixtures.mjs";
import { GO_PILOT_QUOTE, createRelay } from "./relay.mjs";

const code = (response) => JSON.parse(response.text).error.code;

test("pilot sends a metered call over pinned TLS only after a durable reservation", async (t) => {
  const { send, seen, relay, attempt, root } = await setup(t);
  const response = await send();
  assert.deepEqual(response, {
    status: 200,
    text: delta() + finish + usageFrame() + done,
  });
  assert.equal(seen.requests.length, 1);
  const [sent] = seen.requests;
  assert.equal(sent.path, "/inference/go/openai/v1/chat/completions");
  assert.equal(sent.servername, "opencode.ai");
  assert.equal(sent.auth, `Bearer ${KEY}`);
  assert.deepEqual(sent.body, metered);
  assert.equal(sent.ledger.calls.length, 1);
  assert.equal(sent.ledger.calls[0].status, "reserved");
  assert.equal(sent.ledger.calls[0].goUsage, null);
  assert.equal(sent.ledger.calls[0].reservedMicros, GO_PILOT_QUOTE.maxChargeMicros);
  const ledger = relay.snapshot();
  assert.equal(ledger.calls[0].status, "completed");
  assert.equal(ledger.calls[0].goUsage.billingSource, "go");
  assert.equal(ledger.calls[0].goUsage.costUsd, 0);
  assert.equal(ledger.attempts[0].status, "active");
  assert.equal(ledger.attempts[0].id, attempt.id);
  const durable = await readFile(path.join(root, "budget.json"), "utf8");
  for (const secret of [KEY, PREFIX]) assert.equal(durable.includes(secret), false);
});

test("pinned reasoning fields pass and client headers never reach the upstream", async (t) => {
  const { send, seen, attempt } = await setup(t);
  // Shape captured from Pi 1.6.1 with maxTokens 512 and --thinking off.
  const pi = {
    ...metered,
    max_tokens: 512,
    reasoning_effort: "low",
    thinking: { type: "enabled" },
  };
  const response = await send(pi, {
    headers: {
      "x-opencode-session": "client-chosen-session",
      "x-stainless-os": "MacOS",
      cookie: "PUBLIC-cookie",
    },
  });
  assert.equal(response.status, 200);
  const [sent] = seen.requests;
  assert.deepEqual(sent.body, pi);
  assert.equal(sent.headers["x-opencode-session"], attempt.id);
  assert.equal(sent.headers["x-stainless-os"], undefined);
  assert.equal(sent.headers.cookie, undefined);
  assert.equal(sent.headers["x-crewmunk-call-id"], undefined);
});

test("pilot configuration refuses recipe inputs, extra options and a native fallback", async (t) => {
  const stateRoot = await privateRoot(t);
  const goPilot = { admission: admission(), getKey: () => KEY, getCostAssurance: assurance };
  for (const [options, fixture] of [
    [
      {
        stateRoot,
        goPilot,
        upstreamUrl: "https://127.0.0.1:1/inference/go/openai/v1/chat/completions",
      },
    ],
    [{ stateRoot, goPilot, credential: "recipe-public-synthetic-value" }],
    [{ stateRoot, goPilot, priceQuote: GO_PILOT_QUOTE }],
    [{ stateRoot, goPilot: { ...goPilot, extra: true } }],
    [{ stateRoot, goPilot }, {}],
    [{ stateRoot, goPilot }, { request: https.request }],
  ])
    await assert.rejects(createRelay(options, fixture), { message: "GO_PILOT_CONFIG_INVALID" });
});

test("refused pilot calls open no upstream connection and reserve nothing", async (t) => {
  let key = KEY;
  let cost = assurance();
  const { send, seen, relay } = await setup(t, {
    pilot: {
      getKey: () => key,
      getCostAssurance: () => cost,
    },
  });
  const cases = [
    [
      () => {
        key = `${KEY}CHANGED`;
      },
      metered,
      503,
      "PROFILE_BINDING_FAILED",
    ],
    [
      () => {
        key = KEY;
        cost = assurance({ validUntil: new Date(Date.now() + 60000).toISOString() });
      },
      metered,
      503,
      "COST_ASSURANCE_REQUIRED",
    ],
    [
      () => {
        cost = assurance({ maximumChargeMicros: 1 });
      },
      metered,
      503,
      "COST_ASSURANCE_REQUIRED",
    ],
    [
      () => {
        cost = assurance({ keyPrefix: "oc_sk_OTHER_" });
      },
      metered,
      503,
      "COST_ASSURANCE_REQUIRED",
    ],
    [
      () => {
        cost = assurance({ kind: "console-budget" });
      },
      metered,
      503,
      "COST_ASSURANCE_REQUIRED",
    ],
    [
      () => {
        cost = null;
      },
      metered,
      503,
      "COST_ASSURANCE_REQUIRED",
    ],
    [
      () => {
        cost = assurance();
      },
      { ...metered, model: "other-model" },
      422,
      "REQUEST_REFUSED",
    ],
    [() => {}, { ...metered, max_tokens: 384000 }, 422, "REQUEST_REFUSED"],
    [() => {}, { ...metered, max_tokens: undefined }, 422, "REQUEST_REFUSED"],
    [() => {}, { ...metered, stream_options: undefined }, 422, "REQUEST_REFUSED"],
    [() => {}, { ...metered, reasoning_effort: "high" }, 422, "REQUEST_REFUSED"],
    [() => {}, { ...metered, thinking: { type: "enabled", budget: 1 } }, 422, "REQUEST_REFUSED"],
  ];
  for (const [arrange, body, status, reason] of cases) {
    arrange();
    const response = await send(body);
    assert.equal(response.status, status, reason);
    assert.equal(code(response), reason);
    assert.equal(response.text.includes(KEY), false);
  }
  assert.equal(seen.connections, 0);
  assert.equal(seen.requests.length, 0);
  assert.equal(relay.snapshot().calls.length, 0);
  assert.equal(relay.snapshot().attempts[0].status, "active");
  assert.equal((await send()).status, 200);
});

test("nested message, tool and sampling fields are validated before any reservation", async (t) => {
  const { send, seen, relay } = await setup(t);
  const user = { role: "user", content: "PUBLIC_PILOT_PROMPT" };
  const tool = {
    type: "function",
    function: { name: "read", description: "Read a file", parameters: { type: "object" } },
  };
  for (const body of [
    { ...metered, messages: [{ role: "nonsense", content: "x" }] },
    { ...metered, messages: [{ ...user, prefix: true }] },
    {
      ...metered,
      messages: [
        {
          role: "user",
          content: [{ type: "image_url", image_url: { url: "https://x.invalid/a.png" } }],
        },
      ],
    },
    { ...metered, messages: [{ role: "user", content: [{ type: "text", text: "x", extra: 1 }] }] },
    { ...metered, messages: [{ role: "user", content: 42 }] },
    { ...metered, messages: [{ role: "user" }] },
    { ...metered, messages: [{ role: "tool", content: "x" }] },
    { ...metered, messages: [{ role: "user", content: "x", reasoning_content: "y" }] },
    {
      ...metered,
      messages: [
        { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function" }] },
      ],
    },
    { ...metered, tools: "not-an-array" },
    { ...metered, tools: [{ type: "retrieval" }] },
    { ...metered, tools: [{ ...tool, function: { ...tool.function, parameters: [] } }] },
    { ...metered, tool_choice: { anything: true } },
    { ...metered, tool_choice: "sometimes" },
    { ...metered, temperature: "hot" },
    { ...metered, temperature: 3 },
  ]) {
    assert.equal((await send(body)).status, 422, JSON.stringify(body).slice(0, 120));
  }
  assert.equal(seen.connections, 0);
  assert.equal(relay.snapshot().calls.length, 0);
  const dialogue = {
    ...metered,
    messages: [
      { role: "system", content: "PUBLIC_SYSTEM" },
      { role: "user", content: [{ type: "text", text: "PUBLIC_PILOT_PROMPT" }] },
      {
        role: "assistant",
        content: null,
        reasoning_content: "PUBLIC_REASONING",
        tool_calls: [
          { id: "call_1", type: "function", function: { name: "read", arguments: '{"path":"a"}' } },
        ],
      },
      { role: "tool", tool_call_id: "call_1", content: "PUBLIC_TOOL_RESULT" },
    ],
    tools: [tool],
    tool_choice: "auto",
    temperature: 0,
  };
  assert.equal((await send(dialogue)).status, 200);
  assert.deepEqual(seen.requests[0].body, dialogue);
});

test("a missing probe receipt or a stale admission stops the call before any connection", async (t) => {
  const unseeded = await setup(t, { root: await privateRoot(t, { seed: false, carry: true }) });
  assert.equal(code(await unseeded.send()), "PROBE_UNQUALIFIED");
  assert.equal(unseeded.seen.connections, 0);
  const stale = await setup(t, { pilot: { admission: admission(Date.now() - 840000) } });
  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  assert.equal((await stale.send()).status, 200);
  clock += 61000;
  assert.equal(code(await stale.send()), "ADMISSION_REQUIRED");
  assert.equal(stale.seen.connections, 1);
  assert.equal(stale.relay.snapshot().calls.length, 1);
});

test("a cost assurance replaced after the TLS handshake is recorded as not sent and keeps the lot open", async (t) => {
  let reads = 0;
  const { send, seen, relay, attempt, root } = await setup(t, {
    pilot: {
      getCostAssurance: () => assurance(++reads === 2 ? { evidenceRef: "cost-replaced" } : {}),
    },
  });
  const response = await send();
  assert.equal(response.status, 503);
  assert.equal(seen.connections, 1);
  assert.equal(seen.requests.length, 0);
  const ledger = relay.snapshot();
  assert.equal(ledger.calls[0].status, "unsent");
  assert.equal(ledger.calls[0].goUsage, null);
  assert.equal(ledger.reservedMicros, GO_PILOT_QUOTE.maxChargeMicros);
  assert.equal(ledger.attempts[0].status, "active");
  assert.equal((await send()).status, 200);
  assert.equal(seen.requests.length, 1);
  relay.finishAttempt(attempt.id);
  await relay.close();
  const reopened = openBudget({ stateRoot: root, priceQuote: GO_PILOT_QUOTE });
  try {
    assert.equal(reopened.snapshot().calls[0].status, "unsent");
    assert.doesNotThrow(() => reopened.beginAttempt(randomUUID()));
  } finally {
    reopened.close();
  }
});

test("an admission lapsing during the TLS handshake stops the call before any HTTP", async (t) => {
  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  let reads = 0;
  const { send, seen, relay } = await setup(t, {
    pilot: {
      admission: admission(clock - 899000),
      getCostAssurance: () => {
        // The second read is the recheck after the handshake; it takes the review past 15 min.
        if (++reads === 2) clock += 2000;
        return assurance();
      },
    },
  });
  const response = await send();
  assert.equal(response.status, 503);
  assert.equal(seen.connections, 1);
  assert.equal(seen.requests.length, 0);
  assert.equal(relay.snapshot().calls[0].status, "unsent");
  assert.equal(relay.snapshot().attempts[0].status, "active");
});

test("the host receipt distinguishes a call that was never sent", async (t) => {
  const stateRoot = await privateRoot(t);
  const { seen, fixture } = await fakeGo(t, stateRoot);
  let reads = 0;
  const receipt = await runGoPilotAttempt(
    {
      stateRoot,
      ...pilotRun(),
      admission: admission(),
      getKey: () => KEY,
      // Reads: host preflight, call gate, then the recheck after the TLS handshake.
      getCostAssurance: () => assurance(++reads === 3 ? { evidenceRef: "cost-replaced" } : {}),
      async drive(sandbox) {
        const send = client(sandbox.baseUrl.replace(/\/v1$/, ""), sandbox.capability);
        assert.equal((await send()).status, 503);
      },
    },
    fixture,
  );
  assert.equal(seen.requests.length, 0);
  assert.equal(receipt.attemptStatus, "finished");
  assert.deepEqual(receipt.calls, [{ outcome: "unsent", usage: null }]);
});

test("a usage-only final frame settles the call with choices absent or empty", async (t) => {
  for (const usage of [frame({ usage: goUsage }), usageFrame()]) {
    const { send, seen, relay } = await setup(t);
    seen.handler = (res) => {
      res.setHeader("content-type", "text/event-stream");
      res.end(delta() + finish + usage + done);
    };
    const response = await send();
    assert.equal(response.text, delta() + finish + usage + done);
    const ledger = relay.snapshot();
    assert.equal(ledger.calls[0].status, "completed");
    assert.equal(ledger.calls[0].goUsage.billingSource, "go");
    assert.equal(ledger.attempts[0].status, "active");
  }
});

test("a frame after the finish that is not usage-only stays refused", async (t) => {
  for (const tail of [frame({}) + usageFrame(), delta() + usageFrame()]) {
    const { send, seen, relay } = await setup(t);
    seen.handler = (res) => {
      res.setHeader("content-type", "text/event-stream");
      res.end(delta() + finish + tail + done);
    };
    const response = await send();
    assert.equal(response.text.includes("[DONE]"), false);
    const ledger = relay.snapshot();
    assert.equal(ledger.calls[0].status, "failed");
    assert.equal(ledger.attempts[0].status, "interrupted");
  }
});

test("positive, unknown or missing charge keeps the reservation and closes the attempt", async (t) => {
  for (const tail of [
    usageFrame({
      ...goUsage,
      cost: 0.002,
      opencode: { ...goUsage.opencode, billing_source: "balance" },
    }),
    usageFrame({ ...goUsage, opencode: { list_cost: 0.002, allowance: 0.003 } }),
    usageFrame({ ...goUsage, opencode: { ...goUsage.opencode, estimated: true } }),
    "",
  ]) {
    const { send, seen, relay, root } = await setup(t);
    seen.handler = (res) => {
      res.setHeader("content-type", "text/event-stream");
      res.end(delta() + finish + tail + done);
    };
    const response = await send();
    assert.equal(response.text.includes("[DONE]"), false);
    const ledger = relay.snapshot();
    assert.equal(ledger.calls[0].status, "failed");
    assert.equal(ledger.calls[0].goUsage, null);
    assert.equal(ledger.reservedMicros, GO_PILOT_QUOTE.maxChargeMicros);
    assert.equal(ledger.attempts[0].status, "interrupted");
    assert.equal(code(await send()), "UNAUTHORIZED");
    assert.throws(() => relay.beginAttempt({ id: randomUUID() }), /GO_USAGE_UNCONFIRMED/);
    assert.equal(seen.requests.length, 1);
    await relay.close();
    const reopened = openBudget({ stateRoot: root, priceQuote: GO_PILOT_QUOTE });
    try {
      assert.throws(() => reopened.beginAttempt(randomUUID()), /GO_USAGE_UNCONFIRMED/);
    } finally {
      reopened.close();
    }
  }
});

// Shape of a realistic OpenAI-compatible chunk: about 250 bytes per token.
const chunk = (delta, finish_reason = null) =>
  `data: ${JSON.stringify({
    id: "chatcmpl-0123456789abcdef0123456789",
    object: "chat.completion.chunk",
    created: 1764240000,
    model: MODEL,
    system_fingerprint: "fp_0123456789",
    choices: [{ index: 0, delta, logprobs: null, finish_reason }],
  })}\n\n`;
const tokenStream = (reasoning, content) => {
  let text = "";
  for (let i = 0; i < reasoning; i++) text += chunk({ reasoning_content: " think" });
  for (let i = 0; i < content; i++) text += chunk({ content: " tok" });
  const tokens = reasoning + content;
  const usage = { ...goUsage, completion_tokens: tokens, total_tokens: tokens + 4 };
  return text + chunk({}, "stop") + frame({ choices: [], usage }) + done;
};

test("per-token streams up to max_tokens settle, reasoning frames included", async (t) => {
  for (const [maxTokens, reasoning, content] of [
    [256, 0, 200],
    [512, 312, 200],
  ]) {
    const { send, seen, relay } = await setup(t);
    const text = tokenStream(reasoning, content);
    seen.handler = (res) => {
      res.setHeader("content-type", "text/event-stream");
      res.end(text);
    };
    const response = await send({ ...metered, max_tokens: maxTokens });
    t.diagnostic(`max_tokens=${maxTokens} upstream bytes=${Buffer.byteLength(text)}`);
    assert.equal(response.status, 200);
    assert.equal(response.text.endsWith(done), true);
    assert.equal(relay.snapshot().calls[0].status, "completed");
  }
});

test("keep-alive comments do not count against the frame bound but stay bounded", async (t) => {
  const keepAlive = ": keep-alive\n\n";
  const settled = await setup(t);
  settled.seen.handler = (res) => {
    res.setHeader("content-type", "text/event-stream");
    res.end(keepAlive.repeat(100) + tokenStream(0, 10));
  };
  assert.equal((await settled.send({ ...metered, max_tokens: 16 })).status, 200);
  assert.equal(settled.relay.snapshot().calls[0].status, "completed");
  const flooded = await setup(t);
  flooded.seen.handler = (res) => {
    res.setHeader("content-type", "text/event-stream");
    res.end(keepAlive.repeat(1025) + tokenStream(0, 10));
  };
  await flooded.send({ ...metered, max_tokens: 16 });
  assert.equal(flooded.relay.snapshot().calls[0].status, "failed");
});

test("a stream with more frames than its output bound allows is refused", async (t) => {
  const { send, seen, relay } = await setup(t);
  seen.handler = (res) => {
    res.setHeader("content-type", "text/event-stream");
    res.end(tokenStream(0, 200));
  };
  const response = await send({ ...metered, max_tokens: 8 });
  assert.equal(response.text.includes("[DONE]"), false);
  assert.equal(relay.snapshot().calls[0].status, "failed");
  assert.equal(relay.snapshot().calls[0].goUsage, null);
});

test("harmless SSE framing variants settle while usage, billing and model stay strict", async (t) => {
  const stop = { index: 0, delta: {}, finish_reason: "stop" };
  const finishWithUsage = (usage = goUsage) => frame({ choices: [stop], usage });
  const anonymous = `data: ${JSON.stringify({
    choices: [{ index: 0, delta: { content: "PUBLIC_NO_MODEL" }, finish_reason: null }],
  })}\n\n`;
  const tagged = `event: message\nid: 1\n${delta()}`;
  for (const [upstream, forwarded] of [
    [
      `: keepalive\n\n${delta()}${finish}${usageFrame()}${done}`,
      delta() + finish + usageFrame() + done,
    ],
    [tagged + finish + usageFrame() + done, tagged + finish + usageFrame() + done],
    [delta() + finishWithUsage() + done, delta() + finishWithUsage() + done],
    [anonymous + finish + usageFrame() + done, anonymous + finish + usageFrame() + done],
  ]) {
    const { send, seen, relay } = await setup(t);
    seen.handler = (res) => {
      res.setHeader("content-type", "text/event-stream");
      res.end(upstream);
    };
    assert.deepEqual(await send(), { status: 200, text: forwarded });
    assert.equal(relay.snapshot().calls[0].status, "completed");
  }
  for (const upstream of [
    `event: error\n${delta()}${finish}${usageFrame()}${done}`,
    delta() + finishWithUsage({ ...goUsage, cost: 0.002 }) + done,
    `data: ${JSON.stringify({ model: "other-model", choices: [stop] })}\n\n${usageFrame()}${done}`,
    `${anonymous}data: ${JSON.stringify({ choices: [stop] })}\n\ndata: ${JSON.stringify({ choices: [], usage: goUsage })}\n\n${done}`,
  ]) {
    const { send, seen, relay } = await setup(t);
    seen.handler = (res) => {
      res.setHeader("content-type", "text/event-stream");
      res.end(upstream);
    };
    assert.equal((await send()).text.includes("[DONE]"), false);
    assert.equal(relay.snapshot().calls[0].status, "failed");
    assert.equal(relay.snapshot().attempts[0].status, "interrupted");
  }
});

test("a transport break after submission is unknown and never retried or replayed", async (t) => {
  const { send, seen, relay } = await setup(t);
  seen.handler = (res) => {
    res.setHeader("content-type", "text/event-stream");
    res.write(delta());
    setImmediate(() => res.socket.destroy());
  };
  const callId = randomUUID();
  const broken = await send(metered, { callId });
  assert.equal(broken.interrupted, true);
  const ledger = relay.snapshot();
  assert.equal(ledger.calls[0].status, "failed");
  assert.equal(ledger.calls[0].goUsage, null);
  assert.equal(ledger.attempts[0].status, "interrupted");
  assert.equal(code(await send(metered, { callId })), "UNAUTHORIZED");
  assert.equal(seen.requests.length, 1);
  assert.equal(seen.connections, 1);
});

test("a completed call identity cannot be replayed inside an open attempt", async (t) => {
  const { send, seen } = await setup(t);
  const callId = randomUUID();
  assert.equal((await send(metered, { callId })).status, 200);
  assert.equal(code(await send(metered, { callId })), "CALL_REPLAY");
  assert.equal(seen.requests.length, 1);
});

test("ledger refusals happen before the key or the cost assurance is read", async (t) => {
  let keys = 0;
  let costs = 0;
  const { send, seen } = await setup(t, {
    pilot: {
      getKey: () => {
        keys++;
        return KEY;
      },
      getCostAssurance: () => {
        costs++;
        return assurance();
      },
    },
  });
  const callId = randomUUID();
  assert.equal((await send(metered, { callId })).status, 200);
  const before = [keys, costs];
  for (let i = 0; i < 3; i++) assert.equal(code(await send(metered, { callId })), "CALL_REPLAY");
  assert.equal(code(await send({ ...metered, max_tokens: 9 }, { callId })), "CALL_CONFLICT");
  assert.deepEqual([keys, costs], before);
  assert.equal(seen.connections, 1);
});

test("the key never reaches the client, the ledger, errors or the console", async (t) => {
  const logged = [];
  for (const method of ["log", "info", "warn", "error", "debug"])
    t.mock.method(console, method, (...values) => logged.push(values.join(" ")));
  const { send, seen, relay, root } = await setup(t);
  seen.handler = (res) => {
    res.setHeader("content-type", "text/event-stream");
    res.end(delta(`echo ${KEY}`) + finish + usageFrame() + done);
  };
  const echoed = await send();
  assert.equal(echoed.text.includes(KEY), false);
  assert.equal(echoed.text.includes(PREFIX), false);
  assert.equal(relay.snapshot().calls[0].goUsage, null);
  const failingKey = await setup(t, {
    pilot: {
      getKey: () => {
        throw new Error(`cannot read ${KEY}`);
      },
    },
  });
  const unavailable = await failingKey.send();
  assert.equal(code(unavailable), "KEY_UNAVAILABLE");
  assert.equal(unavailable.text.includes(KEY), false);
  for (const file of await readdir(root))
    assert.equal((await readFile(path.join(root, file), "utf8")).includes(KEY), false, file);
  assert.equal(JSON.stringify(relay.snapshot()).includes(KEY), false);
  assert.equal(
    logged.some((line) => line.includes(KEY) || line.includes(PREFIX)),
    false,
  );
});

test("host cancellation after the first frame closes the upstream stream", async (t) => {
  const { send, seen, relay, attempt } = await setup(t);
  const upstreamClosed = Promise.withResolvers();
  seen.handler = (res) => {
    res.once("close", upstreamClosed.resolve);
    res.setHeader("content-type", "text/event-stream");
    res.write(delta());
  };
  const first = Promise.withResolvers();
  const pending = send(metered, { onData: first.resolve });
  assert.equal(await first.promise, delta());
  relay.cancelAttempt(attempt.id);
  assert.deepEqual(await pending, { status: 200, text: delta(), interrupted: true });
  await upstreamClosed.promise;
  const ledger = relay.snapshot();
  assert.equal(ledger.attempts[0].status, "cancelled");
  assert.equal(ledger.calls[0].status, "interrupted");
  assert.equal(ledger.calls[0].goUsage, null);
});

test("the lot allows 18 pilot calls over 2 attempts after the probe and the 21 Nov trigger", async (t) => {
  const { send, seen, relay, attempt, origin } = await setup(t);
  for (let i = 0; i < 10; i++) assert.equal((await send()).status, 200);
  relay.finishAttempt(attempt.id);
  const second = relay.beginAttempt({ id: randomUUID() });
  const sendSecond = client(origin, second.capability);
  for (let i = 0; i < 8; i++) assert.equal((await sendSecond()).status, 200);
  const connections = seen.connections;
  const limited = await sendSecond();
  assert.equal(limited.status, 429);
  assert.equal(code(limited), "CALL_LIMIT");
  assert.equal(seen.connections, connections);
  assert.equal(seen.requests.length, 18);
  relay.finishAttempt(second.id);
  assert.throws(() => relay.beginAttempt({ id: randomUUID() }), /ATTEMPT_LIMIT/);
  const ledger = relay.snapshot();
  assert.equal(ledger.calls.length, 18);
  assert.equal(ledger.reservedMicros, 18 * GO_PILOT_QUOTE.maxChargeMicros);
  // The unrecorded 21 Nov trigger holds EUR 0.5 explicitly: the lot then sits exactly at EUR 5.
  assert.equal(ledger.unrecordedTriggerHoldMicros, 500000);
  assert.equal(ledger.unrecordedTriggerHoldMicros + ledger.reservedMicros, 5000000);
});

test("a deleted or rolled-back ledger cannot reopen a fresh lot", async (t) => {
  const { send, relay, attempt, root } = await setup(t);
  const ledgerFile = path.join(root, "budget.json");
  const journalFile = path.join(root, "budget-journal.log");
  const early = await readFile(ledgerFile);
  assert.equal((await send()).status, 200);
  relay.finishAttempt(attempt.id);
  await relay.close();
  const open = () => openBudget({ stateRoot: root, priceQuote: GO_PILOT_QUOTE });
  const latest = await readFile(ledgerFile);
  const journal = await readFile(journalFile, "utf8");
  await writeFile(ledgerFile, early);
  assert.throws(open, /STATE_INVALID/);
  await rm(ledgerFile);
  assert.throws(open, /STATE_INVALID/);
  await writeFile(ledgerFile, latest, { mode: 0o600 });
  await rm(journalFile);
  assert.throws(open, /STATE_INVALID/);
  // A crash between the ledger rename and the journal append leaves the ledger one step ahead.
  await writeFile(journalFile, journal.replace(/[0-9]+\n$/, ""), { mode: 0o600 });
  const reopened = open();
  try {
    assert.equal(reopened.snapshot().calls.length, 1);
    assert.equal(reopened.snapshot().attempts.length, 1);
  } finally {
    reopened.close();
  }
});

test("host entry runs one attempt and writes a private status-only receipt", async (t) => {
  const stateRoot = await privateRoot(t);
  const { seen, fixture } = await fakeGo(t, stateRoot);
  let handedOver;
  const receipt = await runGoPilotAttempt(
    {
      stateRoot,
      ...pilotRun(),
      admission: admission(),
      getKey: () => KEY,
      getCostAssurance: () => assurance(),
      async drive(sandbox) {
        handedOver = sandbox;
        const send = client(sandbox.baseUrl.replace(/\/v1$/, ""), sandbox.capability);
        assert.equal((await send()).status, 200);
      },
    },
    fixture,
  );
  assert.deepEqual(Object.keys(handedOver).sort(), [
    "attemptId",
    "baseUrl",
    "capability",
    "deadline",
    "signal",
  ]);
  assert.equal(handedOver.attemptId, receipt.attemptId);
  assert.equal(seen.requests.length, 1);
  assert.equal(receipt.attemptStatus, "finished");
  assert.deepEqual(receipt.calls, [
    {
      outcome: "settled",
      usage: {
        model: MODEL,
        promptTokens: 4,
        completionTokens: 2,
        costUsd: 0,
        listCostUsd: 0.002,
        allowanceUsd: 0.003,
        billingSource: "go",
      },
    },
  ]);
  const file = path.join(stateRoot, `go-pilot-receipt-${receipt.attemptId}.json`);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const saved = await readFile(file, "utf8");
  assert.deepEqual(JSON.parse(saved), receipt);
  for (const value of [
    KEY,
    PREFIX,
    "workspace-fixture",
    "member-fixture",
    "PUBLIC_PILOT",
    handedOver.capability,
  ])
    assert.equal(saved.includes(value), false, value);
  const refused = await runGoPilotAttempt(
    {
      stateRoot,
      ...pilotRun(),
      admission: admission(),
      getKey: () => KEY,
      getCostAssurance: () => null,
      drive: () => assert.fail("drive must not start"),
    },
    fixture,
  );
  assert.deepEqual(refused, { status: "STOP", reason: "COST_ASSURANCE_REQUIRED" });
  const ledger = JSON.parse(await readFile(path.join(stateRoot, "budget.json"), "utf8"));
  assert.equal(ledger.attempts.length, 1);
});

test("host preflight refuses an admission or key that lapses before the attempt deadline", async (t) => {
  const stateRoot = await privateRoot(t);
  const { seen, fixture } = await fakeGo(t, stateRoot);
  for (const review of [
    admission(Date.now() - 360000),
    { ...admission(), keyExpiresAt: new Date(Date.now() + 300000).toISOString() },
  ]) {
    const result = await runGoPilotAttempt(
      {
        stateRoot,
        ...pilotRun(),
        admission: review,
        getKey: () => KEY,
        getCostAssurance: () => assurance(),
        drive: () => assert.fail("drive must not start"),
      },
      fixture,
    );
    assert.deepEqual(result, { status: "STOP", reason: "ADMISSION_REQUIRED" });
  }
  assert.equal(seen.connections, 0);
  assert.deepEqual(
    (await readdir(stateRoot)).filter((name) => name.startsWith("budget")),
    [],
  );
});

test("the host writes its receipt at the deadline even if drive ignores the signal", async (t) => {
  const stateRoot = await privateRoot(t);
  const { fixture } = await fakeGo(t, stateRoot);
  let release;
  const running = runGoPilotAttempt(
    {
      stateRoot,
      ...pilotRun(),
      admission: admission(),
      getKey: () => KEY,
      getCostAssurance: () => assurance(),
      attemptTimeoutMs: 200,
      drive: () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    },
    fixture,
  );
  const outcome = await Promise.race([
    running,
    new Promise((resolve) => setTimeout(() => resolve("pending"), 1500)),
  ]);
  release?.();
  assert.notEqual(outcome, "pending");
  assert.notEqual(outcome.attemptStatus, "active");
  assert.notEqual(outcome.attemptStatus, "finished");
  const saved = await readFile(
    path.join(stateRoot, `go-pilot-receipt-${outcome.attemptId}.json`),
    "utf8",
  );
  assert.deepEqual(JSON.parse(saved), outcome);
});

test("the host returns STOP when the ledger refuses a new attempt", async (t) => {
  const stateRoot = await privateRoot(t);
  const { fixture } = await fakeGo(t, stateRoot);
  const run = () =>
    runGoPilotAttempt(
      {
        stateRoot,
        ...pilotRun(),
        admission: admission(),
        getKey: () => KEY,
        getCostAssurance: () => assurance(),
        drive: async () => {},
      },
      fixture,
    );
  assert.equal((await run()).attemptStatus, "finished");
  assert.equal((await run()).attemptStatus, "finished");
  assert.deepEqual(await run(), { status: "STOP", reason: "ATTEMPT_LIMIT" });
});

test("a complete stream with known usage settles although the attempt expires right after", async (t) => {
  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  const { send, seen, relay, attempt } = await setup(t);
  seen.handler = (res) => {
    res.setHeader("content-type", "text/event-stream");
    res.write(delta() + finish + usageFrame());
    setTimeout(() => {
      clock = attempt.deadline;
      res.end(done);
    }, 50);
  };
  await send();
  const ledger = relay.snapshot();
  assert.equal(ledger.calls[0].status, "completed");
  assert.equal(ledger.calls[0].goUsage.billingSource, "go");
  assert.equal(ledger.attempts[0].status, "expired");
  assert.doesNotThrow(() => relay.beginAttempt({ id: randomUUID() }));
});

test("a key split across two frames is caught before the second half is forwarded", async (t) => {
  const { send, seen, relay } = await setup(t);
  seen.handler = (res) => {
    res.setHeader("content-type", "text/event-stream");
    res.end(
      delta(`echo ${KEY.slice(0, 20)}`) +
        delta(`${KEY.slice(20)} end`) +
        finish +
        usageFrame() +
        done,
    );
  };
  const response = await send();
  assert.equal(response.text.includes(KEY), false);
  assert.equal(response.text.includes(KEY.slice(20)), false);
  assert.equal(relay.snapshot().calls[0].status, "failed");
  assert.equal(relay.snapshot().calls[0].goUsage, null);
});

test("concurrent pilot calls send one upstream request without closing the lot", async (t) => {
  const { send, seen, relay } = await setup(t);
  // The upstream holds its answer until the 5 other calls are answered: the lot allows calls one
  // after another, so a fast answer let a late call start a second, sequential request. A second
  // request while the first is held would be a real overlap: it releases the hold so the
  // assertions fail instead of the test hanging.
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  let inFlight = 0;
  let peak = 0;
  seen.handler = async (res, req) => {
    peak = Math.max(peak, ++inFlight);
    if (inFlight > 1) release();
    await held;
    inFlight--;
    success(res, req);
  };
  let answered = 0;
  const results = await Promise.all(
    Array.from({ length: 6 }, () =>
      send().finally(() => {
        if (++answered === 5) release();
      }),
    ),
  );
  assert.equal(peak, 1);
  assert.equal(results.filter(({ status }) => status === 200).length, 1);
  assert.equal(seen.requests.length, 1);
  assert.equal(relay.snapshot().calls.length, 1);
  assert.equal(relay.snapshot().attempts[0].status, "active");
});

test("a restart keeps the lot: 10 calls, reopen, 8 more, then the limits", async (t) => {
  const stateRoot = await privateRoot(t);
  const { fixture } = await fakeGo(t, stateRoot);
  const open = async () => {
    const relay = await createRelay(
      {
        stateRoot,
        goPilot: {
          admission: admission(),
          getKey: () => KEY,
          getCostAssurance: () => assurance(),
          authority: serverAuthority().authority,
        },
      },
      fixture,
    );
    defer(t, () => relay.close());
    const { origin } = await relay.listen();
    const attempt = relay.beginAttempt({ id: randomUUID() });
    return { relay, attempt, send: client(origin, attempt.capability) };
  };
  const first = await open();
  for (let i = 0; i < 10; i++) assert.equal((await first.send()).status, 200);
  first.relay.finishAttempt(first.attempt.id);
  await first.relay.close();
  const second = await open();
  for (let i = 0; i < 8; i++) assert.equal((await second.send()).status, 200);
  assert.equal(code(await second.send()), "CALL_LIMIT");
  second.relay.finishAttempt(second.attempt.id);
  assert.throws(() => second.relay.beginAttempt({ id: randomUUID() }), /ATTEMPT_LIMIT/);
});

test("a crash after a durable reservation blocks every later attempt", async (t) => {
  const stateRoot = await privateRoot(t);
  const crashed = openBudget({ stateRoot, priceQuote: GO_PILOT_QUOTE });
  const id = randomUUID();
  crashed.beginAttempt(id);
  crashed.reserve(id, { meterGo: true, requestKey: randomUUID(), fingerprint: "a".repeat(64) });
  // Simulated crash: the in-memory ledger is dropped and only the lock is released.
  await rm(`${stateRoot}.lock`, { recursive: true });
  const reopened = openBudget({ stateRoot, priceQuote: GO_PILOT_QUOTE });
  defer(t, () => reopened.close());
  assert.equal(reopened.snapshot().calls[0].status, "interrupted");
  assert.throws(() => reopened.beginAttempt(randomUUID()), /GO_USAGE_UNCONFIRMED/);
});

test("a call too close to the attempt deadline is refused before it costs anything", async (t) => {
  const short = await setup(t, { attemptTimeoutMs: 400 });
  short.seen.handler = (res) => setTimeout(() => success(res), 600);
  const refused = await short.send();
  assert.equal(refused.status, 503);
  assert.equal(code(refused), "ATTEMPT_ENDING");
  assert.equal(short.seen.connections, 0);
  assert.equal(short.relay.snapshot().calls.length, 0);
  short.relay.finishAttempt(short.attempt.id);
  assert.doesNotThrow(() => short.relay.beginAttempt({ id: randomUUID() }));

  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  const { send, seen, relay, attempt } = await setup(t);
  clock = attempt.deadline - 61000;
  assert.equal((await send()).status, 200);
  clock = attempt.deadline - 59000;
  assert.equal(code(await send()), "ATTEMPT_ENDING");
  assert.equal(seen.requests.length, 1);
  assert.equal(relay.snapshot().calls.length, 1);
  assert.equal(relay.snapshot().attempts[0].status, "active");
});

test("captured Pi 1.6.1 request bodies pass the shared validator unchanged", async (t) => {
  const { requests } = JSON.parse(
    await readFile(new URL("./fixtures/pi-1.6.1-requests.json", import.meta.url), "utf8"),
  );
  const { send, seen } = await setup(t);
  for (const { name, expect, body } of requests.filter(({ expect }) => expect === "accepted")) {
    const response = await send(body);
    assert.equal(response.status, 200, `${name} ${expect}`);
    assert.deepEqual(seen.requests.at(-1).body, body, name);
  }
  const accepted = seen.requests.length;
  const { body } = requests.find(({ name }) => name === "default-thinking");
  assert.equal(body.max_tokens, 384000);
  assert.equal(body.reasoning_effort, "high");
  assert.equal(code(await send(body)), "REQUEST_REFUSED");
  // Even with the output bound fixed, Pi's default reasoning effort stays refused.
  assert.equal(code(await send({ ...body, max_tokens: 512 })), "REQUEST_REFUSED");
  assert.equal(seen.requests.length, accepted);
});

test("crashes during lot creation reopen, while a missing ledger or rollback stays refused", async (t) => {
  const open = (stateRoot) => openBudget({ stateRoot, priceQuote: GO_PILOT_QUOTE });
  // Simulated crash: the in-memory ledger is dropped and only the lock is released.
  const crash = (stateRoot) => rm(`${stateRoot}.lock`, { recursive: true });
  const files = (stateRoot) => ({
    ledger: path.join(stateRoot, "budget.json"),
    journal: path.join(stateRoot, "budget-journal.log"),
  });
  const reopens = (stateRoot) => {
    for (let i = 0; i < 2; i++) open(stateRoot).close();
  };

  // A crash on the given file during lot creation: the open fails, then the lock is released.
  const crashOn = async (stateRoot, name) => {
    const original = fs.openSync;
    const failing = t.mock.method(fs, "openSync", (file, ...rest) => {
      // The marker is written through a temporary file: a crash there is a crash before the marker.
      const target =
        name === "budget-lot.json"
          ? path.dirname(file) === stateRoot && path.basename(file).startsWith(".budget-lot-")
          : file === path.join(stateRoot, name);
      if (target) throw new Error("SIMULATED_CRASH");
      return original(file, ...rest);
    });
    syncBuiltinESMExports();
    try {
      assert.throws(() => open(stateRoot), /STATE_INVALID/);
    } finally {
      failing.mock.restore();
      syncBuiltinESMExports();
    }
  };
  const reopensFresh = (stateRoot) => {
    const reopened = open(stateRoot);
    try {
      assert.deepEqual([reopened.snapshot().attempts, reopened.snapshot().calls], [[], []]);
    } finally {
      reopened.close();
    }
    reopens(stateRoot);
  };

  // Crash after ledger seq 1 and its journal entry, before the lot marker.
  const beforeMarker = await privateRoot(t);
  await crashOn(beforeMarker, "budget-lot.json");
  assert.equal(await readFile(files(beforeMarker).journal, "utf8"), "1\n");
  await assert.rejects(stat(path.join(beforeMarker, "budget-lot.json")));
  reopensFresh(beforeMarker);
  assert.equal((await stat(path.join(beforeMarker, "budget-lot.json"))).mode & 0o777, 0o600);

  // Crash after ledger seq 1, before its journal entry, and with a torn first entry.
  const beforeJournal = await privateRoot(t);
  await crashOn(beforeJournal, "budget-journal.log");
  await assert.rejects(stat(files(beforeJournal).journal));
  reopensFresh(beforeJournal);
  const tornFirst = await privateRoot(t);
  await crashOn(tornFirst, "budget-lot.json");
  await writeFile(files(tornFirst).journal, "1");
  reopensFresh(tornFirst);

  // A marker means writes may exist: a missing ledger, with or without its journal, is refused.
  for (const removed of [["ledger", "journal"], ["ledger"]]) {
    const stateRoot = await privateRoot(t);
    open(stateRoot).close();
    for (const name of removed) await rm(files(stateRoot)[name]);
    assert.throws(() => open(stateRoot), /STATE_INVALID/, removed.join("+"));
  }
  // Without a marker, only an untouched ledger at seq 1 finishes creation.
  const markerLost = await privateRoot(t);
  open(markerLost).close();
  await rm(path.join(markerLost, "budget-lot.json"));
  assert.throws(() => open(markerLost), /STATE_INVALID/, "marker lost after use");

  // A torn final journal line that the ledger's own sequence proves.
  const torn = await privateRoot(t);
  open(torn).beginAttempt(randomUUID());
  await crash(torn);
  assert.equal(await readFile(files(torn).journal, "utf8"), "1\n2\n");
  await writeFile(files(torn).journal, "1\n2");
  reopens(torn);

  // Fail closed: a torn line the ledger does not prove, a ledger behind, a journal deleted later.
  for (const [journal, label] of [
    ["1\n3", "unproven torn line"],
    ["1\n2\n3\n", "ledger behind the journal"],
    [null, "journal deleted after several writes"],
  ]) {
    const stateRoot = await privateRoot(t);
    open(stateRoot).beginAttempt(randomUUID());
    await crash(stateRoot);
    if (journal === null) await rm(files(stateRoot).journal);
    else await writeFile(files(stateRoot).journal, journal);
    assert.throws(() => open(stateRoot), /STATE_INVALID/, label);
  }
});

test("a key in a JSON object key, escaped or raw, or in an SSE comment stops the stream", async (t) => {
  const escaped = `\\u006f${KEY.slice(1)}`;
  for (const upstream of [
    `data: {"model":"${MODEL}","${KEY}":1,"choices":[{"index":0,"delta":{"content":"x"},"finish_reason":null}]}\n\n`,
    `data: {"model":"${MODEL}","${escaped}":1,"choices":[{"index":0,"delta":{"content":"x"},"finish_reason":null}]}\n\n`,
    `: ${KEY}\n${delta()}`,
  ]) {
    const { send, seen, relay } = await setup(t);
    seen.handler = (res) => {
      res.setHeader("content-type", "text/event-stream");
      res.end(upstream + finish + usageFrame() + done);
    };
    const response = await send();
    assert.equal(response.text.includes(KEY), false);
    assert.equal(response.text.includes("[DONE]"), false, upstream.slice(0, 40));
    assert.equal(relay.snapshot().calls[0].status, "failed");
  }
});

test("an attempt closed during the TLS handshake leaves an unsent call and an open lot", async (t) => {
  const context = createSecureContext(await loopbackCertificate());
  const hello = Promise.withResolvers();
  const { send, seen, relay, attempt } = await setup(t, {
    tlsOptions: {
      SNICallback(name, done) {
        assert.equal(name, "opencode.ai");
        hello.resolve(() => done(null, context));
      },
    },
  });
  const pending = send();
  const release = await hello.promise;
  relay.cancelAttempt(attempt.id);
  release();
  assert.equal((await pending).status, 503);
  assert.equal(seen.requests.length, 0);
  const ledger = relay.snapshot();
  assert.equal(ledger.attempts[0].status, "cancelled");
  assert.equal(ledger.calls[0].status, "unsent");
  assert.doesNotThrow(() => relay.beginAttempt({ id: randomUUID() }));
});

test("the deadline margin is checked again after slow key and cost assurance reads", async (t) => {
  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  let slow = false;
  const { send, seen, relay, attempt } = await setup(t, {
    pilot: {
      getCostAssurance: () => {
        // A 50 s cost assurance read during the gate, starting 61 s before the deadline.
        if (slow) clock += 50000;
        slow = false;
        return assurance();
      },
    },
  });
  clock = attempt.deadline - 61000;
  slow = true;
  const refused = await send();
  assert.equal(code(refused), "ATTEMPT_ENDING");
  assert.equal(seen.connections, 0);
  assert.equal(relay.snapshot().calls.length, 0);
  assert.equal(relay.snapshot().attempts[0].status, "active");
});

test("a crash while writing the lot marker never leaves an empty marker", async (t) => {
  const stateRoot = await privateRoot(t);
  const open = () => openBudget({ stateRoot, priceQuote: GO_PILOT_QUOTE });
  const original = fs.writeFileSync;
  const failing = t.mock.method(fs, "writeFileSync", (target, data, ...rest) => {
    if (typeof data === "string" && data.includes("crewmunk-e4-lot-v1"))
      throw new Error("SIMULATED_CRASH");
    return original(target, data, ...rest);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(open, /STATE_INVALID/);
  } finally {
    failing.mock.restore();
    syncBuiltinESMExports();
  }
  await assert.rejects(stat(path.join(stateRoot, "budget-lot.json")));
  const reopened = open();
  try {
    assert.deepEqual([reopened.snapshot().attempts, reopened.snapshot().calls], [[], []]);
  } finally {
    reopened.close();
  }
  const marker = JSON.parse(await readFile(path.join(stateRoot, "budget-lot.json"), "utf8"));
  assert.equal(marker.format, "crewmunk-e4-lot-v1");
  open().close();
});

test("each ledger write syncs the directory after the rename, before the journal entry", async (t) => {
  const stateRoot = await privateRoot(t);
  const budget = openBudget({ stateRoot, priceQuote: GO_PILOT_QUOTE });
  defer(t, () => budget.close());
  const events = [];
  const directories = new Set();
  const { openSync, renameSync, fsyncSync } = fs;
  const mocks = [
    t.mock.method(fs, "openSync", (file, ...rest) => {
      const fd = openSync(file, ...rest);
      if (file === stateRoot) directories.add(fd);
      if (file === path.join(stateRoot, "budget-journal.log")) events.push("journal");
      return fd;
    }),
    t.mock.method(fs, "renameSync", (from, to) => {
      renameSync(from, to);
      if (to === path.join(stateRoot, "budget.json")) events.push("rename");
    }),
    t.mock.method(fs, "fsyncSync", (fd) => {
      fsyncSync(fd);
      if (directories.has(fd)) events.push("directory");
    }),
  ];
  syncBuiltinESMExports();
  try {
    budget.beginAttempt(randomUUID());
  } finally {
    for (const mock of mocks) mock.mock.restore();
    syncBuiltinESMExports();
  }
  // A power loss after the journal entry must never find the rename still unsynced.
  assert.deepEqual(events.slice(events.indexOf("rename"), events.indexOf("rename") + 3), [
    "rename",
    "directory",
    "journal",
  ]);
});

test("with a marker, a deleted journal and a restored seq-1 ledger copy are refused", async (t) => {
  const stateRoot = await privateRoot(t);
  const ledger = path.join(stateRoot, "budget.json");
  const budget = openBudget({ stateRoot, priceQuote: GO_PILOT_QUOTE });
  const pristine = await readFile(ledger);
  assert.equal(JSON.parse(pristine).seq, 1);
  const id = randomUUID();
  budget.beginAttempt(id);
  budget.endAttempt(id, "finished");
  budget.close();
  await rm(path.join(stateRoot, "budget-journal.log"));
  await writeFile(ledger, pristine, { mode: 0o600 });
  assert.throws(() => openBudget({ stateRoot, priceQuote: GO_PILOT_QUOTE }), /STATE_INVALID/);
});

test("the host receipt reconciles guest, host-bridge, ledger and relay request counts", async (t) => {
  const run = async (stateRoot, fixture, sends, reported) =>
    runGoPilotAttempt(
      {
        stateRoot,
        ...pilotRun(),
        admission: admission(),
        getKey: () => KEY,
        getCostAssurance: () => assurance(),
        async drive(sandbox) {
          const send = client(sandbox.baseUrl.replace(/\/v1$/, ""), sandbox.capability);
          for (const body of sends) await send(body);
          return reported;
        },
      },
      fixture,
    );
  const stateRoot = await privateRoot(t);
  const { fixture } = await fakeGo(t, stateRoot);
  const clean = await run(stateRoot, fixture, [metered], {
    guestBridgeRequests: 1,
    hostBridgeReceipts: 1,
  });
  assert.deepEqual(clean.reconciliation, {
    guestBridgeRequests: 1,
    hostBridgeReceipts: 1,
    ledgerCalls: 1,
    relayRequests: 1,
    serverGrants: 1,
    consistent: true,
  });
  // A request refused before its reservation reaches the relay but not the ledger.
  const refused = await run(stateRoot, fixture, [metered, { ...metered, model: "other-model" }], {
    guestBridgeRequests: 2,
    hostBridgeReceipts: 2,
  });
  assert.deepEqual(refused.reconciliation, {
    guestBridgeRequests: 2,
    hostBridgeReceipts: 2,
    ledgerCalls: 1,
    relayRequests: 2,
    serverGrants: 1,
    consistent: false,
  });
});

test("a drive without request counts gives an inconsistent reconciliation", async (t) => {
  const stateRoot = await privateRoot(t);
  const { fixture } = await fakeGo(t, stateRoot);
  const receipt = await runGoPilotAttempt(
    {
      stateRoot,
      ...pilotRun(),
      admission: admission(),
      getKey: () => KEY,
      getCostAssurance: () => assurance(),
      drive: async () => ({ guestBridgeRequests: "1", hostBridgeReceipts: 0 }),
    },
    fixture,
  );
  assert.deepEqual(receipt.reconciliation, {
    guestBridgeRequests: null,
    hostBridgeReceipts: 0,
    ledgerCalls: 0,
    relayRequests: 0,
    serverGrants: 0,
    consistent: false,
  });
});

// Server-side admission of each call (DECISIONS, E4 pilot through workflow admission).
test("GO-PILOT-AUTH-01 a server refusal reaches neither the lot ledger nor the upstream", async (t) => {
  const server = serverAuthority({ refuse: () => "AUTHORIZATION_CHANGED" });
  const { send, seen, relay, attempt } = await setup(t, { pilot: { authority: server.authority } });
  const callId = randomUUID();
  const response = await send(metered, { callId });
  assert.equal(response.status, 503, "GO-PILOT-AUTH-01: refusal status");
  assert.equal(code(response), "AUTHORIZATION_CHANGED", "GO-PILOT-AUTH-01: refusal code");
  assert.deepEqual(server.seen.authorized, [{ attemptId: attempt.id, callId }]);
  assert.equal(relay.snapshot().calls.length, 0, "GO-PILOT-AUTH-01: a refused call was reserved");
  assert.equal(seen.connections, 0, "GO-PILOT-AUTH-01: a refused call opened the upstream");
  assert.deepEqual(server.seen.outcomes, [], "GO-PILOT-AUTH-01: a refused call was reported");
  assert.equal(relay.snapshot().attempts[0].status, "active");
});

test("GO-PILOT-AUTH-01 a granted call is rechecked at TLS time and reported settled", async (t) => {
  const server = serverAuthority();
  const { send, relay } = await setup(t, { pilot: { authority: server.authority } });
  const callId = randomUUID();
  assert.equal((await send(metered, { callId })).status, 200);
  assert.deepEqual(server.seen.rechecked, [callId], "GO-PILOT-AUTH-01: no TLS recheck");
  assert.deepEqual(server.seen.outcomes, [
    { callId, outcome: "settled", usage: relay.snapshot().calls[0].goUsage },
  ]);
});

test("GO-PILOT-AUTH-02 a grant whose local reservation fails is reported unsent", async (t) => {
  const context = {};
  const server = serverAuthority({
    refuse: () => {
      // The lot ledger refuses after the server granted: nothing may be reported as sent.
      context.relay.cancelAttempt(context.attempt.id);
    },
  });
  const ready = await setup(t, { pilot: { authority: server.authority } });
  Object.assign(context, ready);
  const callId = randomUUID();
  const response = await ready.send(metered, { callId });
  assert.equal(response.status, 503);
  assert.equal(ready.seen.connections, 0, "GO-PILOT-AUTH-02: the upstream was opened");
  assert.equal(ready.relay.snapshot().calls.length, 0);
  assert.deepEqual(
    server.seen.outcomes,
    [{ callId, outcome: "unsent" }],
    "GO-PILOT-AUTH-02: a granted, never reserved call was not reported unsent",
  );
});

test("GO-PILOT-RECHECK-01 a refused TLS recheck sends neither key nor body", async (t) => {
  const server = serverAuthority({ recheck: () => "AUTHORIZATION_CHANGED" });
  const { send, seen, relay } = await setup(t, { pilot: { authority: server.authority } });
  const callId = randomUUID();
  const response = await send(metered, { callId });
  assert.equal(seen.requests.length, 0, "GO-PILOT-RECHECK-01: auth or body reached the upstream");
  assert.equal(response.status, 503, "GO-PILOT-RECHECK-01: refusal status");
  assert.equal(relay.snapshot().calls[0].status, "unsent", "GO-PILOT-RECHECK-01: not unsent");
  assert.equal(relay.snapshot().attempts[0].status, "active");
  assert.deepEqual(server.seen.outcomes, [{ callId, outcome: "unsent" }]);
});

test("GO-PILOT-ATTEMPT-01 the pilot attempt ID is the run ID and is never reused", async (t) => {
  const stateRoot = await privateRoot(t);
  const { fixture } = await fakeGo(t, stateRoot);
  const runId = randomUUID();
  const server = serverAuthority();
  const attempt = () =>
    runGoPilotAttempt(
      {
        stateRoot,
        attemptId: runId,
        authority: server.authority,
        notAfter: Date.now() + 700000,
        admission: admission(),
        getKey: () => KEY,
        getCostAssurance: () => assurance(),
        async drive(sandbox) {
          assert.equal(sandbox.attemptId, runId, "GO-PILOT-ATTEMPT-01: drive got another ID");
          await client(sandbox.baseUrl.replace(/\/v1$/, ""), sandbox.capability)();
          return { guestBridgeRequests: 1, hostBridgeReceipts: 1 };
        },
      },
      fixture,
    );
  const receipt = await attempt();
  assert.equal(receipt.attemptId, runId, "GO-PILOT-ATTEMPT-01: receipt attempt is not the run");
  assert.deepEqual(receipt.reconciliation, {
    guestBridgeRequests: 1,
    hostBridgeReceipts: 1,
    ledgerCalls: 1,
    relayRequests: 1,
    serverGrants: 1,
    consistent: true,
  });
  const ledger = JSON.parse(await readFile(path.join(stateRoot, "budget.json"), "utf8"));
  assert.equal(ledger.attempts[0].id, runId);
  assert.deepEqual(await attempt(), { status: "STOP", reason: "ATTEMPT_REUSED" });
  // The E4 lot runs only under the server's per-call authority and its run ID.
  for (const missing of [{ authority: undefined }, { attemptId: undefined }, { notAfter: 0.5 }])
    assert.deepEqual(
      await runGoPilotAttempt(
        {
          stateRoot,
          attemptId: randomUUID(),
          authority: server.authority,
          notAfter: Date.now() + 700000,
          admission: admission(),
          getKey: () => KEY,
          getCostAssurance: () => assurance(),
          drive: () => assert.fail("drive must not start"),
          ...missing,
        },
        fixture,
      ),
      { status: "STOP", reason: "AUTHORITY_REQUIRED" },
    );
  await assert.rejects(
    createRelay(
      {
        stateRoot,
        goPilot: { admission: admission(), getKey: () => KEY, getCostAssurance: () => assurance() },
      },
      fixture,
    ),
    { message: "GO_PILOT_CONFIG_INVALID" },
  );
});
