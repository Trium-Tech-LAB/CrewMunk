// The pilot stack's D32 memory tests opt-in (IRIS_CHAT_REAL_RUN.md, "D32 memory tests"): two more
// Iris projects, R and J, with learning on, only when the launcher passes it on an Iris launch.
// Inputs only: provisioning on PostgreSQL is go-pilot-launcher-local.mjs --iris-memory-tests's.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { piGoProfile } from "../pi-go/pi-go-host.mjs";
import {
  PILOT_EXTRA_CHECKS,
  QUALIFIED,
  readPilotStackInputs,
  requalificationTask,
} from "./go-pilot-stack.mjs";

const base = {
  CREWMUNK_E4_PILOT_PROFILE_SHA256: "a".repeat(64),
  CREWMUNK_E4_PILOT_GIT_BASE_SHA: "b".repeat(40),
  CREWMUNK_E4_PILOT_SOCKET: "/private/tmp/host/worker.sock",
};
const iris = { ...base, CREWMUNK_E4_PILOT_IRIS_SOCKET: "/private/tmp/iris/iris.sock" };

test("without the opt-in, with or without Iris, the stack runs no memory tests", () => {
  for (const env of [base, iris])
    assert.equal(readPilotStackInputs(env).irisMemoryTests, false, JSON.stringify(env));
});

test("the opt-in turns the memory tests on for an Iris launch", () => {
  const inputs = readPilotStackInputs({ ...iris, CREWMUNK_E4_PILOT_IRIS_MEMORY_TESTS: "1" });
  assert.equal(inputs.irisMemoryTests, true);
  assert.equal(inputs.irisSocket, iris.CREWMUNK_E4_PILOT_IRIS_SOCKET);
  assert.equal(inputs.mode, "e4-go-pilot");
});

test("the opt-in takes exactly 1, and never without the Iris host's socket", () => {
  for (const value of ["0", "", "true", "yes", " 1", "01"])
    assert.throws(
      () => readPilotStackInputs({ ...iris, CREWMUNK_E4_PILOT_IRIS_MEMORY_TESTS: value }),
      /E4 pilot stack inputs invalid/,
      JSON.stringify(value),
    );
  assert.throws(
    () => readPilotStackInputs({ ...base, CREWMUNK_E4_PILOT_IRIS_MEMORY_TESTS: "1" }),
    /E4 pilot stack inputs invalid/,
  );
});

// T1 (LAUNCHER_LOT_PLAN §2): the two-harness opt-in serves the E4 profile first and the
// checkout's Pi profile second, in project a under one project cap, both from reviewed receipts.
const E4_QUALIFIED = "35379d51d03395ed961d16f560304ee106781bee174df74cd7335d79959fb69e";
// R2 moves the checkout's Pi profile; until GO-RQ's receipts reach QUALIFIED (a post-GO-RQ commit,
// E9_PATH_PLAN.md §2.2), the accepted inputs are checked against a table that holds it.
const PI_QUALIFIED = "11c9a1181ad6e74693a9307565cc6b3b6caf59223287661967936e6466a4e966";
const withCheckoutPi = () => ({ ...QUALIFIED, [piGoProfile().sha256]: QUALIFIED[PI_QUALIFIED] });
const two = {
  ...base,
  CREWMUNK_E4_PILOT_TWO_HARNESS: "1",
  CREWMUNK_E4_PILOT_PROFILE_SHA256: E4_QUALIFIED,
  CREWMUNK_E4_PILOT_PI_CAP_CENTS: "250",
};

test("TWO-INPUTS-01 the two-harness opt-in: accepted and refused inputs", async () => {
  const { qualifiedReceipt } = await import("./go-pilot-stack.mjs");
  for (const cents of ["25", "120", "250"]) {
    const inputs = readPilotStackInputs(
      { ...two, CREWMUNK_E4_PILOT_PI_CAP_CENTS: cents },
      withCheckoutPi(),
    );
    assert.deepEqual(
      [inputs.mode, inputs.profileSha256, inputs.piCapCents, inputs.secondProfile],
      [
        "e4-go-pilot",
        E4_QUALIFIED,
        Number(cents),
        { mode: "pi-go-qualification", profileSha256: piGoProfile().sha256 },
      ],
      `TWO-INPUTS-01 cap ${cents}`,
    );
  }
  const { CREWMUNK_E4_PILOT_PROFILE_SHA256: _e4, ...noE4 } = two;
  const { CREWMUNK_E4_PILOT_PI_CAP_CENTS: _cap, ...noCap } = two;
  for (const [label, env] of [
    ["no E4 profile", noE4],
    ["no Pi cap", noCap],
    ["a cap above EUR 2.50", { ...two, CREWMUNK_E4_PILOT_PI_CAP_CENTS: "251" }],
    ["a cap below one call", { ...two, CREWMUNK_E4_PILOT_PI_CAP_CENTS: "24" }],
    [
      "the Pi profile as the E4 one",
      { ...two, CREWMUNK_E4_PILOT_PROFILE_SHA256: piGoProfile().sha256 },
    ],
    [
      "an E4 profile with no reviewed receipt",
      { ...two, CREWMUNK_E4_PILOT_PROFILE_SHA256: "a".repeat(64) },
    ],
    [
      "the Iris opt-in",
      { ...two, CREWMUNK_E4_PILOT_IRIS_SOCKET: iris.CREWMUNK_E4_PILOT_IRIS_SOCKET },
    ],
    [
      "the memory tests opt-in",
      {
        ...two,
        CREWMUNK_E4_PILOT_IRIS_SOCKET: iris.CREWMUNK_E4_PILOT_IRIS_SOCKET,
        CREWMUNK_E4_PILOT_IRIS_MEMORY_TESTS: "1",
      },
    ],
    ...["0", "", "true", " 1"].map((value) => [
      `opt-in ${JSON.stringify(value)}`,
      { ...two, CREWMUNK_E4_PILOT_TWO_HARNESS: value },
    ]),
  ])
    assert.throws(
      () => readPilotStackInputs(env, withCheckoutPi()),
      /E4 pilot stack inputs invalid/,
      `TWO-INPUTS-01 accepted ${label}`,
    );
  // R2: the checkout's Pi profile is not qualified yet, so the default table refuses the stack.
  assert.throws(() => readPilotStackInputs(two), /E4 pilot stack inputs invalid/);
  // Each profile's receipt is a reviewed one of its own mode, present at HEAD.
  const e4Receipt = qualifiedReceipt(E4_QUALIFIED, "e4-go-pilot");
  assert.match(e4Receipt, /^implementation\/evidence\/.+\.json$/);
  assert.match(
    qualifiedReceipt(PI_QUALIFIED, "pi-go-qualification"),
    /PI_GO_REAL_20261203_RESULT\.json$/,
  );
  for (const [label, refused] of [
    [
      "the E4 receipt for a Pi profile",
      () => qualifiedReceipt(E4_QUALIFIED, "pi-go-qualification"),
    ],
    ["the Pi receipt for an E4 profile", () => qualifiedReceipt(PI_QUALIFIED, "e4-go-pilot")],
    [
      "an entry of another mode",
      () =>
        qualifiedReceipt(E4_QUALIFIED, "e4-go-pilot", {
          [E4_QUALIFIED]: { mode: "pi-go-qualification", receipt: e4Receipt },
        }),
    ],
    [
      "a receipt absent at HEAD",
      () =>
        qualifiedReceipt(E4_QUALIFIED, "e4-go-pilot", {
          [E4_QUALIFIED]: {
            mode: "e4-go-pilot",
            receipt: "implementation/evidence/NOT_AT_HEAD.json",
          },
        }),
    ],
  ])
    assert.throws(refused, /E4 pilot stack inputs invalid/, `TWO-INPUTS-01 accepted ${label}`);
});

// R2 (Q-R6): the re-qualification request's task is the reviewed requalification-task.json, the
// same text for both harnesses, pending the owner's pin at GO-RQ.
test("RT-STACK-01 the request's deliverable and criteria come from requalification-task.json", () => {
  const file = JSON.parse(
    readFileSync(new URL("./requalification-task.json", import.meta.url), "utf8"),
  );
  assert.equal(file.status, "pending-owner-pin");
  assert.equal(file.deliverable, "Add an optional due date to to-do items, with one test");
  const task = requalificationTask();
  assert.deepEqual(task, { deliverable: file.deliverable, criteria: file.criteria });
  assert.ok(task.criteria.length > 0 && task.criteria.every((c) => typeof c === "string" && c));
  // The brief the server hands the host (go-pilot.ts goPilotBrief) stays under its 3072 bytes.
  const brief = JSON.stringify({ criteria: task.criteria, deliverable: task.deliverable });
  assert.ok(Buffer.byteLength(brief) <= 3072, String(Buffer.byteLength(brief)));
  for (const [name, bad] of [
    ["empty deliverable", { ...file, deliverable: "" }],
    ["no criteria", { ...file, criteria: [] }],
    ["a criterion not text", { ...file, criteria: [1] }],
    ["over 3072 bytes", { ...file, deliverable: "x".repeat(3100) }],
    ["an extra key", { ...file, extra: true }],
  ])
    assert.throws(
      () => requalificationTask(JSON.stringify(bad)),
      /E4 pilot stack inputs invalid/,
      `RT-STACK-01 ${name}`,
    );
});

test("D82-STACK-01 the extra-checks opt-in: exactly 1, the E4 pilot alone, and an envelope one Go call covers", () => {
  assert.equal(readPilotStackInputs(base).extraChecks, undefined);
  assert.equal(
    readPilotStackInputs({ ...base, CREWMUNK_E4_PILOT_EXTRA_CHECKS: "1" }).extraChecks,
    true,
  );
  for (const env of [
    { ...base, CREWMUNK_E4_PILOT_EXTRA_CHECKS: "true" },
    { ...base, CREWMUNK_E4_PILOT_EXTRA_CHECKS: "1", CREWMUNK_E4_PILOT_PI_CAP_CENTS: "120" },
    { ...base, CREWMUNK_E4_PILOT_EXTRA_CHECKS: "1", CREWMUNK_E4_PILOT_TWO_HARNESS: "1" },
  ])
    assert.throws(
      () => readPilotStackInputs(env),
      /E4 pilot stack inputs invalid/,
      JSON.stringify(env),
    );
  // Each check's share of the envelope covers at least one 25-cent call; its minutes fit the
  // server's 10-minute attempt; the task keeps EUR 3.50 of the plan's 4.50.
  const { maxCostEur, maxChecks, maxMinutes, families } = PILOT_EXTRA_CHECKS;
  assert.ok(Math.floor((maxCostEur * 100) / maxChecks) >= 25);
  assert.ok(maxMinutes * 60 < 600);
  assert.deepEqual(families, ["unit"]);
  assert.equal(4.5 - maxCostEur, 3.5);
});
