import {
  type Capability,
  type E3AdmissionBlockReason,
  type E3ErrorCode,
  E3ErrorDetails,
  E3ErrorMessages,
  type E3PlanPayload,
  type E3RequestDto,
  type E3Target,
  WorkflowProofRepresentation,
} from "@crewmunk/contracts";
import type { WorkflowError } from "@crewmunk/domain";
import type { FastifyRequest } from "fastify";

export function usesCurrentProjectRepresentation(request: FastifyRequest) {
  const version = request.headers["x-crewmunk-project-representation"];
  return version === "2" || version === "3";
}

export function supportsScreenRoutes(request: FastifyRequest) {
  return request.headers["x-crewmunk-project-representation"] === "3";
}

export function supportsWorkflowProofs(request: FastifyRequest) {
  return (
    request.headers[WorkflowProofRepresentation.header] === WorkflowProofRepresentation.version
  );
}

export function exposeWorkflowTarget(request: FastifyRequest, target: E3Target): E3Target {
  if (target.kind === "unqualified" || supportsScreenRoutes(request)) return target;
  const { captureSha256: _captureSha256, ...legacy } = target;
  return legacy.route === "/" ? legacy : { kind: "unqualified" };
}

// Reasons added after representation 2, read there as the closest reason it knows.
const legacyReason: Partial<Record<E3AdmissionBlockReason, E3AdmissionBlockReason>> = {
  DECISION_REJECTED: "DECISION_REQUIRED",
  NO_ELIGIBLE_REVIEWER: "DECISION_REQUIRED",
  EXECUTION_SLOT_HELD: "RUN_ACTIVE",
  EXECUTION_SLOT_BUSY: "RUN_ACTIVE",
};
const legacyReasons = (reasons: E3AdmissionBlockReason[]) => [
  ...new Set(reasons.map((reason) => legacyReason[reason] ?? reason)),
];

// Codes added after representation 2, read there as the closest code it knows, with its text.
const legacyCode: Partial<Record<E3ErrorCode, E3ErrorCode>> = {
  PROFILE_UNAVAILABLE: "RISK_BLOCKED",
};
// The code and text a workflow refusal is sent with: a detail's own text under its code. A detail
// paired with another code is dropped: its text would fail the error schema (a 500, not a 4xx).
// So is any detail for representation 2, whose strict schema predates the details' texts.
export function exposeWorkflowError(request: FastifyRequest, { code, detail }: WorkflowError) {
  const current = supportsScreenRoutes(request);
  const legacy = !current && legacyCode[code];
  if (legacy) return { code: legacy, message: E3ErrorMessages[legacy] };
  const own =
    current && detail && E3ErrorDetails[detail].code === code ? E3ErrorDetails[detail] : undefined;
  return { code, message: own?.message ?? E3ErrorMessages[code] };
}

// N/N-1 (contract 2.11): representation 2 predates the E4 pilot's completed state and receipt.
// It reads a completed run as an outcome to check, never as a simulation it could trust.
export function legacyRun<T extends { state: string; reason: unknown; receipt: unknown }>(run: T) {
  return run.state === "completed"
    ? { ...run, state: "uncertain" as const, reason: "RECOVERY_REQUIRED" as const, receipt: null }
    : run;
}
export function legacyRequestState<T extends string>(state: T) {
  return state === "completed" ? ("uncertain" as const) : state;
}

// D34: a task's harness is representation 3 only; an older client's strict schema refuses it.
// So are the checks it retains from accepted decisions, the extra checks it authorizes and the
// project's test setting the plan records (E10 lot 3).
export function exposePlanPayload(request: FastifyRequest, payload: E3PlanPayload): E3PlanPayload {
  if (supportsScreenRoutes(request)) return payload;
  const { testSettings: _testSettings, ...legacy } = payload;
  return {
    ...legacy,
    tasks: payload.tasks.map(
      ({ harness: _harness, references: _references, extraChecks: _extraChecks, ...task }) => task,
    ),
  };
}

// D33: the plan's phase is representation 3 only, as its tasks' harness is; so is COLLAB23's
// drafter.
function legacyPlan(
  request: FastifyRequest,
  { phase: _phase, draftedBy: _draftedBy, ...plan }: NonNullable<E3RequestDto["plan"]>,
) {
  return { ...plan, payload: exposePlanPayload(request, plan.payload) };
}

export function exposeWorkflowRequest(request: FastifyRequest, value: E3RequestDto): E3RequestDto {
  const taskEligibility = supportsWorkflowProofs(request)
    ? value.taskEligibility
    : value.taskEligibility.map(({ businessDependencyHash: _hash, ...task }) => task);
  const exposed = {
    ...value,
    target: exposeWorkflowTarget(request, value.target),
    taskEligibility,
  };
  if (supportsScreenRoutes(request)) return exposed;
  // N/N-1 (contract 2.11): an older client's strict schema refuses fields it does not know.
  const {
    decision: _decision,
    reviewQueue: _queue,
    decided: _decided,
    // E10 lot 4: an agent's extra checks are representation 3 only.
    extraChecks: _extraChecks,
    ...legacy
  } = exposed;
  return {
    ...legacy,
    plan: value.plan && legacyPlan(request, value.plan),
    state: legacyRequestState(value.state),
    runs: value.runs.map(({ executorCalled: _called, profile: _profile, ...run }) =>
      legacyRun(run),
    ),
    decisions: value.decisions.map(
      ({ supersededByRule: _rule, solo: _solo, ...decision }) => decision,
    ),
    // D17's solo label is representation 3 only.
    planHistory: value.planHistory.map(({ solo: _solo, draftedBy: _draftedBy, ...plan }) => plan),
    // Representation 2 has no RULE_SET_BY_AUTHOR; the voter is not assigned under any rule.
    currentDecisionEligibility:
      value.currentDecisionEligibility.reason === "RULE_SET_BY_AUTHOR"
        ? { ...value.currentDecisionEligibility, reason: "NOT_ASSIGNED" }
        : value.currentDecisionEligibility,
    eligibility: {
      ...value.eligibility,
      blockedReasons: legacyReasons(value.eligibility.blockedReasons),
    },
    taskEligibility: taskEligibility.map((task) => ({
      ...task,
      blockedReasons: legacyReasons(task.blockedReasons),
    })),
  };
}

export function exposeProjectCapabilities(request: FastifyRequest, capabilities: Capability[]) {
  // The repository-scoped build permission is reported only after a fresh forge read.
  const visible = capabilities.filter((capability) => capability !== "project.build_candidate");
  return usesCurrentProjectRepresentation(request)
    ? visible
    : visible.filter(
        (capability) =>
          capability !== "project.review_candidate" &&
          capability !== "project.accept_candidate" &&
          capability !== "project.propose_pilot" &&
          capability !== "project.admit_metered_run",
      );
}
