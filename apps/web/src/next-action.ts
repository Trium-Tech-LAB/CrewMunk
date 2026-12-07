import type { E3HandoverResponse, E3RequestDto, E3RequestSummaryDto } from "@crewmunk/contracts";

/** What the client knows from the server about one request. Roles are deliberately absent. */
export type SubjectFacts = {
  /** The server refused the project (revoked) or the request (unavailable). */
  lost?: "revoked" | "unavailable" | undefined;
  /** "http": no live stream; "gap": the live stream dropped, so events may be missing. */
  connection: "http" | "live" | "gap" | "offline";
  /** The last-known server reading of the request. */
  request: E3RequestDto | null;
  /** The list row of the same request, when the list holds one; only its version is compared. */
  summary?: E3RequestSummaryDto | undefined;
  /** The server's current capabilities of the reader in this project. */
  capabilities: readonly string[];
  /** Business decisions wait for a fresh snapshot (a8b81cf, a6391d6). */
  decisionFenced: boolean;
  planActionsBlocked: boolean;
  /** The current handover projection of a task, when one was read. */
  handover: (taskKey: string) => E3HandoverResponse | undefined;
};

export type Step =
  | "revoked"
  | "unavailable"
  | "effectUnknown"
  | "suspended"
  | "decisionFenced"
  | "decisionStale"
  | "handoverAssign"
  | "handoverAccept"
  | "actionsBlocked"
  | "question"
  | "teamWait"
  | Exclude<E3RequestDto["state"], "uncertain">
  | "unknown";
export type Actor =
  | { kind: "you" | "execution" | "nobody" | "unknown" }
  | { kind: "member"; id: string; name?: string };
export type NextAction = {
  step: Step;
  actor: Actor;
  freshness: "current" | "stale" | "offline";
  /** The facts disagree, so the step is unknown. */
  conflict: boolean;
  /** The reader may act now: the server says so and the reading is current. */
  command: boolean;
};

const you: Actor = { kind: "you" };
const unknown: Actor = { kind: "unknown" };
const member = (id: string | null | undefined, name?: string): Actor =>
  id ? { kind: "member", id, ...(name && { name }) } : unknown;

// The waits no member of the request can end: the slot and the shared budget (contract 2.9).
const teamWaits = [
  "EXECUTION_SLOT_BUSY",
  "EXECUTION_SLOT_HELD",
  "SHARED_BUDGET_FROZEN",
  "SHARED_BUDGET_EXHAUSTED",
] as const;
export type TeamWait = (typeof teamWaits)[number];
export const isTeamWait = (reason: string): reason is TeamWait =>
  (teamWaits as readonly string[]).includes(reason);
/**
 * The first team wait of an approved plan no task of which can start: the server reads such a
 * request awaiting_decision (D57), though its decision is made.
 */
export function teamWaitReason(request: E3RequestDto) {
  if (request.state !== "awaiting_decision" || request.decided !== "approved") return undefined;
  return request.taskEligibility.flatMap((task) => task.blockedReasons).find(isTeamWait);
}

/** Rights the server grants both by capability and by eligibility on this request. */
// The server grants amend to the author with project.submit_requests or to a workflow manager.
const amendCapable = (capabilities: readonly string[]) =>
  capabilities.includes("project.submit_requests") ||
  capabilities.includes("project.manage_workflow");

export function effectiveRights(request: E3RequestDto, capabilities: readonly string[]) {
  const { eligibility, currentDecisionEligibility } = request;
  const rights = {
    amend: eligibility.canAmend && amendCapable(capabilities),
    manage: eligibility.canManage && capabilities.includes("project.manage_workflow"),
    admit: eligibility.canAdmit && capabilities.includes("project.admit_recipe"),
    decide: currentDecisionEligibility.canDecide && capabilities.includes("project.review_plans"),
  };
  return (Object.keys(rights) as (keyof typeof rights)[]).filter((right) => rights[right]);
}

// Invariants of the server projection (apps/api/src/workflow/data.ts); a break means disagreement.
function disagrees(facts: SubjectFacts, request: E3RequestDto, handovers: Handovers) {
  const { capabilities } = facts;
  const { eligibility, currentDecisionEligibility: decision, taskEligibility: tasks } = request;
  // The list row's state is the stored one, the detail's is projected for this reader, so only
  // their versions compare (staleness, in nextAction).
  return (
    tasks.some((task) => task.canAdmit !== (task.blockedReasons.length === 0)) ||
    eligibility.canAdmit !== tasks.some((task) => task.canAdmit) ||
    eligibility.canManage !== capabilities.includes("project.manage_workflow") ||
    (eligibility.canAmend && !amendCapable(capabilities)) ||
    (eligibility.canAdmit && !capabilities.includes("project.admit_recipe")) ||
    decision.canDecide !== (decision.reason === null) ||
    (decision.canDecide && !capabilities.includes("project.review_plans")) ||
    request.questions.some((q) => q.answerEligibility.canAnswer !== !q.answerEligibility.reason) ||
    (request.state === "ready" && !eligibility.canAdmit) ||
    (["awaiting_decision", "ready"].includes(request.state) && request.plan === null) ||
    handovers.some(({ view }) => view?.status === "not_required")
  );
}

type Handovers = { view: E3HandoverResponse | undefined }[];

function evaluate(facts: SubjectFacts, request: E3RequestDto): Omit<NextAction, "freshness"> {
  const result = (step: Step, actor: Actor) => ({
    step,
    actor,
    conflict: false,
    command: false,
  });
  // A projection of another request version says nothing about this one.
  const views = request.taskEligibility.map((task) => {
    const view = facts.handover(task.taskKey);
    return { task, view: view?.requestVersion === request.version ? view : undefined };
  });
  const suspended = views.filter(({ task }) => task.blockedReasons.includes("HANDOVER_REQUIRED"));
  if (disagrees(facts, request, suspended))
    return { ...result("unknown", unknown), conflict: true };
  const { eligibility, currentDecisionEligibility: decision } = request;

  // Only the server knows whether an uncertain run is settled; its request state says so.
  if (request.state === "uncertain") return result("effectUnknown", unknown);
  const stopping = suspended.filter(({ view }) => !view || view.status === "awaiting_stop");
  if (stopping.length > 0)
    return result(
      "suspended",
      stopping.every(({ view }) => view) ? { kind: "execution" } : unknown,
    );

  if (facts.decisionFenced) return result("decisionFenced", unknown);
  if (request.state === "awaiting_decision" && decision.reason === "STALE_CONTEXT")
    return result("decisionStale", eligibility.canManage ? you : unknown);

  for (const { view } of views) {
    if (view?.status === "awaiting_assignment")
      return result("handoverAssign", view.canAssign ? you : member(view.resolutionOwnerId));
    if (view?.status === "assigned")
      return result("handoverAccept", view.canAccept ? you : member(view.grant?.successorId));
  }

  if (facts.planActionsBlocked) return result("actionsBlocked", unknown);

  const question = request.questions.find((q) => q.blocking && (!q.answer || q.answer.invalidated));
  if (question) {
    const { canAnswer, reason } = question.answerEligibility;
    // A stale or already-answered question cannot be answered by its recipient either.
    const recipientMay = reason === "NOT_ASSIGNED" || reason === "MISSING_CAPABILITY";
    return result(
      "question",
      canAnswer
        ? you
        : recipientMay
          ? member(question.recipient.id, question.recipient.name)
          : unknown,
    );
  }

  switch (request.state) {
    case "triage":
    case "planning":
      return result(request.state, eligibility.canManage ? you : unknown);
    case "awaiting_decision":
      if (teamWaitReason(request)) return result("teamWait", unknown);
      return result(request.state, decision.canDecide ? you : unknown);
    case "ready":
    case "failed":
      return result(request.state, eligibility.canAdmit ? you : unknown);
    case "queued":
    case "running":
      return result(request.state, { kind: "execution" });
    case "simulated":
    case "completed":
    case "cancelled":
      return result(request.state, { kind: "nobody" });
  }
}

/** The next step of a request, by the P4 plan's precedence and from server facts only. */
export function nextAction(facts: SubjectFacts): NextAction {
  if (facts.lost)
    return {
      step: facts.lost,
      actor: unknown,
      freshness: "current",
      conflict: false,
      command: false,
    };
  const { request, summary } = facts;
  if (!request)
    return {
      step: "unknown",
      actor: unknown,
      freshness: "current",
      conflict: false,
      command: false,
    };
  const behind = summary?.id === request.id && summary.version !== request.version;
  const freshness =
    facts.connection === "offline"
      ? "offline"
      : facts.connection === "gap" || behind
        ? "stale"
        : "current";
  // A stale reading shows its last-known step; the fences only follow from the interruption.
  const result = evaluate(
    freshness === "current"
      ? facts
      : { ...facts, decisionFenced: false, planActionsBlocked: false },
    request,
  );
  return {
    ...result,
    freshness,
    command: result.actor.kind === "you" && freshness === "current" && !result.conflict,
  };
}
