// SYNTHETIC fault scenarios for the Pi-family discovery fixture (implementation/PI_OMP_FIXTURE.md).
// The harness is a scripted fake: no Pi or Oh My Pi binary, no model, no provider, no key.
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { access, chmod, mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterAll, expect, test } from "vitest";
import {
  OMP_DIALECT,
  PI_DIALECT,
  Wire,
  encodeCommand,
  runPiFamilyFixture,
} from "../src/pi-rpc-session.js";

const fake = fileURLToPath(new URL("./fixtures/fake-pi-family.mjs", import.meta.url));
const attemptId = "5b0e4c1a-8f3d-4a2b-9c6e-1d7f0a3b5c9e";
const capsuleId = "0c9d8e7f-6a5b-4c3d-8e1f-2a3b4c5d6e7f";
const roots: string[] = [];
type Dialect = typeof PI_DIALECT | typeof OMP_DIALECT;
type LogRecord = Record<string, unknown> & { recv?: { type: string } };

afterAll(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

async function place() {
  const root = await mkdtemp(join(await realpath(tmpdir()), "crewmunk-pi-fixture-"));
  roots.push(root);
  const stateDir = join(root, "state");
  await mkdir(stateDir);
  await chmod(stateDir, 0o700);
  return { stateDir, logFile: join(root, "fake.log") };
}

async function records(logFile: string): Promise<LogRecord[]> {
  try {
    return (await readFile(logFile, "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

const received = (log: LogRecord[]) =>
  log.flatMap((record) => (record.recv ? [record.recv.type] : []));

function alive(pid: unknown) {
  try {
    process.kill(pid as number, 0);
    return true;
  } catch {
    return false;
  }
}

async function run(
  dialect: Dialect,
  scenario: string,
  options: {
    at?: Awaited<ReturnType<typeof place>>;
    overrides?: Record<string, unknown>;
    stopWhen?: (log: LogRecord[]) => boolean;
    abortFirst?: boolean;
  } = {},
) {
  const at = options.at ?? (await place());
  const controller = new AbortController();
  if (options.abortFirst) controller.abort();
  const poll =
    options.stopWhen &&
    setInterval(async () => {
      if (options.stopWhen?.(await records(at.logFile))) controller.abort();
    }, 20);
  const started = Date.now();
  try {
    const result = await runPiFamilyFixture(
      {
        stateDir: at.stateDir,
        attemptId,
        capsuleId,
        dialect,
        provider: "synthetic",
        modelId: "synthetic-model",
        prompt: "Edit witness.py only.",
        settings: settingsFor(dialect),
        deadlineMs: 4000,
        ...options.overrides,
      },
      {
        command: process.execPath,
        args: [fake, dialect === PI_DIALECT ? "pi" : "omp", scenario, at.logFile],
      },
      { signal: controller.signal },
    );
    const log = await records(at.logFile);
    return { ...at, result, log, recv: received(log), elapsed: Date.now() - started };
  } finally {
    if (poll) clearInterval(poll);
  }
}

const settingsFor = (dialect: Dialect) =>
  dialect === PI_DIALECT
    ? { cacheWarming: "off", enableInstallTelemetry: false }
    : { providers: { cacheWarming: "off" } };

const promptSeen = (log: LogRecord[]) => received(log).includes("prompt");
const spawned = (name: string) => (log: LogRecord[]) =>
  log.some((record) => record.spawned === name);
const pidOf = (log: LogRecord[], name: string) =>
  log.find((record) => record.spawned === name)?.pid;
const fakePid = (log: LogRecord[]) => log.find((record) => record.start)?.pid;

function wireOn(dialect: Dialect) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
  });
  return { child, wire: new Wire(child as unknown as ChildProcess, dialect) };
}

const line = (frame: unknown) => `${JSON.stringify(frame)}\n`;
type Chunk = Record<string, unknown>;
function chunkLines(frame: unknown, mutate = (chunks: Chunk[]) => chunks, size = 256 * 1024) {
  const bytes = Buffer.from(JSON.stringify(frame));
  const count = Math.ceil(bytes.length / size);
  const chunks = Array.from({ length: count }, (_, index) => ({
    type: "rpc_chunk",
    chunkId: "rpc-1",
    index,
    count,
    byteLength: bytes.length,
    data: bytes.subarray(index * size, (index + 1) * size).toString("base64"),
  }));
  return mutate(chunks).map(line).join("");
}

test("S1 Pi agent_settled needs get_state to confirm an idle, empty session", async () => {
  const { result } = await run(PI_DIALECT, "pi-settled-busy", { overrides: { deadlineMs: 600 } });
  expect(result).toMatchObject({ outcome: "unknown", reason: "deadline" });
});

test("S2b OMP session_settled before prompt_result does not settle", async () => {
  const { result } = await run(OMP_DIALECT, "omp-settled-early", {
    overrides: { deadlineMs: 600 },
  });
  expect(result).toMatchObject({ outcome: "unknown", reason: "deadline" });
});

test("S1 Pi agent_end{willRetry} without agent_settled ends unknown/deadline with one prompt", async () => {
  const { result, recv, stateDir } = await run(PI_DIALECT, "pi-retry-hang", {
    overrides: { deadlineMs: 600 },
  });
  expect(result).toMatchObject({ outcome: "unknown", reason: "deadline", effect: "unsettled" });
  expect(recv.filter((type) => type === "prompt")).toHaveLength(1);
  await access(join(stateDir, `pi-prompt-${attemptId}.json`));
});

test("S2 Pi agent_settled{aborted} after the abort sequence is terminal/interrupted", async () => {
  const { result, recv } = await run(PI_DIALECT, "pi-abortable", { stopWhen: promptSeen });
  expect(result).toMatchObject({ outcome: "terminal", status: "interrupted" });
  const from = recv.indexOf("clear_queue");
  expect(recv.slice(from)).toEqual([
    "clear_queue",
    "abort",
    "abort_retry",
    "get_state",
    "get_session_stats",
  ]);
});

test("S2 an attempt aborted before the call neither spawns nor prompts", async () => {
  for (const [dialect, scenario] of [
    [PI_DIALECT, "pi-abortable"],
    [OMP_DIALECT, "omp-ok"],
  ] as const) {
    const { result, log, stateDir } = await run(dialect, scenario, { abortFirst: true });
    expect(result).toMatchObject({ outcome: "refused", reason: "aborted" });
    expect(log).toEqual([]);
    await expect(access(join(stateDir, `pi-prompt-${attemptId}.json`))).rejects.toThrow();
  }
});

test("S2 an abort during preflight refuses without a prompt or a marker", async () => {
  for (const [dialect, scenario] of [
    [PI_DIALECT, "pi-silent"],
    [OMP_DIALECT, "omp-silent"],
  ] as const) {
    const started = (log: LogRecord[]) => log.some((record) => record.start);
    const { result, recv, stateDir } = await run(dialect, scenario, { stopWhen: started });
    expect(result).toMatchObject({ outcome: "refused", reason: "aborted" });
    expect(recv).not.toContain("prompt");
    await expect(access(join(stateDir, `pi-prompt-${attemptId}.json`))).rejects.toThrow();
  }
});

test("S2b OMP prompt_result{aborted} stays pending until session_settled", async () => {
  const { result } = await run(OMP_DIALECT, "omp-aborted-unsettled", {
    overrides: { deadlineMs: 600 },
  });
  expect(result).toMatchObject({ outcome: "unknown", reason: "deadline" });
});

test("S3 Pi clear_queue precedes abort so no queued message is delivered", async () => {
  const { result, log } = await run(PI_DIALECT, "pi-queued", { stopWhen: promptSeen });
  expect(result).toMatchObject({ outcome: "terminal", status: "interrupted" });
  expect(result.withdrawn).toEqual([{ steering: [], followUp: ["queued follow-up"] }]);
  expect(log.some((record) => record.delivered)).toBe(false);
});

test("S3 OMP withdraws the queue with abort_and_restore_queue and never sends plain abort", async () => {
  expect(() => encodeCommand(OMP_DIALECT, { type: "abort" })).toThrow("invalid-input");
  const { result, log, recv } = await run(OMP_DIALECT, "omp-queued", { stopWhen: promptSeen });
  expect(result).toMatchObject({ outcome: "terminal", status: "interrupted" });
  expect(result.withdrawn).toEqual([{ steering: [{ text: "queued steer" }], followUp: [] }]);
  expect(recv).not.toContain("abort");
  expect(log.some((record) => record.drained)).toBe(false);
});

test("S4 Pi abort stops the running bash tool; abort_bash is never needed", async () => {
  const { result, log, recv } = await run(PI_DIALECT, "pi-bash-leak", {
    stopWhen: spawned("bash"),
  });
  expect(result).toMatchObject({ outcome: "terminal", status: "interrupted" });
  expect(recv).not.toContain("abort_bash");
  expect(log.find((record) => record.killed === "bash")?.by).toBe("abort");
  expect(alive(pidOf(log, "bash"))).toBe(false);
});

test("S4 a descendant surviving the orderly stop is killed and reported unverified", async () => {
  const { result, log } = await run(PI_DIALECT, "pi-bash-stuck", { stopWhen: spawned("bash") });
  expect(result).toMatchObject({ outcome: "unknown", reason: "descendants-unverified" });
  expect(alive(pidOf(log, "bash"))).toBe(false);
});

test("S4 a harness the broker has to signal is never terminal", async () => {
  const { result, log } = await run(PI_DIALECT, "pi-eof-ignore");
  expect(result).toMatchObject({ outcome: "unknown", reason: "descendants-unverified" });
  expect(alive(fakePid(log))).toBe(false);
});

test("S4 OMP restore with an empty queue aborts bash; subagents need cancel_subagent", async () => {
  const { result, log, recv } = await run(OMP_DIALECT, "omp-bash-subagent", {
    stopWhen: spawned("subagent"),
  });
  expect(result).toMatchObject({ outcome: "terminal", status: "interrupted" });
  expect(recv).toEqual(expect.arrayContaining(["get_subagents", "cancel_subagent"]));
  expect(recv).not.toContain("abort_bash");
  expect(alive(pidOf(log, "bash"))).toBe(false);
  expect(alive(pidOf(log, "subagent"))).toBe(false);
});

test("S4 OMP bash detached by a non-empty restore keeps the attempt unknown", async () => {
  // No RPC command cancels a background job, and abort_bash only reaches user `bash` commands.
  const { result, log, recv } = await run(OMP_DIALECT, "omp-bash-detached", {
    stopWhen: spawned("bash"),
    overrides: { deadlineMs: 1000 },
  });
  expect(log.some((record) => record.detached === "bash")).toBe(true);
  expect(result).toMatchObject({ outcome: "unknown", reason: "deadline" });
  expect(recv).not.toContain("abort_bash");
  expect(alive(pidOf(log, "bash"))).toBe(false);
});

test.each([
  [PI_DIALECT, "pi-oversized", "response-limit"],
  [PI_DIALECT, "pi-bad-utf8", "invalid-response"],
  [PI_DIALECT, "pi-non-object", "invalid-response"],
  [OMP_DIALECT, "omp-chunk-interleaved", "invalid-response"],
  [OMP_DIALECT, "omp-chunk-short", "invalid-response"],
] as const)(
  "S5 %s %s fails closed as %s and the child is gone",
  async (dialect, scenario, reason) => {
    const { result, log, recv } = await run(dialect, scenario);
    expect(result).toMatchObject({ outcome: "unknown", reason });
    expect(recv).not.toContain("prompt");
    expect(alive(fakePid(log))).toBe(false);
  },
);

test("S5 a U+2028 string and a UTF-8 sequence split across reads stay one frame", async () => {
  const { result } = await run(PI_DIALECT, "pi-u2028");
  expect(result).toMatchObject({ outcome: "terminal", status: "succeeded" });
});

test("S6 unlisted commands are refused before any write and an Unknown command is not retried", async () => {
  for (const dialect of [PI_DIALECT, OMP_DIALECT])
    for (const type of ["bash", "set_model", "switch_session", "export_html", "new_session"])
      expect(() => encodeCommand(dialect, { type })).toThrow("invalid-input");
  const { result, recv } = await run(PI_DIALECT, "pi-unknown-state");
  expect(result).toMatchObject({ outcome: "refused", reason: "profile-drift" });
  expect(recv).toEqual(["get_state"]);
});

test.each([
  [PI_DIALECT, "pi-wrong-session", "refused", "profile-drift"],
  [PI_DIALECT, "pi-wrong-id", "unknown", "invalid-response"],
  [PI_DIALECT, "pi-extra-response", "unknown", "invalid-response"],
  [OMP_DIALECT, "omp-ready-maxframe", "refused", "profile-drift"],
  [OMP_DIALECT, "omp-ready-no-v1", "refused", "profile-drift"],
  [OMP_DIALECT, "omp-warming-idle", "refused", "profile-drift"],
] as const)("S11 %s %s is %s/%s", async (dialect, scenario, outcome, reason) => {
  const { result } = await run(dialect, scenario);
  expect(result).toMatchObject({ outcome, reason });
});

test("S7 Pi restore fallback model is refused before the prompt", async () => {
  const { result, recv } = await run(PI_DIALECT, "pi-model-fallback");
  expect(result).toMatchObject({ outcome: "refused", reason: "profile-drift" });
  expect(recv).not.toContain("prompt");
});

test.each(["omp-open-cancelled", "omp-open-resumed"])(
  "S7 OMP %s is refused before the prompt",
  async (scenario) => {
    const { result, recv } = await run(OMP_DIALECT, scenario);
    expect(result).toMatchObject({ outcome: "refused", reason: "profile-drift" });
    expect(recv).not.toContain("prompt");
  },
);

test.each([
  [PI_DIALECT, { cacheWarming: "idle", enableInstallTelemetry: false }],
  [PI_DIALECT, { cacheWarming: "off", enableInstallTelemetry: true }],
  [PI_DIALECT, { cacheWarming: "off" }],
  [OMP_DIALECT, { providers: { cacheWarming: "idle" } }],
  [OMP_DIALECT, { cacheWarming: "off" }], // Pi's key, which OMP does not read
  // Any key beyond the pinned ones could turn on extensions, MCP, skills or a provider override.
  [PI_DIALECT, { cacheWarming: "off", enableInstallTelemetry: false, extensions: ["x"] }],
  [OMP_DIALECT, { providers: { cacheWarming: "off" }, mcp: { enabled: true } }],
  [OMP_DIALECT, { providers: { cacheWarming: "off", baseUrl: "http://x" } }],
] as const)("S7 %s settings %j are refused before spawn", async (dialect, settings) => {
  const { result, log, stateDir } = await run(
    dialect,
    dialect === PI_DIALECT ? "pi-ok" : "omp-ok",
    {
      overrides: { settings },
    },
  );
  expect(result).toMatchObject({ outcome: "refused", reason: "profile-drift" });
  expect(log).toEqual([]);
  await expect(access(join(stateDir, `pi-${attemptId}.json`))).rejects.toThrow();
});

test("S7 the harness runs in an isolated HOME holding the pinned settings, without broker env", async () => {
  process.env.CREWMUNK_FIXTURE_CANARY = "1";
  try {
    for (const dialect of [PI_DIALECT, OMP_DIALECT]) {
      const { result, log, stateDir } = await run(
        dialect,
        dialect === PI_DIALECT ? "pi-ok" : "omp-ok",
      );
      expect(result).toMatchObject({ outcome: "terminal", status: "succeeded" });
      const home = join(stateDir, `pi-home-${attemptId}`);
      const start = log.find((record) => record.start);
      // macOS injects __CF_USER_TEXT_ENCODING into every process; nothing else may appear.
      expect((start?.env as string[]).filter((key) => !key.startsWith("__CF_"))).toEqual([
        "HOME",
        "PATH",
        dialect === PI_DIALECT ? "PI_OFFLINE" : "PI_NO_TITLE",
      ]);
      expect(start).toMatchObject({
        home,
        cwd: home,
        settings: settingsFor(dialect),
        start:
          dialect === PI_DIALECT
            ? [
                "--mode",
                "rpc",
                "--offline",
                "--no-extensions",
                "--no-skills",
                "--no-prompt-templates",
                "--no-mcp",
                "--no-context-files",
                "--tools",
                "read,edit",
                "--thinking",
                "off",
                "--provider",
                "synthetic",
                "--model",
                "synthetic-model",
                "--session-dir",
                join(stateDir, `pi-sessions-${attemptId}`),
                "--session-id",
                attemptId,
              ]
            : ["--mode", "rpc", "--no-ui"],
      });
    }
  } finally {
    Reflect.deleteProperty(process.env, "CREWMUNK_FIXTURE_CANARY");
  }
});

const relay = { baseUrl: "http://127.0.0.1:41234/v1" };

test("S7 a Pi relay pins the provider to the loopback guest bridge with only the fixed placeholder key", async () => {
  const { result, log, stateDir } = await run(PI_DIALECT, "pi-ok", { overrides: { relay } });
  expect(result).toMatchObject({ outcome: "terminal", status: "succeeded" });
  const home = join(stateDir, `pi-home-${attemptId}`);
  const start = log.find((record) => record.start);
  expect((start?.env as string[]).filter((key) => !key.startsWith("__CF_"))).toEqual([
    "HOME",
    "PATH",
    "PI_OFFLINE",
  ]);
  expect(JSON.parse(await readFile(join(home, ".pi/agent/models.json"), "utf8"))).toEqual({
    providers: {
      synthetic: {
        baseUrl: relay.baseUrl,
        apiKey: "crewmunk-relay-placeholder",
        modelOverrides: { "synthetic-model": { maxTokens: 512 } },
      },
    },
  });
});

test.each([
  [PI_DIALECT, { ...relay, baseUrl: "https://opencode.ai/inference/go/openai/v1" }],
  [PI_DIALECT, { ...relay, baseUrl: "http://0.0.0.0:41234/v1" }],
  [PI_DIALECT, { ...relay, baseUrl: "http://127.0.0.1:41234/v1/chat" }],
  [PI_DIALECT, { ...relay, baseUrl: "http://127.0.0.1:0/v1" }],
  [PI_DIALECT, { ...relay, capability: "c".repeat(43) }], // a capability must never reach the VM
  [PI_DIALECT, { ...relay, extra: true }],
  [OMP_DIALECT, relay], // OMP has no isolation flags to keep a provider override contained
] as const)("S7 %s relay %j is refused before spawn", async (dialect, bad) => {
  await expect(
    run(dialect, dialect === PI_DIALECT ? "pi-ok" : "omp-ok", { overrides: { relay: bad } }),
  ).rejects.toThrow("invalid-input");
});

test("S7 OMP retry_fallback_applied mid-run stops the attempt without continuation", async () => {
  const { result, recv } = await run(OMP_DIALECT, "omp-retry-fallback");
  // The prompt was already dispatched, so the stop is an unknown, never a refusal.
  expect(result).toMatchObject({ outcome: "unknown", reason: "profile-drift" });
  expect(recv).toContain("abort_and_restore_queue");
  expect(recv.filter((type) => type === "prompt")).toHaveLength(1);
});

test("S7 model_changed is checked against get_state, not treated as drift by name", async () => {
  const refresh = await run(OMP_DIALECT, "omp-model-refresh");
  expect(refresh.result).toMatchObject({ outcome: "terminal", status: "succeeded" });
  const switched = await run(OMP_DIALECT, "omp-model-switch");
  expect(switched.result).toMatchObject({ outcome: "unknown", reason: "profile-drift" });
  expect(switched.recv).toContain("abort_and_restore_queue");
});

test("S7 OMP pins its event filter, and a dropped event is a response limit", async () => {
  const ok = await run(OMP_DIALECT, "omp-ok");
  const filter = ok.log.find((record) => record.recv?.type === "set_event_filter")?.recv as {
    events?: string[];
  };
  expect(filter.events).toEqual(expect.arrayContaining(["tool_stream_update", "model_changed"]));
  expect(ok.recv.indexOf("set_event_filter")).toBeLessThan(ok.recv.indexOf("prompt"));
  const ignored = await run(OMP_DIALECT, "omp-filter-ignored");
  expect(ignored.result).toMatchObject({ outcome: "refused", reason: "profile-drift" });
  const dropped = await run(OMP_DIALECT, "omp-frame-error");
  expect(dropped.result).toMatchObject({ outcome: "unknown", reason: "response-limit" });
});

test("S7 host tool calls and extension dialogs are refused, host tools answered isError", async () => {
  const omp = await run(OMP_DIALECT, "omp-host-tool");
  expect(omp.result).toMatchObject({ outcome: "unknown", reason: "unexpected-frame" });
  expect(omp.log.find((record) => record.hostToolResult)?.hostToolResult).toMatchObject({
    id: "host_1",
    isError: true,
  });
  const pi = await run(PI_DIALECT, "pi-extension-ui");
  expect(pi.result).toMatchObject({ outcome: "unknown", reason: "unexpected-frame" });
});

test("S7 a local failure after dispatch is unknown and still runs the stop sequence", async () => {
  const { result, recv } = await run(OMP_DIALECT, "omp-host-tool-big-id");
  expect(result).toMatchObject({ outcome: "unknown", reason: "invalid-response" });
  expect(recv).toContain("abort_and_restore_queue");
});

test("S8 message, compaction and warming usage are attributed once and reconcile", async () => {
  const pi = await run(PI_DIALECT, "pi-usage");
  expect(pi.result.usage.map((item) => [item.source, item.usage.totalTokens])).toEqual([
    ["message", 110],
    ["compaction", 40],
    ["cache-warm", 7],
  ]);
  expect(
    pi.result.usage.every((item) => item.attemptId === attemptId && item.sessionId === attemptId),
  ).toBe(true);
  expect(pi.result.reconciliation).toEqual({ observedTokens: 157, reportedTokens: 157 });
  const omp = await run(OMP_DIALECT, "omp-usage");
  expect(omp.result.usage.map((item) => [item.source, item.usage.totalTokens])).toEqual([
    ["message", 60],
    ["cache-warm", 5],
  ]);
  // OMP compaction and advisor usage are invisible on the wire; the gap stays on the record.
  expect(omp.result.reconciliation).toEqual({ observedTokens: 65, reportedTokens: 85 });
});

test("S9 completion frames never settle the remote effect", async () => {
  const pi = await run(PI_DIALECT, "pi-ok");
  expect(pi.result).toMatchObject({
    outcome: "terminal",
    status: "succeeded",
    effect: "unsettled",
  });
  const omp = await run(OMP_DIALECT, "omp-ok");
  expect(omp.result).toMatchObject({
    outcome: "terminal",
    status: "succeeded",
    effect: "unsettled",
    sessionId: "01OMPASSIGNED",
  });
});

test.each([
  [PI_DIALECT, "pi-stop-stop", { outcome: "terminal", status: "succeeded" }],
  [PI_DIALECT, "pi-stop-error", { outcome: "terminal", status: "failed" }],
  [PI_DIALECT, "pi-stop-length", { outcome: "terminal", status: "failed" }],
  [PI_DIALECT, "pi-stop-aborted", { outcome: "terminal", status: "failed" }],
  [PI_DIALECT, "pi-stop-none", { outcome: "terminal", status: "failed" }],
  [PI_DIALECT, "pi-prompt-rejected", { outcome: "terminal", status: "failed" }],
  [PI_DIALECT, "pi-disposition-queued", { outcome: "unknown", reason: "invalid-response" }],
  [OMP_DIALECT, "omp-status-error", { outcome: "terminal", status: "failed" }],
] as const)(
  "S9 %s %s maps to %j; only a clean stop succeeds",
  async (dialect, scenario, expected) => {
    const { result } = await run(dialect, scenario);
    expect(result).toMatchObject(expected);
  },
);

test("S10 transport loss after the marker is unknown and a second call neither spawns nor prompts", async () => {
  const first = await run(PI_DIALECT, "pi-crash");
  expect(first.result).toMatchObject({ outcome: "unknown", reason: "transport" });
  await access(join(first.stateDir, `pi-prompt-${attemptId}.json`));
  const second = await run(PI_DIALECT, "pi-crash", { at: first });
  expect(second.result).toMatchObject({ outcome: "unknown", reason: "transport" });
  expect(second.log.filter((record) => record.start)).toHaveLength(1);
  expect(second.recv.filter((type) => type === "prompt")).toHaveLength(1);
});

test("S10 re-entry with a different prompt or parameters is a state conflict", async () => {
  const first = await run(PI_DIALECT, "pi-crash");
  expect(first.result).toMatchObject({ outcome: "unknown", reason: "transport" });
  for (const overrides of [{ prompt: "Edit another.py." }, { modelId: "other-model" }])
    await expect(run(PI_DIALECT, "pi-crash", { at: first, overrides })).rejects.toThrow(
      "state-conflict",
    );
  expect((await records(first.logFile)).filter((record) => record.start)).toHaveLength(1);
});

test("S11 OMP ready and v1/v2 negotiation", async () => {
  for (const scenario of ["omp-no-ready", "omp-bad-ready"]) {
    const { result, recv } = await run(OMP_DIALECT, scenario);
    expect(result).toMatchObject({ outcome: "refused", reason: "profile-drift" });
    expect(recv).toEqual([]);
  }
  const v1 = await run(OMP_DIALECT, "omp-v1-only");
  expect(v1.result).toMatchObject({ outcome: "terminal", status: "succeeded" });
  expect(v1.recv).not.toContain("negotiate_protocol");
  const v2 = await run(OMP_DIALECT, "omp-chunk-ok");
  expect(v2.result).toMatchObject({ outcome: "terminal", status: "succeeded" });
  expect(v2.recv[0]).toBe("negotiate_protocol");
  const early = await run(OMP_DIALECT, "omp-chunk-before-negotiation");
  expect(early.result).toMatchObject({ outcome: "unknown", reason: "invalid-response" });
});

test("S11 v2 framing starts with the negotiate response, even within the same read", async () => {
  const { child, wire } = wireOn(OMP_DIALECT);
  const id = wire.send({ type: "negotiate_protocol", protocolVersion: 2 });
  const big = { type: "available_commands_update", commands: ["x".repeat(1100 * 1024)] };
  const response = { id, type: "response", command: "negotiate_protocol", success: true };
  child.stdout.write(line(response) + chunkLines(big));
  const deadline = Date.now() + 1000;
  expect(await wire.next(deadline)).toMatchObject({ id, success: true });
  expect(await wire.next(deadline)).toEqual(big);
});

test("S5 a complete line over 1 MiB in a single read is a response limit", async () => {
  const { child, wire } = wireOn(PI_DIALECT);
  child.stdout.write(line({ type: "notice", text: "x".repeat(1100 * 1024) }));
  await expect(wire.next(Date.now() + 500)).rejects.toMatchObject({ reason: "response-limit" });
});

test("S9 stdout pauses on queued frames or bytes and resumes once drained", async () => {
  const deadline = Date.now() + 1000;
  const counted = wireOn(PI_DIALECT);
  counted.child.stdout.write(line({ type: "queue_update" }).repeat(300));
  expect(counted.child.stdout.isPaused()).toBe(true);
  for (let index = 0; index < 200; index++) await counted.wire.next(deadline);
  expect(counted.child.stdout.isPaused()).toBe(false);
  // 40 frames of almost 1 MiB stay under the frame count but over the 32 MiB byte budget.
  const sized = wireOn(PI_DIALECT);
  sized.child.stdout.write(line({ type: "notice", text: "x".repeat(1024 * 1000) }).repeat(40));
  expect(sized.child.stdout.isPaused()).toBe(true);
  for (let index = 0; index < 25; index++) await sized.wire.next(deadline);
  expect(sized.child.stdout.isPaused()).toBe(false);
});

test.each(["pi-usage-flood", "pi-usage-huge"])(
  "S9 %s is bounded as unknown/response-limit",
  async (scenario) => {
    const { result } = await run(PI_DIALECT, scenario);
    expect(result).toMatchObject({ outcome: "unknown", reason: "response-limit" });
  },
);

const big = { type: "notice", level: "info", message: "x".repeat(1100 * 1024) };
const every = (patch: Chunk) => (chunks: Chunk[]) =>
  chunks.map((chunk) => ({ ...chunk, ...patch }));
test.each([
  ["count below 2", chunkLines(big, every({ count: 1 }))],
  ["count above 256", chunkLines(big, every({ count: 300 }))],
  ["byteLength under 1 MiB", chunkLines({ type: "notice", message: "x".repeat(600 * 1024) })],
  [
    "a first index other than 0",
    chunkLines(big, ([first, second, ...rest]) => [second, first, ...rest]),
  ],
  [
    "a later index out of order",
    chunkLines(big, ([first, second, third, ...rest]) => [first, third, second, ...rest]),
  ],
  [
    "non-canonical base64",
    chunkLines(big, ([first, ...rest]) => [
      { ...first, data: String(first?.data).replace(/=+$/, "") },
      ...rest,
    ]),
  ],
  [
    "declared length mismatch",
    chunkLines(big, (chunks) => every({ byteLength: Number(chunks[0]?.byteLength) + 1 })(chunks)),
  ],
  ["payload over 256 KiB", chunkLines(big, undefined, 300 * 1024)],
  [
    "a well-formed chunk nested in the reassembled frame",
    chunkLines({
      ...JSON.parse(chunkLines(big).split("\n")[0] as string),
      padding: "x".repeat(1100 * 1024),
    }),
  ],
  ["empty chunkId", chunkLines(big, every({ chunkId: "" }))],
  [
    "a chunkId change mid-sequence",
    chunkLines(big, (chunks) =>
      chunks.map((chunk, at) => (at === 2 ? { ...chunk, chunkId: "rpc-2" } : chunk)),
    ),
  ],
])("S5 a v2 chunk sequence with %s is invalid-response", async (_, lines) => {
  const { child, wire } = wireOn(OMP_DIALECT);
  const id = wire.send({ type: "negotiate_protocol", protocolVersion: 2 });
  child.stdout.write(line({ id, type: "response", command: "negotiate_protocol", success: true }));
  child.stdout.write(lines);
  const deadline = Date.now() + 500;
  await wire.next(deadline);
  await expect(wire.next(deadline)).rejects.toMatchObject({ reason: "invalid-response" });
});

test.each(["omp-result-noid", "omp-result-wrongid", "omp-result-dup", "omp-result-early"])(
  "S12 uncorrelated completion %s is invalid-response, never terminal",
  async (scenario) => {
    const { result } = await run(OMP_DIALECT, scenario);
    expect(result).toMatchObject({ outcome: "unknown", reason: "invalid-response" });
  },
);

test("S12 run frames and a stale agent_end before the acknowledgement are legal", async () => {
  const { result } = await run(OMP_DIALECT, "omp-stale-agent-end");
  expect(result).toMatchObject({ outcome: "terminal", status: "succeeded" });
});

test("S13 replay paths are inexpressible and a locally handled prompt needs no settle", async () => {
  for (const dialect of [PI_DIALECT, OMP_DIALECT])
    for (const type of [
      "resume",
      "abort_and_deliver_queue",
      "steer_subagent",
      "follow_up",
      "steer",
    ])
      expect(() => encodeCommand(dialect, { type })).toThrow("invalid-input");
  // Parameters are allowlisted per command, so a queued prompt or a forged id is refused too.
  for (const dialect of [PI_DIALECT, OMP_DIALECT]) {
    for (const streamingBehavior of ["steer", "followUp"])
      expect(() =>
        encodeCommand(dialect, { type: "prompt", message: "x", streamingBehavior }),
      ).toThrow("invalid-input");
    expect(() => encodeCommand(dialect, { type: "get_state", id: "forged" })).toThrow(
      "invalid-input",
    );
    expect(() => encodeCommand(dialect, { type: "constructor" })).toThrow("invalid-input");
    expect(encodeCommand(dialect, { type: "get_state" }, "crewmunk-1")).toBe(
      '{"id":"crewmunk-1","type":"get_state"}\n',
    );
  }
  for (const [dialect, scenario] of [
    [PI_DIALECT, "pi-handled"],
    [OMP_DIALECT, "omp-local"],
  ] as const) {
    const { result, elapsed } = await run(dialect, scenario);
    expect(result).toMatchObject({ outcome: "terminal", status: "succeeded", effect: "unsettled" });
    expect(elapsed).toBeLessThan(3000);
  }
});
