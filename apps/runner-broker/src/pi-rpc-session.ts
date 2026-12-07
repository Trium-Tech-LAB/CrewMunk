// SYNTHETIC discovery fixture for the Pi and Oh My Pi RPC dialects. It is not wired into
// main.ts or any profile registry, and nothing here admits, budgets or qualifies a profile.
import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import {
  BrokerRefusal,
  claimDispatch,
  existingDispatch,
  inStateDir,
  object,
  validUuid,
} from "./opencode-session.js";

export const PI_DIALECT = "pi-rpc@745338811405";
export const OMP_DIALECT = "omp-rpc@bf6aa0bc80";
type Dialect = typeof PI_DIALECT | typeof OMP_DIALECT;

const intentFormat = "crewmunk-pi-intention/v1";
const dispatchFormat = "crewmunk-pi-dispatch/v1";
const policyId = "synthetic-no-host-effects/v1";
export const maxFrameBytes = 1024 * 1024; // physical frame, LF included
const maxReassembledBytes = 64 * 1024 * 1024;
const chunkPayloadBytes = 256 * 1024; // the pinned rpc-frame.ts bounds
const maxChunks = Math.ceil(maxReassembledBytes / chunkPayloadBytes);
// stdout pauses at either bound. The pause lands after the current read, so the queue can
// exceed them by one read (64 KiB) plus one reassembled frame (64 MiB), and no more.
const maxPendingFrames = 256;
const maxPendingBytes = 32 * 1024 * 1024;
const maxUsageKeys = 1024;
const maxUsageBytes = 4096; // per retained usage object, serialized
const graceMs = 1500;

// Command type -> the only parameters it may carry. `prompt` has no `streamingBehavior`, so
// neither dialect can queue a steer or follow-up, and only `host_tool_result` names its `id`.
const commands: Record<Dialect, Record<string, readonly string[]>> = {
  [PI_DIALECT]: {
    get_state: [],
    prompt: ["message"],
    clear_queue: [],
    abort: [],
    abort_retry: [],
    get_session_stats: [],
  },
  // Plain `abort` is absent on purpose: it drains stranded steers into a fresh turn.
  [OMP_DIALECT]: {
    negotiate_protocol: ["protocolVersion"],
    set_event_filter: ["events"],
    set_cache_warming: ["mode"],
    set_auto_retry: ["enabled"],
    open_session: ["sessionDir", "provider", "modelId"],
    get_state: [],
    prompt: ["message"],
    abort_and_restore_queue: [],
    get_subagents: [],
    cancel_subagent: ["subagentId"],
    get_session_stats: [],
    host_tool_result: ["id", "isError", "result"],
  },
};

const common = [
  "agent_start",
  "agent_end",
  "turn_start",
  "turn_end",
  "message_start",
  "message_update",
  "message_end",
  "tool_execution_start",
  "tool_execution_update",
  "tool_execution_end",
  "queue_update",
  "auto_retry_start",
  "auto_retry_end",
];
// OMP session events (AgentSessionEvent at the pin) the adapter accepts.
const ompSessionEvents = [
  ...common,
  "tool_stream_update",
  "auto_compaction_start",
  "auto_compaction_end",
  "manual_compaction_start",
  "manual_compaction_end",
  "cache_warming_start",
  "cache_warming_end",
  "retry_fallback_succeeded",
  "model_changed", // emitted by open_session and metadata refreshes; get_state decides drift
  "thinking_level_changed",
  "config_warnings_changed",
  "advisor_cost_changed",
  "advisor_yielded",
  "todo_reminder",
  "todo_auto_clear",
  "irc_message",
  "notice",
  "goal_updated",
];
const driftEvents = new Set(["retry_fallback_applied"]);
// Pinned with set_event_filter, so OMP drops session events added after the pin. Refused
// kinds stay listed so they still stop the attempt instead of vanishing.
const ompEventFilter = [...ompSessionEvents, ...driftEvents, "ttsr_triggered"];
// Any other inbound type stops the attempt (see `observe`).
const events: Record<Dialect, ReadonlySet<string>> = {
  [PI_DIALECT]: new Set([
    ...common,
    "agent_settled",
    "entry_appended",
    "session_info_changed",
    "thinking_level_changed",
    "compaction_start",
    "compaction_end",
    "summarization_retry_scheduled",
    "summarization_retry_attempt_start",
    "summarization_retry_finished",
    "extension_error",
  ]),
  [OMP_DIALECT]: new Set([
    ...ompSessionEvents,
    // Frames outside the session subscription, which set_event_filter does not touch.
    "prompt_result",
    "session_settled",
    "available_commands_update",
    "host_tool_cancel",
    "extension_error",
    "command_output",
    "session_info_update",
    "config_update",
  ]),
};

type Frame = Record<string, unknown>;
type UnknownReason =
  | "deadline"
  | "transport"
  | "invalid-response"
  | "response-limit"
  | "descendants-unverified";
type StopReason = "profile-drift" | "unexpected-frame" | "aborted";
type Outcome =
  | { outcome: "terminal"; status: "succeeded" | "failed" | "interrupted" }
  | { outcome: "unknown"; reason: UnknownReason | StopReason }
  | { outcome: "refused"; reason: StopReason };

class WireFault extends Error {
  constructor(readonly reason: UnknownReason) {
    super(reason);
  }
}

class Stop extends Error {
  constructor(readonly reason: StopReason) {
    super(reason);
  }
}

/** Refuses locally, before any byte is written, every command or parameter off the allowlist. */
export function encodeCommand(dialect: Dialect, command: Frame, id?: string) {
  const table = commands[dialect];
  const type = command.type;
  const allowed = typeof type === "string" && table && Object.hasOwn(table, type) && table[type];
  if (!allowed || Object.keys(command).some((key) => key !== "type" && !allowed.includes(key)))
    throw new BrokerRefusal("invalid-input");
  const line = `${JSON.stringify(id === undefined ? command : { id, ...command })}\n`;
  if (Buffer.byteLength(line) > maxFrameBytes) throw new BrokerRefusal("invalid-input");
  return line;
}

const strictUtf8 = new TextDecoder("utf-8", { fatal: true });

export class Wire {
  readonly sent: Frame[] = [];
  #v2 = false;
  #negotiation?: string;
  #frames: { frame: Frame; bytes: number }[] = [];
  #pendingBytes = 0;
  #buffer = Buffer.alloc(0);
  #chunk?: { id: string; count: number; byteLength: number; parts: Buffer[]; size: number };
  #fault?: WireFault;
  #wake?: () => void;
  #poked = false;
  #seq = 0;

  constructor(
    readonly child: ChildProcess,
    readonly dialect: Dialect,
  ) {
    child.stdout?.on("data", (chunk: Buffer) => this.#read(chunk));
    child.stdout?.on("end", () => this.#fail("transport"));
    child.stdin?.on("error", () => this.#fail("transport"));
    child.on("error", () => this.#fail("transport"));
  }

  send(command: Frame) {
    // A host_tool_result answers the harness's id; every other command carries a broker id.
    const id = command.type === "host_tool_result" ? undefined : `crewmunk-${++this.#seq}`;
    const line = encodeCommand(this.dialect, command, id);
    if (command.type === "negotiate_protocol") this.#negotiation = id;
    if (this.#fault || !this.child.stdin?.writable) throw new WireFault("transport");
    this.sent.push(command);
    this.child.stdin.write(line);
    return id;
  }

  poke() {
    this.#poked = true;
    this.#wake?.();
  }

  /** Next frame in arrival order, `undefined` after `poke`, or the wire fault. */
  async next(deadline: number): Promise<Frame | undefined> {
    for (;;) {
      const queued = this.#frames.shift();
      if (queued) {
        this.#pendingBytes -= queued.bytes;
        if (
          this.#frames.length < maxPendingFrames / 2 &&
          this.#pendingBytes < maxPendingBytes / 2 &&
          this.child.stdout?.isPaused()
        )
          this.child.stdout.resume();
        return queued.frame;
      }
      if (this.#fault) throw this.#fault;
      if (this.#poked) {
        this.#poked = false;
        return undefined;
      }
      const left = deadline - Date.now();
      if (left <= 0) throw new WireFault("deadline");
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left);
        this.#wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      this.#wake = undefined;
    }
  }

  #fail(reason: UnknownReason) {
    this.#fault ??= new WireFault(reason);
    this.#wake?.();
  }

  #read(chunk: Buffer) {
    if (this.#fault) return;
    let data = this.#buffer.length ? Buffer.concat([this.#buffer, chunk]) : chunk;
    for (let at = data.indexOf(0x0a); at !== -1; at = data.indexOf(0x0a)) {
      if (at >= maxFrameBytes) return this.#fail("response-limit");
      this.#line(data.subarray(0, at), true);
      if (this.#fault) return;
      data = data.subarray(at + 1);
    }
    if (data.length >= maxFrameBytes) return this.#fail("response-limit");
    this.#buffer = Buffer.from(data);
  }

  // Records split on LF only: U+2028/U+2029 inside a JSON string never end a frame.
  #line(bytes: Buffer, physical: boolean) {
    let frame: Frame | undefined;
    try {
      frame = object(JSON.parse(strictUtf8.decode(bytes)));
    } catch {
      return this.#fail("invalid-response");
    }
    if (!frame || typeof frame.type !== "string") return this.#fail("invalid-response");
    if (frame.type === "rpc_chunk")
      return physical ? this.#reassemble(frame) : this.#fail("invalid-response");
    if (this.#chunk) return this.#fail("invalid-response"); // interrupted chunk sequence
    // The server switches to v2 right after writing this response, so switch here, before
    // the rest of the same read is parsed.
    if (frame.type === "response" && frame.id === this.#negotiation && frame.success === true)
      this.#v2 = true;
    this.#frames.push({ frame, bytes: bytes.length });
    this.#pendingBytes += bytes.length;
    if (this.#frames.length >= maxPendingFrames || this.#pendingBytes >= maxPendingBytes)
      this.child.stdout?.pause();
    this.#wake?.();
  }

  #reassemble(frame: Frame) {
    const { chunkId, index, count, byteLength, data } = frame;
    if (
      !this.#v2 ||
      typeof chunkId !== "string" ||
      chunkId.length === 0 ||
      chunkId.length > 128 ||
      typeof data !== "string" ||
      !Number.isSafeInteger(index) ||
      !Number.isSafeInteger(count) ||
      !Number.isSafeInteger(byteLength) ||
      (count as number) < 2 ||
      (count as number) > maxChunks ||
      (byteLength as number) < maxFrameBytes ||
      (byteLength as number) > maxReassembledBytes
    )
      return this.#fail("invalid-response");
    const open = this.#chunk;
    if (
      open
        ? open.id !== chunkId ||
          open.count !== count ||
          open.byteLength !== byteLength ||
          open.parts.length !== index
        : index !== 0
    )
      return this.#fail("invalid-response");
    const bytes = Buffer.from(data, "base64");
    if (bytes.toString("base64") !== data || bytes.length > chunkPayloadBytes)
      return this.#fail("invalid-response");
    const state = open ?? {
      id: chunkId,
      count: count as number,
      byteLength: byteLength as number,
      parts: [],
      size: 0,
    };
    this.#chunk = state;
    state.parts.push(bytes);
    state.size += bytes.length;
    if (state.size > state.byteLength) return this.#fail("response-limit");
    if (state.parts.length < state.count) return;
    this.#chunk = undefined;
    if (state.size !== state.byteLength) return this.#fail("invalid-response");
    this.#line(Buffer.concat(state.parts), false);
  }
}

export type PiFamilyInput = {
  stateDir: string;
  attemptId: string;
  capsuleId: string;
  dialect: Dialect;
  provider: string;
  modelId: string;
  prompt: string;
  /** The isolated harness settings this attempt is pinned to. */
  settings: Record<string, unknown>;
  deadlineMs: number;
  /** Pi only: the guest bridge in front of the trusted-host relay; no credential enters the VM. */
  relay?: { baseUrl: string };
};

// Matches the relay's completion bound (quality/e4/go-usage.mjs GO_RELAY_LIMITS.completion).
const RELAY_MAX_TOKENS = 512;
// The guest bridge accepts only this fixed value; the host bridge adds the real capability.
const RELAY_PLACEHOLDER_KEY = "crewmunk-relay-placeholder";
function validRelay(value: unknown) {
  const relay = object(value);
  const port = Number(
    typeof relay?.baseUrl === "string" &&
      /^http:\/\/127\.0\.0\.1:(\d{1,5})\/v1$/.exec(relay.baseUrl)?.[1],
  );
  return relay !== undefined && Object.keys(relay).length === 1 && port >= 1 && port <= 65535;
}

export type SpawnSpec = { command: string; args: string[] };

export type UsageObservation = {
  attemptId: string;
  sessionId: string | undefined;
  source: "message" | "compaction" | "cache-warm";
  usage: Record<string, unknown>;
};

function parseInput(value: unknown): PiFamilyInput {
  const record = object(value);
  const text = (field: unknown, max: number) =>
    typeof field === "string" &&
    field.trim().length > 0 &&
    !/[\p{Cc}\p{Cs}]/u.test(field) &&
    Buffer.byteLength(field) <= max;
  if (
    !record ||
    Object.keys(record).length !== ("relay" in record ? 10 : 9) ||
    ("relay" in record && (record.dialect !== PI_DIALECT || !validRelay(record.relay))) ||
    typeof record.stateDir !== "string" ||
    !isAbsolute(record.stateDir) ||
    record.stateDir.includes("\0") ||
    !validUuid(record.attemptId) ||
    !validUuid(record.capsuleId) ||
    (record.dialect !== PI_DIALECT && record.dialect !== OMP_DIALECT) ||
    !text(record.provider, 100) ||
    !text(record.modelId, 200) ||
    typeof record.prompt !== "string" ||
    !record.prompt.trim() ||
    Buffer.byteLength(record.prompt) > 8192 ||
    !object(record.settings) ||
    !Number.isSafeInteger(record.deadlineMs) ||
    (record.deadlineMs as number) < 1 ||
    (record.deadlineMs as number) > 600_000
  )
    throw new BrokerRefusal("invalid-input");
  return record as PiFamilyInput;
}

function pinnedArgv(input: PiFamilyInput, sessionKey: string) {
  return input.dialect === PI_DIALECT
    ? [
        "--mode",
        "rpc",
        "--offline",
        "--no-extensions",
        "--no-skills",
        "--no-prompt-templates",
        "--no-mcp",
        "--no-context-files", // no AGENTS.md or CLAUDE.md discovery from the attempt's tree
        "--tools",
        "read,edit", // witness-edit policy: no bash, no free write
        "--thinking",
        "off", // Pi still sends reasoning_effort "low"; the relay bounds reasoning in max_tokens
        "--provider",
        input.provider,
        "--model",
        input.modelId,
        "--session-dir",
        join(input.stateDir, `pi-sessions-${input.attemptId}`),
        "--session-id",
        sessionKey,
      ]
    : ["--mode", "rpc", "--no-ui"];
}

// Pi idle cache warming cannot be disabled over RPC, so the settings must already pin it off.
// OMP's key is `providers.cacheWarming`, which set_cache_warming also pins per session.
// The settings must be exactly these: any other key could enable extensions, MCP, skills or a
// provider override, and OMP has no isolation flags to undo that.
const PINNED_SETTINGS = {
  [PI_DIALECT]: JSON.stringify({ cacheWarming: "off", enableInstallTelemetry: false }),
  [OMP_DIALECT]: JSON.stringify({ providers: { cacheWarming: "off" } }),
};
function settingsDrift(input: PiFamilyInput) {
  return JSON.stringify(input.settings) !== PINNED_SETTINGS[input.dialect];
}

// Where the pinned sources put usage. Retry and advisor frames carry none, and OMP's
// CompactionResult has none, so those costs show only in get_session_stats.
function reportedUsage(frame: Frame): [UsageObservation["source"], unknown] | undefined {
  const type = frame.type as string;
  // Pi updates have a top-level `usage`; OMP updates carry the partial `message`.
  if (type.startsWith("message_")) return ["message", frame.usage ?? object(frame.message)?.usage];
  if (type === "compaction_end") return ["compaction", object(frame.result)?.usage];
  if (type === "cache_warming_end") return ["cache-warm", frame.usage];
  const entry = object(frame.entry); // Pi's cache warmer appends a UsageEntry
  if (type === "entry_appended" && entry?.type === "usage" && entry.kind === "cache_warm")
    return ["cache-warm", entry.usage];
}

function tokens(usage: Record<string, unknown>) {
  if (typeof usage.totalTokens === "number") return usage.totalTokens;
  return ["input", "output", "cacheRead", "cacheWrite"].reduce(
    (sum, key) => sum + (typeof usage[key] === "number" ? (usage[key] as number) : 0),
    0,
  );
}

function groupAlive(pgid: number) {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return object(error)?.code === "EPERM";
  }
}

async function until(check: () => boolean, ms: number) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() >= end) return false;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return true;
}

/**
 * Orderly stop: stdin EOF, wait for exit, then signal the process group. Terminal outcomes
 * require the whole group to be gone without the broker having to kill a survivor.
 */
async function shutdown(child: ChildProcess) {
  const pgid = child.pid;
  // Keep draining (and discarding) stdout so a harness blocked on backpressure can exit.
  child.stdout?.removeAllListeners("data").resume();
  child.stdin?.end();
  const gone = () => child.exitCode !== null || child.signalCode !== null;
  if (pgid === undefined) return { clean: true };
  const exited = await until(gone, graceMs);
  if (!exited) {
    for (const signal of ["SIGTERM", "SIGKILL"] as const) {
      try {
        process.kill(-pgid, signal);
      } catch {}
      if (await until(gone, graceMs)) break;
    }
  }
  // Zombies awaiting reaping can briefly keep the group visible.
  const clean = exited && (await until(() => !groupAlive(pgid), 500));
  if (!clean) {
    try {
      process.kill(-pgid, "SIGKILL");
    } catch {}
    await until(() => !groupAlive(pgid), graceMs);
  }
  return { clean };
}

export async function runPiFamilyFixture(
  value: unknown,
  spawnSpec: SpawnSpec,
  options: { signal?: AbortSignal } = {},
) {
  const input = parseInput(value);
  const pi = input.dialect === PI_DIALECT;
  const sessionKey = pi ? input.attemptId : join(input.stateDir, `omp-session-${input.attemptId}`);
  const argv = [...spawnSpec.args, ...pinnedArgv(input, sessionKey)];
  const parametersSha256 = createHash("sha256")
    .update(
      JSON.stringify([
        intentFormat,
        input.dialect,
        input.attemptId,
        input.capsuleId,
        sessionKey,
        input.provider,
        input.modelId,
        spawnSpec.command,
        argv,
        JSON.stringify(input.settings),
        input.relay?.baseUrl ?? null,
        policyId,
      ]),
    )
    .digest("hex");
  const identity = { operation: "pi-family-fixture", dialect: input.dialect, sessionKey };
  if (settingsDrift(input)) return { ...identity, outcome: "refused", reason: "profile-drift" };
  const aborted = () => options.signal?.aborted === true;
  if (aborted()) return { ...identity, outcome: "refused", reason: "aborted" };

  const intent = JSON.stringify({
    format: intentFormat,
    attemptId: input.attemptId,
    dialect: input.dialect,
    sessionKey,
    parametersSha256,
  });
  const markerFile = join(input.stateDir, `pi-prompt-${input.attemptId}.json`);
  const marker = JSON.stringify({
    format: dispatchFormat,
    attemptId: input.attemptId,
    parametersSha256,
    promptSha256: createHash("sha256").update(input.prompt).digest("hex"),
  });
  const dispatched = inStateDir(input, (dir) => {
    claimDispatch(join(input.stateDir, `pi-${input.attemptId}.json`), intent, dir);
    return existingDispatch(markerFile, marker);
  });
  // A dispatched prompt is never written again: only its uncertainty is reported.
  if (dispatched)
    return { ...identity, outcome: "unknown", reason: "transport", effect: "unsettled" };

  // An empty per-attempt HOME holding only the pinned settings, so the harness reads neither
  // the owner's ~/.pi or ~/.omp credentials and settings nor a .env from the broker's cwd.
  const home = join(input.stateDir, `pi-home-${input.attemptId}`);
  const settingsFile = join(home, pi ? ".pi/agent/settings.json" : ".omp/agent/config.yml");
  inStateDir(input, () => {
    mkdirSync(dirname(settingsFile), { recursive: true, mode: 0o700 });
    writeFileSync(settingsFile, JSON.stringify(input.settings), { mode: 0o600 }); // JSON is YAML
    if (input.relay)
      writeFileSync(
        join(home, ".pi/agent/models.json"),
        JSON.stringify({
          providers: {
            [input.provider]: {
              baseUrl: input.relay.baseUrl,
              apiKey: RELAY_PLACEHOLDER_KEY,
              modelOverrides: { [input.modelId]: { maxTokens: RELAY_MAX_TOKENS } },
            },
          },
        }),
        { mode: 0o600 },
      );
  });
  const child = spawn(spawnSpec.command, argv, {
    cwd: home,
    detached: true, // own process group, so descendants can be checked and signalled
    stdio: ["pipe", "pipe", "ignore"],
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      ...(pi ? { PI_OFFLINE: "1" } : { PI_NO_TITLE: "1" }),
    },
  });
  const wire = new Wire(child, input.dialect);
  const deadline = Date.now() + input.deadlineMs;
  const usage = new Map<string, UsageObservation>();
  const withdrawn: unknown[] = [];
  let sessionId: string | undefined;
  let promptId: string | undefined;
  let prompted = false;
  let acknowledged = false;
  let stopping = false;
  let settled = false;
  let settledAborted = false;
  let lastStopReason: unknown;
  let promptResult: Frame | undefined;
  let messageSeq = 0;
  let modelChanged = false;
  const onAbort = () => wire.poke();
  options.signal?.addEventListener("abort", onAbort);

  function observe(frame: Frame) {
    const type = frame.type as string;
    if (driftEvents.has(type)) throw new Stop("profile-drift");
    // OMP dropped an event that did not fit the transport, so the observations are incomplete.
    if (type === "rpc_frame_error" && !pi) throw new WireFault("response-limit");
    if (!events[input.dialect].has(type)) {
      if (type === "host_tool_call" && !pi && typeof frame.id === "string")
        wire.send({
          type: "host_tool_result",
          id: frame.id,
          isError: true,
          result: { content: [{ type: "text", text: "Refused by the Crewmunk broker" }] },
        });
      throw new Stop("unexpected-frame");
    }
    if (type === "model_changed") modelChanged = true;
    const message = object(frame.message);
    if (type === "message_start") messageSeq++;
    const [source, value] = reportedUsage(frame) ?? [];
    const reported = object(value);
    if (reported && source) {
      if (Buffer.byteLength(JSON.stringify(reported)) > maxUsageBytes)
        throw new WireFault("response-limit");
      // Cumulative per message: update and end share OMP's messageId, or Pi's start count.
      // responseId is never a key, since only message_end carries it.
      const key =
        source === "message"
          ? `message:${typeof frame.messageId === "string" ? frame.messageId : messageSeq}`
          : `${source}:${usage.size}`;
      usage.set(key, { attemptId: input.attemptId, sessionId, source, usage: reported });
      if (usage.size > maxUsageKeys) throw new WireFault("response-limit");
    }
    if (type === "message_end" && message?.role === "assistant")
      lastStopReason = message.stopReason;
    if (pi) {
      if (type === "agent_settled") {
        settled = true;
        settledAborted = frame.aborted === true;
      }
      return;
    }
    if (type === "prompt_result") {
      // promptId is only known from the response, so an early result fails the id check.
      if (promptResult || frame.id === undefined || frame.id !== promptId)
        throw new WireFault("invalid-response");
      promptResult = frame;
      if (frame.sessionSettled === true) settled = true;
    }
    if (type === "session_settled" && promptResult) settled = true;
  }

  // An abort before dispatch refuses; after dispatch the drive loop runs the stop sequence.
  async function next(by: number) {
    const frame = await wire.next(by);
    if (!frame && !prompted && aborted()) throw new Stop("aborted");
    return frame;
  }

  async function request(command: Frame, by = deadline) {
    const id = wire.send(command);
    for (;;) {
      const frame = await next(by);
      if (!frame) continue;
      if (frame.type !== "response") observe(frame);
      else if (frame.id === id) return frame;
      else throw new WireFault("invalid-response");
    }
  }

  async function abortSequence(by: number) {
    stopping = true;
    // abort_bash is never sent: in both dialects it only cancels RPC `bash` commands.
    if (pi) {
      // Pi abort() stops the agent, its tools and retries; abort_retry also cancels a late one.
      withdrawn.push((await request({ type: "clear_queue" }, by)).data);
      for (const type of ["abort", "abort_retry"]) await request({ type }, by);
      return;
    }
    // A non-empty restore detaches running bash into a background job that no RPC command
    // cancels; session_settled then waits for it, so the attempt ends unknown, never terminal.
    withdrawn.push((await request({ type: "abort_and_restore_queue" }, by)).data);
    const listed = object((await request({ type: "get_subagents" }, by)).data)?.subagents;
    for (const subagent of Array.isArray(listed) ? listed : []) {
      const subagentId = object(subagent)?.id;
      if (typeof subagentId === "string")
        await request({ type: "cancel_subagent", subagentId }, by);
    }
  }

  async function preflight() {
    const expect = (frame: Frame) => {
      if (frame.success !== true) throw new Stop("profile-drift");
      return object(frame.data) ?? {};
    };
    if (!pi) {
      const ready = await next(deadline);
      const versions = ready?.supportedProtocolVersions;
      if (
        ready?.type !== "ready" ||
        ready.protocolVersion !== 1 ||
        !Array.isArray(versions) ||
        !versions.includes(1) ||
        ready.maxFrameBytes !== maxFrameBytes
      )
        throw new Stop("profile-drift");
      if (versions.includes(2)) {
        expect(await request({ type: "negotiate_protocol", protocolVersion: 2 }));
      }
      const filter = expect(await request({ type: "set_event_filter", events: ompEventFilter }));
      if (JSON.stringify(filter.events) !== JSON.stringify(ompEventFilter))
        throw new Stop("profile-drift");
      if (expect(await request({ type: "set_cache_warming", mode: "off" })).mode !== "off")
        throw new Stop("profile-drift");
      expect(await request({ type: "set_auto_retry", enabled: false }));
      const opened = expect(
        await request({
          type: "open_session",
          sessionDir: sessionKey,
          provider: input.provider,
          modelId: input.modelId,
        }),
      );
      // A vetoed switch keeps the startup session; a resumed one carries an old transcript.
      if (
        opened.cancelled !== false ||
        opened.resumed !== false ||
        typeof opened.sessionId !== "string"
      )
        throw new Stop("profile-drift");
      sessionId = opened.sessionId;
    }
    const state = await expectModel();
    if (state.sessionId !== (pi ? sessionKey : sessionId)) throw new Stop("profile-drift");
    sessionId = state.sessionId as string;
  }

  async function expectModel() {
    modelChanged = false;
    const response = await request({ type: "get_state" });
    const state = object(response.data);
    const model = object(state?.model);
    if (
      response.success !== true ||
      !state ||
      model?.provider !== input.provider ||
      model.id !== input.modelId
    )
      throw new Stop("profile-drift");
    return state;
  }

  async function confirmSettled() {
    if (!pi) return true;
    const state = object((await request({ type: "get_state" })).data);
    return state?.isStreaming === false && state.pendingMessageCount === 0;
  }

  async function drive(): Promise<Outcome> {
    await preflight();
    if (aborted()) throw new Stop("aborted");
    const owned = inStateDir(input, (dir) => claimDispatch(markerFile, marker, dir));
    if (!owned) return { outcome: "unknown", reason: "transport" };
    prompted = true;
    const ack = await request({ type: "prompt", message: input.prompt });
    promptId = ack.id as string;
    acknowledged = true;
    if (ack.success !== true) return { outcome: "terminal", status: "failed" };
    const data = object(ack.data) ?? {};
    // A locally handled prompt starts no run, so there is nothing to settle.
    if (pi ? data.disposition === "handled" : data.agentInvoked === false)
      return { outcome: "terminal", status: "succeeded" };
    if (pi && data.disposition !== "started") throw new WireFault("invalid-response");
    for (;;) {
      if (options.signal?.aborted && !stopping) await abortSequence(deadline);
      if (modelChanged && !stopping) await expectModel();
      if (settled) {
        if (await confirmSettled()) break;
        settled = false;
      }
      const frame = await wire.next(deadline);
      if (frame?.type === "response") throw new WireFault("invalid-response");
      if (frame) observe(frame);
    }
    if (pi)
      return {
        outcome: "terminal",
        // Only a clean final stop succeeds; error, length, no message or unknown values fail.
        status: settledAborted ? "interrupted" : lastStopReason === "stop" ? "succeeded" : "failed",
      };
    const status = promptResult?.status;
    return {
      outcome: "terminal",
      status:
        status === "completed" ? "succeeded" : status === "aborted" ? "interrupted" : "failed",
    };
  }

  let outcome: Outcome;
  let reconciliation: { observedTokens: number; reportedTokens: unknown } | undefined;
  try {
    outcome = await drive();
    if (outcome.outcome === "terminal" && acknowledged) {
      const stats = object((await request({ type: "get_session_stats" })).data);
      reconciliation = {
        observedTokens: [...usage.values()].reduce((sum, item) => sum + tokens(item.usage), 0),
        reportedTokens: object(stats?.tokens)?.total,
      };
    }
  } catch (error) {
    // Once the prompt is written, no stop or local failure can claim that nothing happened.
    if (error instanceof WireFault) outcome = { outcome: "unknown", reason: error.reason };
    else if (error instanceof Stop)
      outcome = { outcome: prompted ? "unknown" : "refused", reason: error.reason } as Outcome;
    else if (prompted) outcome = { outcome: "unknown", reason: "invalid-response" };
    else {
      await shutdown(child);
      throw error;
    }
    if (prompted && !stopping) await abortSequence(Date.now() + graceMs).catch(() => undefined);
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
  }
  const { clean } = await shutdown(child);
  if (!clean && outcome.outcome !== "unknown")
    outcome = { outcome: "unknown", reason: "descendants-unverified" };
  return {
    ...identity,
    sessionId,
    ...outcome,
    // A completion frame never settles a remote effect.
    effect: "unsettled" as const,
    withdrawn,
    usage: [...usage.values()],
    ...(reconciliation && { reconciliation }),
    commandsSent: wire.sent.map((frame) => frame.type),
  };
}
