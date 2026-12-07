// The owner's Pi-on-Go qualification lot, offline: its own ledger limits and marker, the Go
// profile binding read from the E4 root without writing there. Never an E4 attempt or call.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmod, copyFile, mkdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import * as piHost from "../pi-go/pi-go-host.mjs";
import { runPiGoAttempt, runPiGoQualification } from "../pi-go/pi-go-host.mjs";
import { openBudget } from "./budget.mjs";
import { runGoRelayAttempt } from "./go-pilot-host.mjs";
import {
  KEY,
  MODEL,
  admission,
  assurance,
  client,
  defer,
  delta,
  done,
  fakeGo,
  fakeWorker,
  finish,
  metered,
  privateRoot,
  rootSnapshot,
  serverAuthority,
  usageFrame,
} from "./pilot-fixtures.mjs";
import { GO_PILOT_QUOTE, createRelay } from "./relay.mjs";

// A sibling of the E4 root, so neither contains the other.
async function piRoot(e4Root) {
  const root = path.join(path.dirname(e4Root), "pi-go");
  await mkdir(root, { mode: 0o700 });
  return root;
}

const pilot = () => ({
  admission: admission(),
  getKey: () => KEY,
  getCostAssurance: () => assurance(),
});

test("a Pi-on-Go lot has 2 attempts and 10 calls, with no 21 Nov or probe pre-count", async (t) => {
  const root = await privateRoot(t, { seed: false });
  const budget = openBudget({ stateRoot: root, priceQuote: GO_PILOT_QUOTE, lot: "pi-go" });
  defer(t, () => budget.close());
  const first = randomUUID();
  budget.beginAttempt(first);
  for (let call = 0; call < 10; call++) budget.settle(budget.reserve(first), "failed");
  assert.throws(() => budget.reserve(first), /CALL_LIMIT/);
  budget.endAttempt(first, "finished");
  budget.beginAttempt(randomUUID());
  budget.endAttempt(budget.snapshot().attempts[1].id, "finished");
  assert.throws(() => budget.beginAttempt(randomUUID()), /ATTEMPT_LIMIT/);
  const ledger = budget.snapshot();
  assert.equal(ledger.unrecordedTriggerHoldMicros, 0);
  assert.equal(ledger.probeMarkerSha256, null);
  assert.equal(ledger.reservedMicros, 10 * GO_PILOT_QUOTE.maxChargeMicros);
  const marker = JSON.parse(await readFile(path.join(root, "budget-lot.json"), "utf8"));
  assert.equal(marker.format, "crewmunk-pi-go-lot-v1");
});

test("an E4 root and a Pi-on-Go root never open as each other's lot", async (t) => {
  const e4Root = await privateRoot(t);
  const before = await rootSnapshot(e4Root);
  // The E4 root holds the consumed probe: a Pi lot there would share its directory.
  assert.throws(
    () => openBudget({ stateRoot: e4Root, priceQuote: GO_PILOT_QUOTE, lot: "pi-go" }),
    /STATE_INVALID/,
  );
  assert.deepEqual(await rootSnapshot(e4Root), before);
  const root = await piRoot(e4Root);
  const created = openBudget({ stateRoot: root, priceQuote: GO_PILOT_QUOTE, lot: "pi-go" });
  // A crash right before the marker: an untouched seq-1 Pi ledger and its journal, no marker.
  const crashed = path.join(path.dirname(e4Root), "pi-go-crashed");
  await mkdir(crashed, { mode: 0o700 });
  for (const name of ["budget.json", "budget-journal.log"]) {
    await copyFile(path.join(root, name), path.join(crashed, name));
    await chmod(path.join(crashed, name), 0o600);
  }
  created.close();
  assert.throws(() => openBudget({ stateRoot: root, priceQuote: GO_PILOT_QUOTE }), /STATE_INVALID/);
  // Without its marker, an untouched Pi ledger is not rebuilt as an E4 lot either.
  assert.throws(
    () => openBudget({ stateRoot: crashed, priceQuote: GO_PILOT_QUOTE }),
    /STATE_INVALID/,
  );
  assert.equal(await stat(path.join(crashed, "budget-lot.json")).catch(() => null), null);
  openBudget({ stateRoot: crashed, priceQuote: GO_PILOT_QUOTE, lot: "pi-go" }).close();
  const rebuilt = JSON.parse(await readFile(path.join(crashed, "budget-lot.json"), "utf8"));
  assert.equal(rebuilt.format, "crewmunk-pi-go-lot-v1");
  assert.throws(
    () => openBudget({ stateRoot: root, priceQuote: GO_PILOT_QUOTE, lot: "other" }),
    /STATE_INVALID/,
  );
});

test("a Pi-on-Go relay checks the E4 probe binding read-only and keeps its ledger apart", async (t) => {
  const e4Root = await privateRoot(t);
  const before = await rootSnapshot(e4Root);
  const root = await piRoot(e4Root);
  const { seen, fixture } = await fakeGo(t, root);
  const relay = await createRelay(
    { stateRoot: root, goPilot: pilot(), lot: "pi-go", profileRoot: e4Root },
    fixture,
  );
  defer(t, () => relay.close());
  const { origin } = await relay.listen();
  const attempt = relay.beginAttempt({ id: randomUUID() });
  const response = await client(origin, attempt.capability)();
  assert.deepEqual(response, { status: 200, text: delta() + finish + usageFrame() + done });
  assert.equal(seen.requests.length, 1);
  assert.equal(seen.requests[0].auth, `Bearer ${KEY}`);
  assert.equal(seen.requests[0].ledger.calls.length, 1);
  assert.equal(relay.snapshot().calls[0].status, "completed");
  assert.deepEqual(await rootSnapshot(e4Root), before);
});

test("a Pi-on-Go relay needs both the lot and a separate profile root", async (t) => {
  const e4Root = await privateRoot(t);
  const root = await piRoot(e4Root);
  const nested = path.join(e4Root, "nested");
  for (const options of [
    { lot: "pi-go" },
    { profileRoot: e4Root },
    { lot: "e4", profileRoot: e4Root },
    { lot: "pi-go", profileRoot: root },
    { lot: "pi-go", profileRoot: path.dirname(root) },
    { lot: "pi-go", profileRoot: `${e4Root}/` },
    { lot: "pi-go", profileRoot: "relative/e4" },
  ])
    await assert.rejects(
      createRelay({ stateRoot: root, goPilot: pilot(), ...options }),
      /GO_PILOT_CONFIG_INVALID/,
      JSON.stringify(options),
    );
  await mkdir(nested, { mode: 0o700 });
  await assert.rejects(
    createRelay({ stateRoot: nested, goPilot: pilot(), lot: "pi-go", profileRoot: e4Root }),
    /GO_PILOT_CONFIG_INVALID/,
  );
  // The recipe relay has no lot choice: a Pi lot is only reachable through the Go pilot route.
  await assert.rejects(
    createRelay({ stateRoot: root, lot: "pi-go", profileRoot: e4Root }),
    /LIVE_UPSTREAM_NOT_AUTHORIZED|GO_PILOT_CONFIG_INVALID/,
  );
});

// DECISIONS D-A (Q-E4A-7): no live Pi-on-Go call outside server admission. Only the in-memory
// fixture transport may run the lot until Pi-on-Go goes through workflow admission.
test("PI-GO-ADMISSION-01 a Pi-on-Go relay never starts live without server admission", async (t) => {
  const e4Root = await privateRoot(t);
  const root = await piRoot(e4Root);
  await assert.rejects(
    createRelay({ stateRoot: root, goPilot: pilot(), lot: "pi-go", profileRoot: e4Root }),
    /ADMISSION_REQUIRED/,
    "PI-GO-ADMISSION-01 a Pi-on-Go relay started live",
  );
  let drove = false;
  const receipt = await runGoRelayAttempt("pi-go", {
    stateRoot: root,
    profileRoot: e4Root,
    ...pilot(),
    drive: () => {
      drove = true;
      return { guestBridgeRequests: 0, hostBridgeReceipts: 0 };
    },
  });
  assert.deepEqual(receipt, { status: "STOP", reason: "ADMISSION_REQUIRED" });
  assert.equal(drove, false, "PI-GO-ADMISSION-01 a live attempt began");
  await assert.rejects(stat(path.join(root, "budget.json")), { code: "ENOENT" });
});

test("a Pi-on-Go call against an E4 root without a bound probe is refused before sending", async (t) => {
  const e4Root = await privateRoot(t, { seed: false });
  const root = await piRoot(e4Root);
  const { seen, fixture } = await fakeGo(t, root);
  const relay = await createRelay(
    { stateRoot: root, goPilot: pilot(), lot: "pi-go", profileRoot: e4Root },
    fixture,
  );
  defer(t, () => relay.close());
  const { origin } = await relay.listen();
  const attempt = relay.beginAttempt({ id: randomUUID() });
  const response = await client(origin, attempt.capability)();
  assert.equal(JSON.parse(response.text).error.code, "PROBE_UNQUALIFIED");
  assert.equal(seen.connections, 0);
  assert.equal(relay.snapshot().calls.length, 0);
});

// Pi-on-Go through workflow admission: the same e4-go-pilot server, worker socket, driver and
// per-call grants as the E4 pilot, with the Pi lot's own ledger and receipt (D-A).
const PI_PROFILE = "c".repeat(64);
// The driver returns once its last frame is written; the worker reads it a moment later.
async function delivered(worker, count) {
  for (let tries = 0; worker.frames.length < count && tries < 200; tries++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  return worker.frames;
}
const ledgerAttempts = async (root) =>
  JSON.parse(await readFile(path.join(root, "budget.json"), "utf8").catch(() => '{"attempts":[]}'))
    .attempts;
const admitted = (root, e4Root, socketPath, drive, extra = {}) => ({
  socketPath,
  profileSha256: PI_PROFILE,
  stateRoot: root,
  profileRoot: e4Root,
  ...pilot(),
  // Shorter than the server's attempt deadline, as in the E4 recipes (590 s against 600 s).
  attemptTimeoutMs: 590000,
  drive,
  ...extra,
});
const oneCall = async (sandbox) => {
  await client(sandbox.baseUrl.replace(/\/v1$/, ""), sandbox.capability)();
  return { guestBridgeRequests: 1, hostBridgeReceipts: 1 };
};

test("PI-GO-ADMISSION-02 an admitted Pi-on-Go run starts on the server's run and grants", async (t) => {
  const e4Root = await privateRoot(t);
  const root = await piRoot(e4Root);
  // A live relay starts once the server's per-call authority is given; nothing is sent here.
  const live = await createRelay({
    stateRoot: root,
    goPilot: { ...pilot(), authority: serverAuthority().authority },
    lot: "pi-go",
    profileRoot: e4Root,
  }).catch((error) => error);
  assert.equal(typeof live.close, "function", `PI-GO-ADMISSION-02 live relay refused: ${live}`);
  await live.close();
  const { seen, fixture } = await fakeGo(t, root);
  const worker = await fakeWorker(t, { profileSha256: PI_PROFILE });
  const receipt = await runPiGoAttempt(admitted(root, e4Root, worker.socketPath, oneCall), fixture);
  assert.equal(receipt.format, "crewmunk-pi-go-receipt-v1", "PI-GO-ADMISSION-02 receipt");
  assert.equal(receipt.attemptId, worker.runId, "PI-GO-ADMISSION-02 not the server's run");
  assert.equal(receipt.countsTowardE4, false);
  assert.deepEqual(
    receipt.calls.map(({ outcome }) => outcome),
    ["settled"],
  );
  assert.equal(receipt.reconciliation.serverGrants, 1, "PI-GO-ADMISSION-02 no server grant");
  assert.equal(receipt.reconciliation.consistent, true);
  assert.equal(seen.requests.length, 1);
  const types = (await delivered(worker, 4)).map((frame) => frame.type);
  assert.deepEqual(types, ["authorize", "recheck", "outcome", "finished"]);
});

test("PI-GO-ADMISSION-03 a missing, expired, reused or mismatched admission begins nothing", async (t) => {
  const e4Root = await privateRoot(t);
  const root = await piRoot(e4Root);
  const { seen, fixture } = await fakeGo(t, root);
  const never = () => assert.fail("PI-GO-ADMISSION-03 drive started");
  // Partial: a server authority without the run it belongs to, or a run without its authority.
  const { authority } = serverAuthority();
  for (const extra of [
    { authority },
    { authority, attemptId: randomUUID() },
    { attemptId: randomUUID(), notAfter: Date.now() + 700000 },
  ])
    assert.deepEqual(
      await runGoRelayAttempt(
        "pi-go",
        { stateRoot: root, profileRoot: e4Root, ...pilot(), drive: never, ...extra },
        fixture,
      ),
      { status: "STOP", reason: "AUTHORITY_REQUIRED" },
      `PI-GO-ADMISSION-03 partial admission ${Object.keys(extra)}`,
    );
  // Hand-made: a full run and authority that no worker socket issued, on the Pi entry point.
  const handMade = {
    authorizeCall: async () => undefined,
    recheckCall: async () => undefined,
    reportOutcome: async () => {},
  };
  const run = { attemptId: randomUUID(), notAfter: Date.now() + 700000 };
  assert.deepEqual(
    await runPiGoAttempt(
      {
        stateRoot: root,
        profileRoot: e4Root,
        ...pilot(),
        drive: never,
        ...run,
        authority: handMade,
      },
      fixture,
    ),
    { status: "STOP", reason: "AUTHORITY_REQUIRED" },
    "PI-GO-ADMISSION-03 a hand-made authority ran without the worker socket",
  );
  // Malformed on the host path: the raw authority is checked before the host wraps it.
  assert.deepEqual(
    await runGoRelayAttempt(
      "pi-go",
      {
        stateRoot: root,
        profileRoot: e4Root,
        ...pilot(),
        drive: never,
        ...run,
        authority: { authorizeCall: async () => undefined },
      },
      fixture,
    ),
    { status: "STOP", reason: "AUTHORITY_REQUIRED" },
    "PI-GO-ADMISSION-03 the host wrapped a malformed authority",
  );
  // Refused before any relay: no lot ledger was opened.
  assert.equal(
    await stat(path.join(root, "budget.json")).catch(() => null),
    null,
    "PI-GO-ADMISSION-03 a relay opened the lot ledger",
  );
  await assert.rejects(
    createRelay({
      stateRoot: root,
      goPilot: { ...pilot(), authority: { authorizeCall() {} } },
      lot: "pi-go",
      profileRoot: e4Root,
    }),
    /GO_PILOT_CONFIG_INVALID/,
    "PI-GO-ADMISSION-03 a malformed authority started a relay",
  );
  // Expired: the server's deadline is already past, or shorter than the attempt.
  for (const deadline of [Date.now() - 1000, Date.now() + 300000]) {
    const worker = await fakeWorker(t, { profileSha256: PI_PROFILE, deadline });
    assert.deepEqual(
      await runPiGoAttempt(admitted(root, e4Root, worker.socketPath, never), fixture),
      { status: "STOP", reason: "DEADLINE_EXCEEDS_LEASE" },
      "PI-GO-ADMISSION-03 expired admission",
    );
  }
  // Mismatched: the server pinned another profile (the OpenCode pilot's, say).
  const other = await fakeWorker(t, { profileSha256: "a".repeat(64) });
  assert.deepEqual(
    await runPiGoAttempt(admitted(root, e4Root, other.socketPath, never), fixture),
    { status: "STOP", reason: "PROFILE_MISMATCH" },
    "PI-GO-ADMISSION-03 mismatched profile",
  );
  assert.deepEqual(await ledgerAttempts(root), [], "PI-GO-ADMISSION-03 an attempt was begun");
  assert.equal(seen.connections, 0, "PI-GO-ADMISSION-03 the upstream was contacted");
  // Reused: a run this lot already took is never begun again.
  const first = await fakeWorker(t, { profileSha256: PI_PROFILE });
  await runPiGoAttempt(admitted(root, e4Root, first.socketPath, oneCall), fixture);
  const again = await fakeWorker(t, { profileSha256: PI_PROFILE, runId: first.runId });
  assert.deepEqual(
    await runPiGoAttempt(admitted(root, e4Root, again.socketPath, never), fixture),
    { status: "STOP", reason: "ATTEMPT_REUSED" },
    "PI-GO-ADMISSION-03 reused admission",
  );
  assert.equal((await ledgerAttempts(root)).length, 1);
  assert.equal(seen.requests.length, 1);
});

test("PI-GO-BUDGET-01 a server budget refusal stops a Pi-on-Go call before any transport", async (t) => {
  const e4Root = await privateRoot(t);
  const root = await piRoot(e4Root);
  const { seen, fixture } = await fakeGo(t, root);
  const worker = await fakeWorker(t, {
    profileSha256: PI_PROFILE,
    answer(frame, write) {
      if (frame.type !== "authorize") return undefined;
      const { callId, requestId } = frame;
      write({ type: "refuse", callId, requestId, code: "BUDGET_EXHAUSTED" });
      return true;
    },
  });
  let response;
  const receipt = await runPiGoAttempt(
    admitted(root, e4Root, worker.socketPath, async (sandbox) => {
      response = await client(sandbox.baseUrl.replace(/\/v1$/, ""), sandbox.capability)();
      return { guestBridgeRequests: 1, hostBridgeReceipts: 1 };
    }),
    fixture,
  );
  assert.equal(response?.status, 503, "PI-GO-BUDGET-01 a call passed the server's budget refusal");
  assert.equal(JSON.parse(response.text).error?.code, "BUDGET_EXHAUSTED");
  assert.equal(seen.connections, 0, "PI-GO-BUDGET-01 the upstream was contacted");
  assert.deepEqual(receipt.calls, [], "PI-GO-BUDGET-01 the lot ledger reserved a call");
});

test("PI-GO-REVOKE-01 an admission withdrawn before the start never begins the attempt", async (t) => {
  const e4Root = await privateRoot(t);
  const root = await piRoot(e4Root);
  const { seen, fixture } = await fakeGo(t, root);
  const worker = await fakeWorker(t, { profileSha256: PI_PROFILE });
  let drove = false;
  // The right is revoked while the host reads its cost assurance: the worker ends the run.
  let withdrawn = false;
  const receipt = await runPiGoAttempt(
    admitted(
      root,
      e4Root,
      worker.socketPath,
      () => {
        drove = true;
        return { guestBridgeRequests: 0, hostBridgeReceipts: 0 };
      },
      {
        async getCostAssurance() {
          if (!withdrawn) {
            withdrawn = true;
            worker.state.socket.destroy();
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          return assurance();
        },
      },
    ),
    fixture,
  );
  assert.deepEqual(
    receipt,
    { status: "STOP", reason: "ATTEMPT_CANCELLED" },
    "PI-GO-REVOKE-01 a withdrawn admission began",
  );
  assert.equal(drove, false, "PI-GO-REVOKE-01 drive started");
  assert.deepEqual(await ledgerAttempts(root), [], "PI-GO-REVOKE-01 an attempt was consumed");
  assert.equal(seen.connections, 0);
});

test("PI-GO-CANCEL-01 a cancelled Pi-on-Go run stops the relay and settles its reservation", async (t) => {
  const e4Root = await privateRoot(t);
  const root = await piRoot(e4Root);
  const { seen, fixture } = await fakeGo(t, root);
  let releaseUpstream;
  seen.handler = (res) => {
    res.setHeader("content-type", "text/event-stream");
    res.write(delta());
    releaseUpstream = () => res.destroy();
  };
  const worker = await fakeWorker(t, { profileSha256: PI_PROFILE });
  let second;
  const receipt = await runPiGoAttempt(
    admitted(root, e4Root, worker.socketPath, async (sandbox) => {
      const send = client(sandbox.baseUrl.replace(/\/v1$/, ""), sandbox.capability);
      // The worker cancels the run (abort frame) while the call streams.
      await send(metered, { onData: () => worker.state.socket?.write('{"type":"abort"}\n') });
      second = await send();
      return { guestBridgeRequests: 2, hostBridgeReceipts: 2 };
    }),
    fixture,
  );
  releaseUpstream?.();
  assert.ok(worker.frames.length > 0, "PI-GO-CANCEL-01 the run never reached the worker");
  assert.equal(receipt.attemptStatus, "cancelled", "PI-GO-CANCEL-01 the attempt survived");
  assert.notEqual(second?.status, 200, "PI-GO-CANCEL-01 a call passed after the cancel");
  assert.equal(seen.requests.length, 1, "PI-GO-CANCEL-01 a new call reached the upstream");
  // The sent call is never refunded: unknown in the receipt, no reservation left open.
  assert.deepEqual(receipt.calls, [{ outcome: "unknown", usage: null }]);
  const ledger = JSON.parse(await readFile(path.join(root, "budget.json"), "utf8"));
  assert.deepEqual(
    ledger.calls.filter(({ status }) => status === "reserved"),
    [],
    "PI-GO-CANCEL-01 a reservation stayed open",
  );
  assert.equal(ledger.reservedMicros, GO_PILOT_QUOTE.maxChargeMicros);
});

// A digest the OpenCode E4 pilot server could pin (the PG18 lab's placeholder).
const E4_PROFILE = "a".repeat(64);
test("PI-GO-PROFILE-01 the host computes the Pi profile digest and refuses one passed in", async (t) => {
  assert.equal(typeof piHost.piGoProfile, "function", "PI-GO-PROFILE-01 no host-computed digest");
  const profile = piHost.piGoProfile();
  assert.match(profile.sha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(piHost.piGoProfile(), profile, "PI-GO-PROFILE-01 the digest is not stable");
  assert.notEqual(profile.sha256, E4_PROFILE);
  assert.deepEqual(
    {
      harness: profile.description.harness,
      tools: profile.description.tools,
      model: profile.description.model,
    },
    // R2 (Q-R3): the real task's read, edit and write.
    { harness: { name: "pi", version: "1.6.1" }, tools: ["read", "edit", "write"], model: MODEL },
    "PI-GO-PROFILE-01 profile description",
  );
  const e4Root = await privateRoot(t);
  const root = await piRoot(e4Root);
  const { seen, fixture } = await fakeGo(t, root);
  const worker = await fakeWorker(t, { profileSha256: E4_PROFILE });
  const staging = path.join(path.dirname(e4Root), "staged");
  // The qualification entry never takes a digest, not even the E4 one.
  assert.deepEqual(
    await runPiGoQualification({
      ...admitted(root, e4Root, worker.socketPath, () => assert.fail("drive started")),
      profileSha256: E4_PROFILE,
      piPackageDir: path.dirname(e4Root),
      runtimeStaging: staging,
    }),
    { status: "STOP", reason: "PROFILE_DIGEST_REFUSED" },
    "PI-GO-PROFILE-01 a passed-in digest was taken",
  );
  assert.equal(await stat(staging).catch(() => null), null, "PI-GO-PROFILE-01 staged anyway");
  // A worker pinned to the E4 digest never runs the Pi profile.
  assert.deepEqual(
    await runPiGoAttempt(
      admitted(root, e4Root, worker.socketPath, () => assert.fail("drive started"), {
        profileSha256: profile.sha256,
      }),
      fixture,
    ),
    { status: "STOP", reason: "PROFILE_MISMATCH" },
    "PI-GO-PROFILE-01 the Pi host ran under the E4 digest",
  );
  assert.equal(seen.connections, 0);
});
