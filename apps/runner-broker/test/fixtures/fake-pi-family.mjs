// SYNTHETIC scripted stand-in for `pi --mode rpc` and `omp --mode rpc`. Written by Crewmunk
// from the documented wire protocol at the pinned SHAs; no upstream code. No network, no model.
// argv: <pi|omp> <scenario> <log file> ...pinned harness argv
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const [dialect, scenario, logFile, ...argv] = process.argv.slice(2);
const log = (record) => appendFileSync(logFile, `${JSON.stringify(record)}\n`);
const write = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`);
const ok = (command, data = {}) =>
  write({ id: command.id, type: "response", command: command.type, success: true, data });
const flag = (name) => argv[argv.indexOf(name) + 1];
const children = new Map();
const pad = (bytes) => "x".repeat(bytes);
// OMP starts on its default model; open_session then selects the requested one.
let model =
  dialect === "pi"
    ? { provider: flag("--provider"), id: flag("--model") }
    : { provider: "default", id: "default-model" };
let sessionId = dialect === "pi" ? flag("--session-id") : undefined;
let queue = [];
let streaming = false;
let promptId;
let resultSent = false;
let settledSent = false;
let v2 = false;
let statsTotal = 0;

// Where each harness reads its user settings under HOME (Pi settings.json, OMP config.yml).
const settingsFile = `${process.env.HOME}/${dialect === "pi" ? ".pi/agent/settings.json" : ".omp/agent/config.yml"}`;
let settings;
try {
  settings = JSON.parse(readFileSync(settingsFile, "utf8"));
} catch {}
const env = Object.keys(process.env).sort();
log({
  start: argv,
  scenario,
  pid: process.pid,
  env,
  home: process.env.HOME,
  cwd: process.cwd(),
  settings,
});

function job(name) {
  const child = spawn("sleep", ["30"], { stdio: "ignore" });
  children.set(name, child);
  log({ spawned: name, pid: child.pid });
}

async function kill(name, by) {
  const child = children.get(name);
  if (!child) return;
  children.delete(name);
  if (child.exitCode === null && child.signalCode === null) {
    const exit = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGKILL");
    await exit;
  }
  log({ killed: name, by });
}

function chunked(frame) {
  const bytes = Buffer.from(JSON.stringify(frame));
  const size = 256 * 1024; // upstream RPC_CHUNK_PAYLOAD_BYTES
  const count = Math.ceil(bytes.length / size);
  return Array.from({ length: count }, (_, index) => ({
    type: "rpc_chunk",
    chunkId: "rpc-1",
    index,
    count,
    byteLength: bytes.length,
    data: bytes.subarray(index * size, (index + 1) * size).toString("base64"),
  }));
}

function settlePi(aborted) {
  streaming = false;
  write({ type: "agent_end", messages: [], willRetry: false });
  write({ type: "agent_settled", aborted });
}

function promptResult(status, sessionSettled, id = promptId) {
  resultSent = true;
  write({
    type: "prompt_result",
    ...(id !== null && { id }),
    agentInvoked: true,
    status,
    sessionSettled,
  });
  if (sessionSettled) settledSent = true;
}

function maybeSessionSettled() {
  if (resultSent && !settledSent && children.size === 0) {
    settledSent = true;
    write({ type: "session_settled" });
  }
}

let messages = 0;
// Pi updates carry a top-level cumulative `usage` and no `message`; OMP updates carry the
// partial `message` and a `messageId` stable from start to end. Only message_end has the
// provider `responseId`.
function usageRun(totals) {
  const messageId = dialect === "omp" ? { messageId: `msg-${++messages}` } : {};
  write({ type: "message_start", ...messageId, message: { role: "assistant" } });
  for (const totalTokens of totals.message)
    write({
      type: "message_update",
      ...messageId,
      ...(dialect === "pi"
        ? { usage: { totalTokens } }
        : { message: { role: "assistant", usage: { totalTokens } } }),
      assistantMessageEvent: { type: "text_delta" },
    });
  write({
    type: "message_end",
    ...messageId,
    message: {
      role: "assistant",
      responseId: `resp-${messages}`,
      stopReason: "stop",
      usage: { totalTokens: totals.message.at(-1) },
    },
  });
}

async function pi(command) {
  if (scenario === "pi-silent") return;
  switch (command.type) {
    case "get_state": {
      const data = {
        model,
        sessionId: scenario === "pi-wrong-session" ? "someone-else" : sessionId,
        // agent_settled arrived, but the state still reports a live run.
        isStreaming: streaming || (scenario === "pi-settled-busy" && promptId !== undefined),
        pendingMessageCount: queue.length,
      };
      if (scenario === "pi-wrong-id") return ok({ ...command, id: "someone-else" }, data);
      if (scenario === "pi-unknown-state")
        return write({
          id: command.id,
          type: "response",
          command: "get_state",
          success: false,
          error: "Unknown command: get_state",
        });
      if (scenario === "pi-model-fallback")
        return ok(command, { ...data, model: { ...model, id: "settings-default" } });
      if (scenario === "pi-oversized") return ok(command, { ...data, padding: pad(1024 * 1024) });
      if (scenario === "pi-non-object") return process.stdout.write("[1,2]\n");
      if (scenario === "pi-bad-utf8") {
        const line = JSON.stringify({
          id: command.id,
          type: "response",
          command: "get_state",
          success: true,
          data: { sessionName: "AB" },
        });
        const bytes = Buffer.from(line);
        const at = bytes.indexOf("AB");
        return process.stdout.write(
          Buffer.concat([
            bytes.subarray(0, at),
            Buffer.from([0xe2, 0x82]),
            bytes.subarray(at + 2),
            Buffer.from("\n"),
          ]),
        );
      }
      if (scenario === "pi-u2028") {
        const bytes = Buffer.from(
          `${JSON.stringify({ id: command.id, type: "response", command: "get_state", success: true, data: { ...data, sessionName: "a b c é" } })}\n`,
        );
        const at = bytes.indexOf(Buffer.from("é")) + 1; // split inside the two-byte sequence
        process.stdout.write(bytes.subarray(0, at));
        await new Promise((resolve) => setTimeout(resolve, 30));
        return process.stdout.write(bytes.subarray(at));
      }
      return ok(command, data);
    }
    case "prompt": {
      if (scenario === "pi-handled") return ok(command, { disposition: "handled" });
      if (scenario === "pi-disposition-queued") return ok(command, { disposition: "queued" });
      if (scenario === "pi-prompt-rejected")
        return write({ id: command.id, type: "response", command: "prompt", success: false });
      ok(command, { disposition: "started" });
      promptId = command.id;
      streaming = true;
      write({ type: "agent_start" });
      if (scenario === "pi-settled-busy") return settlePi(false);
      if (scenario === "pi-extra-response") return ok({ id: "unsolicited", type: "get_state" });
      if (["pi-ok", "pi-u2028", "pi-eof-ignore"].includes(scenario)) {
        for (let index = 0; index < 3000; index++)
          write({ type: "queue_update", steering: [], followUp: [] });
        write({ type: "summarization_retry_scheduled", attempt: 1, maxAttempts: 3, delayMs: 1 });
        write({ type: "summarization_retry_attempt_start", source: "compaction" });
        write({ type: "summarization_retry_finished" });
        usageRun({ message: [3] });
        statsTotal = 3;
        return settlePi(false);
      }
      if (scenario === "pi-usage") {
        usageRun({ message: [101, 105, 110] });
        write({ type: "compaction_start", reason: "threshold" });
        write({
          type: "compaction_end",
          result: { usage: { totalTokens: 40 } },
          aborted: false,
          willRetry: false,
        });
        write({ type: "auto_retry_start", attempt: 1 });
        write({ type: "auto_retry_end", success: true, attempt: 1 });
        // The cache warmer reports a UsageEntry, not a top-level usage.
        const usage = { totalTokens: 7 };
        write({ type: "entry_appended", entry: { type: "usage", kind: "cache_warm", usage } });
        statsTotal = 110 + 40 + 7;
        return settlePi(false);
      }
      if (scenario.startsWith("pi-stop-")) {
        const stopReason = scenario.slice("pi-stop-".length);
        if (stopReason !== "none")
          write({ type: "message_end", message: { role: "assistant", stopReason } });
        return settlePi(false);
      }
      if (scenario === "pi-usage-flood")
        for (let index = 0; index < 1100; index++) usageRun({ message: [1] });
      if (scenario === "pi-usage-huge")
        write({ type: "message_update", usage: { totalTokens: 1, note: pad(8192) } });
      if (scenario === "pi-retry-hang")
        return write({ type: "agent_end", messages: [], willRetry: true });
      if (scenario === "pi-queued") queue = ["queued follow-up"];
      if (scenario === "pi-bash-leak" || scenario === "pi-bash-stuck") {
        job("bash");
        write({ type: "tool_execution_start", toolName: "bash" });
      }
      if (scenario === "pi-extension-ui")
        write({ type: "extension_ui_request", id: "ui-1", method: "confirm" });
      if (scenario === "pi-crash") process.stdout.write("", () => process.exit(3));
      return;
    }
    case "clear_queue": {
      const followUp = queue;
      queue = [];
      return ok(command, { steering: [], followUp });
    }
    case "abort": {
      if (queue.length) {
        log({ delivered: queue });
        queue = [];
        write({ type: "agent_start" });
      }
      // Pi abort() aborts the agent, tool execution included; a stuck tool ignores it.
      if (scenario !== "pi-bash-stuck") await kill("bash", "abort");
      if (streaming) settlePi(true);
      return ok(command);
    }
    case "abort_bash": // only cancels RPC `bash` commands, which the broker never sends
    case "abort_retry":
    case "get_entries":
      return ok(command);
    case "get_session_stats":
      return ok(command, { sessionId, tokens: { total: statsTotal } });
    default:
      return write({
        id: command.id,
        type: "response",
        command: command.type,
        success: false,
        error: `Unknown command: ${command.type}`,
      });
  }
}

async function omp(command) {
  switch (command.type) {
    case "negotiate_protocol":
      if (scenario === "omp-chunk-before-negotiation")
        for (const frame of chunked({ type: "notice", text: pad(1100 * 1024) })) write(frame);
      ok(command, { protocolVersion: 2 });
      v2 = true;
      return;
    case "set_event_filter":
      if (scenario === "omp-filter-ignored") return ok(command, { events: null });
      return ok(command, { events: [...new Set(command.events)], messageUpdates: "full" });
    case "set_cache_warming":
      return ok(command, { mode: scenario === "omp-warming-idle" ? "idle" : command.mode });
    case "set_auto_retry":
      return ok(command);
    case "open_session":
      // Selecting a different model emits model_changed, as set_model does.
      if (model.provider !== command.provider || model.id !== command.modelId)
        write({ type: "model_changed" });
      model = { provider: command.provider, id: command.modelId };
      // An extension veto leaves the startup session active.
      sessionId = scenario === "omp-open-cancelled" ? "01OMPSTARTUP" : "01OMPASSIGNED";
      return ok(command, {
        cancelled: scenario === "omp-open-cancelled",
        resumed: scenario === "omp-open-resumed",
        sessionId,
        sessionFile: `${command.sessionDir}/s.jsonl`,
      });
    case "get_state": {
      const response = {
        id: command.id,
        type: "response",
        command: "get_state",
        success: true,
        data: { model, sessionId, isSettled: !streaming, hasPendingAsyncWork: children.size > 0 },
      };
      if (
        scenario === "omp-chunk-ok" ||
        scenario === "omp-chunk-interleaved" ||
        scenario === "omp-chunk-short"
      ) {
        if (!v2) throw new Error("chunking needs v2");
        const frames = chunked({
          ...response,
          data: { ...response.data, padding: pad(1100 * 1024) },
        });
        if (scenario === "omp-chunk-interleaved")
          frames.splice(1, 0, { ...frames[1], chunkId: "rpc-2" });
        if (scenario === "omp-chunk-short")
          frames.splice(1, frames.length, { type: "queue_update" });
        for (const frame of frames) write(frame);
        return;
      }
      return write(response);
    }
    case "prompt": {
      if (scenario === "omp-local") return ok(command, { agentInvoked: false });
      promptId = command.id;
      if (scenario === "omp-result-early") promptResult("completed", true);
      // A late agent_end from an earlier run is legal and never completes this prompt.
      if (scenario === "omp-stale-agent-end")
        write({ type: "agent_end", messages: [], yielded: true });
      // Admission means an idle turn has started, so run frames precede the acknowledgement.
      streaming = true;
      write({ type: "agent_start" });
      ok(command, { agentInvoked: true });
      if (scenario === "omp-model-switch") model = { ...model, id: "discovered-other" };
      if (["omp-model-refresh", "omp-model-switch"].includes(scenario))
        write({ type: "model_changed" });
      if (
        [
          "omp-ok",
          "omp-v1-only",
          "omp-chunk-ok",
          "omp-model-refresh",
          "omp-model-switch",
          "omp-stale-agent-end",
        ].includes(scenario)
      ) {
        // Documented session events and side channels that a normal run can emit.
        write({ type: "tool_stream_update", toolCallId: "t1" });
        write({ type: "thinking_level_changed", thinkingLevel: "off" });
        write({ type: "config_warnings_changed" });
        write({ type: "todo_reminder", todos: [], attempt: 1, maxAttempts: 1 });
        write({ type: "todo_auto_clear" });
        write({ type: "notice", level: "info", message: "synthetic" });
        write({ type: "goal_updated", goal: null });
        write({ type: "extension_error", extensionPath: "x", event: "tool_call", error: "e" });
        usageRun({ message: [4] });
        statsTotal = 4;
        write({ type: "agent_end", messages: [], yielded: true });
        streaming = false;
        return promptResult("completed", true);
      }
      if (scenario === "omp-usage") {
        usageRun({ message: [50, 60] });
        // OMP CompactionResult carries no usage, and advisor_cost_changed has no fields, so
        // their 20 tokens surface only in get_session_stats.
        write({
          type: "auto_compaction_end",
          action: "context-full",
          result: { summary: "s" },
          aborted: false,
          willRetry: false,
        });
        write({
          type: "cache_warming_end",
          phase: "streaming",
          outcome: "hit",
          usage: { totalTokens: 5 },
        });
        write({ type: "advisor_cost_changed" });
        statsTotal = 60 + 5 + 20;
        write({ type: "agent_end", messages: [], yielded: true });
        streaming = false;
        promptResult("completed", false);
        return maybeSessionSettled();
      }
      if (scenario === "omp-settled-early") {
        write({ type: "session_settled" });
        write({ type: "agent_end", messages: [], yielded: true });
        return promptResult("completed", false);
      }
      if (scenario === "omp-status-error") {
        write({ type: "agent_end", messages: [], yielded: true });
        streaming = false;
        return promptResult("error", true);
      }
      if (scenario === "omp-result-noid") return promptResult("completed", true, null);
      if (scenario === "omp-result-wrongid") return promptResult("completed", true, "someone-else");
      if (scenario === "omp-result-dup") {
        promptResult("completed", false);
        return promptResult("completed", true);
      }
      if (scenario === "omp-aborted-unsettled") return promptResult("aborted", false);
      if (scenario === "omp-queued") queue = [{ text: "queued steer" }];
      if (scenario === "omp-bash-subagent") {
        job("bash");
        job("subagent");
      }
      if (scenario === "omp-bash-detached") {
        queue = [{ text: "queued steer" }];
        job("bash");
      }
      if (scenario === "omp-frame-error")
        write({ type: "rpc_frame_error", eventType: "message_end" });
      if (scenario === "omp-retry-fallback")
        write({ type: "retry_fallback_applied", from: model.id, to: "fallback", role: "default" });
      if (scenario === "omp-host-tool")
        write({
          type: "host_tool_call",
          id: "host_1",
          toolCallId: "t1",
          toolName: "deploy",
          arguments: {},
        });
      if (scenario === "omp-host-tool-big-id") {
        // The call fits one 1 MiB line; the isError answer carrying the same id does not.
        const frame = { type: "host_tool_call", id: "", toolCallId: "t1", toolName: "deploy" };
        write({ ...frame, id: pad(1024 * 1024 - 1 - JSON.stringify(frame).length) });
      }
      return;
    }
    case "abort_and_restore_queue": {
      const steering = queue;
      queue = [];
      // abort({detachTools}) moves running bash into a background job when the restore is
      // non-empty; otherwise the abort kills the tool. session_settled waits for any job.
      if (steering.length && children.has("bash")) log({ detached: "bash" });
      else await kill("bash", "abort");
      ok(command, { steering, followUp: [] });
      if (promptId && !resultSent) promptResult("aborted", false);
      streaming = false;
      return maybeSessionSettled();
    }
    case "abort":
      log({ drained: queue });
      return ok(command);
    case "abort_bash": // only cancels user `bash` commands, never a detached agent job
      return ok(command);
    case "get_subagents":
      return ok(command, {
        subagents: children.has("subagent") ? [{ id: "OmpWorker", status: "running" }] : [],
      });
    case "cancel_subagent": {
      const cancelled = command.subagentId === "OmpWorker" && children.has("subagent");
      await kill("subagent");
      ok(command, { cancelled });
      return maybeSessionSettled();
    }
    case "host_tool_result":
      return log({ hostToolResult: command });
    case "get_entries":
      return ok(command);
    case "get_session_stats":
      return ok(command, { sessionId, tokens: { total: statsTotal } });
    default:
      return write({
        id: command.id,
        type: "response",
        command: command.type,
        success: false,
        error: `Unknown command: ${command.type}`,
      });
  }
}

if (dialect === "omp" && scenario !== "omp-silent") {
  if (scenario === "omp-no-ready") write({ type: "available_commands_update", commands: [] });
  else
    write({
      type: "ready",
      protocolVersion: scenario === "omp-bad-ready" ? 2 : 1,
      supportedProtocolVersions: { "omp-v1-only": [1], "omp-ready-no-v1": [2] }[scenario] ?? [1, 2],
      maxFrameBytes: scenario === "omp-ready-maxframe" ? 2097152 : 1048576,
      maxReassembledFrameBytes: 67108864,
      supportsBashExcludeFromContext: true,
    });
}

// Commands are handled in arrival order, which keeps every scenario deterministic.
let chain = Promise.resolve();
createInterface({ input: process.stdin }).on("line", (line) => {
  const command = JSON.parse(line);
  log({ recv: command });
  chain = chain.then(() => (dialect === "pi" ? pi(command) : omp(command)));
});
process.stdin.on("end", () => {
  chain = chain.then(async () => {
    log({ eof: true });
    // Models a harness that ignores EOF until the broker signals it.
    if (scenario === "pi-eof-ignore") return setInterval(() => {}, 1000);
    // The stuck scenario models a descendant that outlives dispose; the others clean up.
    if (scenario !== "pi-bash-stuck") for (const name of [...children.keys()]) await kill(name);
    process.stdout.write("", () => process.exit(0));
  });
});
