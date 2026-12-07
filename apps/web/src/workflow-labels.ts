import type { E3AdmissionBlockReason, E3Capability, E3RequestState } from "@crewmunk/contracts";
import { t } from "./i18n";
// D57: a plan that reads awaiting_decision after a decision says which one it was.
export const requestStateLabel = (state: E3RequestState, decided?: "approved" | "rejected") =>
  t(
    state === "awaiting_decision" && decided === "approved"
      ? "state.approvedWaiting"
      : state === "awaiting_decision" && decided === "rejected"
        ? "state.refused"
        : `state.${state}`,
  );
export const blockLabel = (reason: E3AdmissionBlockReason) => t(`block.${reason}`);
// A right is shown by its catalogue label, never by its raw capability id.
const rights = () => ({
  manageRight: capabilityLabel("project.manage_workflow"),
  acceptRight: capabilityLabel("project.accept_candidate"),
});
// Who must act on the plan decision (contract 2.5, NR-A4); the name is appended when known.
// A grant wait names the access administrator who can grant the right (D2), when there is one.
export const decisionWaitLabel = (
  wait:
    | "reviewers"
    | "workflow_manager"
    | "manager_grant"
    | "other_manager_grant"
    | "access_administrator",
) => t(`decision.wait.${wait}`, rights());
// The Git correction's designation section (contract 2.10, L1-O2).
export const designationLabel = (
  key:
    | "section"
    | "designatedBy"
    | "none"
    | "workflow_manager"
    | "validator_grant"
    | "manager_grant"
    | "access_administrator"
    | "field"
    | "choose"
    | "submit",
) => t(`designation.${key}`, rights());
export const capabilityLabel = (capability: E3Capability) => t(`capability.${capability}`);
export const decisionReason = (
  reason:
    | "MISSING_CAPABILITY"
    | "NOT_ASSIGNED"
    | "OWN_PLAN"
    | "STALE_CONTEXT"
    | "ALREADY_DECIDED"
    | "ALREADY_ANSWERED"
    | "RULE_SET_BY_AUTHOR",
) => t(`decision.reason.${reason}`);
export function planActionLabels() {
  return {
    waiting: t("plan.waiting"),
    outcomeUnknown: t("plan.outcomeUnknown"),
    decisionUnknown: t("plan.decisionUnknown"),
    decisionRecorded: t("plan.decisionRecorded"),
    commentStale: t("plan.commentStale"),
    useComment: t("plan.useComment"),
    ruleStale: t("plan.ruleStale"),
    useRule: t("plan.useRule"),
  };
}
export const lines = (value: string) =>
  value.split(/\r?\n/).filter((line) => line.trim().length > 0);
