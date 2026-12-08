import {
  E3AudienceLabels,
  type E3Capability,
  type E3SubmissionPayload,
  E3SubmissionPayloadSchema,
  E3SubmissionPreviewDtoSchema,
  canonicalJson,
} from "@crewmunk/contracts";
import type { PoolClient } from "@crewmunk/db";
import { WorkflowError, hashCanonical } from "@crewmunk/domain";
import type { FastifyRequest } from "fastify";
import { E1Error, uuidShape } from "../access.js";
import { writeOutboxEvent } from "../outbox.js";
import type { ApplicationServices } from "../services.js";
import type { FileArtifactStore } from "../workshop/artifacts.js";
import { IntegrityOutcome, ownedConversation } from "../workshop/data.js";
import { validPreview } from "../workshop/manifests.js";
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
// Only the lock-free readers in request-view.ts (listRequestState, taskBoardReading) pass no lock,
// through unlockedRequestRow.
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
export const unlockedRequestRow: RequestRowReader = (client, project, request) =>
  selectRequest(client, project, request, "");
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

export async function requestHasUnresolvedRun(c: PoolClient, projectId: string, requestId: string) {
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
export function governingRule<T extends Record<string, unknown>>(
  plan: Record<string, unknown> | undefined,
  rule: T | undefined,
) {
  return rule && plan && rule.actor_id === plan.author_id && !plan.solo_decision ? undefined : rule;
}
// The author kept out of their own plan's decision; nobody in a solo decision (D17), where the
// owner still casts one explicit vote. No user id is empty.
export const excludedAuthor = (plan: Record<string, unknown> | undefined) =>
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
export async function packetIsCurrent(c: PoolClient, p: string, payload: E3SubmissionPayload) {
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
export async function executionSlotWait(c: PoolClient) {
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
