import type { E3HandoverResponse, E3RequestDto } from "@crewmunk/contracts";
import { expect, test } from "vitest";
import {
  type NextAction,
  type SubjectFacts,
  effectiveRights,
  nextAction,
} from "../src/next-action";
import { detail, plan, questionId, run, user } from "./workflow-fixtures";

const capabilities = [
  "project.read",
  "project.submit_requests",
  "project.manage_workflow",
  "project.review_plans",
  "project.admit_recipe",
];
const blocked = (reason: E3RequestDto["eligibility"]["blockedReasons"][number]) => ({
  taskEligibility: [
    { taskKey: "change", planRevision: 1, canAdmit: false, blockedReasons: [reason] },
  ],
  eligibility: { canAmend: true, canManage: true, canAdmit: false, blockedReasons: [reason] },
});
// A planned request awaiting a plan decision that the reader is eligible to take.
const planned: E3RequestDto = {
  ...detail,
  state: "awaiting_decision",
  plan: { revision: 1, sha256: "b".repeat(64), payload: plan, author: user },
  currentDecisionEligibility: { canDecide: true, reason: null },
  ...blocked("PLAN_UNAPPROVED"),
};
const ready: Partial<E3RequestDto> = {
  state: "ready",
  taskEligibility: [{ taskKey: "change", planRevision: 1, canAdmit: true, blockedReasons: [] }],
  eligibility: { canAmend: true, canManage: true, canAdmit: true, blockedReasons: [] },
};
const notDecider = { currentDecisionEligibility: { canDecide: false, reason: "NOT_ASSIGNED" } };
const handover = (
  status: E3HandoverResponse["status"],
  extra: Partial<E3HandoverResponse> = {},
): E3HandoverResponse => ({
  status,
  requestVersion: 1,
  planRevision: 1,
  basisHash: "c".repeat(64),
  predecessor: { id: run.id, actorId: user.id },
  grant: null,
  resolutionOwnerId: "manager-public",
  canAssign: false,
  canAccept: false,
  ...extra,
});
const grant = {
  id: "77777777-7777-4777-8777-777777777777",
  assignedById: "manager-public",
  successorId: "successor-public",
  requestVersion: 1,
  planRevision: 1,
  basisHash: "c".repeat(64),
  businessDependencyHash: null,
  profileId: "e3-local-simulation-v1" as const,
  maxCostCents: null,
  acceptedRunId: null,
};
const recipient = { id: "reviewer-public", name: "Relecteur", email: "reviewer@example.test" };
type AnswerReason = E3RequestDto["questions"][number]["answerEligibility"]["reason"];
const question = (
  canAnswer: boolean,
  answered = false,
  reason: AnswerReason = canAnswer ? null : "NOT_ASSIGNED",
) => ({
  questions: [
    {
      id: questionId,
      revision: 1,
      text: "Quel format ?",
      recipient,
      blocking: true,
      taskKeys: ["change"],
      contextHash: "d".repeat(64),
      answer: answered
        ? {
            actor: recipient,
            text: "PNG",
            contextHash: "d".repeat(64),
            createdAt: detail.updatedAt,
            invalidated: false,
          }
        : null,
      answerEligibility: { canAnswer, reason },
    },
  ],
});

// An uncertain run the server has since settled (receipt, confirmed stop or reconciliation).
const settled = {
  ...run,
  state: "uncertain" as const,
  reason: "RECOVERY_REQUIRED" as const,
  startedAt: run.queuedAt,
  finishedAt: run.queuedAt,
};

function facts(
  over: Partial<SubjectFacts> = {},
  request: Partial<E3RequestDto> = {},
  handovers: Record<string, E3HandoverResponse> = {},
): SubjectFacts {
  return {
    connection: "live",
    request: { ...planned, ...request },
    capabilities,
    decisionFenced: false,
    planActionsBlocked: false,
    handover: (taskKey) => handovers[taskKey],
    ...over,
  };
}
const you = { kind: "you" } as const;
const unknown = { kind: "unknown" } as const;
const current = { freshness: "current", conflict: false } as const;

const rows: [string, SubjectFacts, Partial<NextAction>][] = [
  [
    "1 · revoked access wins over every other fact",
    facts({ lost: "revoked", connection: "offline", decisionFenced: true }),
    { step: "revoked", actor: unknown, command: false },
  ],
  [
    "1 · an unavailable subject",
    facts({ lost: "unavailable", request: null }),
    { step: "unavailable", actor: unknown, command: false },
  ],
  [
    "missing request facts are unknown",
    facts({ request: null }),
    { step: "unknown", actor: unknown, command: false },
  ],
  [
    "2 · a6391d6: SSE gap keeps the last-known value, marked stale, without command",
    facts({ connection: "gap", decisionFenced: true, planActionsBlocked: true }),
    { step: "awaiting_decision", actor: you, freshness: "stale", command: false },
  ],
  [
    "2 · offline keeps the last-known value, marked offline",
    facts({ connection: "offline", decisionFenced: true, planActionsBlocked: true }, ready),
    { step: "ready", actor: you, freshness: "offline", command: false },
  ],
  [
    "2 · a list row at another version marks the detail stale",
    facts({ summary: { ...planned, version: 2 } }),
    { step: "awaiting_decision", freshness: "stale", command: false },
  ],
  [
    "3 · 6d697b0: an unresolved attempt with a suspended task is an unknown effect, never admission",
    facts(
      {},
      {
        state: "uncertain",
        runs: [
          {
            ...run,
            state: "failed",
            reason: "AUTHORIZATION_CHANGED",
            startedAt: run.queuedAt,
            finishedAt: run.queuedAt,
          },
        ],
        ...blocked("HANDOVER_REQUIRED"),
      },
    ),
    { step: "effectUnknown", actor: unknown, command: false },
  ],
  [
    "3 · 6d697b0: a settled uncertain run is history; the server's ready state decides",
    facts({}, { ...ready, runs: [settled] }),
    { step: "ready", actor: you, ...current, command: true },
  ],
  [
    "3 · 6d697b0: a cancelled request keeps its settled uncertain run as history",
    // The server refuses cancellation until reconciliation, so cancelled means settled.
    facts({}, { state: "cancelled", runs: [settled] }),
    { step: "cancelled", actor: { kind: "nobody" }, command: false },
  ],
  [
    "3 · a suspended task without a current handover projection",
    facts({}, blocked("HANDOVER_REQUIRED")),
    { step: "suspended", actor: unknown, command: false },
  ],
  [
    "3 · a suspended task waiting for its confirmed stop",
    facts({}, blocked("HANDOVER_REQUIRED"), { change: handover("awaiting_stop") }),
    { step: "suspended", actor: { kind: "execution" }, command: false },
  ],
  [
    "3 · a handover projection of another request version is ignored",
    facts({}, blocked("HANDOVER_REQUIRED"), {
      change: handover("awaiting_assignment", { requestVersion: 0, canAssign: true }),
    }),
    { step: "suspended", actor: unknown, command: false },
  ],
  [
    "4 · a8b81cf: a fenced decision waits for a fresh reading, eligible or not",
    facts({ decisionFenced: true, planActionsBlocked: true }),
    { step: "decisionFenced", actor: unknown, command: false },
  ],
  [
    "4 · a stale decision basis asks the workflow manager for a current plan",
    facts({}, { currentDecisionEligibility: { canDecide: false, reason: "STALE_CONTEXT" } }),
    { step: "decisionStale", actor: you, ...current, command: true },
  ],
  [
    "5 · handover awaiting assignment by the reader",
    facts({}, blocked("HANDOVER_REQUIRED"), {
      change: handover("awaiting_assignment", { canAssign: true }),
    }),
    { step: "handoverAssign", actor: you, ...current, command: true },
  ],
  [
    "5 · handover awaiting assignment by the named resolution owner",
    facts({}, blocked("HANDOVER_REQUIRED"), { change: handover("awaiting_assignment") }),
    { step: "handoverAssign", actor: { kind: "member", id: "manager-public" }, command: false },
  ],
  [
    "5 · handover awaiting assignment with no eligible owner",
    facts({}, blocked("HANDOVER_REQUIRED"), {
      change: handover("awaiting_assignment", { resolutionOwnerId: null }),
    }),
    { step: "handoverAssign", actor: unknown, command: false },
  ],
  [
    "5 · handover assigned to a named successor",
    facts({}, blocked("HANDOVER_REQUIRED"), { change: handover("assigned", { grant }) }),
    { step: "handoverAccept", actor: { kind: "member", id: "successor-public" }, command: false },
  ],
  [
    "5 · handover assigned to the reader",
    facts({}, blocked("HANDOVER_REQUIRED"), {
      change: handover("assigned", { grant, canAccept: true }),
    }),
    { step: "handoverAccept", actor: you, command: true },
  ],
  [
    "5 · offline keeps the last-known handover step, marked offline, without command",
    facts({ connection: "offline" }, blocked("HANDOVER_REQUIRED"), {
      change: handover("assigned", { grant, canAccept: true }),
    }),
    { step: "handoverAccept", actor: you, freshness: "offline", command: false },
  ],
  [
    "6 · blocked plan actions wait for the current server state",
    facts({ planActionsBlocked: true }, ready),
    { step: "actionsBlocked", actor: unknown, command: false },
  ],
  [
    "7 · a blocking question names its recipient",
    facts({}, question(false)),
    {
      step: "question",
      actor: { kind: "member", id: recipient.id, name: recipient.name },
      command: false,
    },
  ],
  [
    "7 · a blocking question the reader may not answer for lack of capability names its recipient",
    facts({}, question(false, false, "MISSING_CAPABILITY")),
    { step: "question", actor: { kind: "member", id: recipient.id, name: recipient.name } },
  ],
  [
    "7 · a stale blocking question has no known answerer",
    facts({}, question(false, false, "STALE_CONTEXT")),
    { step: "question", actor: unknown, command: false },
  ],
  [
    "7 · a blocking question with an invalidated answer has no known answerer",
    {
      ...facts(),
      request: {
        ...planned,
        questions: question(false, true, "ALREADY_ANSWERED").questions.map((q) => ({
          ...q,
          answer: q.answer && { ...q.answer, invalidated: true },
        })),
      },
    },
    { step: "question", actor: unknown, command: false },
  ],
  [
    "7 · a blocking question the reader may answer",
    facts({}, question(true)),
    { step: "question", actor: you, command: true },
  ],
  [
    "7 · an answered blocking question no longer blocks",
    facts({}, question(false, true)),
    { step: "awaiting_decision", actor: you, command: true },
  ],
  [
    "8 · triage by an eligible workflow manager",
    facts({}, { state: "triage", plan: null }),
    { step: "triage", actor: you, ...current, command: true },
  ],
  [
    "8 · planning without the server's manage eligibility has an unknown actor",
    facts(
      { capabilities: ["project.read"] },
      {
        state: "planning",
        plan: null,
        currentDecisionEligibility: { canDecide: false, reason: "MISSING_CAPABILITY" },
        eligibility: { canAmend: false, canManage: false, canAdmit: false, blockedReasons: [] },
        taskEligibility: [],
      },
    ),
    { step: "planning", actor: unknown, command: false },
  ],
  [
    "8 · awaiting decision by an eligible reviewer",
    facts(),
    { step: "awaiting_decision", actor: you, ...current, command: true },
  ],
  [
    "8 · a role is never eligibility: not assigned means unknown actor, no command",
    facts({}, notDecider),
    { step: "awaiting_decision", actor: unknown, command: false },
  ],
  ["8 · ready for admission", facts({}, ready), { step: "ready", actor: you, command: true }],
  [
    "8 · running belongs to the execution",
    facts({}, { state: "running" }),
    { step: "running", actor: { kind: "execution" }, command: false },
  ],
  [
    "8 · queued belongs to the execution",
    facts({}, { state: "queued" }),
    { step: "queued", actor: { kind: "execution" }, command: false },
  ],
  [
    "8 · simulated has nothing pending",
    facts({}, { state: "simulated" }),
    { step: "simulated", actor: { kind: "nobody" }, command: false },
  ],
  [
    "8 · cancelled has nothing pending",
    facts({}, { state: "cancelled" }),
    { step: "cancelled", actor: { kind: "nobody" }, command: false },
  ],
  [
    "8 · failed without admission eligibility has an unknown actor",
    facts({}, { state: "failed" }),
    { step: "failed", actor: unknown, command: false },
  ],
  [
    "disagree · 6d697b0 pre-fix shape: an admissible task that lists a blocker",
    facts(
      {},
      {
        ...ready,
        taskEligibility: [
          {
            taskKey: "change",
            planRevision: 1,
            canAdmit: true,
            blockedReasons: ["HANDOVER_REQUIRED"],
          },
        ],
      },
    ),
    { step: "unknown", conflict: true, command: false },
  ],
  [
    "disagree · ready without an admissible task",
    facts({}, { state: "ready" }),
    { step: "unknown", conflict: true, command: false },
  ],
  [
    "list · a new request: the stored triage row, the reader's planning detail, same version",
    facts(
      { summary: { ...planned, state: "triage" } },
      {
        state: "planning",
        plan: null,
        currentDecisionEligibility: { canDecide: false, reason: "STALE_CONTEXT" },
      },
    ),
    { step: "planning", actor: you, ...current, command: true },
  ],
  [
    "list · an approved request: the stored awaiting_decision row, the admissible detail",
    facts({ summary: { ...planned, state: "awaiting_decision" } }, ready),
    { step: "ready", actor: you, ...current, command: true },
  ],
  [
    "list · after a run: the stored simulated row, the reader's ready detail",
    facts({ summary: { ...planned, state: "simulated" } }, ready),
    { step: "ready", actor: you, ...current, command: true },
  ],
  [
    "disagree · manage eligibility without the manage capability",
    facts({ capabilities: ["project.read", "project.review_plans"] }),
    { step: "unknown", conflict: true, command: false },
  ],
  [
    "disagree · amend eligibility without the submit or manage capability",
    facts(
      { capabilities: ["project.read"] },
      {
        state: "planning",
        plan: null,
        currentDecisionEligibility: { canDecide: false, reason: "MISSING_CAPABILITY" },
        eligibility: { canAmend: true, canManage: false, canAdmit: false, blockedReasons: [] },
        taskEligibility: [],
      },
    ),
    { step: "unknown", conflict: true, command: false },
  ],
  [
    "disagree · a decision eligibility with a refusal reason",
    facts({}, { currentDecisionEligibility: { canDecide: true, reason: "NOT_ASSIGNED" } }),
    { step: "unknown", conflict: true, command: false },
  ],
  [
    "disagree · awaiting decision without a plan",
    facts({}, { plan: null }),
    { step: "unknown", conflict: true, command: false },
  ],
  [
    "disagree · a suspended task whose handover says none is required",
    facts({}, blocked("HANDOVER_REQUIRED"), { change: handover("not_required") }),
    { step: "unknown", conflict: true, command: false },
  ],
];

test.each(rows)("%s", (_name, input, expected) => {
  expect(nextAction(input)).toMatchObject(expected);
});

test("effective rights need both the server eligibility and the capability", () => {
  expect(effectiveRights(planned, capabilities)).toEqual(["amend", "manage", "decide"]);
  expect(
    effectiveRights({ ...planned, ...ready }, ["project.read", "project.manage_workflow"]),
  ).toEqual(["amend", "manage"]);
  expect(effectiveRights({ ...planned, ...notDecider }, capabilities)).toEqual(["amend", "manage"]);
  // An amend eligibility read before the submit capability was withdrawn grants nothing.
  expect(effectiveRights(planned, ["project.read", "project.review_plans"])).toEqual(["decide"]);
  expect(effectiveRights(planned, ["project.read", "project.submit_requests"])).toEqual(["amend"]);
});
