// Shared offline fixtures for the Go pilot relay tests: loopback TLS upstream, seeded probe
// receipt, admission and cost assurance. Public fixture values only; no network, no real key.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import { rmSync } from "node:fs";
import {
  chmod,
  copyFile,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { request } from "node:http";
import https, { createServer as createTlsServer } from "node:https";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GO_PROBE_MARKER } from "./budget.mjs";
import { BOUND_GO_PROBE_RECEIPT, persistGoProbeReceipt } from "./go-receipt.mjs";
import { createRelay } from "./relay.mjs";

export const KEY = "oc_sk_PUBLIC_FIXTURE_NOT_A_REAL_KEY_1234567890";
export const PREFIX = "oc_sk_PUBLIC_";
export const MODEL = "deepseek-v4.1-flash";
export const metered = {
  model: MODEL,
  messages: [{ role: "user", content: "PUBLIC_PILOT_PROMPT" }],
  max_tokens: 256,
  stream: true,
  stream_options: { include_usage: true },
};
export const goUsage = {
  prompt_tokens: 4,
  completion_tokens: 2,
  total_tokens: 6,
  cost: 0,
  opencode: { billing_source: "go", list_cost: 0.002, allowance: 0.003 },
};
export const frame = (value) => `data: ${JSON.stringify({ model: MODEL, ...value })}\n\n`;
export const delta = (content = "PUBLIC_PILOT_OUTPUT") =>
  frame({ choices: [{ index: 0, delta: { content }, finish_reason: null }] });
export const finish = frame({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
export const usageFrame = (usage = goUsage) => frame({ choices: [], usage });
export const done = "data: [DONE]\n\n";
export const success = (res) => {
  res.setHeader("content-type", "text/event-stream");
  res.end(delta() + finish + usageFrame() + done);
};

export function admission(reviewedAt = Date.now() - 60000) {
  return {
    kind: "trusted-console-ui-review",
    reviewedAt: new Date(reviewedAt).toISOString(),
    evidenceRef: "review-pilot-fixture",
    workspaceRef: "workspace-fixture",
    memberRef: "member-fixture",
    keyKind: "personal",
    keyPrefix: PREFIX,
    keyExpiresAt: "never",
    permission: "models.request",
    allocationCoverage: "covered-member",
    quota: "available",
    extraUsage: "off",
    model: MODEL,
    region: "allowed",
    billingMode: "go-included-only",
    maximumEur: 5,
  };
}
// One stable expiry: the gate requires the same evidence and expiry after the TLS handshake.
const VALID_UNTIL = new Date(Date.now() + 1200000).toISOString();
export function assurance(overrides = {}) {
  return {
    kind: "go-included-enforced",
    evidenceRef: "cost-pilot-fixture",
    workspaceRef: "workspace-fixture",
    memberRef: "member-fixture",
    keyPrefix: PREFIX,
    validUntil: VALID_UNTIL,
    maximumChargeMicros: 0,
    ...overrides,
  };
}

// Writes the probe marker and a keyed TLS receipt the way runGoProbe does, without any network.
export function seedProbe(stateRoot, review = admission()) {
  const markerBytes = JSON.stringify({
    format: GO_PROBE_MARKER.format,
    status: "consumed",
    createdAt: new Date(GO_PROBE_MARKER.firstAt + 1000).toISOString(),
    bodySha256: GO_PROBE_MARKER.bodySha256,
    sessionId: randomUUID(),
  });
  return writeFile(path.join(stateRoot, GO_PROBE_MARKER.fileName), markerBytes, {
    mode: 0o600,
  }).then(() => {
    const markerSha256 = createHash("sha256").update(markerBytes).digest("hex");
    const result = {
      status: "RECEIPT_SHAPE_OK",
      attemptConsumed: true,
      admissionGranted: false,
      accountVerifiedByCode: false,
      pilotQualified: false,
      transport: "PINNED_TLS_REQUEST",
      provenanceVerified: false,
      observed: {
        model: MODEL,
        promptTokens: 68,
        completionTokens: 36,
        costUsd: 0,
        listCostUsd: 0.0000636,
        allowanceUsd: 0.00003816,
        billingSource: "go",
      },
    };
    const proof = createHmac("sha256", KEY)
      .update(
        JSON.stringify([
          BOUND_GO_PROBE_RECEIPT,
          markerSha256,
          stateRoot,
          review.workspaceRef,
          review.memberRef,
          result,
        ]),
      )
      .digest("hex");
    persistGoProbeReceipt(stateRoot, markerSha256, result, proof);
  });
}

let certificate;
export async function loopbackCertificate() {
  if (certificate) return certificate;
  const dir = await mkdtemp(path.join(tmpdir(), "crewmunk-e4-pilot-cert-"));
  try {
    const config = path.join(dir, "openssl.cnf");
    await writeFile(
      config,
      "[req]\nprompt=no\ndistinguished_name=subject\nx509_extensions=extensions\n[subject]\nCN=opencode.ai\n[extensions]\nsubjectAltName=DNS:opencode.ai\nbasicConstraints=critical,CA:TRUE\n",
      { mode: 0o600 },
    );
    const keyFile = path.join(dir, "loopback.key");
    const certFile = path.join(dir, "loopback.pem");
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
    certificate = { key: await readFile(keyFile), cert: await readFile(certFile) };
    return certificate;
  } finally {
    await rm(dir, { recursive: true });
  }
}

// Writes this root's lot carry the way carryLot does (budget.mjs): a predecessor root beside it,
// probed once over TLS (Go, USD 0), claimed for this root alone. The formats are the contract.
export async function seedCarry(
  stateRoot,
  predecessorRoot = path.join(path.dirname(stateRoot), "previous"),
) {
  await mkdir(predecessorRoot, { mode: 0o700 });
  await seedProbe(predecessorRoot);
  const predecessorMarkerSha256 = createHash("sha256")
    .update(await readFile(path.join(predecessorRoot, GO_PROBE_MARKER.fileName)))
    .digest("hex");
  const write = (file, value) =>
    writeFile(file, JSON.stringify(value), { flag: "wx", mode: 0o600 });
  await write(`${predecessorRoot}.successor`, {
    format: "crewmunk-e4-lot-successor-v1",
    successorRoot: stateRoot,
  });
  await write(path.join(stateRoot, "lot-carry.json"), {
    format: "crewmunk-e4-lot-carry-v1",
    predecessorRoot,
    predecessorMarkerSha256,
    createdAt: new Date().toISOString(),
  });
  return { predecessorRoot, predecessorMarkerSha256 };
}

// node:test runs after hooks in registration order; this stack removes the root last.
const cleanups = new WeakMap();
export function defer(t, cleanup) {
  if (!cleanups.has(t)) {
    cleanups.set(t, []);
    t.after(async () => {
      for (const step of cleanups.get(t).reverse()) await step();
    });
  }
  cleanups.get(t).push(cleanup);
}

// A real E4 lot root: its carry first, then its probe, as the probe launcher makes them.
export async function privateRoot(t, { seed = true, carry = seed } = {}) {
  const parent = await realpath(await mkdtemp(path.join(tmpdir(), "crewmunk-e4-pilot-")));
  const root = path.join(parent, "state");
  await mkdir(root, { mode: 0o700 });
  defer(t, () => rm(parent, { recursive: true }));
  if (carry) await seedCarry(root);
  if (seed) await seedProbe(root);
  return root;
}

// The loopback upstream records TCP connections, HTTP requests and the ledger seen at send time.
export async function fakeGo(t, root, tlsOptions = {}) {
  const tls = await loopbackCertificate();
  const seen = { connections: 0, requests: [], handler: success };
  const upstream = createTlsServer({ ...tls, ...tlsOptions }, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    seen.requests.push({
      path: req.url,
      servername: req.socket.servername,
      auth: req.headers.authorization,
      headers: req.headers,
      body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
      ledger: JSON.parse(await readFile(path.join(root, "budget.json"), "utf8")),
    });
    return seen.handler(res, req);
  });
  upstream.on("connection", () => seen.connections++);
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  defer(t, async () => {
    upstream.closeAllConnections();
    await new Promise((resolve) => upstream.close(resolve));
  });
  const fixture = {
    request: (url, options, onResponse) =>
      https.request(
        url,
        { ...options, hostname: "127.0.0.1", port: upstream.address().port, ca: tls.cert },
        onResponse,
      ),
  };
  return { seen, fixture, upstream };
}

export function client(origin, capability) {
  return (body = metered, { callId = randomUUID(), onData, headers } = {}) =>
    new Promise((resolve, reject) => {
      const req = request(
        `${origin}/v1/chat/completions`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-crewmunk-call-id": callId,
            authorization: `Bearer ${capability}`,
            ...headers,
          },
        },
        (res) => {
          let text = "";
          res.on("data", (chunk) => {
            text += chunk;
            onData?.(text);
          });
          res.on("end", () => resolve({ status: res.statusCode, text }));
          res.on("aborted", () => resolve({ status: res.statusCode, text, interrupted: true }));
          res.on("error", reject);
        },
      );
      // The relay may reset the stream before the client has parsed the first frame.
      req.on("error", (error) =>
        error.code === "ECONNRESET"
          ? resolve({ status: 0, text: "", interrupted: true })
          : reject(error),
      );
      req.end(JSON.stringify(body));
    });
}

export async function setup(t, { pilot = {}, root, attemptTimeoutMs, tlsOptions } = {}) {
  const stateRoot = root ?? (await privateRoot(t));
  const { seen, fixture } = await fakeGo(t, stateRoot, tlsOptions);
  const relay = await createRelay(
    {
      stateRoot,
      goPilot: {
        admission: admission(),
        getKey: () => KEY,
        getCostAssurance: () => assurance(),
        // The E4 relay needs the server's per-call authority; this one grants every call.
        authority: serverAuthority().authority,
        ...pilot,
      },
      ...(attemptTimeoutMs && { attemptTimeoutMs }),
    },
    fixture,
  );
  defer(t, () => relay.close());
  const { origin } = await relay.listen();
  const attempt = relay.beginAttempt({ id: randomUUID() });
  return {
    relay,
    attempt,
    seen,
    root: stateRoot,
    send: client(origin, attempt.capability),
    origin,
  };
}

// Names, modes, sizes, times and contents: any write to the E4 root changes this.
export async function rootSnapshot(root) {
  const entries = [];
  for (const name of (await readdir(root)).sort()) {
    const file = path.join(root, name);
    const info = await lstat(file);
    entries.push({
      name,
      mode: info.mode,
      size: info.size,
      mtimeMs: info.mtimeMs,
      ctimeMs: info.ctimeMs,
      sha256: info.isFile()
        ? createHash("sha256")
            .update(await readFile(file))
            .digest("hex")
        : null,
    });
  }
  return entries;
}

// An admitted run for the host entry: its ID as the attempt ID and a granting server.
export const pilotRun = () => ({
  attemptId: randomUUID(),
  authority: serverAuthority().authority,
  // The server's attempt deadline: room for the relay's default 600 s attempt.
  notAfter: Date.now() + 700000,
});

// The server side of each Go call, recorded: grants unless refuse/recheck return a code.
export function serverAuthority({ refuse, recheck } = {}) {
  const seen = { authorized: [], rechecked: [], outcomes: [] };
  return {
    seen,
    authority: {
      async authorizeCall({ attemptId, callId }) {
        seen.authorized.push({ attemptId, callId });
        return refuse?.(callId);
      },
      async recheckCall({ callId }) {
        seen.rechecked.push(callId);
        return recheck?.(callId);
      },
      async reportOutcome(callId, report) {
        seen.outcomes.push({ callId, ...report });
      },
    },
  };
}

// R1: the brief a start frame carries, the admitted task's canonical {deliverable, criteria}.
export const BRIEF = JSON.stringify({
  criteria: ["One test covers it"],
  deliverable: "Add an optional due date to to-do items",
});

// A worker socket that starts one run per connection and answers like the go pilot executor.
// start: fields that replace the start frame's (an undefined one leaves it out).
export async function fakeWorker(
  t,
  { runId = randomUUID(), profileSha256, answer, deadline = Date.now() + 700000, start } = {},
) {
  const parent = await realpath(await mkdtemp(path.join(tmpdir(), "cm-worker-")));
  defer(t, () => rm(parent, { recursive: true, force: true }));
  const socketPath = path.join(parent, "worker.sock");
  const frames = [];
  const state = { socket: undefined };
  const server = createNetServer((socket) => {
    state.socket = socket;
    const write = (frame) => !socket.destroyed && socket.write(`${JSON.stringify(frame)}\n`);
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      buffer += chunk;
      for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
        const frame = JSON.parse(buffer.slice(0, at));
        buffer = buffer.slice(at + 1);
        frames.push(frame);
        if (answer?.(frame, write, socket) !== undefined) continue;
        const { callId, requestId } = frame;
        if (frame.type === "authorize" || frame.type === "recheck")
          write({ type: "grant", callId, requestId });
        if (frame.type === "outcome") write({ type: "recorded", callId, requestId });
      }
    });
    write({
      type: "start",
      runId,
      taskKey: "pilot",
      planHash: "e".repeat(64),
      profileSha256,
      gitBaseSha: "b".repeat(40),
      deadline,
      brief: BRIEF,
      ...start,
    });
  });
  server.listen(socketPath);
  await once(server, "listening");
  defer(t, async () => {
    state.socket?.destroy();
    await new Promise((resolve) => server.close(resolve));
  });
  return { socketPath, frames, runId, state };
}

// The E4 host's install list (E4_GO_RUNBOOK.md): the pilot launcher, the probe launcher and the
// reviewed modules they import, nothing else. They keep their place under quality/, so ../e2 and
// the modules' own checkout root (go-receipt.mjs, lifecycle-control.mjs) stay inside the install
// directory.
export const PILOT_INSTALL = Object.freeze([
  "quality/e4/go-pilot-launcher.mjs",
  "quality/e4/go-probe-launcher.mjs",
  "quality/e4/host-guards.mjs",
  "quality/e4/go-pilot-limits.mjs",
  "quality/e4/sandbox-drive.mjs",
  "quality/e4/check-recette.mjs",
  "quality/e4/go-pilot-driver.mjs",
  "quality/e4/go-pilot-host.mjs",
  "quality/e4/go-transport.mjs",
  "quality/e4/budget.mjs",
  "quality/e4/go-usage.mjs",
  "quality/e4/go-probe.mjs",
  "quality/e4/go-receipt.mjs",
  "quality/e4/go-tls-response.mjs",
  "quality/e4/relay.mjs",
  "quality/e2/lifecycle-control.mjs",
]);

// Installs as the runbook does, into an existing private directory; returns the launcher's path.
export async function installPilotLauncher(dir) {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  for (const file of PILOT_INSTALL) {
    await mkdir(path.join(dir, path.dirname(file)), { recursive: true });
    await copyFile(path.join(root, file), path.join(dir, file));
  }
  return path.join(dir, PILOT_INSTALL[0]);
}

// R2: the committed exercise fixture as the Tech Lead bundles the exercise repository: main only,
// one commit at a fixed date. Built once per process; each call copies it to dir/exercise.bundle,
// 0600 (a launcher reads it from its install directory). Returns the bundle and its base.
let exerciseSource;
export async function exerciseBundle(dir) {
  exerciseSource ??= (async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "crewmunk-exercise-")));
    process.once("exit", () => rmSync(root, { recursive: true, force: true }));
    const source = path.join(root, "source");
    await cp(fileURLToPath(new URL("./exercise-fixture/", import.meta.url)), source, {
      recursive: true,
    });
    const git = (...args) =>
      execFileSync("/usr/bin/git", ["-c", "core.hooksPath=/dev/null", ...args], {
        cwd: source,
        encoding: "utf8",
        env: {
          PATH: "/usr/bin:/bin",
          LC_ALL: "C",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_AUTHOR_NAME: "fixture",
          GIT_AUTHOR_EMAIL: "fixture@example.invalid",
          GIT_COMMITTER_NAME: "fixture",
          GIT_COMMITTER_EMAIL: "fixture@example.invalid",
          GIT_AUTHOR_DATE: "2026-12-04T00:00:00Z",
          GIT_COMMITTER_DATE: "2026-12-04T00:00:00Z",
        },
      });
    git("init", "-q", "--template=", "--initial-branch=main");
    git("add", "-A");
    git("commit", "-q", "-m", "Exercise fixture");
    const file = path.join(root, "exercise.bundle");
    git("bundle", "create", "-q", file, "main");
    return { file, base: git("rev-parse", "HEAD").trim() };
  })();
  const { file, base } = await exerciseSource;
  const bundle = path.join(dir, "exercise.bundle");
  await copyFile(file, bundle);
  await chmod(bundle, 0o600);
  return { bundle, base };
}

// R2: a model's change on the exercise, as a guest exports it: src/todo.js edited and one test
// added, on the base, unless change(work, git) makes another. Returns the patch and its candidate
// (the executor's four fields).
export async function exerciseCandidate({ bundle, base }, change = editTodo) {
  const work = await realpath(await mkdtemp(path.join(tmpdir(), "crewmunk-exercise-work-")));
  try {
    const git = (...args) =>
      execFileSync("/usr/bin/git", ["-c", "core.hooksPath=/dev/null", ...args], {
        cwd: work,
        env: {
          PATH: "/usr/bin:/bin",
          LC_ALL: "C",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
        },
      });
    git("-c", "protocol.file.allow=always", "clone", "-q", "-b", "main", bundle, ".");
    await change(work, git);
    git("add", "-A");
    const patch = git("diff", "--cached", "--binary", "--full-index", base, "--");
    const diffSha256 = createHash("sha256").update(patch).digest("hex");
    const files = patch.toString("latin1").match(/^diff --git /gm).length;
    return { patch, candidate: { baseSha: base, diffSha256, files, bytes: patch.length } };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

async function editTodo(work) {
  const todo = path.join(work, "src/todo.js");
  await writeFile(
    todo,
    (await readFile(todo, "utf8")).replace("done: false }", "done: false, dueDate: null }"),
  );
  await writeFile(path.join(work, "test/due-date.test.js"), "// due date\n");
}
