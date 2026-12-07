import { randomUUID } from "node:crypto";
import {
  type E3BudgetPosition,
  type E3BudgetReconciliationBody,
  E3BudgetReconciliationBodySchema,
  E3BudgetReconciliationResponseSchema,
  E3BudgetReconciliationViewSchema,
  E3RequestParamsSchema,
} from "@crewmunk/contracts";
import type { PoolClient } from "@crewmunk/db";
import { WorkflowError, hashCanonical } from "@crewmunk/domain";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { E1Error } from "../access.js";
import type { ApplicationServices } from "../services.js";
import { authority, generation, iso, outbox, transaction, version } from "./data.js";
import { lockAttributedBudget, lockBudget } from "./plan-budget.js";
import { parseE3 } from "./validation.js";

type Run = Record<string, unknown>;
type Ids = { projectId: string; requestId: string; runId: string };
type Row = {
  id: string;
  run_id: string;
  kind: "observed_cost" | "liability_accepted";
  amount_cents: string;
  evidence_sha256: string;
  evidence_ref: string;
  rationale: string | null;
  reconciler_id: string;
  reconciler_generation: string;
  fingerprint: string;
  created_at: Date;
};
export type BudgetPosition = E3BudgetPosition & { hasEffects: boolean };

const params = E3RequestParamsSchema.extend({ runId: z.uuid() });

async function lockSubject(c: PoolClient, ids: Ids, lock: boolean): Promise<Run> {
  const {
    rows: [run],
  } = await c.query(
    `SELECT run.*,request.project_id FROM workflow_runs run
     JOIN workflow_requests request ON request.id=run.request_id
     WHERE run.id=$1 AND request.id=$2 AND request.project_id=$3${lock ? " FOR UPDATE OF run" : ""}`,
    [ids.runId, ids.requestId, ids.projectId],
  );
  if (!run) throw new E1Error("NOT_FOUND");
  return run;
}

// The hash covers every input of workflow_run_budget_position, so a stale decision is refused.
export async function readBudgetPosition(c: PoolClient, run: Run): Promise<BudgetPosition> {
  const {
    rows: [p],
  } = await c.query(
    `SELECT committed_cents::text,ack_cents::text,observed_cents::text,breach,open_breach,
       pending_effects,has_effects,contained,needs_reconciliation
     FROM workflow_run_budget_position($1)`,
    [run.id],
  );
  const { rows: effects } = await c.query(
    `SELECT id,state,observed_cost_cents AS "observedCostCents",observation_hash AS "observationHash"
     FROM workflow_effect_intents WHERE run_id=$1 ORDER BY id`,
    [run.id],
  );
  const { rows: records } = await c.query<{ id: string }>(
    "SELECT id FROM workflow_run_budget_reconciliations WHERE run_id=$1 ORDER BY created_at,id",
    [run.id],
  );
  const stopped = run.local_stopped_at as Date | null;
  return {
    committedCents: Number(p.committed_cents),
    ackCents: p.ack_cents === null ? null : Number(p.ack_cents),
    observedCents: Number(p.observed_cents),
    breach: p.breach,
    openBreach: p.open_breach,
    pendingEffects: p.pending_effects,
    hasEffects: p.has_effects,
    contained: p.contained,
    needsReconciliation: p.needs_reconciliation,
    positionHash: hashCanonical({
      runId: run.id,
      state: run.state,
      reservedCents: run.budget_reserved_cents,
      spentCents: run.budget_spent_cents,
      review: run.budget_review_required,
      bindingId: run.budget_binding_id,
      localDispatchGeneration: run.local_dispatch_generation,
      localStoppedAt: stopped ? iso(stopped) : null,
      effects,
      reconciliations: records.map(({ id }) => id),
    }),
  };
}

// The run's organization and every organization actively bound to the same account cap.
async function sharingOrganizations(c: PoolClient, projectId: string, bindingId: unknown) {
  const { rows } = await c.query<{ organization_id: string }>(
    `SELECT DISTINCT project.organization_id FROM projects project
     WHERE project.id=$1 OR project.id IN (
       SELECT shared.project_id FROM workflow_budget_bindings shared
       JOIN workflow_budget_bindings own ON own.account_cap_id=shared.account_cap_id
       WHERE own.id=$2 AND shared.revoked_at IS NULL)
     ORDER BY project.organization_id`,
    [projectId, bindingId],
  );
  return rows.map((row) => row.organization_id);
}

// A grant change is a flag UPDATE: neither membership trigger takes the project lock or bumps a
// generation, so the reconciler's membership rows are the only serialization point. With `lock`,
// they are read FOR SHARE NOWAIT after the cap locks; a removal in flight fails closed as
// CAPACITY_BUSY rather than waiting, since a membership DELETE in the run's organization takes
// the row and then the project lock this transaction holds.
async function budgetOwnerGranted(
  c: PoolClient,
  projectId: string,
  run: Run,
  userId: string,
  lock = false,
) {
  const organizations = await sharingOrganizations(c, projectId, run.budget_binding_id);
  const { rows } = await failClosed(
    c.query<{ can_reconcile_budget: boolean }>(
      `SELECT can_reconcile_budget FROM organization_memberships
       WHERE organization_id=ANY($1::uuid[]) AND user_id=$2
       ORDER BY organization_id${lock ? " FOR SHARE NOWAIT" : ""}`,
      [organizations, userId],
    ),
  );
  return rows.length === organizations.length && rows.every((row) => row.can_reconcile_budget);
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

export async function budgetResolutionOwner(c: PoolClient, projectId: string, run: Run) {
  const {
    rows: [owner],
  } = await c.query<{ user_id: string }>(
    `SELECT member.user_id FROM project_memberships member
     JOIN projects project ON project.id=member.project_id
     JOIN organization_memberships organization
       ON organization.organization_id=project.organization_id AND organization.user_id=member.user_id
     WHERE member.project_id=$1 AND member.user_id<>$2 AND (
       SELECT count(DISTINCT capability) FROM project_capabilities
       WHERE project_id=member.project_id AND user_id=member.user_id
         AND capability IN('project.read','project.manage_workflow')
     )=2 AND NOT EXISTS (
       SELECT FROM unnest($3::uuid[]) required(id) WHERE NOT EXISTS (
         SELECT FROM organization_memberships budget_owner
         WHERE budget_owner.organization_id=required.id AND budget_owner.user_id=member.user_id
           AND budget_owner.can_reconcile_budget))
     ORDER BY member.user_id=(
       SELECT author_id FROM workflow_plans WHERE request_id=$4 AND revision=$5
     ) DESC NULLS LAST,member.user_id LIMIT 1`,
    [
      projectId,
      run.actor_id,
      await sharingOrganizations(c, projectId, run.budget_binding_id),
      run.request_id,
      run.plan_revision,
    ],
  );
  return owner?.user_id ?? null;
}

function recordDto(row: Row) {
  return {
    id: row.id,
    runId: row.run_id,
    kind: row.kind,
    amountCents: Number(row.amount_cents),
    evidenceSha256: row.evidence_sha256,
    evidenceRef: row.evidence_ref,
    rationale: row.rationale,
    reconcilerId: row.reconciler_id,
    reconcilerGeneration: String(row.reconciler_generation),
    createdAt: iso(row.created_at),
  };
}

function positionDto({ hasEffects: _, ...position }: BudgetPosition) {
  return position;
}

async function requestVersion(c: PoolClient, requestId: string) {
  const { rows } = await c.query<{ version: number }>(
    "SELECT version FROM workflow_requests WHERE id=$1",
    [requestId],
  );
  return rows[0]?.version ?? 0;
}

// D65 (0070): a Go pilot run whose calls go-reconcile settled records its settled cost, with that
// command's audit event and digest as evidence; the insert trigger asks the same function.
async function goCostSettled(c: PoolClient, ids: Ids, body: E3BudgetReconciliationBody) {
  const { rows } = await c.query<{ settled: boolean }>(
    "SELECT workflow_run_go_cost_settled($1,$2,$3) AS settled",
    [ids.runId, body.evidenceRef, body.evidenceSha256],
  );
  return rows[0]?.settled === true;
}

// Lock order: project (transaction) -> run -> request -> original caps, as worker.tx and
// settlePlanBudget. The record never writes spend and never lowers the counted amount.
export async function reconcileRunBudget(
  c: PoolClient,
  ids: Ids,
  actor: { userId: string; sessionId: string },
  body: E3BudgetReconciliationBody,
) {
  const fingerprint = hashCanonical({ ...body, runId: ids.runId });
  const run = await lockSubject(c, ids, true);
  const {
    rows: [old],
  } = await c.query<Row>(
    `SELECT * FROM workflow_run_budget_reconciliations
     WHERE run_id=$1 AND reconciler_id=$2 AND request_key=$3`,
    [ids.runId, actor.userId, body.requestKey],
  );
  if (old) {
    if (old.fingerprint !== fingerprint) throw new WorkflowError("REQUEST_CONFLICT");
    // Readback is authorized by the current grant, not by the recorded generation.
    if (!(await budgetOwnerGranted(c, ids.projectId, run, actor.userId)))
      throw new E1Error("FORBIDDEN");
    return {
      replay: true,
      reconciliation: old,
      position: await readBudgetPosition(c, run),
      requestVersion: await requestVersion(c, ids.requestId),
    };
  }
  if (actor.userId === run.actor_id) throw new E1Error("FORBIDDEN");
  if (run.budget_binding_id === null) throw new WorkflowError("COST_UNKNOWN");
  await lockBudget(c, ids.runId);
  await lockAttributedBudget(c, run.budget_binding_id);
  if (!(await budgetOwnerGranted(c, ids.projectId, run, actor.userId, true)))
    throw new E1Error("FORBIDDEN");
  const position = await readBudgetPosition(c, run);
  if (position.positionHash !== body.expectedPositionHash)
    throw new WorkflowError("REVISION_CONFLICT");
  if (["queued", "running"].includes(String(run.state)) || !position.contained)
    throw new WorkflowError("CAPACITY_BUSY");
  if (position.pendingEffects) throw new WorkflowError("CAPACITY_BUSY");
  const spent = Number(run.budget_spent_cents ?? 0);
  const floor =
    body.kind === "observed_cost"
      ? Math.max(spent, position.observedCents)
      : Math.max(
          Number(run.budget_reserved_cents),
          spent,
          position.observedCents,
          position.ackCents ?? 0,
        );
  if (
    !position.needsReconciliation ||
    (body.kind === "observed_cost" &&
      position.hasEffects &&
      !(await goCostSettled(c, ids, body))) ||
    body.amountCents < floor
  )
    throw new WorkflowError("REQUEST_CONFLICT");
  const id = randomUUID();
  const {
    rows: [reconciliation],
  } = await failClosed(
    c.query<Row>(
      `INSERT INTO workflow_run_budget_reconciliations(id,project_id,request_id,run_id,
       budget_binding_id,kind,amount_cents,evidence_sha256,evidence_ref,rationale,position_hash,
       reconciler_id,reconciler_session_id,reconciler_generation,request_key,fingerprint)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING *`,
      [
        id,
        ids.projectId,
        ids.requestId,
        ids.runId,
        run.budget_binding_id,
        body.kind,
        body.amountCents,
        body.evidenceSha256,
        body.evidenceRef,
        body.rationale ?? null,
        position.positionHash,
        actor.userId,
        actor.sessionId,
        await generation(c, ids.projectId, actor.userId),
        body.requestKey,
        fingerprint,
      ],
    ),
  );
  if (!reconciliation) throw new WorkflowError("INTERNAL_ERROR");
  await version(c, ids.requestId);
  await outbox(c, ids.projectId, actor.userId, "workflow.run_budget_reconciled", id);
  return {
    replay: false,
    reconciliation,
    position: await readBudgetPosition(c, run),
    requestVersion: await requestVersion(c, ids.requestId),
  };
}

export function registerBudgetReconciliationRoutes(app: FastifyInstance, s: ApplicationServices) {
  const path = "/api/e3/projects/:projectId/requests/:requestId/runs/:runId/budget-reconciliations";
  app.get(path, { onRequest: s.access.gate() }, async (r) => {
    const ids = parseE3(params, r.params);
    return transaction(s, r, ids.projectId, undefined, async (c, actor) => {
      const run = await lockSubject(c, ids, false);
      const position = await readBudgetPosition(c, run);
      const { rows } = await c.query<Row>(
        "SELECT * FROM workflow_run_budget_reconciliations WHERE run_id=$1 ORDER BY created_at,id",
        [ids.runId],
      );
      const bound = run.budget_binding_id !== null;
      const owner = bound ? await budgetResolutionOwner(c, ids.projectId, run) : null;
      const eligible =
        bound &&
        actor !== run.actor_id &&
        (await authority(c, ids.projectId, actor, "project.manage_workflow")) &&
        (await budgetOwnerGranted(c, ids.projectId, run, actor));
      return E3BudgetReconciliationViewSchema.parse({
        position: positionDto(position),
        records: rows.map(recordDto),
        canReconcile:
          eligible &&
          position.needsReconciliation &&
          position.contained &&
          !position.pendingEffects,
        resolutionOwnerId: owner,
        waitingOn: !position.needsReconciliation
          ? "none"
          : owner
            ? "eligible_reconciler"
            : "operator_grant",
        executorCalled: run.local_executor_called ?? null,
      });
    });
  });
  app.post(path, { onRequest: s.access.gate(true) }, async (r, reply) => {
    const ids = parseE3(params, r.params);
    const body = parseE3(E3BudgetReconciliationBodySchema, r.body);
    const result = await transaction(
      s,
      r,
      ids.projectId,
      "project.manage_workflow",
      (c, userId, sessionId) => reconcileRunBudget(c, ids, { userId, sessionId }, body),
    );
    reply.code(result.replay ? 200 : 201);
    return E3BudgetReconciliationResponseSchema.parse({
      reconciliation: recordDto(result.reconciliation),
      position: positionDto(result.position),
      requestVersion: result.requestVersion,
    });
  });
}
