import { randomUUID } from "node:crypto";
import {
  E3AudienceLabels,
  type E3Capability,
  type E3DecisionRule,
  type E3Dependency,
  E3Limits,
  type E3RequestDto,
  E3RequestDtoSchema,
  type E3SubmissionPayload,
  E3SubmissionPayloadSchema,
  E3SubmissionPreviewDtoSchema,
  type E3Target,
  canonicalJson,
} from "@crewmunk/contracts";
import type { PoolClient } from "@crewmunk/db";
import {
  WorkflowError,
  decisionSatisfiable,
  decisionStatus,
  hashCanonical,
  questionBlocksTask,
} from "@crewmunk/domain";
import type { FastifyRequest } from "fastify";
import { E1Error, uuidShape } from "../access.js";
import { writeOutboxEvent } from "../outbox.js";
import type { ApplicationServices } from "../services.js";
import type { FileArtifactStore } from "../workshop/artifacts.js";
import { IntegrityOutcome, ownedConversation } from "../workshop/data.js";
import { validPreview } from "../workshop/manifests.js";
// Runtime-only cycle: handover.ts imports this module, both use each other inside functions.
import { suspendedTaskKeys } from "./handover.js";
import { planBudget, sharedBudgetProjection, taskBudgetBlockReason } from "./plan-budget.js";
import type { SnapshotStore } from "./storage.js";
export const audience = {
  kind: "project-authorized-readers",
  includesFutureAuthorizedMembers: true,
} as const;
export const iso = (v: Date) => v.toISOString();
// CI-04 (0046): a plan decision reads the generation of the role it depends on, not the E3 one.
export async function generation(
  c: PoolClient,
  p: string,
  u: string,
  role: "generation" | "plan_author_generation" | "reviewer_generation" = "generation",
) {
  const r = await c.query(
    `SELECT ${role} AS generation FROM workflow_authority_versions WHERE project_id=$1 AND user_id=$2`,
    [p, u],
  );
  if (!r.rowCount) throw new E1Error("FORBIDDEN");
  return String(r.rows[0].generation);
}
// SQLSTATE 55P03 (lock_not_available) from a NOWAIT row lock, in the app or the insert trigger.
export async function failClosed<T>(work: Promise<T>) {
  try {
    return await work;
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "55P03")
      throw new WorkflowError("CAPACITY_BUSY");
    throw error;
  }
}

export async function transaction<T>(
  s: ApplicationServices,
  r: FastifyRequest,
  p: string,
  cap: E3Capability | undefined,
  fn: (c: PoolClient, u: string, session: string) => Promise<T>,
  connection?: PoolClient,
): Promise<T> {
  const action = async (c: PoolClient) => {
    const identity = s.access.identity(r);
    await s.access.projectFor(c, identity.user.id, p, cap);
    const result = await fn(c, identity.user.id, identity.session.id);
    await s.access.projectFor(c, identity.user.id, p, cap);
    // Serialize the final authorization with logout while the project lock is still held.
    await s.access.requireCurrentSession(c, identity, { lockUntilCommit: true });
    return result;
  };
  const value = await s.access.transaction(r, p, action, undefined, connection);
  if (value instanceof IntegrityOutcome) throw value.error ?? new WorkflowError("INTERNAL_ERROR");
  return value;
}
// A read that holds no project lock: one snapshot, read by a reader the snapshot authorizes, so it
// agrees with what a command serialized at that point would see (API-S5-1 review).
export function readTransaction<T>(
  s: ApplicationServices,
  r: FastifyRequest,
  p: string,
  fn: (c: PoolClient, u: string) => Promise<T>,
): Promise<T> {
  return s.access.readTransaction(r, async (c) => {
    const identity = s.access.identity(r);
    await s.access.projectFor(c, identity.user.id, p);
    return fn(c, identity.user.id);
  });
}
export async function requestRow(c: PoolClient, p: string, id: string) {
  return selectRequest(c, p, id, " FOR UPDATE");
}
// Only listRequestState and taskBoardReading read a request without its row lock.
async function selectRequest(c: PoolClient, p: string, id: string, lock: "" | " FOR UPDATE") {
  if (!uuidShape.test(id)) throw new E1Error("NOT_FOUND");
  const r = await c.query(`SELECT * FROM workflow_requests WHERE id=$1 AND project_id=$2${lock}`, [
    id,
    p,
  ]);
  if (!r.rowCount) throw new E1Error("NOT_FOUND");
  return r.rows[0];
}
// A revision in a route is an int4 above zero, written as PostgreSQL writes it; any other answers
// as an unknown revision does (uuidShape), never reaching SQL (22003 past the int4 maximum).
export function revisionNumber(n: string) {
  if (!/^[1-9]\d{0,9}$/.test(n) || Number(n) > 2_147_483_647) throw new E1Error("NOT_FOUND");
  return Number(n);
}
export type RequestRowReader = typeof requestRow;
export async function user(c: PoolClient, id: string) {
  const r = await c.query('SELECT id,name,email FROM "user" WHERE id=$1', [id]);
  if (!r.rowCount) throw new E1Error("NOT_FOUND");
  return r.rows[0];
}
/** A workflow event, keyed `<type>:<id>` (writeOutboxEvent, outbox.ts). */
export const outbox = (
  c: PoolClient,
  p: string,
  u: string,
  type: string,
  id: string,
  payload: object = { id },
) =>
  writeOutboxEvent(c, { projectId: p, actorUserId: u, type, eventKey: `${type}:${id}`, payload });
export async function version(c: PoolClient, id: string) {
  await c.query(
    "UPDATE workflow_requests SET version=version+1,updated_at=clock_timestamp() WHERE id=$1",
    [id],
  );
}
// Recompute in the run transition transaction while writes to the request are serialized.
export async function updateRequestRunState(c: PoolClient, requestId: string, fallback: string) {
  await c.query(
    `UPDATE workflow_requests request SET state=CASE
       WHEN request.cancelled_at IS NOT NULL THEN 'cancelled'
       WHEN EXISTS (SELECT 1 FROM workflow_runs run
                    WHERE run.request_id=request.id AND run.state='running') THEN 'running'
       WHEN EXISTS (SELECT 1 FROM workflow_runs run
                    WHERE run.request_id=request.id AND run.state='queued') THEN 'queued'
       ELSE $2
     END WHERE request.id=$1`,
    [requestId, fallback],
  );
}

// Shared by both read projections; the enclosing query aliases workflow_requests as r.
// An effect handed to its transport, an unconfirmed local stop or an unsettled reservation
// stays unresolved whatever the terminal run state: a run failed by revocation after
// dispatch must not hide its live process, pending external outcome or cost liability.
// Only an accountable reconciliation record settles the liability, never the live process.
export const requestHasUnresolvedRunSql = `(EXISTS (
  SELECT 1 FROM workflow_effect_intents effect
  JOIN workflow_runs effect_run ON effect_run.id=effect.run_id
  WHERE effect_run.request_id=r.id AND (effect.state IN ('sending','unknown')
    OR (effect.state='observed' AND effect.observed_cost_cents IS NULL))
) OR EXISTS (
  SELECT 1 FROM workflow_runs held
  WHERE held.request_id=r.id AND held.state NOT IN ('queued','running')
    AND (
      (held.local_dispatch_generation IS NOT NULL AND held.local_stopped_at IS NULL)
      OR (held.budget_reserved_cents IS NOT NULL AND held.budget_spent_cents IS NULL
        AND NOT EXISTS (SELECT 1 FROM workflow_run_budget_reconciliations rec WHERE rec.run_id=held.id))
    )
) OR EXISTS (
  SELECT 1 FROM workflow_runs uncertain
  WHERE uncertain.request_id=r.id AND uncertain.state='uncertain'
    AND (
      (uncertain.local_dispatch_generation IS NOT NULL AND uncertain.local_stopped_at IS NULL)
      OR (uncertain.budget_reserved_cents IS NOT NULL AND uncertain.budget_spent_cents IS NULL
        AND NOT EXISTS (SELECT 1 FROM workflow_run_budget_reconciliations rec
                        WHERE rec.run_id=uncertain.id))
      OR (uncertain.plan_revision=r.plan_revision AND NOT EXISTS (
        SELECT 1 FROM workflow_runs later WHERE later.request_id=r.id
          AND later.plan_revision=uncertain.plan_revision AND later.task_key=uncertain.task_key
          AND later.state='simulated' AND later.receipt IS NOT NULL
          AND (COALESCE(later.admitted_request_version,0),later.queued_at,later.id)
            >(COALESCE(uncertain.admitted_request_version,0),uncertain.queued_at,uncertain.id)
      ))
    )
))`;

async function requestHasUnresolvedRun(c: PoolClient, projectId: string, requestId: string) {
  const { rows } = await c.query<{ unresolved: boolean }>(
    `SELECT ${requestHasUnresolvedRunSql} AS unresolved FROM workflow_requests r
      WHERE r.id=$1 AND r.project_id=$2`,
    [requestId, projectId],
  );
  return rows[0]?.unresolved === true;
}

export function expected(row: { version: number }, n: number) {
  if (row.version !== n) throw new WorkflowError("REVISION_CONFLICT");
}
export async function authority(c: PoolClient, p: string, u: string, cap: string) {
  const r = await c.query(
    `SELECT 1 FROM project_memberships pm JOIN projects p ON p.id=pm.project_id JOIN organization_memberships om ON om.organization_id=p.organization_id AND om.user_id=pm.user_id WHERE pm.project_id=$1 AND pm.user_id=$2 AND EXISTS(SELECT 1 FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability='project.read') AND EXISTS(SELECT 1 FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability=$3)`,
    [p, u, cap],
  );
  return !!r.rowCount;
}
// D16 (owner: "Refuser à l'auteur"): a rule set by the author of the plan revision being decided
// never governs that revision, whenever it was set; the plan then has no rule. D17: in a solo
// decision (stamped at plan insert on a solo instance) the single owner's rule does govern it.
function governingRule<T extends Record<string, unknown>>(
  plan: Record<string, unknown> | undefined,
  rule: T | undefined,
) {
  return rule && plan && rule.actor_id === plan.author_id && !plan.solo_decision ? undefined : rule;
}
// The author kept out of their own plan's decision; nobody in a solo decision (D17), where the
// owner still casts one explicit vote. No user id is empty.
const excludedAuthor = (plan: Record<string, unknown> | undefined) =>
  plan?.solo_decision ? "" : String(plan?.author_id);
// D17: recorded solo decisions keep their effect, but a new rule or vote by the plan author passes
// only while the instance is still solo (not after `solo:to-team`, nor on a restored dump).
export async function soloInstance(c: PoolClient) {
  return !!(await c.query("SELECT 1 FROM instance_mode WHERE mode='solo'")).rowCount;
}
export async function basis(
  c: PoolClient,
  row: Record<string, unknown>,
  plan: Record<string, unknown> | undefined,
  rule: Record<string, unknown> | undefined,
) {
  const governing = governingRule(plan, rule);
  if (!plan || !governing) return null;
  // Reviewers are not hashed here: each vote binds its own voter generation (CRV-03).
  const author = String(plan.author_id);
  const generations = {
    [author]: await generation(c, String(row.project_id), author, "plan_author_generation").catch(
      () => "absent",
    ),
  };
  const invalidations = (
    await c.query(
      "SELECT cause_request_id,cause_plan_revision FROM workflow_plan_invalidations WHERE request_id=$1 AND plan_revision=$2 ORDER BY cause_request_id,cause_plan_revision",
      [row.id, plan.revision],
    )
  ).rows;
  const dependencyTargets = (
    await c.query(
      "SELECT DISTINCT d.target_request_id,r.plan_revision FROM workflow_dependencies d JOIN workflow_requests r ON r.id=d.target_request_id WHERE d.request_id=$1 AND d.plan_revision=$2 ORDER BY d.target_request_id",
      [row.id, plan.revision],
    )
  ).rows;
  return hashCanonical({
    invalidations,
    dependencyTargets,
    requestId: row.id,
    requestRevision: row.revision,
    planRevision: plan.revision,
    planHash: plan.sha256,
    ruleRevision: governing.revision,
    rule: governing.rule,
    channel: row.channel,
    risk: row.risk,
    policy: "e3-local-v1",
    generations,
  });
}
export async function snapshot(
  c: PoolClient,
  store: SnapshotStore,
  row: {
    file_id: string;
    sha256?: string;
    file_hash?: string;
    byte_length?: number;
    file_bytes?: number;
  },
): Promise<E3SubmissionPayload> {
  try {
    return E3SubmissionPayloadSchema.parse(
      JSON.parse(
        Buffer.from(
          await store.readVerified(
            row.file_id,
            row.sha256 ?? row.file_hash ?? "",
            row.byte_length ?? row.file_bytes ?? 0,
          ),
        ).toString("utf8"),
      ),
    );
  } catch {
    throw new WorkflowError("CONTENT_UNAVAILABLE");
  }
}
type Packet = NonNullable<E3SubmissionPayload["packet"]>;
// The packet without its revoked attachments and source versions.
export async function currentPacketItems(c: PoolClient, p: string, packet: Packet) {
  const attachments = [];
  for (const a of packet.attachments) {
    const q = await c.query(
      "SELECT 1 FROM workshop_attachments a JOIN workshop_conversations w ON w.id=a.conversation_id WHERE a.id=$1 AND w.project_id=$2 AND a.revoked_at IS NULL",
      [a.id, p],
    );
    if (q.rowCount) attachments.push(a);
  }
  const sources = [];
  for (const a of packet.sources) {
    const q = await c.query(
      "SELECT 1 FROM workshop_source_versions WHERE project_id=$1 AND source_id=$2 AND version=$3 AND status<>'revoked'",
      [p, a.sourceId, a.version],
    );
    if (q.rowCount) sources.push(a);
  }
  return { ...packet, attachments, sources };
}
async function packetIsCurrent(c: PoolClient, p: string, payload: E3SubmissionPayload) {
  if (!payload.packet) return true;
  const current = await currentPacketItems(c, p, payload.packet);
  return (
    current.attachments.length === payload.packet.attachments.length &&
    current.sources.length === payload.packet.sources.length
  );
}
export async function packetCurrent(c: PoolClient, p: string, payload: E3SubmissionPayload) {
  if (!(await packetIsCurrent(c, p, payload))) throw new WorkflowError("CONTENT_UNAVAILABLE");
}
// Instance- and team-wide waits that only run admission reads; idea builds, R0 merges and
// publications reserve no slot and spend no shared cap, so they ignore them (contract 2.9).
export const teamWaits: ReadonlySet<string> = new Set([
  "EXECUTION_SLOT_HELD",
  "EXECUTION_SLOT_BUSY",
  "SHARED_BUDGET_FROZEN",
  "SHARED_BUDGET_EXHAUSTED",
]);
// The task's own budget reasons: an R0 merge or a publication of an accepted candidate reserves
// and spends nothing, so neither holds it back (owner decision D8, contract 2.9 §3).
export const ownBudgetWaits: ReadonlySet<string> = new Set(["BUDGET_EXHAUSTED", "COST_UNKNOWN"]);
// Why admission would find no free slot, when every execution slot is reserved: by a run that
// already ended unresolved (CRV-19), or only by live ones, which free it when they finish.
async function executionSlotWait(c: PoolClient) {
  const { rows } = await c.query<{ full: boolean; unresolved: boolean }>(
    `SELECT NOT EXISTS (
       SELECT 1 FROM workflow_execution_slots slot
       WHERE NOT EXISTS (SELECT 1 FROM workflow_reservations r WHERE r.resource=slot.resource)
     ) AS full, EXISTS (
       SELECT 1 FROM workflow_reservations r JOIN workflow_runs run ON run.id=r.run_id
       WHERE run.state NOT IN ('queued','running')
     ) AS unresolved`,
  );
  if (rows[0]?.full !== true) return undefined;
  return rows[0].unresolved ? "EXECUTION_SLOT_HELD" : "EXECUTION_SLOT_BUSY";
}
// Contract 2.5 (D2): the access administrator who can grant a missing right to another member.
// Null when the project has none: then only an operator can.
export async function accessAdministrator(c: PoolClient, p: string) {
  const { rows } = await c.query<{ id: string; name: string }>(
    `SELECT u.id,u.name FROM "user" u
     JOIN project_memberships pm ON pm.user_id=u.id AND pm.project_id=$1
     JOIN projects p ON p.id=pm.project_id
     JOIN organization_memberships om ON om.organization_id=p.organization_id AND om.user_id=u.id
     WHERE (SELECT count(DISTINCT cap.capability) FROM project_capabilities cap
       WHERE cap.project_id=$1 AND cap.user_id=u.id
         AND cap.capability IN ('project.read','project.manage_access'))=2
     ORDER BY u.id LIMIT 1`,
    [p],
  );
  return rows[0] ?? null;
}
// Contract 2.5: a decision that no eligible reviewer can complete names a manager who can revise
// the rule; without one it waits on a manage_workflow grant by the access administrator (NR-A4).
async function decisionState(
  c: PoolClient,
  p: string,
  plan: Record<string, unknown> | undefined,
  rule: { rule: E3DecisionRule } | undefined,
  votes: { actorId: string; choice: "approve" | "reject"; eligible: boolean }[],
  approval: "pending" | "approved" | "rejected",
  liveSolo: boolean,
) {
  const status = !plan || !rule ? "none" : approval;
  // Who can still act: the owner of a solo decision only while the instance is solo.
  const author = liveSolo ? "" : String(plan?.author_id);
  // Without a plan the next action is planning, not a manager's decision (CI-11).
  if (status === "approved" || !plan)
    return { status, waitingOn: "none", resolutionOwnerId: null } as const;
  if (status === "pending" && plan && rule) {
    const listed = [
      ...rule.rule.reviewerIds,
      ...rule.rule.businessReviewerIds,
      ...rule.rule.technicalReviewerIds,
    ];
    const canVote = new Set<string>();
    for (const id of new Set(listed))
      if (await authority(c, p, id, "project.review_plans")) canVote.add(id);
    if (decisionSatisfiable(rule.rule, votes, author, canVote))
      return { status, waitingOn: "reviewers", resolutionOwnerId: null } as const;
  }
  const { rows } = await c.query<{ user_id: string }>(
    `SELECT cap.user_id FROM project_capabilities cap
     WHERE cap.project_id=$1 AND cap.capability='project.manage_workflow' ORDER BY cap.user_id`,
    [p],
  );
  // D16: only a rejection may name the plan author, who can replan; a rule is another manager's
  // (the owner's own in a solo decision).
  for (const { user_id } of rows)
    if (
      (status === "rejected" || user_id !== author) &&
      (await authority(c, p, user_id, "project.manage_workflow"))
    )
      return { status, waitingOn: "workflow_manager", resolutionOwnerId: user_id } as const;
  const administrator = await accessAdministrator(c, p);
  // D16: when the plan author is the only manager, another member needs the right, not a manager.
  const authorManages =
    status !== "rejected" && (await authority(c, p, author, "project.manage_workflow"));
  return {
    status,
    waitingOn: authorManages ? "other_manager_grant" : "manager_grant",
    resolutionOwnerId: administrator?.id ?? null,
  } as const;
}
// D16: a vote stays in history with the rule revision that superseded it, unless a newer plan
// revision had already replaced the plan it decided.
async function supersedingRule(
  c: PoolClient,
  vote: Record<string, unknown>,
  rules: Record<string, unknown>[],
  plans: Record<string, unknown>[],
) {
  const cast = (vote.created_at as Date).getTime();
  const later = rules.find((x) => Number(x.revision) > Number(vote.rule_revision));
  const replan = plans.find((x) => (x.created_at as Date).getTime() > cast);
  if (!later || (replan && (replan.created_at as Date) < (later.created_at as Date))) return null;
  return {
    revision: later.revision,
    actor: await user(c, String(later.actor_id)),
    createdAt: iso(later.created_at as Date),
  };
}
// A lost snapshot or a revoked shared item blocks the request instead of failing every command
// that reads it; only the detail, revision payload and export refuse it (CLR-B11).
export async function availableSnapshot(
  c: PoolClient,
  store: SnapshotStore,
  p: string,
  row: Parameters<typeof snapshot>[2],
) {
  try {
    const payload = await snapshot(c, store, row);
    return (await packetIsCurrent(c, p, payload)) ? payload : undefined;
  } catch (error) {
    if (error instanceof WorkflowError && error.code === "CONTENT_UNAVAILABLE") return undefined;
    throw error;
  }
}
// The submission target is also recorded with its source preview, outside the snapshot blob.
export async function recordedTarget(c: PoolClient, requestId: string): Promise<E3Target> {
  const {
    rows: [row],
  } = await c.query(
    "SELECT p.source->'target' AS target FROM workflow_requests r JOIN workflow_submission_previews p ON p.id=r.source_preview_id WHERE r.id=$1",
    [requestId],
  );
  return row?.target ?? { kind: "unqualified" };
}
export function acceptedTaskProof(
  c: PoolClient,
  s: ApplicationServices,
  projectId: string,
  actorId: string,
) {
  return taskProof(c, s, projectId, actorId, requestRow);
}
// The gallery reads the proving request with the reader's own row read (locked or not).
function taskProof(
  c: PoolClient,
  s: ApplicationServices,
  projectId: string,
  actorId: string,
  readRow: RequestRowReader,
) {
  const cached = new Map<string, ReadonlyMap<string, string>>();
  return async ({ requestId, planRevision, taskKey }: E3Dependency) => {
    const ref = `${requestId}/${planRevision}`;
    let proofs = cached.get(ref);
    if (!proofs) {
      proofs =
        (await s.acceptedCandidateTasks?.(
          c,
          projectId,
          requestId,
          planRevision,
          actorId,
          readRow,
        )) ?? new Map<string, string>();
      cached.set(ref, proofs);
    }
    return proofs.get(taskKey);
  };
}

// Undefined means a required proof is missing. Null means no business dependency.
export async function businessDependencyHash(
  dependencies: readonly E3Dependency[],
  proofFor: ReturnType<typeof acceptedTaskProof>,
): Promise<string | null | undefined> {
  const proofs = [];
  for (const dependency of dependencies) {
    if (dependency.milestone !== "business_accepted") continue;
    const proof = await proofFor(dependency);
    if (proof === undefined) return undefined;
    proofs.push({ dependency, proof });
  }
  return proofs.length ? hashCanonical(proofs) : null;
}

// The current plan's decision as this reader sees it: the aggregate state and whether they may
// vote. The vote command refuses by this same reading; the request list projects it (API-S5-1).
export async function decisionReading(
  c: PoolClient,
  p: string,
  row: Record<string, unknown>,
  u: string,
  canReview: boolean,
  // Read last, and only when every other reason is clear: it reads the snapshot file.
  payloadAvailable: () => Promise<boolean>,
) {
  const id = row.id;
  const plans = (
    await c.query("SELECT * FROM workflow_plans WHERE request_id=$1 ORDER BY revision", [id])
  ).rows;
  const plan = plans.find((x) => x.revision === row.plan_revision);
  const rules = (
    await c.query("SELECT * FROM workflow_decision_rules WHERE request_id=$1 ORDER BY revision", [
      id,
    ])
  ).rows;
  const recordedRule = rules.find((x) => x.revision === row.rule_revision);
  const rule = governingRule(plan, recordedRule);
  const ruleSetByAuthor = !!recordedRule && !rule;
  const currentBasis = await basis(c, row, plan, rule);
  const planInvalid =
    !!plan &&
    (
      await c.query(
        "SELECT 1 FROM workflow_plan_invalidations WHERE request_id=$1 AND plan_revision=$2 LIMIT 1",
        [id, plan.revision],
      )
    ).rowCount !== 0;
  const votes = (
    await c.query("SELECT * FROM workflow_decisions WHERE request_id=$1 ORDER BY created_at,id", [
      id,
    ])
  ).rows;
  const currentVotes = [];
  for (const v of votes)
    currentVotes.push({
      ...v,
      eligible:
        !v.invalidated_at &&
        v.basis_hash === currentBasis &&
        v.actor_generation ===
          (await generation(c, p, v.actor_id, "reviewer_generation").catch(() => "absent")) &&
        (await authority(c, p, v.actor_id, "project.review_plans")),
    });
  // Votes on another basis decided another subject; only this basis's votes, eligible or not, count.
  const basisVotes = currentVotes
    .filter((x) => x.basis_hash === currentBasis)
    .map((x) => ({ actorId: x.actor_id, choice: x.choice, eligible: x.eligible }));
  const liveSolo = !!plan?.solo_decision && (await soloInstance(c));
  const approval =
    plan && rule ? decisionStatus(rule.rule, basisVotes, excludedAuthor(plan)) : "pending";
  const decision = {
    ...(await decisionState(c, p, plan, rule, basisVotes, approval, liveSolo)),
    ...(ruleSetByAuthor && { ruleSetByAuthor: true as const }),
    ...(plan?.solo_decision && { solo: true as const }),
  };
  const assigned = rule
    ? [
        ...rule.rule.reviewerIds,
        ...rule.rule.businessReviewerIds,
        ...rule.rule.technicalReviewerIds,
      ].includes(u)
    : false;
  const own = plan?.author_id === u && !liveSolo;
  const decided = currentVotes.some((x) => x.actor_id === u && x.eligible);
  const reason = !canReview
    ? "MISSING_CAPABILITY"
    : ruleSetByAuthor
      ? "RULE_SET_BY_AUTHOR"
      : !assigned
        ? "NOT_ASSIGNED"
        : own
          ? "OWN_PLAN"
          : !plan ||
              planInvalid ||
              plan.request_revision !== row.revision ||
              !(await payloadAvailable())
            ? "STALE_CONTEXT"
            : decided
              ? "ALREADY_DECIDED"
              : null;
  // Votes only: the reader may vote, and the decision still waits on reviewers. Their own vote
  // need not be the one that completes it (another role may already be met).
  const reviewQueue =
    !plan || row.cancelled_at
      ? null
      : decision.status === "approved" || decision.status === "rejected"
        ? "decided"
        : decision.status === "pending" && decision.waitingOn === "reviewers" && reason === null
          ? "needs_you"
          : "waiting_on_others";
  return {
    plans,
    plan,
    rules,
    rule,
    currentBasis,
    planInvalid,
    currentVotes,
    approval,
    decision,
    eligibility: { canDecide: reason === null, reason },
    reviewQueue,
  } as const;
}

export async function dto(
  c: PoolClient,
  store: SnapshotStore,
  s: ApplicationServices,
  p: string,
  id: string,
  u: string,
  proofFor = acceptedTaskProof(c, s, p, u),
): Promise<E3RequestDto> {
  return requestView(c, store, s, p, id, u, proofFor, requestRow);
}
// The detail as this reader sees it, for the reads of one lock-free snapshot (API-S5-1): no row
// on this path is read FOR UPDATE, the gallery's proof included. Admission, the worker and every
// command read through dto() and its row lock.
const unlocked: RequestRowReader = (client, project, request) =>
  selectRequest(client, project, request, "");
function unlockedView(
  c: PoolClient,
  store: SnapshotStore,
  s: ApplicationServices,
  p: string,
  id: string,
  u: string,
) {
  return requestView(c, store, s, p, id, u, taskProof(c, s, p, u, unlocked), unlocked);
}
// UI-FLOW U4: the state a request's detail shows this reader, for the request list.
export async function listRequestState(
  c: PoolClient,
  store: SnapshotStore,
  s: ApplicationServices,
  p: string,
  id: string,
  u: string,
) {
  const view = await unlockedView(c, store, s, p, id, u);
  return { state: view.state, decided: view.decided };
}
// TASK-KANBAN K1: the decision and the per-task eligibility a request's detail shows this reader,
// for the task board, so a card never disagrees with the detail about a reason.
export async function taskBoardReading(
  c: PoolClient,
  store: SnapshotStore,
  s: ApplicationServices,
  p: string,
  id: string,
  u: string,
) {
  const view = await unlockedView(c, store, s, p, id, u);
  return { decision: view.decision?.status, taskEligibility: view.taskEligibility };
}
async function requestView(
  c: PoolClient,
  store: SnapshotStore,
  s: ApplicationServices,
  p: string,
  id: string,
  u: string,
  proofFor: ReturnType<typeof acceptedTaskProof>,
  readRow: RequestRowReader,
): Promise<E3RequestDto> {
  const row = await readRow(c, p, id);
  const revs = (
    await c.query(
      "SELECT * FROM workflow_request_revisions WHERE request_id=$1 ORDER BY revision",
      [id],
    )
  ).rows;
  const rev = revs.find((x) => x.revision === row.revision);
  if (!rev) throw new WorkflowError("INTERNAL_ERROR");
  const payload = await availableSnapshot(c, store, p, rev);
  const project = await s.access.projectFor(c, u, p);
  const {
    plans,
    plan,
    rules,
    rule,
    currentBasis,
    planInvalid,
    currentVotes,
    approval,
    decision,
    eligibility: currentDecisionEligibility,
    reviewQueue,
  } = await decisionReading(
    c,
    p,
    row,
    u,
    project.capabilities.includes("project.review_plans"),
    async () => !!payload,
  );
  const questions = (
    await c.query(
      "SELECT DISTINCT ON(id) * FROM workflow_questions WHERE request_id=$1 ORDER BY id,revision DESC",
      [id],
    )
  ).rows;
  const qDtos = [];
  const blocks = [];
  for (const q of questions) {
    const a = (
      await c.query(
        "SELECT * FROM workflow_answers WHERE question_id=$1 AND question_revision=$2",
        [q.id, q.revision],
      )
    ).rows[0];
    const validHash = await questionHash(c, row, plan, rule, q);
    const valid = q.context_hash === validHash && !q.invalidated_at;
    const answered =
      !!a &&
      !a.invalidated_at &&
      a.context_hash === validHash &&
      (await authority(c, p, a.actor_id, "project.review_plans"));
    blocks.push({ taskKeys: q.task_keys, blocking: q.blocking, answered });
    const can = await authority(c, p, u, "project.review_plans");
    qDtos.push({
      id: q.id,
      revision: q.revision,
      text: q.text,
      recipient: await user(c, q.recipient_id),
      blocking: q.blocking,
      taskKeys: q.task_keys,
      contextHash: q.context_hash,
      answer: a
        ? {
            actor: await user(c, a.actor_id),
            text: a.text,
            contextHash: a.context_hash,
            createdAt: iso(a.created_at),
            invalidated: !answered,
          }
        : null,
      answerEligibility: {
        canAnswer: can && u === q.recipient_id && valid && !a,
        reason: !can
          ? "MISSING_CAPABILITY"
          : u !== q.recipient_id
            ? "NOT_ASSIGNED"
            : !valid
              ? "STALE_CONTEXT"
              : a
                ? "ALREADY_ANSWERED"
                : null,
      },
    });
  }
  const runs = (
    await c.query(
      // The profile columns are the Usage rule (usage.ts): the pinned profile, the revision's
      // phase, and whether the profile was qualified when the run was admitted.
      `SELECT run.*,(workflow_run_budget_position(run.id)).committed_cents::text AS budget_committed_cents,
         profile.profile_sha256 AS profile_sha256, profile.model AS profile_model,
         profile.effort AS profile_effort, revision.phase AS profile_phase,
         COALESCE(profile.qualified_at<=run.queued_at, false) AS profile_qualified
       FROM workflow_runs run
       LEFT JOIN workflow_plans revision
         ON revision.request_id=run.request_id AND revision.revision=run.plan_revision
       LEFT JOIN execution_profiles profile ON profile.profile_sha256=run.execution_profile_sha256
       WHERE run.request_id=$1 ORDER BY run.queued_at,run.id`,
      [id],
    )
  ).rows;
  const canManage = project.capabilities.includes("project.manage_workflow");
  const canAdmit = project.capabilities.includes("project.admit_recipe");
  const budget = planBudget(plan?.payload, runs);
  const taskEligibility = [];
  let shared: Awaited<ReturnType<typeof sharedBudgetProjection>> | undefined;
  let slotWait: Awaited<ReturnType<typeof executionSlotWait>> | null = null;
  const suspended = await suspendedTaskKeys(c, id);
  for (const task of plan?.payload.tasks ?? []) {
    const reasons = new Set<string>();
    if (suspended.has(task.key)) reasons.add("HANDOVER_REQUIRED");
    const budgetReason = taskBudgetBlockReason(budget, task, plan.revision, runs);
    if (budgetReason) reasons.add(budgetReason);
    if (!canAdmit) reasons.add("MISSING_CAPABILITY");
    if (row.cancelled_at) reasons.add("REQUEST_CANCELLED");
    if (approval === "rejected") reasons.add("DECISION_REJECTED");
    else if (decision.status === "pending" && decision.waitingOn !== "reviewers")
      reasons.add("NO_ELIGIBLE_REVIEWER");
    else if (approval !== "approved") reasons.add("DECISION_REQUIRED");
    if (plan.request_revision !== row.revision || planInvalid || !payload)
      reasons.add("CONTEXT_STALE");
    if (row.channel !== "application") reasons.add("CHANNEL_UNAVAILABLE");
    if (row.risk !== "low") reasons.add("RISK_BLOCKED");
    if (
      runs.some(
        (run) =>
          run.plan_revision === plan.revision &&
          run.task_key === task.key &&
          ["queued", "running"].includes(run.state),
      )
    )
      reasons.add("RUN_ACTIVE");
    if (
      questionBlocksTask(
        task.key,
        plan.payload.tasks.map(
          (t: { key: string; dependencies: { requestId: string; taskKey: string }[] }) => ({
            key: t.key,
            dependsOn: t.dependencies.filter((d) => d.requestId === id).map((d) => d.taskKey),
          }),
        ),
        blocks,
      )
    )
      reasons.add("QUESTION_BLOCKED");
    for (const d of task.dependencies) {
      if (
        (
          await c.query(
            "SELECT 1 FROM workflow_plan_invalidations WHERE request_id=$1 AND plan_revision=$2 LIMIT 1",
            [d.requestId, d.planRevision],
          )
        ).rowCount
      )
        reasons.add("DEPENDENCY_BLOCKED");
      if (d.milestone === "business_accepted") continue;
      const completed = await c.query(
        "SELECT 1 FROM workflow_runs x JOIN workflow_requests r ON r.id=x.request_id WHERE r.project_id=$1 AND x.request_id=$2 AND x.plan_revision=$3 AND x.task_key=$4 AND x.state='simulated'",
        [p, d.requestId, d.planRevision, d.taskKey],
      );
      if (!completed.rowCount) reasons.add("DEPENDENCY_BLOCKED");
    }
    const dependencyHash = await businessDependencyHash(task.dependencies, proofFor);
    if (dependencyHash === undefined) reasons.add("DEPENDENCY_BLOCKED");
    // An otherwise admissible task shows the team-wide waits to every participant, whatever the
    // viewer's own rights (CRV-18), while earlier plan-level reasons keep precedence.
    const teamAdmissible = () => [...reasons].every((reason) => reason === "MISSING_CAPABILITY");
    if (teamAdmissible() && budget && task.maxCostEur != null) {
      if (shared === undefined) shared = await sharedBudgetProjection(c, p);
      const sharedReason = shared?.(Math.round(task.maxCostEur * 100));
      if (sharedReason) reasons.add(sharedReason);
    }
    // An unresolved run keeping the only free slot refuses admission until reconciled (CRV-19);
    // a live one makes the task wait for its end. Admission stays the authority on a race.
    if (teamAdmissible()) {
      if (slotWait === null) slotWait = await executionSlotWait(c);
      if (slotWait) reasons.add(slotWait);
    }
    const canAdmitTask = reasons.size === 0;
    taskEligibility.push({
      taskKey: task.key,
      planRevision: plan.revision,
      canAdmit: canAdmitTask,
      blockedReasons: [...reasons],
      // Admission ignores the busy wait (advice only), so it still binds the proof (SLOT-BUSY-07).
      ...([...reasons].every((reason) => reason === "EXECUTION_SLOT_BUSY") &&
        dependencyHash && { businessDependencyHash: dependencyHash }),
    });
  }
  const state = row.cancelled_at
    ? "cancelled"
    : runs.some((x) => x.state === "running")
      ? "running"
      : runs.some((x) => x.state === "queued")
        ? "queued"
        : runs.length > 0 && (await requestHasUnresolvedRun(c, p, id))
          ? "uncertain"
          : taskEligibility.some((x) => x.canAdmit)
            ? "ready"
            : !plan
              ? "planning"
              : "awaiting_decision";
  // D57: an approved plan the reader cannot start and a refused one both read awaiting_decision.
  const { status } = decision;
  const decided =
    state === "awaiting_decision" && (status === "approved" || status === "rejected")
      ? status
      : undefined;
  return E3RequestDtoSchema.parse({
    id,
    title: rev.title,
    author: await user(c, row.author_id),
    revision: row.revision,
    version: row.version,
    state,
    channel: row.channel,
    risk: row.risk,
    priority: row.priority,
    target: payload?.target ?? (await recordedTarget(c, id)),
    updatedAt: iso(row.updated_at),
    reviewQueue,
    ...(decided && { decided }),
    content: rev.content,
    packet: payload?.packet ?? null,
    packetAvailable: !!payload,
    plan: plan
      ? {
          revision: plan.revision,
          sha256: plan.sha256,
          payload: plan.payload,
          author: await user(c, plan.author_id),
          phase: plan.phase,
          ...(plan.iris_call_id && { draftedBy: "iris" as const }),
        }
      : null,
    decisionRule: rule ? { revision: rule.revision, rule: rule.rule } : null,
    approvalBasisHash: currentBasis,
    decisions: await Promise.all(
      currentVotes.map(async (v) => ({
        id: v.id,
        actor: await user(c, v.actor_id),
        choice: v.choice,
        comment: v.comment,
        basisHash: v.basis_hash,
        createdAt: iso(v.created_at),
        invalidated: !v.eligible,
        supersededByRule: await supersedingRule(c, v, rules, plans),
        // D17: the plan revision in force when the vote was cast was a solo decision.
        ...(plans.findLast((x) => x.created_at <= v.created_at)?.solo_decision && {
          solo: true as const,
        }),
      })),
    ),
    questions: qDtos,
    runs: runs.map(runDto),
    currentDecisionEligibility,
    decision,
    taskEligibility,
    ...(budget && { budget }),
    revisionHistory: revs.map((x) => ({ revision: x.revision, createdAt: iso(x.created_at) })),
    planHistory: plans.map((x) => ({
      revision: x.revision,
      sha256: x.sha256,
      createdAt: iso(x.created_at),
      ...(x.solo_decision && { solo: true as const }),
      ...(x.iris_call_id && { draftedBy: "iris" as const }),
    })),
    eligibility: {
      canAmend:
        (row.author_id === u && project.capabilities.includes("project.submit_requests")) ||
        canManage,
      canManage,
      canAdmit: taskEligibility.some((x) => x.canAdmit),
      blockedReasons: [...new Set(taskEligibility.flatMap((x) => x.blockedReasons))],
    },
  });
}
export function runDto(r: Record<string, unknown>) {
  return {
    id: r.id,
    taskKey: r.task_key,
    planRevision: r.plan_revision,
    state: r.state,
    reason: r.reason,
    queuedAt: iso(r.queued_at as Date),
    startedAt: r.started_at ? iso(r.started_at as Date) : null,
    finishedAt: r.finished_at ? iso(r.finished_at as Date) : null,
    receipt: r.receipt,
    executorCalled: r.local_executor_called ?? null,
    // Only the request read joins the profile; a run without a pinned one (simulation) has none.
    ...(r.profile_sha256
      ? {
          profile: {
            mode: r.execution_mode,
            model: r.profile_model,
            effort: r.profile_effort,
            phase: r.profile_phase,
            qualified: r.profile_qualified,
          },
        }
      : {}),
  };
}
export async function questionHash(
  c: PoolClient,
  row: Record<string, unknown>,
  plan: Record<string, unknown> | undefined,
  rule: Record<string, unknown> | undefined,
  q: Record<string, unknown>,
) {
  return hashCanonical({
    basis: await basis(c, row, plan, rule),
    requestRevision: row.revision,
    id: q.id,
    revision: q.revision,
    text: q.text,
    recipientId: q.recipient_id,
    blocking: q.blocking,
    taskKeys: q.task_keys,
    recipientGeneration: await generation(
      c,
      String(row.project_id),
      String(q.recipient_id),
      "reviewer_generation",
    ).catch(() => "absent"),
  });
}
export async function workshopPayload(
  c: PoolClient,
  p: string,
  u: string,
  session: string,
  source: { conversationId: string; previewId: string; sha256: string },
  e2: FileArtifactStore,
) {
  const conversation = await ownedConversation(c, p, u, source.conversationId);
  const selected = await validPreview(c, conversation, u, session, source.previewId, e2);
  if (selected instanceof IntegrityOutcome)
    return new IntegrityOutcome(null, new WorkflowError("SUBMISSION_STALE"));
  if (
    selected.row.purpose !== "share" ||
    !selected.row.confirmed_at ||
    selected.row.confirmed_session_id !== session ||
    selected.row.sha256 !== source.sha256
  )
    throw new WorkflowError("SUBMISSION_STALE");
  const packet = selected.manifest as E3SubmissionPayload["packet"];
  if (!packet) throw new WorkflowError("SUBMISSION_STALE");
  return {
    format: "e3-submission-v1",
    projectId: p,
    title: packet.title ?? "Demande issue de l’atelier",
    objective: packet.objective,
    result: packet.result,
    criteria: packet.criteria,
    impacts: packet.impacts,
    target: { kind: "unqualified" },
    packet,
    audience,
  };
}
export function previewDto(
  row: Record<string, unknown>,
  payload: E3SubmissionPayload,
  solo: boolean,
) {
  return E3SubmissionPreviewDtoSchema.parse({
    id: row.id,
    sourceKind: row.source_kind,
    sha256: row.sha256,
    canonicalJson: canonicalJson(payload),
    audience,
    audienceLabel: solo ? E3AudienceLabels.solo : E3AudienceLabels.team,
    createdAt: iso(row.created_at as Date),
    expiresAt: iso(row.expires_at as Date),
    confirmed: !!row.confirmed_at,
  });
}
export async function insertRevision(
  c: PoolClient,
  requestId: string,
  n: number,
  u: string,
  payload: E3SubmissionPayload,
  file: string,
) {
  await c.query(
    "INSERT INTO workflow_request_revisions(request_id,revision,author_id,title,content,file_id,file_hash,file_bytes) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
    [
      requestId,
      n,
      u,
      payload.title,
      JSON.stringify({
        objective: payload.objective,
        result: payload.result,
        criteria: payload.criteria,
        impacts: payload.impacts,
      }),
      file,
      hashCanonical(payload),
      Buffer.byteLength(canonicalJson(payload)),
    ],
  );
}
