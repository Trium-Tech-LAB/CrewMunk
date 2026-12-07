import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import fs, { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { createSecureContext } from "node:tls";
import { fileURLToPath } from "node:url";
import { consumedGoProbeDigest, openBudget } from "./budget.mjs";
import { inspectGoProbeState } from "./go-receipt.mjs";
import { GO_TLS_TARGET, openPinnedGoResponse } from "./go-tls-response.mjs";
import { checkGoPilotProfile, runGoProbe } from "./go-transport.mjs";
import { seedCarry } from "./pilot-fixtures.mjs";
const NOW = Date.parse("2026-11-21T18:00:00+01:00");
const QUOTE = { currency: "EUR", maxChargeMicros: 100000, source: "http-recipe-fixed-upper-bound" };
const KEY = "oc_sk_PUBLIC_FIXTURE_NOT_A_REAL_KEY_1234567890";
const receiptFile = (stateRoot) => path.join(stateRoot, "go-probe-receipt.json");
function admission() {
  return {
    kind: "trusted-console-ui-review",
    reviewedAt: new Date(NOW - 60000).toISOString(),
    evidenceRef: "review-20261121",
    workspaceRef: "workspace-fixture",
    memberRef: "member-fixture",
    keyKind: "personal",
    keyPrefix: "oc_sk_PUBLIC_",
    keyExpiresAt: "never",
    permission: "models.request",
    allocationCoverage: "covered-member",
    quota: "available",
    extraUsage: "off",
    model: "deepseek-v4.1-flash",
    region: "allowed",
    billingMode: "go-included-only",
    maximumEur: 5,
  };
}
function body() {
  return {
    model: "deepseek-v4.1-flash",
    choices: [
      {
        finish_reason: "stop",
        message: { role: "assistant", content: "function add(a, b) { return a + b; }" },
      },
    ],
    usage: {
      prompt_tokens: 50,
      completion_tokens: 15,
      total_tokens: 65,
      cost: 0,
      opencode: { billing_source: "go", list_cost: 0.00003, allowance: 0.00003 },
    },
  };
}
// A new lot root, carried from a probed predecessor beside it (D50), as the probe launcher leaves it.
async function root(t) {
  const parent = await realpath(await mkdtemp(path.join(tmpdir(), "crewmunk-go-transport-")));
  const stateRoot = path.join(parent, "state");
  await mkdir(stateRoot, { mode: 0o700 });
  t.after(() => rm(parent, { recursive: true }));
  await seedCarry(stateRoot);
  return stateRoot;
}
function fixture({
  status = 200,
  data = body(),
  error = false,
  hold = false,
  onForward,
  beforeSecureConnect,
} = {}) {
  const observed = { calls: 0, destroyed: 0 };
  let release;
  const request = (url, options, callback) => {
    observed.calls++;
    observed.url = String(url);
    observed.options = options;
    const req = new EventEmitter();
    let dead = false;
    req.setHeader = (name, value) => {
      observed.requestHeaders ??= {};
      observed.requestHeaders[name] = value;
    };
    queueMicrotask(() => {
      if (dead) return;
      const socket = new EventEmitter();
      socket.encrypted = true;
      req.emit("socket", socket);
      socket.authorized = beforeSecureConnect?.() !== false;
      socket.emit("secureConnect");
    });
    req.destroy = () => {
      if (dead) return;
      dead = true;
      observed.destroyed++;
      queueMicrotask(() => req.emit("error", new Error(KEY)));
    };
    req.end = (bytes) => {
      observed.body = JSON.parse(bytes.toString());
      onForward?.();
      release = () => {
        if (error) {
          req.destroy();
          return;
        }
        const response =
          data instanceof Readable
            ? data
            : Readable.from([
                Buffer.isBuffer(data)
                  ? data
                  : Buffer.from(typeof data === "string" ? data : JSON.stringify(data)),
              ]);
        response.statusCode = status;
        response.headers = {
          "content-type": "application/json",
          location: "https://unrelated.invalid/never-follow",
        };
        callback(response);
      };
      if (!hold) queueMicrotask(release);
    };
    return req;
  };
  return { observed, request, release: () => release?.(), deps: { request, now: () => NOW } };
}
function options(stateRoot, extra = {}) {
  return {
    stateRoot,
    admission: admission(),
    getKey: () => KEY,
    getCostAssurance: () => costAssurance(),
    ...extra,
  };
}
function costAssurance(overrides = {}) {
  return {
    kind: "go-included-enforced",
    evidenceRef: "cout-fixture",
    workspaceRef: "workspace-fixture",
    memberRef: "member-fixture",
    keyPrefix: "oc_sk_PUBLIC_",
    validUntil: new Date(NOW + 300000).toISOString(),
    maximumChargeMicros: 0,
    ...overrides,
  };
}

test("cost assurance is required independently of the Console review before reading a key", async (t) => {
  for (const getCostAssurance of [
    undefined,
    () => null,
    () => costAssurance({ evidenceRef: admission().evidenceRef }),
    () => costAssurance({ workspaceRef: "another-workspace" }),
    () => costAssurance({ validUntil: new Date(NOW + 5).toISOString() }),
    () => costAssurance({ maximumChargeMicros: 5000000 }),
  ]) {
    const stateRoot = await root(t);
    const f = fixture();
    let keyReads = 0;
    const opts = {
      stateRoot,
      admission: admission(),
      getKey: () => {
        keyReads++;
        return KEY;
      },
      ...(getCostAssurance === undefined ? {} : { getCostAssurance }),
    };
    const receipt = await runGoProbe(opts, f.deps);
    assert.equal(receipt.reason, "COST_ASSURANCE_REQUIRED");
    assert.equal(receipt.attemptConsumed, false);
    assert.equal(keyReads, 0);
    assert.equal(f.observed.calls, 0);
    assert.equal(inspectGoProbeState(stateRoot).state, "NOT_ATTEMPTED");
  }
});

test("cost assurance revoked or replaced during TLS sends neither key nor body", async (t) => {
  for (const replacement of [null, costAssurance({ evidenceRef: "other-proof" })]) {
    const stateRoot = await root(t);
    let current = costAssurance();
    const f = fixture({
      beforeSecureConnect: () => {
        current = replacement;
      },
    });
    const receipt = await runGoProbe(
      options(stateRoot, { getCostAssurance: () => current }),
      f.deps,
    );
    assert.equal(receipt.reason, "COST_ASSURANCE_REQUIRED");
    assert.equal(receipt.attemptConsumed, true);
    assert.equal(f.observed.calls, 1);
    assert.equal(f.observed.requestHeaders, undefined);
    assert.equal(f.observed.body, undefined);
    const durable = inspectGoProbeState(stateRoot);
    assert.equal(durable.state, "CONSUMED_RESULT_PRESENT");
    assert.equal(durable.result.reason, "COST_ASSURANCE_REQUIRED");
  }
});

test("a late final cost assurance cannot submit after the probe deadline", async (t) => {
  const stateRoot = await root(t);
  const f = fixture();
  const late = Promise.withResolvers();
  let calls = 0;
  let finalSignal;
  const receipt = await runGoProbe(
    options(stateRoot, {
      getCostAssurance(_subject, signal) {
        if (++calls === 1) return costAssurance();
        finalSignal = signal;
        return late.promise;
      },
    }),
    { ...f.deps, timeoutMs: 200 },
  );
  assert.equal(calls, 2);
  assert.equal(finalSignal.aborted, true);
  assert.equal(receipt.reason, "REQUEST_TIMEOUT");
  assert.equal(receipt.attemptConsumed, true);
  late.resolve(costAssurance());
  await setImmediate();
  assert.equal(f.observed.requestHeaders, undefined);
  assert.equal(f.observed.body, undefined);
  assert.deepEqual(inspectGoProbeState(stateRoot).result, receipt);
});

test("PROBE-KEY-01 a key read that leaves under two thirds of the window consumes nothing", async (t) => {
  const stateRoot = await root(t);
  const slowly = fixture();
  let keyReads = 0;
  const slow = await runGoProbe(
    options(stateRoot, {
      async getKey() {
        keyReads++;
        // A Keychain dialog answered late: 250 ms of a 600 ms window, past its first third and
        // short of its half, leaves less than two thirds of it.
        await new Promise((resolve) => setTimeout(resolve, 250));
        return KEY;
      },
    }),
    { ...slowly.deps, timeoutMs: 600 },
  );
  assert.deepEqual(
    [slow.status, slow.reason, slow.attemptConsumed],
    ["STOP", "KEY_READ_SLOW", false],
  );
  assert.equal(keyReads, 1);
  assert.equal(slowly.observed.calls, 0);
  assert.equal(existsSync(path.join(stateRoot, "go-probe.json")), false);
  assert.equal(inspectGoProbeState(stateRoot).state, "NOT_ATTEMPTED");
  // Nothing was consumed: the same root probes once the key comes back in time.
  const promptly = fixture();
  const probe = await runGoProbe(options(stateRoot), { ...promptly.deps, timeoutMs: 600 });
  assert.equal(probe.status, "RECEIPT_SHAPE_OK");
  assert.equal(promptly.observed.calls, 1);
});

test("TLS plan is fixed and the durable private marker exists before the only fixture forward", async (t) => {
  const stateRoot = await root(t);
  const f = fixture({
    onForward: () => {
      assert.ok(existsSync(path.join(stateRoot, "go-probe.json")));
      assert.equal(inspectGoProbeState(stateRoot).state, "CONSUMED_RESULT_UNKNOWN");
      assert.equal(existsSync(receiptFile(stateRoot)), false);
      assert.equal(
        JSON.parse(readFileSync(path.join(stateRoot, "go-probe.json"))).status,
        "consumed",
      );
    },
  });
  const r = await runGoProbe(options(stateRoot), f.deps);
  assert.equal(r.status, "RECEIPT_SHAPE_OK");
  assert.equal(r.attemptConsumed, true);
  assert.equal(r.accountVerifiedByCode, false);
  assert.equal(r.transport, "IN_MEMORY_FIXTURE");
  assert.equal(f.observed.calls, 1);
  assert.equal(f.observed.url, "https://opencode.ai/inference/go/openai/v1/chat/completions");
  assert.equal(f.observed.options.rejectUnauthorized, true);
  assert.equal(f.observed.options.agent, false);
  assert.equal(f.observed.options.method, "POST");
  assert.equal(f.observed.body.max_tokens, 64);
  assert.equal(f.observed.body.tools, undefined);
  assert.match(f.observed.options.headers["x-opencode-session"], /^[a-f0-9-]{36}$/);
  const marker = await readFile(path.join(stateRoot, "go-probe.json"), "utf8");
  assert.equal(marker.includes(KEY), false);
  assert.equal(marker.includes("oc_sk_PUBLIC_"), false);
  assert.equal((await stat(path.join(stateRoot, "go-probe.json"))).mode & 0o777, 0o600);
  assert.equal(JSON.stringify(r).includes(KEY), false);
  assert.equal(JSON.stringify(r).includes("return a + b"), false);
  const stored = await readFile(receiptFile(stateRoot), "utf8");
  assert.equal((await stat(receiptFile(stateRoot))).mode & 0o777, 0o600);
  for (const value of [KEY, admission().keyPrefix, admission().workspaceRef, "return a + b"])
    assert.equal(stored.includes(value), false);
  const read = inspectGoProbeState(stateRoot);
  assert.equal(read.state, "CONSUMED_RESULT_PRESENT");
  assert.equal(read.markerSha256, consumedGoProbeDigest(stateRoot));
  assert.equal(read.costUsd, 0);
  assert.equal(read.admissionGranted, false);
  assert.deepEqual(read.result, r);
});

test("native TLS sends no header or body when the review changes during the handshake", async (t) => {
  let now = NOW;
  t.mock.method(Date, "now", () => now);
  for (const scenario of ["expired review", "Extra Usage changed", "TLS rejected"]) {
    const stateRoot = await root(t);
    const settings = options(stateRoot);
    let handshake = false;
    const f = fixture({
      beforeSecureConnect() {
        handshake = true;
        if (scenario === "expired review") now = NOW + 901000;
        if (scenario === "Extra Usage changed") settings.admission.extraUsage = "on";
        return scenario !== "TLS rejected";
      },
    });
    const patch = t.mock.method(https, "request", f.request);
    syncBuiltinESMExports();
    try {
      assert.equal((await import("node:https")).request, https.request);
      const result = await runGoProbe(settings);
      assert.equal(handshake, true);
      assert.equal(f.observed.calls, 1);
      assert.equal(
        result.reason,
        scenario === "TLS rejected" ? "TRANSPORT_ERROR" : "ADMISSION_REQUIRED",
      );
      assert.equal(result.attemptConsumed, true);
      assert.equal(f.observed.options.headers.authorization, undefined);
      assert.equal(f.observed.requestHeaders, undefined);
      assert.equal(f.observed.body, undefined);
      assert.equal(f.observed.destroyed, 1);
      assert.deepEqual(inspectGoProbeState(stateRoot).result, result);
    } finally {
      patch.mock.restore();
      syncBuiltinESMExports();
      now = NOW;
    }
  }
});

test("the injected transport also refuses an unauthorized TLS peer before sending HTTP", async (t) => {
  const stateRoot = await root(t);
  const f = fixture({ beforeSecureConnect: () => false });
  const result = await runGoProbe(options(stateRoot), f.deps);
  assert.equal(result.reason, "TRANSPORT_ERROR");
  assert.equal(result.attemptConsumed, true);
  assert.equal(f.observed.requestHeaders, undefined);
  assert.equal(f.observed.body, undefined);
});

async function loopbackCertificate(certRoot) {
  const config = path.join(certRoot, "openssl.cnf");
  const keyFile = path.join(certRoot, "loopback.key");
  const certFile = path.join(certRoot, "loopback.pem");
  await writeFile(
    config,
    [
      "[req]",
      "prompt=no",
      "distinguished_name=subject",
      "x509_extensions=extensions",
      "[subject]",
      "CN=opencode.ai",
      "[extensions]",
      "subjectAltName=DNS:opencode.ai",
    ].join("\n"),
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

async function listenLoopback(t, server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
}

test("a real loopback TLS peer gets one POST while a delayed expired probe sends no HTTP request", async (t) => {
  const admittedRoot = await root(t);
  const expiredRoot = await root(t);
  const { key, cert } = await loopbackCertificate(path.dirname(admittedRoot));
  const secureContext = createSecureContext({ key, cert });
  let now = NOW;
  let expireAtHandshake = false;
  let hellos = 0;
  const seen = [];
  const server = https.createServer(
    {
      key,
      cert,
      SNICallback(_name, callback) {
        hellos++;
        if (expireAtHandshake) now = NOW + 901000;
        callback(null, secureContext);
      },
    },
    async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      seen.push({
        method: req.method,
        path: req.url,
        credentialMatches: req.headers.authorization === `Bearer ${KEY}`,
        maxTokens: JSON.parse(Buffer.concat(chunks).toString()).max_tokens,
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body()));
    },
  );
  await listenLoopback(t, server);
  t.mock.method(Date, "now", () => now);
  const nativeRequest = https.request;
  const patch = t.mock.method(https, "request", (url, opts, done) => {
    assert.equal(url, "https://opencode.ai/inference/go/openai/v1/chat/completions");
    assert.equal(opts.headers.authorization, undefined);
    return nativeRequest(
      url,
      {
        ...opts,
        hostname: "127.0.0.1",
        port: server.address().port,
        ca: cert,
      },
      done,
    );
  });
  syncBuiltinESMExports();
  try {
    assert.equal((await runGoProbe(options(admittedRoot))).status, "RECEIPT_SHAPE_OK");
    expireAtHandshake = true;
    const expired = await runGoProbe(options(expiredRoot));
    assert.equal(expired.reason, "ADMISSION_REQUIRED");
    assert.equal(expired.attemptConsumed, true);
    assert.equal(inspectGoProbeState(expiredRoot).costUsd, null);
    assert.equal(hellos, 2);
    assert.deepEqual(seen, [
      {
        method: "POST",
        path: "/inference/go/openai/v1/chat/completions",
        credentialMatches: true,
        maxTokens: 64,
      },
    ]);
  } finally {
    patch.mock.restore();
    syncBuiltinESMExports();
  }
});

test("the shared exchange aborts before the certificate or during host authorization without sending", async () => {
  const bytes = Buffer.from(JSON.stringify({ model: "deepseek-v4.1-flash", stream: true }));
  for (const phase of ["certificate", "authorization"]) {
    const stop = new AbortController();
    const started = Promise.withResolvers();
    const decision = Promise.withResolvers();
    let guardSignal;
    const f = fixture({
      beforeSecureConnect: () => {
        if (phase === "certificate") {
          stop.abort(new Error(KEY));
          started.resolve();
        }
      },
    });
    const pending = openPinnedGoResponse({
      request: f.request,
      signal: stop.signal,
      bytes,
      sessionId: randomUUID(),
      userAgent: "crewmunk-e4-recipe/1",
      authorize(signal) {
        guardSignal = signal;
        started.resolve();
        return decision.promise;
      },
    });
    const rejected = assert.rejects(pending, {
      message: "REQUEST_ABORTED",
      submitted: false,
    });
    await started.promise;
    stop.abort(new Error(KEY));
    await rejected;
    decision.resolve(KEY);
    await setImmediate();
    assert.equal(guardSignal?.aborted, phase === "authorization" ? true : undefined);
    assert.equal(f.observed.requestHeaders, undefined);
    assert.equal(f.observed.body, undefined);
    assert.equal(f.observed.destroyed, 1);
  }
});

test("the shared exchange closes an open loopback TLS stream on cancellation", async (t) => {
  const stateRoot = await root(t);
  const { key, cert } = await loopbackCertificate(path.dirname(stateRoot));
  const closed = Promise.withResolvers();
  const seen = [];
  const server = https.createServer({ key, cert }, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    seen.push([
      req.method,
      req.url,
      req.headers.authorization === `Bearer ${KEY}`,
      Buffer.concat(chunks),
    ]);
    res.once("close", closed.resolve);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('data: {"choices":[{"delta":{"content":"fixture"}}]}\n\n');
  });
  await listenLoopback(t, server);
  const controller = new AbortController();
  const bytes = Buffer.from(JSON.stringify({ model: "deepseek-v4.1-flash", stream: true }));
  const response = await openPinnedGoResponse({
    request(url, opts, done) {
      assert.equal(url, GO_TLS_TARGET);
      assert.equal(opts.headers.authorization, undefined);
      return https.request(
        url,
        { ...opts, hostname: "127.0.0.1", port: server.address().port, ca: cert },
        done,
      );
    },
    signal: controller.signal,
    bytes,
    sessionId: randomUUID(),
    userAgent: "crewmunk-e4-recipe/1",
    authorize: () => KEY,
  });
  const reader = response[Symbol.asyncIterator]();
  const first = await reader.next();
  assert.match(first.value.toString(), /^data: /);
  const aborted = assert.rejects(reader.next(), { message: "REQUEST_ABORTED", submitted: true });
  controller.abort(new Error(KEY));
  await aborted;
  await closed.promise;
  assert.deepEqual(seen, [["POST", new URL(GO_TLS_TARGET).pathname, true, bytes]]);
});

test("an earlier abort listener cannot keep an open TLS response alive", async () => {
  const controller = new AbortController();
  controller.signal.addEventListener("abort", (event) => event.stopImmediatePropagation());
  const response = new PassThrough();
  const f = fixture({ data: response });
  await openPinnedGoResponse({
    request: f.request,
    signal: controller.signal,
    bytes: Buffer.from("{}"),
    sessionId: randomUUID(),
    userAgent: "crewmunk-e4-recipe/1",
    authorize: () => KEY,
  });
  controller.abort();
  assert.equal(response.destroyed, true);
  assert.equal(f.observed.destroyed, 1);
});

test("the opening deadline applies before authorization, after it, and at the response", async (t) => {
  let clock = 0;
  t.mock.method(performance, "now", () => clock);
  for (const phase of ["certificate", "authorization", "response"]) {
    clock = 0;
    let guardCalls = 0;
    const f = fixture({
      beforeSecureConnect() {
        if (phase === "certificate") clock = 30000;
      },
      onForward() {
        if (phase === "response") clock = 30000;
      },
    });
    await assert.rejects(
      openPinnedGoResponse({
        request: f.request,
        signal: new AbortController().signal,
        bytes: Buffer.from("{}"),
        sessionId: randomUUID(),
        userAgent: "crewmunk-e4-recipe/1",
        authorize() {
          guardCalls++;
          if (phase === "authorization") clock = 30000;
          return KEY;
        },
      }),
      { message: "REQUEST_TIMEOUT", submitted: phase === "response" },
    );
    assert.equal(guardCalls, phase === "certificate" ? 0 : 1);
    assert.equal(f.observed.requestHeaders !== undefined, phase === "response");
    assert.equal(f.observed.body !== undefined, phase === "response");
  }
});

test("pilot profile check only matches the saved TLS receipt for the same root, workspace, member and key", async (t) => {
  const stateRoot = await root(t);
  const copiedRoot = await root(t);
  const fixtureRoot = await root(t);
  t.mock.method(Date, "now", () => NOW);
  const f = fixture({
    onForward: () => {
      assert.equal(inspectGoProbeState(stateRoot).state, "CONSUMED_RESULT_UNKNOWN");
    },
  });
  const patch = t.mock.method(https, "request", f.request);
  syncBuiltinESMExports();
  try {
    assert.equal((await import("node:https")).request, https.request);
    assert.equal((await runGoProbe(options(stateRoot))).transport, "PINNED_TLS_REQUEST");
  } finally {
    patch.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(f.observed.calls, 1);
  const result = await checkGoPilotProfile(
    options(stateRoot, { admission: { ...admission(), evidenceRef: "new-independent-review" } }),
  );
  assert.deepEqual(result, { status: "PROFILE_MATCH", admissionGranted: false });
  const marker = path.join(stateRoot, "go-probe.json");
  const savedReceipt = await readFile(receiptFile(stateRoot), "utf8");
  for (const bytes of [await readFile(marker, "utf8"), savedReceipt])
    for (const value of [
      KEY,
      admission().keyPrefix,
      admission().workspaceRef,
      admission().memberRef,
    ])
      assert.equal(bytes.includes(value), false);
  const editedReceipt = JSON.parse(savedReceipt);
  editedReceipt.result.observed.promptTokens++;
  await writeFile(receiptFile(stateRoot), JSON.stringify(editedReceipt));
  assert.equal((await checkGoPilotProfile(options(stateRoot))).reason, "PROFILE_BINDING_FAILED");
  await writeFile(receiptFile(stateRoot), savedReceipt);
  assert.equal(Object.hasOwn(inspectGoProbeState(stateRoot), "profileProof"), false);
  for (const name of ["go-probe.json", "go-probe-receipt.json"])
    await writeFile(path.join(copiedRoot, name), await readFile(path.join(stateRoot, name)), {
      mode: 0o600,
    });
  for (const wrong of [
    options(copiedRoot),
    options(stateRoot, { admission: { ...admission(), workspaceRef: "other-workspace" } }),
    options(stateRoot, { admission: { ...admission(), memberRef: "other-member" } }),
    options(stateRoot, { getKey: () => `${KEY}CHANGED` }),
  ]) {
    assert.equal((await checkGoPilotProfile(wrong)).reason, "PROFILE_BINDING_FAILED");
  }
  assert.equal(f.observed.calls, 1);

  let keyReads = 0;
  const getKey = () => {
    keyReads++;
    return KEY;
  };
  assert.equal(
    (await checkGoPilotProfile(options(fixtureRoot, { getKey }))).reason,
    "PROBE_UNQUALIFIED",
  );
  const simulated = fixture();
  await runGoProbe(options(fixtureRoot), simulated.deps);
  assert.equal(
    (await checkGoPilotProfile(options(fixtureRoot, { getKey }))).reason,
    "PROBE_UNQUALIFIED",
  );
  const saved = JSON.parse(await readFile(receiptFile(fixtureRoot), "utf8"));
  saved.result.transport = "PINNED_TLS_REQUEST";
  await writeFile(receiptFile(fixtureRoot), JSON.stringify(saved));
  assert.equal(
    (await checkGoPilotProfile(options(fixtureRoot, { getKey }))).reason,
    "PROBE_UNQUALIFIED",
  );
  assert.equal(
    (
      await checkGoPilotProfile(
        options(stateRoot, {
          admission: { ...admission(), reviewedAt: new Date(NOW - 900001).toISOString() },
          getKey,
        }),
      )
    ).reason,
    "ADMISSION_REQUIRED",
  );
  assert.equal(keyReads, 0);
  assert.equal(
    (
      await checkGoPilotProfile(
        options(stateRoot, {
          getKey: async () => {
            await rm(receiptFile(stateRoot));
            return KEY;
          },
        }),
      )
    ).reason,
    "PROBE_UNQUALIFIED",
  );
  assert.equal(inspectGoProbeState(stateRoot).state, "CONSUMED_RESULT_UNKNOWN");
  await writeFile(receiptFile(stateRoot), savedReceipt, { mode: 0o600 });
  assert.deepEqual(await checkGoPilotProfile(options(stateRoot)), result);
});

test("probe freezes the validated review across the key callback", async (t) => {
  const stateRoot = await root(t);
  const f = fixture();
  const review = admission();
  const keyForOtherReview = "oc_sk_REPLACEMENT_FIXTURE_KEY_123456789";
  const r = await runGoProbe(
    options(stateRoot, {
      admission: review,
      getKey() {
        review.keyPrefix = "oc_sk_REPLACEMENT_";
        review.workspaceRef = "other-workspace";
        return keyForOtherReview;
      },
    }),
    f.deps,
  );
  assert.equal(r.reason, "ADMISSION_REQUIRED");
  assert.equal(r.attemptConsumed, false);
  assert.equal(f.observed.calls, 0);
});

test("an admission that expires while the marker is synced consumes the probe without sending", async (t) => {
  const stateRoot = await root(t);
  const f = fixture();
  let current = NOW;
  const realSync = fs.fsyncSync;
  const patch = t.mock.method(fs, "fsyncSync", (fd) => {
    realSync(fd);
    if (fs.fstatSync(fd).isDirectory()) current = NOW + 900001;
  });
  syncBuiltinESMExports();
  try {
    const r = await runGoProbe(options(stateRoot), { ...f.deps, now: () => current });
    assert.equal(r.reason, "ADMISSION_REQUIRED");
    assert.equal(r.attemptConsumed, true);
    assert.equal(f.observed.calls, 0);
    assert.deepEqual(inspectGoProbeState(stateRoot).result, r);
  } finally {
    patch.mock.restore();
    syncBuiltinESMExports();
  }
});

test("offline state inspection never creates files and rereads a receipt in a fresh process", async (t) => {
  const stateRoot = await root(t);
  const script = fileURLToPath(new URL("./go-receipt.mjs", import.meta.url));
  const cli = () =>
    spawnSync(process.execPath, [script, "--read", stateRoot], { encoding: "utf8" });
  const missing = cli();
  assert.equal(missing.status, 0);
  assert.equal(JSON.parse(missing.stdout).state, "NOT_ATTEMPTED");
  assert.equal(JSON.parse(missing.stdout).costUsd, null);
  assert.equal(existsSync(`${stateRoot}.lock`), false);
  assert.equal(existsSync(receiptFile(stateRoot)), false);

  const fixtureTransport = fixture();
  await runGoProbe(options(stateRoot), fixtureTransport.deps);
  const before = await stat(receiptFile(stateRoot));
  const reviewed = cli();
  assert.equal(reviewed.status, 0);
  assert.deepEqual(JSON.parse(reviewed.stdout), inspectGoProbeState(stateRoot));
  assert.equal((await stat(receiptFile(stateRoot))).mtimeMs, before.mtimeMs);
  assert.equal(existsSync(`${stateRoot}.lock`), false);
});
test("date, stale/future review, unknown quota/billing/identity evidence refuse before key access", async (t) => {
  const stateRoot = await root(t);
  let reads = 0;
  const cases = [
    null,
    { ...admission(), kind: "json-checkboxes" },
    { ...admission(), reviewedAt: new Date(NOW - 900001).toISOString() },
    { ...admission(), reviewedAt: new Date(NOW + 1).toISOString() },
    { ...admission(), quota: "unknown" },
    { ...admission(), extraUsage: "on" },
    { ...admission(), allocationCoverage: "unknown" },
    { ...admission(), region: "unknown" },
    { ...admission(), billingMode: "paid" },
    { ...admission(), permission: "models.read" },
    { ...admission(), workspaceRef: "" },
    { ...admission(), keyKind: "service-account" },
    { ...admission(), maximumEur: 6 },
  ];
  for (const a of cases) {
    const f = fixture();
    const r = await runGoProbe(
      options(stateRoot, {
        admission: a,
        getKey: () => {
          reads++;
          return KEY;
        },
      }),
      f.deps,
    );
    assert.equal(r.status, "STOP");
    assert.equal(f.observed.calls, 0);
  }
  const f = fixture();
  const r = await runGoProbe(
    options(stateRoot, {
      getKey: () => {
        reads++;
        return KEY;
      },
    }),
    { ...f.deps, now: () => Date.parse("2026-11-21T17:59:59.999+01:00") },
  );
  assert.equal(r.reason, "TOO_EARLY");
  assert.equal(f.observed.calls, 0);
  assert.equal(reads, 0);
  assert.equal(existsSync(path.join(stateRoot, "go-probe.json")), false);
});
test("a wrong key prefix or throwing key source leaks nothing and never forwards", async (t) => {
  for (const getKey of [
    () => "oc_sk_WRONG_PUBLIC_FIXTURE_NOT_A_REAL_KEY",
    () => {
      throw new Error(KEY);
    },
  ]) {
    const stateRoot = await root(t);
    const f = fixture();
    const r = await runGoProbe(options(stateRoot, { getKey }), f.deps);
    assert.equal(r.status, "STOP");
    assert.equal(f.observed.calls, 0);
    assert.equal(JSON.stringify(r).includes(KEY), false);
    assert.equal(existsSync(path.join(stateRoot, "go-probe.json")), false);
  }
});
test("parallel callers and restart cannot reuse the single consumed marker or reread the key", async (t) => {
  const stateRoot = await root(t);
  let entered;
  const started = new Promise((r) => {
    entered = r;
  });
  const f = fixture({ hold: true, onForward: entered });
  const first = runGoProbe(options(stateRoot), f.deps);
  t.after(() => f.release());
  await started;
  let reads = 0;
  const next = fixture();
  const refused = await runGoProbe(
    options(stateRoot, {
      getKey: () => {
        reads++;
        return KEY;
      },
    }),
    next.deps,
  );
  assert.equal(refused.reason, "STATE_BUSY");
  assert.equal(reads, 0);
  assert.equal(next.observed.calls, 0);
  f.release();
  assert.equal((await first).status, "RECEIPT_SHAPE_OK");
  const restarted = await runGoProbe(
    options(stateRoot, {
      getKey: () => {
        reads++;
        return KEY;
      },
    }),
    next.deps,
  );
  assert.equal(restarted.reason, "ALREADY_CONSUMED");
  assert.equal(restarted.attemptConsumed, true);
  assert.equal(reads, 0);
  assert.equal(inspectGoProbeState(stateRoot).result.status, "RECEIPT_SHAPE_OK");
});
test("error, redirect and oversized/malformed response stay consumed with no retry or raw error echo", async (t) => {
  for (const config of [
    { error: true },
    { status: 302 },
    { status: 401, data: { error: KEY } },
    { data: Buffer.alloc(32769, 65) },
    { data: `{"private":"${KEY}"` },
  ]) {
    const stateRoot = await root(t);
    const f = fixture(config);
    const r = await runGoProbe(options(stateRoot), f.deps);
    assert.equal(r.status, "STOP");
    assert.equal(r.attemptConsumed, true);
    assert.equal(f.observed.calls, 1);
    assert.equal(JSON.stringify(r).includes(KEY), false);
    assert.ok(existsSync(path.join(stateRoot, "go-probe.json")));
    const reviewed = inspectGoProbeState(stateRoot);
    assert.equal(reviewed.state, "CONSUMED_RESULT_PRESENT");
    assert.equal(reviewed.costUsd, null);
    assert.deepEqual(reviewed.result, r);
    assert.equal((await readFile(receiptFile(stateRoot), "utf8")).includes(KEY), false);
  }
});
test("a global timeout aborts the one fixture request and never refunds the marker", async (t) => {
  const stateRoot = await root(t);
  const f = fixture({ hold: true });
  // Leave room for the marker's native fsync before testing a timeout in flight.
  const r = await runGoProbe(options(stateRoot), { ...f.deps, timeoutMs: 500 });
  assert.equal(r.reason, "REQUEST_TIMEOUT");
  assert.equal(r.attemptConsumed, true);
  assert.deepEqual(inspectGoProbeState(stateRoot).result, r);
  assert.equal(f.observed.calls, 1);
  assert.equal(f.observed.destroyed, 1);
  const again = await runGoProbe(options(stateRoot), f.deps);
  assert.equal(again.reason, "ALREADY_CONSUMED");
});
test("ambiguous billing is refused by the reused inspector after the only call", async (t) => {
  for (const change of [
    (b) => {
      b.usage.cost = 0.01;
    },
    (b) => {
      b.usage.opencode.billing_source = "balance";
    },
    (b) => {
      b.usage.opencode.estimated = "false";
    },
  ]) {
    const stateRoot = await root(t);
    const b = body();
    change(b);
    const f = fixture({ data: b });
    const r = await runGoProbe(options(stateRoot), f.deps);
    assert.equal(r.reason, "BILLING_UNCONFIRMED");
    assert.equal(r.attemptConsumed, true);
    assert.equal(f.observed.calls, 1);
  }
});
test("a killed fixture process leaves its marker consumed for the next process", async (t) => {
  const stateRoot = await root(t);
  const module = new URL("./go-transport.mjs", import.meta.url).href;
  const child = spawn(process.execPath, ["--input-type=module"], {
    stdio: ["pipe", "ignore", "ignore", "ipc"],
  });
  t.after(() => {
    if (child.exitCode === null) child.kill("SIGKILL");
  });
  const source = `import {EventEmitter} from 'node:events';import{runGoProbe}from ${JSON.stringify(module)};const request=()=>{const r=new EventEmitter();r.destroy=()=>{};r.setHeader=()=>{};r.end=()=>process.send({reserved:true});queueMicrotask(()=>{const socket=new EventEmitter();socket.encrypted=socket.authorized=true;r.emit('socket',socket);socket.emit('secureConnect')});return r;};await runGoProbe({stateRoot:${JSON.stringify(stateRoot)},admission:${JSON.stringify(admission())},getKey:()=>"oc_sk_"+"PUBLIC_FIXTURE_NOT_A_REAL_KEY_1234567890",getCostAssurance:()=>(${JSON.stringify(costAssurance())})},{request,now:()=>${NOW}});`;
  const ready = once(child, "message");
  child.stdin.end(source);
  await ready;
  const closed = once(child, "close");
  child.kill("SIGKILL");
  await closed;
  let reads = 0;
  const f = fixture();
  const r = await runGoProbe(
    options(stateRoot, {
      getKey: () => {
        reads++;
        return KEY;
      },
    }),
    f.deps,
  );
  assert.equal(r.reason, "STATE_BUSY");
  const reviewed = inspectGoProbeState(stateRoot);
  assert.equal(reviewed.state, "CONSUMED_RESULT_UNKNOWN");
  assert.equal(reviewed.costUsd, null);
  assert.equal(reviewed.admissionGranted, false);
  assert.equal(existsSync(`${stateRoot}.lock`), true);
  assert.equal(existsSync(receiptFile(stateRoot)), false);
  assert.equal(
    JSON.parse(await readFile(path.join(stateRoot, "go-probe.json"), "utf8")).status,
    "consumed",
  );
  assert.equal(reads, 0);
  assert.equal(f.observed.calls, 0);
});

test("review freshness and key expiry are rechecked after awaiting the private key", async (t) => {
  for (const elapsed of [900001, 31000]) {
    const stateRoot = await root(t);
    const f = fixture();
    let current = NOW;
    const a = admission();
    if (elapsed === 31000) a.keyExpiresAt = new Date(NOW + 60000).toISOString();
    const r = await runGoProbe(
      options(stateRoot, {
        admission: a,
        getKey: async () => {
          current += elapsed;
          return KEY;
        },
      }),
      { ...f.deps, now: () => current },
    );
    assert.equal(r.reason, "ADMISSION_REQUIRED");
    assert.equal(r.attemptConsumed, false);
    assert.equal(f.observed.calls, 0);
    assert.equal(existsSync(path.join(stateRoot, "go-probe.json")), false);
  }
});

test("a shared budget blocks key access while open and also after closing", async (t) => {
  const stateRoot = await root(t);
  const f = fixture();
  let reads = 0;
  const probe = () =>
    runGoProbe(
      options(stateRoot, {
        getKey: () => {
          reads++;
          return KEY;
        },
      }),
      f.deps,
    );
  const budget = openBudget({ stateRoot, priceQuote: QUOTE });
  try {
    assert.equal((await probe()).reason, "STATE_BUSY");
  } finally {
    budget.close();
  }
  assert.equal((await probe()).reason, "BUDGET_ALREADY_OPEN");
  assert.equal(reads, 0);
  assert.equal(f.observed.calls, 0);
  assert.equal(existsSync(path.join(stateRoot, "go-probe.json")), false);
});

test("an uncertain probe keeps shared caps occupied across a budget restart", async (t) => {
  const stateRoot = await root(t);
  let unlockKey;
  const key = new Promise((resolve) => {
    unlockKey = resolve;
  });
  const f = fixture({ error: true });
  const probe = runGoProbe(options(stateRoot, { getKey: () => key }), f.deps);
  try {
    assert.throws(() => openBudget({ stateRoot, priceQuote: QUOTE }), { code: "EEXIST" });
  } finally {
    unlockKey(KEY);
    const receipt = await probe;
    assert.equal(receipt.reason, "TRANSPORT_ERROR");
    assert.equal(receipt.attemptConsumed, true);
  }
  const first = openBudget({ stateRoot, priceQuote: QUOTE });
  try {
    const id = randomUUID();
    first.beginAttempt(id);
    first.reserve(id);
  } finally {
    first.close();
  }
  const resumed = openBudget({ stateRoot, priceQuote: QUOTE });
  try {
    assert.equal(resumed.snapshot().calls[0].status, "interrupted");
    const id = randomUUID();
    resumed.beginAttempt(id);
    for (let call = 1; call < 18; call++) resumed.settle(resumed.reserve(id), "completed");
    assert.throws(() => resumed.reserve(id), /CALL_LIMIT/);
    resumed.endAttempt(id, "finished");
    assert.throws(() => resumed.beginAttempt(randomUUID()), /ATTEMPT_LIMIT/);
  } finally {
    resumed.close();
  }
  const markerPath = path.join(stateRoot, "go-probe.json");
  const marker = JSON.parse(await readFile(markerPath, "utf8"));
  await writeFile(markerPath, JSON.stringify({ ...marker, sessionId: randomUUID() }));
  assert.throws(() => openBudget({ stateRoot, priceQuote: QUOTE }), /STATE_INVALID/);
  await rm(markerPath);
  assert.throws(() => openBudget({ stateRoot, priceQuote: QUOTE }), /STATE_INVALID/);
});

test("a malformed marker closes both the probe and the shared budget", async (t) => {
  const stateRoot = await root(t);
  await writeFile(path.join(stateRoot, "go-probe.json"), "{}", { mode: 0o600 });
  const f = fixture();
  let reads = 0;
  const refused = await runGoProbe(
    options(stateRoot, {
      getKey: () => {
        reads++;
        return KEY;
      },
    }),
    f.deps,
  );
  assert.equal(refused.reason, "STATE_INVALID");
  assert.throws(() => openBudget({ stateRoot, priceQuote: QUOTE }), /STATE_INVALID/);
  assert.equal(reads, 0);
  assert.equal(f.observed.calls, 0);
});

test("an orphaned receipt closes the probe before key access", async (t) => {
  const stateRoot = await root(t);
  await writeFile(receiptFile(stateRoot), "{}", { mode: 0o600 });
  const fixtureTransport = fixture();
  let reads = 0;
  const denied = await runGoProbe(
    options(stateRoot, {
      getKey: () => {
        reads++;
        return KEY;
      },
    }),
    fixtureTransport.deps,
  );
  assert.equal(denied.reason, "STATE_INVALID");
  assert.equal(denied.attemptConsumed, false);
  assert.equal(reads, 0);
  assert.equal(fixtureTransport.observed.calls, 0);
  assert.equal(inspectGoProbeState(stateRoot).state, "STATE_INCONSISTENT");
  assert.equal(await readFile(receiptFile(stateRoot), "utf8"), "{}");
});

test("offline inspection refuses a mismatched, non-private or altered receipt without echo", async (t) => {
  const stateRoot = await root(t);
  const fixtureTransport = fixture();
  await runGoProbe(options(stateRoot), fixtureTransport.deps);
  const file = receiptFile(stateRoot);
  const genuine = JSON.parse(await readFile(file, "utf8"));
  for (const forged of [
    null,
    { ...genuine, markerSha256: "0".repeat(64) },
    { ...genuine, result: { ...genuine.result, admissionGranted: true } },
    { ...genuine, result: { ...genuine.result, transport: KEY } },
    {
      ...genuine,
      result: { ...genuine.result, observed: { ...genuine.result.observed, raw: KEY } },
    },
    {
      ...genuine,
      result: { ...genuine.result, observed: { ...genuine.result.observed, costUsd: 1 } },
    },
  ]) {
    await writeFile(file, JSON.stringify(forged));
    const read = inspectGoProbeState(stateRoot);
    assert.equal(read.state, "STATE_INCONSISTENT");
    assert.equal(read.costUsd, null);
    assert.equal(read.admissionGranted, false);
    assert.equal(JSON.stringify(read).includes(KEY), false);
  }
  await writeFile(file, JSON.stringify(genuine));
  const copied = path.join(stateRoot, "another-receipt.json");
  await link(file, copied);
  assert.equal(inspectGoProbeState(stateRoot).state, "STATE_INCONSISTENT");
  await rm(file);
  await symlink(copied, file);
  assert.equal(inspectGoProbeState(stateRoot).state, "STATE_INCONSISTENT");
});

test("a receipt write failure preserves the consumed marker and never overwrites or retries", async (t) => {
  const stateRoot = await root(t);
  const fixtureTransport = fixture({ onForward: () => mkdirSync(receiptFile(stateRoot)) });
  const failed = await runGoProbe(options(stateRoot), fixtureTransport.deps);
  assert.equal(failed.status, "STOP");
  assert.equal(failed.reason, "RECEIPT_UNAVAILABLE");
  assert.equal(failed.attemptConsumed, true);
  assert.equal(fixtureTransport.observed.calls, 1);
  assert.ok(consumedGoProbeDigest(stateRoot));
  assert.equal((await stat(receiptFile(stateRoot))).isDirectory(), true);
  assert.equal(inspectGoProbeState(stateRoot).state, "STATE_INCONSISTENT");
  assert.equal(
    (await runGoProbe(options(stateRoot), fixtureTransport.deps)).reason,
    "ALREADY_CONSUMED",
  );
  assert.equal(fixtureTransport.observed.calls, 1);
});

test("a directory fsync failure rolls back the visible receipt without clearing the marker", async (t) => {
  const stateRoot = await root(t);
  const file = receiptFile(stateRoot);
  const nativeSync = fs.fsyncSync;
  let failedAfterRename = false;
  let removalSynced = false;
  const fault = t.mock.method(fs, "fsyncSync", (fd) => {
    if (fs.fstatSync(fd).isDirectory()) {
      if (!failedAfterRename && existsSync(file)) {
        failedAfterRename = true;
        throw new Error("FIXTURE_DIRECTORY_FSYNC_FAILED");
      }
      if (failedAfterRename && !existsSync(file)) removalSynced = true;
    }
    nativeSync(fd);
  });
  syncBuiltinESMExports();
  const fixtureTransport = fixture();
  try {
    const failed = await runGoProbe(options(stateRoot), fixtureTransport.deps);
    assert.equal(failed.reason, "RECEIPT_UNAVAILABLE");
    assert.equal(failed.attemptConsumed, true);
    assert.equal(fixtureTransport.observed.calls, 1);
    assert.equal(failedAfterRename, true);
    assert.equal(existsSync(file), false);
    assert.equal(removalSynced, true);
    const state = inspectGoProbeState(stateRoot);
    assert.equal(state.state, "CONSUMED_RESULT_UNKNOWN");
    assert.equal(state.markerSha256, consumedGoProbeDigest(stateRoot));
    assert.equal(state.costUsd, null);
  } finally {
    fault.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(
    (await runGoProbe(options(stateRoot), fixtureTransport.deps)).reason,
    "ALREADY_CONSUMED",
  );
  assert.equal(fixtureTransport.observed.calls, 1);
});

test("a failed publication never unlinks a replacement it does not own", async (t) => {
  const stateRoot = await root(t);
  const file = receiptFile(stateRoot);
  const nativeSync = fs.fsyncSync;
  let replaced = false;
  const fault = t.mock.method(fs, "fsyncSync", (fd) => {
    if (!replaced && fs.fstatSync(fd).isDirectory() && existsSync(file)) {
      renameSync(file, path.join(stateRoot, "replaced-receipt.json"));
      writeFileSync(file, "foreign-file", { mode: 0o600, flag: "wx" });
      replaced = true;
      throw new Error("FIXTURE_DIRECTORY_FSYNC_FAILED");
    }
    nativeSync(fd);
  });
  syncBuiltinESMExports();
  try {
    const fixtureTransport = fixture();
    const failed = await runGoProbe(options(stateRoot), fixtureTransport.deps);
    assert.equal(failed.reason, "RECEIPT_UNAVAILABLE");
    assert.equal(failed.attemptConsumed, true);
    assert.equal(replaced, true);
    assert.equal(await readFile(file, "utf8"), "foreign-file");
    assert.equal(inspectGoProbeState(stateRoot).state, "STATE_INCONSISTENT");
  } finally {
    fault.mock.restore();
    syncBuiltinESMExports();
  }
});

test("a receipt left behind by a removal error is invalidated through the owned descriptor", async (t) => {
  const stateRoot = await root(t);
  const file = receiptFile(stateRoot);
  const nativeSync = fs.fsyncSync;
  const nativeUnlink = fs.unlinkSync;
  let failedAfterRename = false;
  const syncFault = t.mock.method(fs, "fsyncSync", (fd) => {
    if (!failedAfterRename && fs.fstatSync(fd).isDirectory() && existsSync(file)) {
      failedAfterRename = true;
      throw new Error("FIXTURE_DIRECTORY_FSYNC_FAILED");
    }
    nativeSync(fd);
  });
  const unlinkFault = t.mock.method(fs, "unlinkSync", (target) => {
    if (target === file) throw new Error("FIXTURE_RECEIPT_UNLINK_FAILED");
    nativeUnlink(target);
  });
  syncBuiltinESMExports();
  try {
    const fixtureTransport = fixture();
    const failed = await runGoProbe(options(stateRoot), fixtureTransport.deps);
    assert.equal(failed.reason, "RECEIPT_UNAVAILABLE");
    assert.equal(failed.attemptConsumed, true);
    assert.equal(failedAfterRename, true);
    assert.equal((await stat(file)).size, 0);
    assert.equal(inspectGoProbeState(stateRoot).state, "STATE_INCONSISTENT");
    assert.ok(consumedGoProbeDigest(stateRoot));
  } finally {
    syncFault.mock.restore();
    unlinkFault.mock.restore();
    syncBuiltinESMExports();
  }
});

test("receipt publication stays in the root protected by the original lock", async (t) => {
  const stateRoot = await root(t);
  const other = await root(t);
  const settings = options(stateRoot);
  const fixtureTransport = fixture({
    onForward: () => {
      settings.stateRoot = other;
    },
  });
  const result = await runGoProbe(settings, fixtureTransport.deps);
  assert.equal(result.status, "RECEIPT_SHAPE_OK");
  assert.deepEqual(inspectGoProbeState(stateRoot).result, result);
  assert.equal(inspectGoProbeState(other).state, "NOT_ATTEMPTED");
});

test("a key resolved after timeout cannot forward after the shared lock is released", async (t) => {
  const stateRoot = await root(t);
  let provideKey;
  const key = new Promise((resolve) => {
    provideKey = resolve;
  });
  const f = fixture();
  const receipt = await runGoProbe(options(stateRoot, { getKey: () => key }), {
    ...f.deps,
    timeoutMs: 20,
  });
  assert.equal(receipt.reason, "REQUEST_TIMEOUT");
  assert.equal(receipt.attemptConsumed, false);
  const budget = openBudget({ stateRoot, priceQuote: QUOTE });
  try {
    provideKey(KEY);
    await Promise.resolve();
    assert.equal(f.observed.calls, 0);
    assert.equal(existsSync(path.join(stateRoot, "go-probe.json")), false);
  } finally {
    budget.close();
  }
});
