// The worker side of the E4 pilot's per-call authorization (DECISIONS, option B): a private
// Unix socket that the trusted-host driver, the only key holder, connects to. The server never
// sees the key, its path or the relay capability; it only grants or refuses each call.
import { lstat, unlink } from "node:fs/promises";
import { type Server, type Socket, createConnection, createServer } from "node:net";
import { dirname } from "node:path";
import { E3ExtraCheckFamilySchema, canonicalJson } from "@crewmunk/contracts";
import { z } from "zod";
import {
  E9_RECEIPT_FORMAT,
  GO_PILOT_BRIEF_MAX_BYTES,
  GO_PILOT_EXECUTOR_PROTOCOL,
  type GoPilotReport,
  goPilotBrief,
} from "./go-pilot.js";
import type { RecipeExecutor } from "./worker.js";

// Each refusal is a string code; undefined grants.
export type GoPilotCalls = Readonly<{
  authorize(callId: string): Promise<string | undefined>;
  recheck(callId: string): Promise<string | undefined>;
  outcome(callId: string, report: GoPilotReport): Promise<void>;
  // Every granted call without a reported outcome becomes unknown.
  abandon(): Promise<void>;
}>;

// R1: a finished frame at its largest (18 settled calls, the candidate) is about 4.7 KB.
const MAX_FRAME = 8192;
const callId = z.uuid();
// The driver's own correlation ID, echoed in the reply: a reply never matches by call ID alone.
const requestId = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const driverFrame = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("authorize"), callId, requestId }),
  z.strictObject({ type: z.literal("recheck"), callId, requestId }),
  z.strictObject({
    type: z.literal("outcome"),
    callId,
    requestId,
    outcome: z.enum(["settled", "unsent", "unknown"]),
    usage: z.unknown().optional(),
  }),
  // E10 lot 4: a task run's agent may suggest extra checks with its result (parsed by the worker).
  z.strictObject({
    type: z.literal("finished"),
    receipt: z.unknown(),
    extraChecks: z.unknown().optional(),
  }),
  z.strictObject({ type: z.literal("stopped"), reason: z.string().regex(/^[A-Z_]{1,64}$/) }),
]);
const hex = (length: number) => z.string().regex(new RegExp(`^[0-9a-f]{${length}}$`));
// Status and counts only: the driver receipt names no content, key, capability or account.
const driverReceipt = z.looseObject({
  // The host's ledger lot: the worker completes a run only with its own mode's format or e9's.
  format: z.enum(["crewmunk-go-pilot-receipt-v1", "crewmunk-pi-go-receipt-v1", E9_RECEIPT_FORMAT]),
  attemptId: z.uuid(),
  attemptStatus: z.literal("finished"),
  calls: z.array(z.looseObject({ outcome: z.enum(["settled", "unsent", "unknown"]) })).max(18),
  reconciliation: z.looseObject({ consistent: z.literal(true) }),
  // R1: the exported patch's digest, never the patch (R2: at most 20 files and 64 KiB), or null.
  // A receipt from before R1 has none.
  candidate: z
    .strictObject({
      baseSha: hex(40),
      diffSha256: hex(64),
      files: z.int().min(1).max(20),
      bytes: z.int().min(1).max(65536),
    })
    .nullable()
    .optional(),
  // D82: a check run's own result, run by the host in its isolated test sandbox: the test's
  // digest (the run's candidate), its exit code, wall time and the sandbox's resources.
  check: z
    .strictObject({
      parentRunId: z.uuid(),
      family: E3ExtraCheckFamilySchema,
      testSha256: hex(64),
      exitCode: z.int().min(0).max(255),
      durationMs: z.int().min(0).max(7_200_000),
      resources: z.strictObject({
        cpus: z.int().min(1).max(8),
        memoryMiB: z.int().min(64).max(8192),
        network: z.literal("none"),
      }),
    })
    .optional(),
});

type PilotInput = Parameters<RecipeExecutor["run"]>[0];

export function createGoPilotExecutor({ socketPath }: { socketPath: string }) {
  let server: Server | undefined;
  let driver: Socket | undefined;
  let busy = false;

  async function run(input: PilotInput, signal: AbortSignal, effects?: unknown) {
    const calls = effects as GoPilotCalls | undefined;
    if (
      !calls ||
      typeof calls.authorize !== "function" ||
      !input.pins ||
      !Number.isSafeInteger(input.deadline)
    )
      throw new Error("GO_PILOT_EFFECTS_REQUIRED");
    // R1: the task's own brief, whole; admission refuses a longer one, so only a run admitted
    // before that check, or a task without its fields, ends here, before the driver is taken.
    let brief = "";
    try {
      brief = goPilotBrief(input.task);
    } catch {}
    if (!brief || Buffer.byteLength(brief) > GO_PILOT_BRIEF_MAX_BYTES)
      throw new Error("GO_PILOT_BRIEF_INVALID");
    const socket = driver;
    if (!socket || busy || socket.destroyed) throw new Error("GO_PILOT_DRIVER_UNAVAILABLE");
    // Refused before taking the driver: an aborted run must not leave it busy.
    signal.throwIfAborted();
    busy = true;
    const { runId, task, planHash, pins, deadline } = input;
    const write = (frame: Record<string, unknown>) => {
      if (!socket.destroyed) socket.write(`${JSON.stringify(frame)}\n`);
    };
    try {
      return await new Promise<{ text: string; costCents: number; extraChecks?: unknown }>(
        (resolve, reject) => {
          let done = false;
          let work = Promise.resolve();
          let buffer = "";
          const end = (failure: Error | undefined, text?: string, extraChecks?: unknown) => {
            if (done) return;
            done = true;
            signal.removeEventListener("abort", onAbort);
            // Flush a pending abort frame, then close: the driver cancels its attempt on close.
            socket.end(() => socket.destroy());
            // The run ends here: no granted call may stay without a recorded outcome.
            void work
              .then(() => calls.abandon())
              .then(
                () =>
                  failure
                    ? reject(failure)
                    : resolve({
                        text: text ?? "",
                        costCents: 0,
                        ...(extraChecks !== undefined && { extraChecks }),
                      }),
                (error) => reject(failure ?? error),
              );
          };
          const onAbort = () => {
            write({ type: "abort" });
            end(new Error("GO_PILOT_ABORTED"));
          };
          signal.addEventListener("abort", onAbort, { once: true });
          socket.on("close", () => end(new Error("GO_PILOT_DRIVER_LOST")));
          socket.on("error", () => end(new Error("GO_PILOT_DRIVER_LOST")));
          const handle = async (raw: string) => {
            let value: unknown;
            try {
              value = JSON.parse(raw);
            } catch {
              // The parser's message quotes the frame: the run's reason stays a bounded code.
              throw new Error("GO_PILOT_FRAME_INVALID");
            }
            const parsed = driverFrame.safeParse(value);
            if (!parsed.success) throw new Error("GO_PILOT_FRAME_INVALID");
            const frame = parsed.data;
            if (frame.type === "authorize" || frame.type === "recheck") {
              // Named calls, never an index by the frame's type (CodeQL: unvalidated dynamic call).
              const code = await (frame.type === "authorize"
                ? calls.authorize(frame.callId)
                : calls.recheck(frame.callId));
              const reply = { callId: frame.callId, requestId: frame.requestId };
              write(code ? { type: "refuse", ...reply, code } : { type: "grant", ...reply });
            } else if (frame.type === "outcome") {
              const report =
                frame.outcome === "settled"
                  ? { outcome: frame.outcome, usage: frame.usage }
                  : { outcome: frame.outcome };
              await calls.outcome(frame.callId, report);
              write({ type: "recorded", callId: frame.callId, requestId: frame.requestId });
            } else if (frame.type === "stopped") {
              end(new Error(frame.reason));
            } else {
              const receipt = driverReceipt.safeParse(frame.receipt);
              if (!receipt.success || receipt.data.attemptId !== runId)
                throw new Error("GO_PILOT_RECEIPT_INVALID");
              // A check run's receipt carries its test's result on the test it wrote; a task run's
              // carries none.
              const result = receipt.data.check;
              if (
                input.check
                  ? result?.parentRunId !== input.check.parentRunId ||
                    result.family !== input.check.family ||
                    result.testSha256 !== receipt.data.candidate?.diffSha256
                  : result !== undefined
              )
                throw new Error("GO_PILOT_RECEIPT_INVALID");
              end(
                undefined,
                canonicalJson({
                  kind: "e4-go-pilot-driver",
                  format: receipt.data.format,
                  attemptId: runId,
                  goCalls: receipt.data.calls.length,
                  settledCalls: receipt.data.calls.filter((call) => call.outcome === "settled")
                    .length,
                  candidate: receipt.data.candidate ?? null,
                  ...(result && { check: result }),
                }),
                frame.extraChecks,
              );
            }
          };
          socket.setEncoding("utf8");
          socket.on("data", (chunk: string) => {
            buffer += chunk;
            if (buffer.length > MAX_FRAME * 4) return end(new Error("GO_PILOT_FRAME_INVALID"));
            for (let at = buffer.indexOf("\n"); at >= 0 && !done; at = buffer.indexOf("\n")) {
              const line = buffer.slice(0, at);
              buffer = buffer.slice(at + 1);
              if (line.length > MAX_FRAME) return end(new Error("GO_PILOT_FRAME_INVALID"));
              // Frames are handled one at a time, in order, so outcomes follow their grants.
              work = work.then(() =>
                done ? undefined : handle(line).catch((error) => end(error as Error)),
              );
            }
          });
          write({
            type: "start",
            runId,
            taskKey: task.key,
            planHash,
            profileSha256: pins.profileSha256,
            gitBaseSha: pins.gitBaseSha,
            // The driver refuses to begin an attempt that would outlast it.
            deadline,
            brief,
            // D82: a check run names its check and the task run whose candidate it examines.
            ...(input.check && { check: input.check }),
          });
        },
      );
    } finally {
      busy = false;
      if (driver === socket) driver = undefined;
    }
  }

  return Object.freeze({
    protocol: GO_PILOT_EXECUTOR_PROTOCOL,
    run,
    ready: () => !!driver && !driver.destroyed && !busy,
    async listen() {
      if (server) throw new Error("GO_PILOT_SOCKET_STATE");
      // The directory is the trust boundary: private to this user.
      const parent = await lstat(dirname(socketPath));
      if (
        !parent.isDirectory() ||
        parent.isSymbolicLink() ||
        (parent.mode & 0o077) !== 0 ||
        parent.uid !== process.getuid?.()
      )
        throw new Error("GO_PILOT_SOCKET_DIRECTORY");
      // D65: a socket of this uid left by a process that ended without close (a crash, a failed
      // start) would refuse every restart; it is replaced. A socket that still answers is a live
      // API's and is kept. Anything else there is refused.
      const stale = await lstat(socketPath).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      if (stale) {
        if (!stale.isSocket() || stale.uid !== process.getuid?.())
          throw new Error("GO_PILOT_SOCKET_STATE");
        const probe = createConnection(socketPath);
        const live = await new Promise<boolean>((resolve, reject) => {
          probe.once("connect", () => resolve(true));
          probe.once("error", (error: NodeJS.ErrnoException) =>
            error.code === "ECONNREFUSED" ? resolve(false) : reject(error),
          );
        }).finally(() => probe.destroy());
        if (live) throw new Error("GO_PILOT_SOCKET_IN_USE");
        await unlink(socketPath);
      }
      const listening = createServer((socket) => {
        // One driver at a time; a second connection is refused.
        if (driver && !driver.destroyed) return socket.destroy();
        driver = socket;
        socket.on("close", () => {
          if (driver === socket) driver = undefined;
        });
      });
      await new Promise<void>((resolve, reject) => {
        listening.once("error", reject);
        listening.listen(socketPath, resolve);
      });
      server = listening;
    },
    async close() {
      const current = server;
      server = undefined;
      driver?.destroy();
      if (current) await new Promise<void>((resolve) => current.close(() => resolve()));
    },
  });
}
