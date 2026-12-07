import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  chmod,
  lstat,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { type Socket, createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createGoPilotCalls } from "../src/workflow/effect-runtime.js";
import { type GoPilotCalls, createGoPilotExecutor } from "../src/workflow/go-pilot-executor.js";
import {
  GO_PILOT_CALL_CENTS,
  GO_PILOT_EXECUTOR_PROTOCOL,
  createGoPilotEffectHost,
  parseGoPilotConfig,
  pilotCallCounts,
  pilotTerminalState,
} from "../src/workflow/go-pilot.js";

const config = parseGoPilotConfig({
  mode: "e4-go-pilot",
  profileSha256: "a".repeat(64),
  gitBaseSha: "b".repeat(40),
  projectIds: ["8a7f9c2e-0d4b-4c1a-9e3f-2b6d5a8c1e70"],
  maxRunCents: 450,
  attemptTimeoutMs: 600000,
  accountCapId: "3c1d2b4a-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
});
const goUsage = {
  model: "deepseek-v4.1-flash",
  promptTokens: 4,
  completionTokens: 2,
  costUsd: 0,
  listCostUsd: 0.002,
  allowanceUsd: 0.003,
  billingSource: "go",
};
const run = (projectId: string, id = randomUUID()) => ({
  id,
  project_id: projectId,
  request_id: randomUUID(),
  plan_revision: 1,
  task_key: "pilot",
  basis_hash: "c".repeat(64),
  business_dependency_hash: null,
  budget_binding_id: randomUUID(),
  execution_profile_sha256: config.profileSha256,
  git_base_sha: config.gitBaseSha,
});

describe("GoPilotEffectHost", () => {
  const host = createGoPilotEffectHost({});
  it("prepares one bounded go_pilot_call per call ID on one shared Go target", () => {
    const callId = randomUUID();
    const first = host.prepare(run("p1"), callId);
    const other = host.prepare(run("p2"), randomUUID());
    expect(first).toMatchObject({
      key: callId,
      kind: "go_pilot_call",
      maxCents: GO_PILOT_CALL_CENTS,
    });
    // One target for every run and project: an unresolved call blocks every later Go call.
    expect(other.targetHash).toBe(first.targetHash);
    expect(other.scopeHash).not.toBe(first.scopeHash);
    // The scope binds the run's own pinned profile (T1, TWO-SCOPE-01).
    const repinned = { ...run("p1"), execution_profile_sha256: "d".repeat(64) };
    expect(host.prepare(repinned, callId).scopeHash).not.toBe(first.scopeHash);
  });

  it("maps a zero-cost Go usage to 0, a proven unsent call to not_sent and the rest to unknown", async () => {
    const intent = randomUUID();
    expect(host.observation(intent, "3", { outcome: "settled", usage: goUsage })).toMatchObject({
      state: "observed",
      costCents: 0,
    });
    for (const usage of [
      { ...goUsage, costUsd: 0.01 },
      { ...goUsage, billingSource: "balance" },
      null,
    ])
      expect(host.observation(intent, "3", { outcome: "settled", usage })).toMatchObject({
        state: "unknown",
      });
    // A timeout or a missing reply never proves zero spend.
    expect(host.observation(intent, "3", { outcome: "unknown" })).toMatchObject({
      state: "unknown",
    });
    expect(host.observation(intent, "3", { outcome: "unsent" })).toMatchObject({
      state: "not_sent",
    });
    expect(host.observation(intent, "3", { outcome: "unsent" }).observationHash).not.toBe(
      host.observation(intent, "4", { outcome: "unsent" }).observationHash,
    );
    // Go has no read-only witness: observation never invents an outcome.
    await expect(host.observe()).resolves.toBeUndefined();
  });

  it("completes a pilot run only when no effect outcome is pending", () => {
    expect(pilotTerminalState({ pending: false })).toBe("completed");
    expect(pilotTerminalState({ pending: true })).toBe("uncertain");
  });

  it("counts only sent calls, and only when the driver receipt matches the server's intents", () => {
    const driver = (goCalls: number, settledCalls: number) =>
      JSON.stringify({
        kind: "e4-go-pilot-driver",
        format: "crewmunk-go-pilot-receipt-v1",
        goCalls,
        settledCalls,
      });
    expect(pilotCallCounts(driver(3, 2), { sent: 2, notSent: 1 }, "e4-go-pilot")).toEqual({
      goCalls: 2,
      notSentCalls: 1,
    });
    // A driver claiming more, fewer or differently settled calls than the server recorded.
    for (const [total, settled] of [
      [3, 3],
      [2, 2],
      [4, 2],
    ])
      expect(
        pilotCallCounts(driver(total, settled), { sent: 2, notSent: 1 }, "e4-go-pilot"),
      ).toBeUndefined();
    expect(pilotCallCounts("not json", { sent: 0, notSent: 0 }, "e4-go-pilot")).toBeUndefined();
  });

  it("PI-GO-RECEIPT-01 completes a run only with its own lot's receipt: E4 and Pi never cross", () => {
    const driver = (format: string) =>
      JSON.stringify({ kind: "e4-go-pilot-driver", format, goCalls: 1, settledCalls: 1 });
    const intents = { sent: 1, notSent: 0 };
    const counts = { goCalls: 1, notSentCalls: 0 };
    const e4 = "crewmunk-go-pilot-receipt-v1";
    const pi = "crewmunk-pi-go-receipt-v1";
    expect(pilotCallCounts(driver(e4), intents, "e4-go-pilot")).toEqual(counts);
    expect(pilotCallCounts(driver(pi), intents, "pi-go-qualification")).toEqual(counts);
    expect(pilotCallCounts(driver(pi), intents, "e4-go-pilot")).toBeUndefined();
    expect(pilotCallCounts(driver(e4), intents, "pi-go-qualification")).toBeUndefined();
    expect(pilotCallCounts(driver(e4), intents, "simulation")).toBeUndefined();
  });

  // D65: one e9 lot root holds both harnesses' attempts, so either mode completes on its receipt.
  it("E9-LOT-04 completes either mode on the e9 lot's receipt, never a simulation", () => {
    const driver = (format: string) =>
      JSON.stringify({ kind: "e4-go-pilot-driver", format, goCalls: 1, settledCalls: 1 });
    const intents = { sent: 1, notSent: 0 };
    const e9 = "crewmunk-e9-receipt-v1";
    for (const mode of ["e4-go-pilot", "pi-go-qualification"])
      expect(pilotCallCounts(driver(e9), intents, mode), `E9-LOT-04 ${mode}`).toEqual({
        goCalls: 1,
        notSentCalls: 0,
      });
    expect(pilotCallCounts(driver(e9), intents, "simulation")).toBeUndefined();
    expect(pilotCallCounts(driver("crewmunk-e9-lot-v1"), intents, "e4-go-pilot")).toBeUndefined();
  });
});

// Each transaction is scripted in order: the ledger itself is the e3/e6 suites' to prove.
function scripted(...replies: unknown[]) {
  return vi.fn(async () => {
    const next = replies.shift();
    if (next instanceof Error) throw next;
    return next;
  });
}
const pilotCalls = (transact: ReturnType<typeof scripted>) =>
  createGoPilotCalls(
    createGoPilotEffectHost({}),
    randomUUID(),
    "3",
    new AbortController().signal,
    transact as never,
    async () => true,
  );

describe("go pilot calls", () => {
  it("keeps a granted call until an outcome for it is recorded", async () => {
    const prepared = { id: randomUUID(), state: "prepared" };
    const transact = scripted(
      prepared,
      true,
      true,
      new Error("outcome not recorded"),
      new Error("unknown not recorded"),
      undefined,
    );
    const calls = pilotCalls(transact);
    const callId = randomUUID();
    expect(await calls.authorize(callId)).toBeUndefined();
    await expect(calls.outcome(callId, { outcome: "settled" })).rejects.toThrow(
      "outcome not recorded",
    );
    // A failed record leaves the call granted: the run's abandon must still record it unknown.
    await expect(calls.abandon()).rejects.toThrow("unknown not recorded");
    expect(transact).toHaveBeenCalledTimes(5);
    await calls.abandon();
    expect(transact).toHaveBeenCalledTimes(6);
    await calls.abandon();
    expect(transact).toHaveBeenCalledTimes(6);
    expect(await calls.recheck(callId)).toBe("CALL_UNKNOWN");
  });

  it("BR-ENV-01 refuses a call past the E9 envelope before any intent is prepared", async () => {
    const host = createGoPilotEffectHost(parseGoPilotConfig({ ...config, envelopeCalls: 1 }));
    const query = vi.fn(async (sql: string) => ({
      rows: sql.includes("count(") ? [{ n: 1 }] : [],
    }));
    // The preparation transaction runs against a client whose ledger already holds one call.
    const transact = vi.fn(async (action: (c: unknown, run: unknown) => unknown) =>
      action({ query }, run("p1")),
    );
    const calls = createGoPilotCalls(
      host,
      randomUUID(),
      "3",
      new AbortController().signal,
      transact as never,
      async () => true,
    );
    expect(await calls.authorize(randomUUID()), "BR-ENV-01 a call past the envelope").toBe(
      "ENVELOPE_EXHAUSTED",
    );
    expect(transact).toHaveBeenCalledTimes(1);
    expect(query.mock.calls.map(([sql]) => sql).join("\n")).not.toMatch(/INSERT INTO/);
  });

  it("refuses a call ID again after its begin failed, without a transaction", async () => {
    const prepared = { id: randomUUID(), state: "prepared" };
    // The begin is refused, then a replay would find the same intent still 'prepared'.
    const transact = scripted(prepared, false, prepared, true, true);
    const calls = pilotCalls(transact);
    const callId = randomUUID();
    expect(await calls.authorize(callId)).toBe("AUTHORIZATION_CHANGED");
    expect(await calls.authorize(callId)).toBe("CALL_REPLAY");
    expect(transact).toHaveBeenCalledTimes(2);
  });
});

type Frame = Record<string, unknown>;
function frames(socket: Socket) {
  const seen: Frame[] = [];
  const waiters: (() => void)[] = [];
  let buffer = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    buffer += chunk;
    for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
      seen.push(JSON.parse(buffer.slice(0, end)));
      buffer = buffer.slice(end + 1);
    }
    for (const wake of waiters.splice(0)) wake();
  });
  return {
    seen,
    async next(type: string) {
      for (;;) {
        const index = seen.findIndex((frame) => frame.type === type);
        if (index >= 0) return seen.splice(index, 1)[0] as Frame;
        await new Promise<void>((resolve) => waiters.push(resolve));
      }
    },
    send: (frame: Frame) => socket.write(`${JSON.stringify(frame)}\n`),
  };
}

describe("go pilot executor socket", () => {
  const cleanup: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const step of cleanup.splice(0).reverse()) await step();
  });
  async function open() {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "cm-pilot-")));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    await chmod(dir, 0o700);
    const socketPath = join(dir, "worker.sock");
    const executor = createGoPilotExecutor({ socketPath });
    await executor.listen();
    cleanup.push(() => executor.close());
    const connect = async () => {
      const socket = createConnection(socketPath);
      await once(socket, "connect");
      cleanup.push(async () => void socket.destroy());
      return socket;
    };
    return { dir, socketPath, executor, connect };
  }
  const calls = (): GoPilotCalls & Record<string, ReturnType<typeof vi.fn>> => ({
    authorize: vi.fn(async (callId: string) => (callId.endsWith("0") ? "CALL_REFUSED" : undefined)),
    recheck: vi.fn(async () => undefined),
    outcome: vi.fn(async () => undefined),
    abandon: vi.fn(async () => undefined),
  });
  const deadline = Date.now() + 600000;
  // R1: the start frame carries the admitted task's own deliverable and criteria.
  const task = { key: "pilot", deliverable: "Add a due date", criteria: ["One test"] };
  const brief = '{"criteria":["One test"],"deliverable":"Add a due date"}';
  const input = (runId = randomUUID(), planned: Record<string, unknown> = task) => ({
    runId,
    planHash: "e".repeat(64),
    task: planned as never,
    pins: { profileSha256: config.profileSha256, gitBaseSha: config.gitBaseSha },
    deadline,
  });

  it("refuses a socket directory that is not private", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "cm-pilot-")));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    await chmod(dir, 0o755);
    await expect(
      createGoPilotExecutor({ socketPath: join(dir, "w.sock") }).listen(),
    ).rejects.toThrow();
    expect(createGoPilotExecutor({ socketPath: "/tmp/x.sock" }).protocol).toBe(
      GO_PILOT_EXECUTOR_PROTOCOL,
    );
  });

  it("BR-SOCKET-01 replaces only its own uid's stale socket: a crashed API restarts", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "cm-pilot-")));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    await chmod(dir, 0o700);
    const socketPath = join(dir, "worker.sock");
    // A process that listened and exited without close leaves its socket file behind.
    const crashed = spawnSync(
      process.execPath,
      [
        "-e",
        "require('node:net').createServer().listen(process.argv[1], () => process.exit(0))",
        socketPath,
      ],
      { encoding: "utf8" },
    );
    expect(crashed.status, crashed.stderr).toBe(0);
    expect((await lstat(socketPath)).isSocket(), "BR-SOCKET-01 no stale socket").toBe(true);
    const executor = createGoPilotExecutor({ socketPath });
    await executor.listen();
    cleanup.push(() => executor.close());
    const socket = createConnection(socketPath);
    await once(socket, "connect");
    socket.destroy();
    // Anything else at the path is refused and left as it is.
    const file = join(dir, "file.sock");
    await writeFile(file, "kept");
    await expect(createGoPilotExecutor({ socketPath: file }).listen()).rejects.toThrow(
      "GO_PILOT_SOCKET_STATE",
    );
    expect(await readFile(file, "utf8"), "BR-SOCKET-01 a file was removed").toBe("kept");
    const link = join(dir, "link.sock");
    await symlink(socketPath, link);
    await expect(createGoPilotExecutor({ socketPath: link }).listen()).rejects.toThrow(
      "GO_PILOT_SOCKET_STATE",
    );
    expect((await lstat(link)).isSymbolicLink(), "BR-SOCKET-01 a link was removed").toBe(true);
  });

  it("BR-SOCKET-02 never replaces a live socket: a second start is refused, the first stays", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "cm-pilot-")));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    await chmod(dir, 0o700);
    const socketPath = join(dir, "worker.sock");
    const live = createGoPilotExecutor({ socketPath });
    await live.listen();
    cleanup.push(() => live.close());
    const second = createGoPilotExecutor({ socketPath });
    await expect(second.listen(), "BR-SOCKET-02 a live socket was replaced").rejects.toThrow(
      "GO_PILOT_SOCKET_IN_USE",
    );
    await second.close();
    // The live API's driver still reaches it after the refused start ended.
    const socket = createConnection(socketPath);
    await once(socket, "connect");
    socket.destroy();
  });

  it("refuses a run without a connected driver before any authorization", async () => {
    const { executor } = await open();
    const effects = calls();
    await expect(executor.run(input(), new AbortController().signal, effects)).rejects.toThrow(
      "GO_PILOT_DRIVER_UNAVAILABLE",
    );
    // The driver needs the server's attempt deadline to fit its own attempt inside the lease.
    await expect(
      executor.run({ ...input(), deadline: undefined }, new AbortController().signal, effects),
    ).rejects.toThrow("GO_PILOT_EFFECTS_REQUIRED");
    expect(effects.authorize).not.toHaveBeenCalled();
  });

  it("authorizes each call with the worker and settles on the driver receipt", async () => {
    const { executor, connect } = await open();
    const driver = frames(await connect());
    // A second driver cannot attach to the same worker.
    const intruder = await connect();
    await once(intruder, "close");
    const effects = calls();
    const runId = randomUUID();
    const result = executor.run(input(runId), new AbortController().signal, effects);
    expect(await driver.next("start")).toEqual({
      type: "start",
      runId,
      taskKey: "pilot",
      planHash: "e".repeat(64),
      profileSha256: config.profileSha256,
      gitBaseSha: config.gitBaseSha,
      deadline,
      brief,
    });
    const granted = `${randomUUID().slice(0, -1)}1`;
    const refused = `${randomUUID().slice(0, -1)}0`;
    // Every reply carries the driver's own request ID, so replies never match by call ID alone.
    driver.send({ type: "authorize", callId: granted, requestId: 1 });
    expect(await driver.next("grant")).toEqual({ type: "grant", callId: granted, requestId: 1 });
    driver.send({ type: "recheck", callId: granted, requestId: 2 });
    expect(await driver.next("grant")).toEqual({ type: "grant", callId: granted, requestId: 2 });
    driver.send({
      type: "outcome",
      callId: granted,
      requestId: 3,
      outcome: "settled",
      usage: goUsage,
    });
    expect(await driver.next("recorded")).toEqual({
      type: "recorded",
      callId: granted,
      requestId: 3,
    });
    driver.send({ type: "authorize", callId: refused, requestId: 4 });
    expect(await driver.next("refuse")).toEqual({
      type: "refuse",
      callId: refused,
      requestId: 4,
      code: "CALL_REFUSED",
    });
    driver.send({
      type: "finished",
      receipt: {
        format: "crewmunk-go-pilot-receipt-v1",
        attemptId: runId,
        attemptStatus: "finished",
        calls: [{ outcome: "settled", usage: goUsage }],
        reconciliation: { consistent: true },
      },
    });
    const outcome = await result;
    expect(outcome.costCents).toBe(0);
    expect(JSON.parse(outcome.text)).toMatchObject({
      format: "crewmunk-go-pilot-receipt-v1",
      attemptId: runId,
      goCalls: 1,
    });
    expect(effects.outcome).toHaveBeenCalledWith(granted, { outcome: "settled", usage: goUsage });
    expect(effects.abandon).toHaveBeenCalledTimes(1);
  });

  it("refuses a receipt for another attempt, of no known lot, or with inconsistent counts", async () => {
    const { executor, connect } = await open();
    const format = "crewmunk-go-pilot-receipt-v1";
    for (const receipt of [
      { attemptStatus: "finished", calls: [], reconciliation: { consistent: true } },
      {
        format: "crewmunk-go-probe-v1",
        attemptStatus: "finished",
        calls: [],
        reconciliation: { consistent: true },
      },
      {
        format,
        attemptId: randomUUID(),
        attemptStatus: "finished",
        calls: [],
        reconciliation: { consistent: true },
      },
      { format, attemptStatus: "finished", calls: [], reconciliation: { consistent: false } },
      { format, attemptStatus: "cancelled", calls: [], reconciliation: { consistent: true } },
    ]) {
      const driver = frames(await connect());
      const runId = randomUUID();
      const effects = calls();
      const result = executor.run(input(runId), new AbortController().signal, effects);
      await driver.next("start");
      driver.send({ type: "finished", receipt: { attemptId: runId, ...receipt } });
      await expect(result).rejects.toThrow();
      expect(effects.abandon).toHaveBeenCalled();
    }
  });

  // R1 (E9_PATH_PLAN.md §2.1): the driver receipt names the candidate patch's digest, or null; the
  // executor checks its shape and puts it in the run text. A receipt from before R1 has none.
  it("RT-RCPT-01 the candidate digest reaches the run text; a malformed one is refused", async () => {
    const { executor, connect } = await open();
    const candidate = { baseSha: "c".repeat(40), diffSha256: "d".repeat(64), files: 2, bytes: 812 };
    const finished = async (extra: Record<string, unknown>) => {
      const driver = frames(await connect());
      const runId = randomUUID();
      const effects = calls();
      const result = executor.run(input(runId), new AbortController().signal, effects);
      await driver.next("start");
      driver.send({
        type: "finished",
        receipt: {
          format: "crewmunk-go-pilot-receipt-v1",
          attemptId: runId,
          attemptStatus: "finished",
          calls: [],
          reconciliation: { consistent: true },
          ...extra,
        },
      });
      return result;
    };
    for (const [extra, expected] of [
      [{ candidate }, candidate],
      [{ candidate: null }, null],
      [{}, null],
      // E9-LOT-04: the e9 lot's receipt, of either harness, finishes the run too.
      [{ format: "crewmunk-e9-receipt-v1", candidate }, candidate],
    ] as const)
      expect(
        JSON.parse((await finished(extra)).text).candidate,
        "RT-RCPT-01 the run text's candidate",
      ).toEqual(expected);
    for (const candidate_ of [
      { ...candidate, baseSha: "C".repeat(40) },
      { ...candidate, baseSha: "c".repeat(64) },
      { ...candidate, diffSha256: "d".repeat(63) },
      { ...candidate, files: 0 },
      { ...candidate, files: 21 },
      { ...candidate, files: 1.5 },
      { ...candidate, bytes: 0 },
      { ...candidate, bytes: 65537 },
      { ...candidate, patch: "diff --git" },
      { baseSha: candidate.baseSha, diffSha256: candidate.diffSha256, files: 2 },
      "d".repeat(64),
      [],
    ])
      await expect(
        finished({ candidate: candidate_ }),
        `RT-RCPT-01 accepted ${JSON.stringify(candidate_)}`,
      ).rejects.toThrow("GO_PILOT_RECEIPT_INVALID");
  });

  it("RT-RCPT-01 a finished frame at its largest, 18 settled calls and a candidate, is taken", async () => {
    const { executor, connect } = await open();
    const driver = frames(await connect());
    const runId = randomUUID();
    const result = executor.run(input(runId), new AbortController().signal, calls());
    await driver.next("start");
    // Every field as long as the host writes it: the longest lot fields (Pi's), the longest
    // decimal amounts, the full e9 ledger.
    const amount = 0.0000012345678901234567;
    const usage = {
      model: "deepseek-v4.1-flash",
      promptTokens: 32768,
      completionTokens: 512,
      costUsd: 0,
      listCostUsd: amount,
      allowanceUsd: amount,
      billingSource: "go-plus",
    };
    const frame = {
      type: "finished",
      receipt: {
        format: "crewmunk-pi-go-receipt-v1",
        lot: "pi-go",
        countsTowardE4: false,
        attemptId: runId,
        attemptStatus: "finished",
        transport: "PINNED_TLS_REQUEST",
        calls: Array.from({ length: 18 }, () => ({ outcome: "settled", usage })),
        ledger: { attempts: 29, calls: 100, reservedMicros: 25000000 },
        reconciliation: {
          guestBridgeRequests: 18,
          hostBridgeReceipts: 18,
          ledgerCalls: 18,
          relayRequests: 18,
          serverGrants: 18,
          consistent: true,
        },
        candidate: { baseSha: "c".repeat(40), diffSha256: "d".repeat(64), files: 20, bytes: 65536 },
        admissionGranted: false,
        pilotQualified: false,
      },
    };
    expect(JSON.stringify(frame).length).toBeGreaterThan(4096);
    driver.send(frame);
    expect(JSON.parse((await result).text), "RT-RCPT-01 the largest finished frame").toMatchObject({
      goCalls: 18,
      settledCalls: 18,
    });
  });

  it("RT-BRIEF-01 a run whose brief cannot be framed is refused before the driver is taken", async () => {
    const { executor, connect } = await open();
    const driver = frames(await connect());
    const effects = calls();
    // Admission refuses a brief over 3072 bytes; a run admitted before that check never sends one.
    const long = { ...task, deliverable: "x".repeat(3072) };
    for (const planned of [long, { key: "pilot", criteria: ["One test"] }])
      await expect(
        executor.run(input(randomUUID(), planned), new AbortController().signal, effects),
        "RT-BRIEF-01 a brief was sent",
      ).rejects.toThrow("GO_PILOT_BRIEF_INVALID");
    // The driver is still free, and the next run's start frame is the first it gets.
    const runId = randomUUID();
    const next = executor.run(input(runId), new AbortController().signal, effects);
    expect(await driver.next("start")).toMatchObject({ type: "start", runId, brief });
    expect(driver.seen, "RT-BRIEF-01 a frame before the start").toEqual([]);
    driver.send({ type: "stopped", reason: "TEST_DONE" });
    await expect(next).rejects.toThrow("TEST_DONE");
    expect(effects.authorize).not.toHaveBeenCalled();
  });

  it("a run refused as already aborted leaves the driver free for the next run", async () => {
    const { executor, connect } = await open();
    const driver = frames(await connect());
    const effects = calls();
    await expect(executor.run(input(), AbortSignal.abort(), effects)).rejects.toThrow();
    const runId = randomUUID();
    const next = executor.run(input(runId), new AbortController().signal, effects);
    expect(await driver.next("start")).toMatchObject({ type: "start", runId });
    driver.send({ type: "stopped", reason: "TEST_DONE" });
    await expect(next).rejects.toThrow("TEST_DONE");
  });

  it("an abort closes the socket, and a driver drop abandons the pending calls", async () => {
    const { executor, connect } = await open();
    const socket = await connect();
    const driver = frames(socket);
    const controller = new AbortController();
    const effects = calls();
    const result = expect(executor.run(input(), controller.signal, effects)).rejects.toThrow(
      "GO_PILOT_ABORTED",
    );
    await driver.next("start");
    controller.abort();
    expect(await driver.next("abort")).toEqual({ type: "abort" });
    await once(socket, "close");
    await result;
    expect(effects.abandon).toHaveBeenCalledTimes(1);

    const dropped = await connect();
    const second = frames(dropped);
    const lost = calls();
    const pending = executor.run(input(), new AbortController().signal, lost);
    await second.next("start");
    dropped.destroy();
    await expect(pending).rejects.toThrow("GO_PILOT_DRIVER_LOST");
    expect(lost.abandon).toHaveBeenCalledTimes(1);
  });
});
