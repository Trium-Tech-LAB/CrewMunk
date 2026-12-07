import { createHash } from "node:crypto";
import {
  type E3DecisionRule,
  type E3ErrorCode,
  type E3ErrorDetail,
  type E3LimitName,
  canonicalJson,
} from "@crewmunk/contracts";
export class WorkflowError extends Error {
  constructor(
    public readonly code: E3ErrorCode,
    public readonly limit?: E3LimitName,
    // A detail of the code with its own text (E3ErrorDetails).
    public readonly detail?: E3ErrorDetail,
  ) {
    super(code);
  }
}
export const hashCanonical = (value: unknown) =>
  createHash("sha256").update(canonicalJson(value)).digest("hex");
export function assertAcyclic(edges: readonly (readonly [string, string])[]): void {
  const outgoing = new Map<string, Set<string>>();
  const degree = new Map<string, number>();
  for (const [from, to] of edges) {
    if (!outgoing.has(from)) outgoing.set(from, new Set());
    if (!degree.has(from)) degree.set(from, 0);
    if (!degree.has(to)) degree.set(to, 0);
    const targets = outgoing.get(from);
    if (targets && !targets.has(to)) {
      targets.add(to);
      degree.set(to, (degree.get(to) ?? 0) + 1);
    }
  }
  const ready = [...degree].filter(([, n]) => n === 0).map(([key]) => key);
  let visited = 0;
  for (let i = 0; i < ready.length; i++) {
    const node = ready[i];
    if (node === undefined) continue;
    visited++;
    for (const to of outgoing.get(node) ?? []) {
      const next = (degree.get(to) ?? 0) - 1;
      degree.set(to, next);
      if (next === 0) ready.push(to);
    }
  }
  if (visited !== degree.size) throw new WorkflowError("DEPENDENCY_CYCLE");
}
export interface DecisionVote {
  actorId: string;
  choice: "approve" | "reject";
  eligible: boolean;
}
export function decisionStatus(
  rule: E3DecisionRule,
  votes: readonly DecisionVote[],
  authorId: string,
): "pending" | "approved" | "rejected" {
  const allowed = new Set([
    ...rule.reviewerIds,
    ...rule.businessReviewerIds,
    ...rule.technicalReviewerIds,
  ]);
  // Each listed human's latest vote is their position, so a reject wins in any vote order.
  const latest = new Map<string, DecisionVote>();
  for (const vote of votes)
    if (vote.actorId !== authorId && allowed.has(vote.actorId)) latest.set(vote.actorId, vote);
  const positions = [...latest.values()];
  if (positions.some((v) => v.choice === "reject" && v.eligible)) return "rejected";
  // A reject that lost eligibility never turns into consent: its voter must decide again.
  if (positions.some((v) => v.choice === "reject")) return "pending";
  const approved = new Set(positions.filter((v) => v.eligible).map((v) => v.actorId));
  if (rule.mode === "named" || rule.mode === "one_of")
    return approved.size ? "approved" : "pending";
  if (rule.mode === "two_distinct") return approved.size >= 2 ? "approved" : "pending";
  return rule.businessReviewerIds.some(
    (a) => approved.has(a) && rule.technicalReviewerIds.some((b) => a !== b && approved.has(b)),
  )
    ? "approved"
    : "pending";
}
/**
 * Whether the reviewers who can still vote can complete a pending decision (contract 2.5). The
 * plan author never counts, and a lapsed reject by someone who can no longer vote blocks for ever.
 */
export function decisionSatisfiable(
  rule: E3DecisionRule,
  votes: readonly DecisionVote[],
  authorId: string,
  canVote: ReadonlySet<string>,
): boolean {
  const can = (ids: readonly string[]) => ids.filter((id) => id !== authorId && canVote.has(id));
  const listed = new Set([
    ...rule.reviewerIds,
    ...rule.businessReviewerIds,
    ...rule.technicalReviewerIds,
  ]);
  const latest = new Map<string, DecisionVote>();
  for (const vote of votes)
    if (vote.actorId !== authorId && listed.has(vote.actorId)) latest.set(vote.actorId, vote);
  for (const vote of latest.values())
    if (vote.choice === "reject" && !vote.eligible && !canVote.has(vote.actorId)) return false;
  if (rule.mode === "named" || rule.mode === "one_of") return can(rule.reviewerIds).length >= 1;
  if (rule.mode === "two_distinct") return can(rule.reviewerIds).length >= 2;
  const technical = can(rule.technicalReviewerIds);
  return can(rule.businessReviewerIds).some((a) => technical.some((b) => a !== b));
}
export function questionBlocksTask(
  key: string,
  tasks: readonly { key: string; dependsOn: readonly string[] }[],
  questions: readonly { taskKeys: readonly string[]; blocking: boolean; answered: boolean }[],
): boolean {
  const required = new Set([key]);
  const todo = [key];
  for (let i = 0; i < todo.length; i++) {
    for (const dep of tasks.find((t) => t.key === todo[i])?.dependsOn ?? []) {
      if (!required.has(dep)) {
        required.add(dep);
        todo.push(dep);
      }
    }
  }
  return questions.some(
    (q) =>
      q.blocking &&
      !q.answered &&
      (q.taskKeys.length === 0 || q.taskKeys.some((t) => required.has(t))),
  );
}
