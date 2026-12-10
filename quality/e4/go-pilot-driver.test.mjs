// The trusted-host driver against a fake worker socket and the loopback Go fixture only.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { runGoPilotDriver, workerAuthority } from "./go-pilot-driver.mjs";
import {
  KEY,
  admission,
  assurance,
  client,
  delta,
  fakeGo,
  fakeWorker,
  metered,
  privateRoot,
} from "./pilot-fixtures.mjs";

const PROFILE = "a".repeat(64);
// The driver returns once its last frame is written; the worker reads it a moment later.
async function delivered(worker, count) {
  for (let tries = 0; worker.frames.length < count && tries < 200; tries++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  return worker.frames;
}
const options = (stateRoot, socketPath, drive) => ({
  socketPath,
  profileSha256: PROFILE,
  stateRoot,
  admission: admission(),
  getKey: () => KEY,
  getCostAssurance: () => assurance(),
  drive,
});

test("GO-PILOT-LEASE-02 the driver stops before beginning an attempt that outlasts the server's", async (t) => {
  const stateRoot = await privateRoot(t);
  const { seen, fixture } = await fakeGo(t, stateRoot);
  // The relay's default attempt is 600 s; the server allows 300 s from now.
  for (const [deadline, reason] of [
    [Date.now() + 300000, "DEADLINE_EXCEEDS_LEASE"],
    [null, "WORKER_UNAVAILABLE"],
  ]) {
    const worker = await fakeWorker(t, { profileSha256: PROFILE, deadline });
    const result = await runGoPilotDriver(
      options(stateRoot, worker.socketPath, () => assert.fail("drive must not start")),
      fixture,
    );
    assert.deepEqual(result, { status: "STOP", reason }, "GO-PILOT-LEASE-02 driver result");
  }
  assert.equal(seen.connections, 0, "GO-PILOT-LEASE-02 the upstream was contacted");
  const ledger = path.join(stateRoot, "budget.json");
  const attempts = existsSync(ledger) ? JSON.parse(await readFile(ledger, "utf8")).attempts : [];
  assert.deepEqual(attempts, [], "GO-PILOT-LEASE-02 an attempt was begun");
});

test("GO-PILOT-LEASE-03 the review and the cost assurance cover the attempt from after the run-start key read", async (t) => {
  const stateRoot = await privateRoot(t);
  const { seen, fixture } = await fakeGo(t, stateRoot);
  const attemptTimeoutMs = 570000;
  for (const reason of ["ADMISSION_REQUIRED", "COST_ASSURANCE_REQUIRED"]) {
    // Each covers the attempt from before a 2 s Keychain dialog, not from after it.
    const until = Date.now() + attemptTimeoutMs + 5000 + 1000;
    const worker = await fakeWorker(t, { profileSha256: PROFILE, deadline: Date.now() + 600000 });
    const result = await runGoPilotDriver(
      {
        ...options(stateRoot, worker.socketPath, () => assert.fail("drive must not start")),
        attemptTimeoutMs,
        admission: admission(reason === "ADMISSION_REQUIRED" ? until - 900000 : Date.now()),
        getCostAssurance: () =>
          assurance(
            reason === "COST_ASSURANCE_REQUIRED" && { validUntil: new Date(until).toISOString() },
          ),
        getKey: async () => {
          await new Promise((resolve) => setTimeout(resolve, 2000));
          return KEY;
        },
      },
      fixture,
    );
    assert.deepEqual(result, { status: "STOP", reason }, "GO-PILOT-LEASE-03 driver result");
  }
  assert.equal(seen.connections, 0, "GO-PILOT-LEASE-03 the upstream was contacted");
  const ledger = path.join(stateRoot, "budget.json");
  const attempts = existsSync(ledger) ? JSON.parse(await readFile(ledger, "utf8")).attempts : [];
  assert.deepEqual(attempts, [], "GO-PILOT-LEASE-03 an attempt was begun");
});

test("the driver runs the worker's run as its attempt and returns the receipt", async (t) => {
  const stateRoot = await privateRoot(t);
  const { seen, fixture } = await fakeGo(t, stateRoot);
  const worker = await fakeWorker(t, { profileSha256: PROFILE });
  const receipt = await runGoPilotDriver(
    options(stateRoot, worker.socketPath, async (sandbox) => {
      assert.equal(sandbox.attemptId, worker.runId);
      await client(sandbox.baseUrl.replace(/\/v1$/, ""), sandbox.capability)();
      return { guestBridgeRequests: 1, hostBridgeReceipts: 1 };
    }),
    fixture,
  );
  assert.equal(receipt.attemptId, worker.runId);
  assert.equal(receipt.reconciliation.consistent, true);
  assert.equal(seen.requests.length, 1);
  const types = (await delivered(worker, 4)).map((frame) => frame.type);
  assert.deepEqual(types, ["authorize", "recheck", "outcome", "finished"]);
  assert.equal(worker.frames[2].outcome, "settled");
  assert.deepEqual(worker.frames[3].receipt, receipt);
});

test("GO-PILOT-CORRELATION-01 a reply counts only for the request it answers", async (t) => {
  const stateRoot = await privateRoot(t);
  const { seen, fixture } = await fakeGo(t, stateRoot);
  const worker = await fakeWorker(t, {
    profileSha256: PROFILE,
    answer(frame, write) {
      if (frame.type !== "authorize") return undefined;
      // A stray grant for the same call ID, then the worker's real answer to this request.
      write({ type: "grant", callId: frame.callId, requestId: (frame.requestId ?? 0) + 1000 });
      const { callId, requestId } = frame;
      const code = "AUTHORIZATION_CHANGED";
      setTimeout(() => write({ type: "refuse", callId, requestId, code }), 50);
      return true;
    },
  });
  let response;
  await runGoPilotDriver(
    options(stateRoot, worker.socketPath, async (sandbox) => {
      response = await client(sandbox.baseUrl.replace(/\/v1$/, ""), sandbox.capability)();
      return { guestBridgeRequests: 1, hostBridgeReceipts: 1 };
    }),
    fixture,
  );
  assert.notEqual(response?.status, 200, "GO-PILOT-CORRELATION-01 a stray grant was taken");
  assert.equal(seen.requests.length, 0, "GO-PILOT-CORRELATION-01 the call reached the upstream");
});

test("GO-PILOT-CORRELATION-02 one request per call ID, abortable, rejected on close", async () => {
  const written = [];
  const worker = workerAuthority((frame) => written.push(frame));
  const callId = "0b9d4c1e-6a5f-4e3b-8c2d-1f0e9a8b7c6d";
  const first = worker.authority.authorizeCall({ callId });
  // A second request for the same call while the first is pending is refused, never sent.
  await assert.rejects(worker.authority.authorizeCall({ callId }), /CALL_ACTIVE/);
  assert.equal(written.length, 1);
  worker.receive({ type: "grant", callId, requestId: written[0].requestId });
  assert.equal(await first, undefined);
  // The relay's abort ends a pending decision; its late reply is not taken.
  const controller = new AbortController();
  const aborted = worker.authority.recheckCall({ callId }, controller.signal);
  controller.abort();
  await assert.rejects(aborted, /ATTEMPT_CLOSED/);
  worker.receive({ type: "grant", callId, requestId: written[1].requestId });
  // Closing rejects every pending request, outcomes included.
  const outcome = worker.authority.reportOutcome(callId, { outcome: "unknown" });
  const other = worker.authority.authorizeCall({ callId: callId.replace("0b", "1b") });
  worker.close();
  await assert.rejects(outcome, /AUTHORITY_UNAVAILABLE/);
  await assert.rejects(other, /AUTHORITY_UNAVAILABLE/);
  await assert.rejects(worker.authority.authorizeCall({ callId }), /AUTHORITY_UNAVAILABLE/);
});

test("GO-PILOT-CORRELATION-03 a late grant for an aborted authorization is reported unsent", async () => {
  const written = [];
  const worker = workerAuthority((frame) => written.push(frame));
  const callId = "0b9d4c1e-6a5f-4e3b-8c2d-1f0e9a8b7c6d";
  const controller = new AbortController();
  const asked = worker.authority.authorizeCall({ callId }, controller.signal);
  controller.abort();
  await assert.rejects(asked, /ATTEMPT_CLOSED/);
  // The relay never saw this grant, so it reserved nothing and opened no connection.
  worker.receive({ type: "grant", callId, requestId: written[0].requestId });
  assert.deepEqual(
    written.slice(1).map(({ type, callId: id, outcome }) => ({ type, id, outcome })),
    [{ type: "outcome", id: callId, outcome: "unsent" }],
  );
});

test("GO-PILOT-PROFILE-01 a profile digest mismatch stops before the attempt begins", async (t) => {
  const stateRoot = await privateRoot(t);
  const { seen, fixture } = await fakeGo(t, stateRoot);
  const worker = await fakeWorker(t, { profileSha256: "f".repeat(64) });
  const result = await runGoPilotDriver(
    options(stateRoot, worker.socketPath, () => assert.fail("drive must not start")),
    fixture,
  );
  assert.deepEqual(
    result,
    { status: "STOP", reason: "PROFILE_MISMATCH" },
    "GO-PILOT-PROFILE-01: a mismatched profile was not stopped",
  );
  assert.deepEqual(await delivered(worker, 1), [{ type: "stopped", reason: "PROFILE_MISMATCH" }]);
  assert.equal(seen.connections, 0);
  const ledger = path.join(stateRoot, "budget.json");
  // No attempt was begun: the ledger was never opened, or holds no attempt.
  assert.ok(
    !existsSync(ledger) || JSON.parse(await readFile(ledger, "utf8")).attempts.length === 0,
    "GO-PILOT-PROFILE-01: an attempt began under a mismatched profile",
  );
});

test("GO-PILOT-SOCKET-01 a socket drop aborts the pending call and refuses new ones", async (t) => {
  const stateRoot = await privateRoot(t);
  const { seen, fixture } = await fakeGo(t, stateRoot);
  let releaseUpstream;
  seen.handler = (res) => {
    res.setHeader("content-type", "text/event-stream");
    res.write(delta());
    releaseUpstream = () => res.destroy();
  };
  const worker = await fakeWorker(t, { profileSha256: PROFILE });
  let second;
  const receipt = await runGoPilotDriver(
    options(stateRoot, worker.socketPath, async (sandbox) => {
      const send = client(sandbox.baseUrl.replace(/\/v1$/, ""), sandbox.capability);
      const first = send(metered, {
        onData: () => worker.state.socket.destroy(),
      });
      await first;
      second = await send();
      return { guestBridgeRequests: 2, hostBridgeReceipts: 2 };
    }),
    fixture,
  );
  releaseUpstream?.();
  assert.equal(receipt.attemptStatus, "cancelled", "GO-PILOT-SOCKET-01: the attempt survived");
  assert.notEqual(second?.status, 200, "GO-PILOT-SOCKET-01: a call passed after the drop");
  assert.equal(seen.requests.length, 1, "GO-PILOT-SOCKET-01: a new call reached the upstream");
  assert.equal(worker.frames.filter((frame) => frame.type === "authorize").length, 1);
});

// R1 (E9_PATH_PLAN.md §2.1): the start frame carries the admitted task's brief, at most 3072 bytes
// (the server refuses a longer one at admission); the driver hands drive those exact bytes and
// their digest, and takes a brief from the worker only.
test("RT-FRAME-01 the driver refuses a start frame without a bounded brief and hands drive its bytes", async (t) => {
  const stateRoot = await privateRoot(t);
  const { seen, fixture } = await fakeGo(t, stateRoot);
  // Over-long strings first: without the bound they reach drive, which this case then names.
  for (const brief of ["x".repeat(3073), `é${"x".repeat(3071)}`, undefined, null, 3072, ["x"]]) {
    const worker = await fakeWorker(t, { profileSha256: PROFILE, start: { brief } });
    const result = await runGoPilotDriver(
      options(stateRoot, worker.socketPath, () => assert.fail("drive must not start")),
      fixture,
    );
    assert.deepEqual(
      result,
      { status: "STOP", reason: "WORKER_UNAVAILABLE" },
      `RT-FRAME-01 a start frame with brief ${JSON.stringify(brief)?.slice(0, 20)} was taken`,
    );
  }
  // From the host's own options the brief is refused before any connection.
  for (const key of ["brief", "briefSha256"])
    assert.deepEqual(
      await runGoPilotDriver({ ...options(stateRoot, "/nowhere", () => {}), [key]: "x" }, fixture),
      { status: "STOP", reason: "AUTHORITY_REQUIRED" },
      `RT-FRAME-01 a host-supplied ${key} was taken`,
    );
  assert.equal(seen.connections, 0, "RT-FRAME-01 the upstream was contacted");
  const ledger = path.join(stateRoot, "budget.json");
  const attempts = existsSync(ledger) ? JSON.parse(await readFile(ledger, "utf8")).attempts : [];
  assert.deepEqual(attempts, [], "RT-FRAME-01 an attempt was begun");
  // Exactly 3072 bytes, with what JSON escapes and multi-byte text: the same bytes reach drive.
  const brief = `{"criteria":["\\"quoted\\"\\n"],"deliverable":"${"é".repeat(1000)}${"x".repeat(1026)}"}`;
  assert.equal(Buffer.byteLength(brief), 3072);
  const worker = await fakeWorker(t, { profileSha256: PROFILE, start: { brief } });
  let handed;
  const receipt = await runGoPilotDriver(
    options(stateRoot, worker.socketPath, async (sandbox) => {
      handed = { brief: sandbox.brief, briefSha256: sandbox.briefSha256 };
      await client(sandbox.baseUrl.replace(/\/v1$/, ""), sandbox.capability)();
      return { guestBridgeRequests: 1, hostBridgeReceipts: 1 };
    }),
    fixture,
  );
  assert.equal(receipt.attemptStatus, "finished");
  assert.deepEqual(
    handed,
    { brief, briefSha256: createHash("sha256").update(brief, "utf8").digest("hex") },
    "RT-FRAME-01 drive did not get the exact brief and its digest",
  );
  // The receipt names no brief; R1 carries no candidate yet (R2 exports one).
  assert.equal(JSON.stringify(receipt).includes("quoted"), false);
  assert.equal(receipt.candidate, null, "RT-FRAME-01 the receipt's candidate");
});

// R2 (STATE.md R1 residual N4): the host checks the drive's candidate before it reaches the receipt:
// {baseSha, diffSha256, files 1..20, bytes 1..65536} or none. A malformed one cancels the attempt.
test("RT-HOST-01 the host checks the drive's candidate: a malformed one cancels the attempt", async (t) => {
  const good = { baseSha: "a".repeat(40), diffSha256: "b".repeat(64), files: 20, bytes: 65536 };
  const cases = [
    [good, "finished", good],
    [undefined, "finished", null],
    [null, "finished", null],
    [{ ...good, files: 21 }, "cancelled", null],
    [{ ...good, files: 0 }, "cancelled", null],
    [{ ...good, files: 1.5 }, "cancelled", null],
    [{ ...good, bytes: 65537 }, "cancelled", null],
    [{ ...good, bytes: 0 }, "cancelled", null],
    [{ ...good, baseSha: "A".repeat(40) }, "cancelled", null],
    [{ ...good, diffSha256: "b".repeat(63) }, "cancelled", null],
    [{ ...good, patch: "diff --git" }, "cancelled", null],
    [{ baseSha: good.baseSha, diffSha256: good.diffSha256, files: 2 }, "cancelled", null],
    ["candidate", "cancelled", null],
    [[good], "cancelled", null],
  ];
  for (const [candidate, status, kept] of cases) {
    const stateRoot = await privateRoot(t);
    const { fixture } = await fakeGo(t, stateRoot);
    const worker = await fakeWorker(t, { profileSha256: PROFILE });
    const receipt = await runGoPilotDriver(
      options(stateRoot, worker.socketPath, async (sandbox) => {
        await client(sandbox.baseUrl.replace(/\/v1$/, ""), sandbox.capability)();
        return { guestBridgeRequests: 1, hostBridgeReceipts: 1, candidate };
      }),
      fixture,
    );
    const label = `RT-HOST-01 candidate ${JSON.stringify(candidate)?.slice(0, 60)}`;
    assert.equal(receipt.attemptStatus, status, label);
    assert.deepEqual(receipt.candidate, kept, label);
    const [written] = (await readdir(stateRoot)).filter((name) =>
      name.startsWith("go-pilot-receipt-"),
    );
    assert.deepEqual(
      JSON.parse(await readFile(path.join(stateRoot, written), "utf8")).candidate,
      kept,
      `${label}: the receipt file`,
    );
  }
});

// D82: an extra check's run names its check and the task run whose candidate it examines.
const CHECK = {
  parentRunId: "0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b",
  family: "unit",
  title: "Le total reste juste",
};
const TEST = { baseSha: "a".repeat(40), diffSha256: "c".repeat(64), files: 1, bytes: 80 };
const RESULT = {
  exitCode: 1,
  durationMs: 4200,
  resources: { cpus: 2, memoryMiB: 1024, network: "none" },
};
// The driver's last frame, once the worker has read it.
async function lastFrame(worker) {
  for (let tries = 0; tries < 200; tries++) {
    const last = worker.frames.at(-1);
    if (last?.type === "finished" || last?.type === "stopped") return last;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("no last frame");
}
const ledgerAttempts = async (stateRoot) => {
  const ledger = path.join(stateRoot, "budget.json");
  return existsSync(ledger) ? JSON.parse(await readFile(ledger, "utf8")).attempts : [];
};

test("D82-DRIVER-01 a check run is prepared before any attempt: a refusal or no preparation stops it with no call", async (t) => {
  const stateRoot = await privateRoot(t);
  const { seen, fixture } = await fakeGo(t, stateRoot);
  const never = () => assert.fail("drive must not start");
  for (const [prepare, reason] of [
    [undefined, "CHECK_UNSUPPORTED"],
    [
      async () => {
        throw new Error("E4_HOST_CANDIDATE_UNAVAILABLE");
      },
      "CANDIDATE_UNAVAILABLE",
    ],
    [async () => ({ notAfter: 1 }), "AUTHORITY_REQUIRED"],
  ]) {
    const worker = await fakeWorker(t, { profileSha256: PROFILE, start: { check: CHECK } });
    const result = await runGoPilotDriver(
      { ...options(stateRoot, worker.socketPath, never), prepare },
      fixture,
    );
    assert.deepEqual(result, { status: "STOP", reason }, `D82-DRIVER-01 ${reason}`);
    assert.deepEqual(
      (await delivered(worker, 1)).at(-1),
      { type: "stopped", reason },
      `D82-DRIVER-01 ${reason} told to the worker`,
    );
  }
  // A malformed check is no start frame at all.
  for (const check of [
    { ...CHECK, family: "e2e" },
    { ...CHECK, title: "x".repeat(201) },
    { ...CHECK, title: " " },
    { ...CHECK, parentRunId: "not-a-run" },
    { ...CHECK, extra: true },
  ]) {
    const worker = await fakeWorker(t, { profileSha256: PROFILE, start: { check } });
    const result = await runGoPilotDriver(
      { ...options(stateRoot, worker.socketPath, never), prepare: async () => ({}) },
      fixture,
    );
    assert.deepEqual(
      result,
      { status: "STOP", reason: "WORKER_UNAVAILABLE" },
      "D82-DRIVER-01 check",
    );
  }
  assert.equal(seen.connections, 0, "D82-DRIVER-01 the upstream was contacted");
  assert.deepEqual(await ledgerAttempts(stateRoot), [], "D82-DRIVER-01 an attempt was begun");
});

test("D82-DRIVER-02 a check run reports its test's result in its receipt; without one it is cancelled", async (t) => {
  for (const [reported, status] of [
    [{ candidate: TEST, check: RESULT }, "finished"],
    [{ candidate: TEST }, "cancelled"],
    [{ candidate: null, check: RESULT }, "cancelled"],
    [{ candidate: TEST, check: { ...RESULT, exitCode: 256 } }, "cancelled"],
    [
      {
        candidate: TEST,
        check: { ...RESULT, resources: { ...RESULT.resources, network: "host" } },
      },
      "cancelled",
    ],
    [{ candidate: TEST, check: { ...RESULT, output: "tail" } }, "cancelled"],
  ]) {
    const stateRoot = await privateRoot(t);
    const { fixture } = await fakeGo(t, stateRoot);
    const worker = await fakeWorker(t, { profileSha256: PROFILE, start: { check: CHECK } });
    let seenCheck;
    let prepared;
    const receipt = await runGoPilotDriver(
      {
        ...options(stateRoot, worker.socketPath, () => assert.fail("the host's own drive runs")),
        prepare: async (start) => {
          prepared = start.check;
          return {
            attemptTimeoutMs: 120000,
            drive: async (sandbox) => {
              seenCheck = sandbox.check;
              await client(sandbox.baseUrl.replace(/\/v1$/, ""), sandbox.capability)();
              return { guestBridgeRequests: 1, hostBridgeReceipts: 1, ...reported };
            },
          };
        },
      },
      fixture,
    );
    const label = `D82-DRIVER-02 ${JSON.stringify(reported).slice(0, 80)}`;
    assert.deepEqual(prepared, CHECK, `${label}: prepare sees the check`);
    assert.deepEqual(seenCheck, CHECK, `${label}: the drive sees the check`);
    assert.equal(receipt.attemptStatus, status, label);
    if (status === "finished") {
      assert.deepEqual(receipt.check, {
        parentRunId: CHECK.parentRunId,
        family: "unit",
        testSha256: TEST.diffSha256,
        ...RESULT,
      });
      assert.deepEqual(receipt.candidate, TEST, label);
    } else {
      assert.equal(receipt.check, undefined, label);
      assert.equal(receipt.candidate, null, label);
    }
    // A cancelled attempt still ends with its receipt; the worker refuses it without a result.
    const last = await lastFrame(worker);
    assert.equal(last.type, "finished", label);
    assert.equal(last.extraChecks, undefined, `${label}: a check suggests nothing`);
  }
});

test("D82-DRIVER-03 a task run's suggestions reach the worker with a candidate only; a quiet worker ends the wait", async (t) => {
  const suggestions = [{ family: "unit", title: "Le total reste juste" }];
  for (const [candidate, sent] of [
    [TEST, suggestions],
    [null, undefined],
  ]) {
    const stateRoot = await privateRoot(t);
    const { fixture } = await fakeGo(t, stateRoot);
    const worker = await fakeWorker(t, { profileSha256: PROFILE });
    await runGoPilotDriver(
      options(stateRoot, worker.socketPath, async (sandbox) => {
        assert.equal(sandbox.check, undefined, "D82-DRIVER-03 a task run has no check");
        await client(sandbox.baseUrl.replace(/\/v1$/, ""), sandbox.capability)();
        return {
          guestBridgeRequests: 1,
          hostBridgeReceipts: 1,
          candidate,
          extraChecks: suggestions,
        };
      }),
      fixture,
    );
    const last = await lastFrame(worker);
    assert.equal(last.type, "finished");
    assert.deepEqual(last.extraChecks, sent, `D82-DRIVER-03 candidate ${candidate && "set"}`);
  }
  // No run comes: the driver gives up after startTimeoutMs, before any attempt.
  const stateRoot = await privateRoot(t);
  const { fixture } = await fakeGo(t, stateRoot);
  const silent = await fakeWorker(t, {
    profileSha256: PROFILE,
    answer: () => true,
    start: { type: "noop" },
  });
  const result = await runGoPilotDriver(
    {
      ...options(stateRoot, silent.socketPath, () => assert.fail("no drive")),
      startTimeoutMs: 200,
    },
    fixture,
  );
  assert.deepEqual(result, { status: "STOP", reason: "NO_RUN" });
});
