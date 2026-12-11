import { randomUUID } from "node:crypto";
import {
  E3AdmitBodySchema,
  E3AdmitResponseSchema,
  E3HandoverIssueBodySchema,
  E3HandoverProfile,
  type E3HandoverResponse,
  E3HandoverResponseSchema,
  type E3RequestDto,
  E3RequestParamsSchema,
} from "@crewmunk/contracts";
import type { PoolClient } from "@crewmunk/db";
import { WorkflowError, hashCanonical } from "@crewmunk/domain";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { E1Error } from "../access.js";
import { requireOpenAdmissions } from "../execution-maintenance.js";
import { enterRestoreQuarantine } from "../restore-continuity.js";
import type { ApplicationServices } from "../services.js";
import {
  accessAdministrator,
  authority,
  expected,
  generation,
  requestRow,
  runDto,
  transaction,
  version,
} from "./data.js";
import { dto } from "./request-view.js";
import type { SnapshotStore } from "./storage.js";
import { parseE3 } from "./validation.js";
import type { WorkflowWorker } from "./worker.js";

type Attempt = {
  id: string;
  actor_id: string;
  task_key: string;
  state: string;
  reason: string | null;
  started_at: Date | null;
  local_dispatch_generation: string | null;
  local_stopped_at: Date | null;
};

type Handover = {
  id: string;
  request_version: number;
  request_revision: number;
  plan_revision: number;
  predecessor_run_id: string;
  manager_id: string;
  manager_generation: string;
  successor_id: string;
  successor_generation: string;
  fingerprint: string;
  basis_hash: string;
  business_dependency_hash: string | null;
  profile_id: typeof E3HandoverProfile;
  max_cost_cents: number | null;
  budget_binding_id: string | null;
  accepted_run_id: string | null;
};

type Budget = { id: string | null; available: boolean };
type AttemptContext = Awaited<ReturnType<typeof attemptContext>>;

// The version is committed under the request lock. Timestamps order only migrated attempts.
const attemptOrder = "admitted_request_version DESC NULLS LAST,queued_at DESC,id DESC";

function hasUncontainedDispatch(attempt: Attempt) {
  return attempt.local_dispatch_generation !== null && attempt.local_stopped_at === null;
}

function requiresHandover(attempt: Attempt) {
  return (
    attempt.reason === "AUTHORIZATION_CHANGED" ||
    (!["queued", "running"].includes(attempt.state) && hasUncontainedDispatch(attempt))
  );
}

// The suspended predecessor is exactly what a named grant resolves; every other blocker stands.
function admissibleBySuccessor(task: { blockedReasons: readonly string[] }) {
  return task.blockedReasons.every((reason) => reason === "HANDOVER_REQUIRED");
}

function contained(attempt: Attempt) {
  return (
    !["queued", "running"].includes(attempt.state) &&
    (attempt.local_stopped_at !== null ||
      (attempt.started_at === null && !hasUncontainedDispatch(attempt)))
  );
}

export async function suspendedTaskKeys(c: PoolClient, requestId: string) {
  const { rows } = await c.query<Attempt>(
    `SELECT DISTINCT ON(task_key) id,actor_id,task_key,state,reason,started_at,
       local_dispatch_generation,local_stopped_at
     FROM workflow_runs WHERE request_id=$1 ORDER BY task_key,${attemptOrder}`,
    [requestId],
  );
  return new Set(rows.filter(requiresHandover).map((run) => run.task_key));
}

async function attemptContext(c: PoolClient, requestId: string, taskKey: string) {
  const {
    rows: [latest],
  } = await c.query<Attempt>(
    `SELECT id,actor_id,task_key,state,reason,started_at,local_dispatch_generation,local_stopped_at
     FROM workflow_runs WHERE request_id=$1 AND task_key=$2 ORDER BY ${attemptOrder} LIMIT 1`,
    [requestId, taskKey],
  );
  const {
    rows: [grant],
  } = await c.query<Handover>(
    `SELECT * FROM workflow_task_handovers
     WHERE request_id=$1 AND task_key=$2 ORDER BY request_version DESC LIMIT 1`,
    [requestId, taskKey],
  );
  return { predecessor: latest && requiresHandover(latest) ? latest : undefined, grant };
}

async function budgetScope(c: PoolClient, projectId: string, lock = false): Promise<Budget> {
  const {
    rows: [binding],
  } = await c.query<{ id: string }>(
    `SELECT id FROM workflow_budget_bindings WHERE project_id=$1 AND revoked_at IS NULL AND model_account_id IS NULL${lock ? " FOR SHARE" : ""}`,
    [projectId],
  );
  if (binding) return { id: binding.id, available: true };
  const {
    rows: [project],
  } = await c.query<{ configured: boolean }>(
    `SELECT EXISTS (
       SELECT FROM workflow_budget_bindings binding WHERE binding.project_id=project.id
     ) OR EXISTS (
       SELECT FROM workflow_budget_caps cap WHERE
         (cap.scope='organization' AND cap.scope_id=project.organization_id) OR
         (cap.scope='project' AND cap.scope_id=project.id)
     ) AS configured FROM projects project WHERE project.id=$1`,
    [projectId],
  );
  return { id: null, available: !!project && !project.configured };
}

function maximumCents(view: E3RequestDto, taskKey: string) {
  const planned = view.plan?.payload;
  if (planned?.budgetEur === undefined) return null;
  const maximum = planned.tasks.find((task) => task.key === taskKey)?.maxCostEur;
  return typeof maximum === "number" ? Math.round(maximum * 100) : null;
}

async function currentPerson(
  c: PoolClient,
  projectId: string,
  id: string,
  cap: string,
  pin: string,
) {
  return (await authority(c, projectId, id, cap)) && (await generation(c, projectId, id)) === pin;
}

// The subject excludes the request version, which every sibling task transition advances (CRV-04).
function exactSubject(
  grant: Handover,
  predecessor: Attempt,
  view: E3RequestDto,
  taskKey: string,
  budget: Budget,
) {
  return (
    !grant.accepted_run_id &&
    grant.predecessor_run_id === predecessor.id &&
    grant.request_revision === view.revision &&
    grant.plan_revision === view.plan?.revision &&
    grant.basis_hash === view.approvalBasisHash &&
    grant.profile_id === E3HandoverProfile &&
    budget.available &&
    grant.budget_binding_id === budget.id &&
    grant.max_cost_cents === maximumCents(view, taskKey)
  );
}

export async function authorizeHandoverAdmission(
  c: PoolClient,
  projectId: string,
  actor: string,
  view: E3RequestDto,
  taskKey: string,
  handoverId: string | undefined,
) {
  const { predecessor, grant } = await attemptContext(c, view.id, taskKey);
  if (!predecessor && !handoverId) return null;
  if (grant && grant.id === handoverId && actor !== grant.successor_id)
    throw new E1Error("FORBIDDEN");
  if (predecessor && !contained(predecessor)) throw new WorkflowError("CAPACITY_BUSY");
  if (!predecessor || !handoverId || !grant || grant.id !== handoverId)
    throw new WorkflowError("REVISION_CONFLICT");
  const businessProof = view.taskEligibility.find(
    (task) => task.taskKey === taskKey,
  )?.businessDependencyHash;
  if (
    !exactSubject(grant, predecessor, view, taskKey, await budgetScope(c, projectId)) ||
    grant.business_dependency_hash !== (businessProof ?? null) ||
    !(await currentPerson(
      c,
      projectId,
      actor,
      "project.admit_recipe",
      grant.successor_generation,
    )) ||
    !(await currentPerson(
      c,
      projectId,
      grant.manager_id,
      "project.manage_workflow",
      grant.manager_generation,
    ))
  )
    throw new WorkflowError("REVISION_CONFLICT");
  return grant;
}

export async function consumeHandover(c: PoolClient, grant: Handover, runId: string) {
  // Validate the actual reservations, then consume the grant in the enqueue transaction.
  const consumed = await c.query(
    `UPDATE workflow_task_handovers target SET accepted_run_id=run.id
     FROM workflow_runs run WHERE target.id=$1 AND target.accepted_run_id IS NULL AND run.id=$2
       AND run.budget_binding_id IS NOT DISTINCT FROM target.budget_binding_id
       AND run.budget_reserved_cents IS NOT DISTINCT FROM target.max_cost_cents`,
    [grant.id, runId],
  );
  if (!consumed.rowCount) throw new WorkflowError("REVISION_CONFLICT");
}

// Contract 2.5: a suspended task names a manager who can assign an eligible successor. With no
// eligible successor it waits on an admission grant and names the manager; with no manager it
// names the access administrator who can grant project.manage_workflow (CLR-B12, D2).
async function resolutionOwner(
  c: PoolClient,
  projectId: string,
  planAuthor: string | null,
  predecessorActor: string,
) {
  const { rows } = await c.query<{ user_id: string; manages: boolean; admits: boolean }>(
    `SELECT member.user_id,
       bool_or(cap.capability='project.manage_workflow') AS manages,
       bool_or(cap.capability='project.admit_recipe') AS admits
     FROM project_memberships member
     JOIN projects project ON project.id=member.project_id
     JOIN organization_memberships organization
       ON organization.organization_id=project.organization_id AND organization.user_id=member.user_id
     JOIN project_capabilities cap ON cap.project_id=member.project_id AND cap.user_id=member.user_id
     WHERE member.project_id=$1 AND member.user_id<>$3
     GROUP BY member.user_id HAVING bool_or(cap.capability='project.read')
     ORDER BY (member.user_id=$2) DESC NULLS LAST,member.user_id`,
    [projectId, planAuthor, predecessorActor],
  );
  const managers = rows.filter((row) => row.manages);
  const named = managers.find((manager) =>
    rows.some((row) => row.admits && row.user_id !== manager.user_id),
  );
  if (named) return { owner: named.user_id, waitingOn: "workflow_manager" as const };
  return managers[0]
    ? { owner: managers[0].user_id, waitingOn: "successor_grant" as const }
    : {
        owner: (await accessAdministrator(c, projectId))?.id ?? null,
        waitingOn: "manager_grant" as const,
      };
}

function grantDto(grant: Handover) {
  return {
    id: grant.id,
    assignedById: grant.manager_id,
    successorId: grant.successor_id,
    requestVersion: grant.request_version,
    planRevision: grant.plan_revision,
    basisHash: grant.basis_hash,
    businessDependencyHash: grant.business_dependency_hash,
    profileId: grant.profile_id,
    maxCostCents: grant.max_cost_cents,
    acceptedRunId: grant.accepted_run_id,
  };
}

async function projectHandoverState(
  c: PoolClient,
  s: ApplicationServices,
  store: SnapshotStore,
  projectId: string,
  actor: string,
  view: E3RequestDto,
  taskKey: string,
  { predecessor, grant }: AttemptContext,
  replay?: Handover,
): Promise<E3HandoverResponse> {
  let status: E3HandoverResponse["status"] = "not_required";
  let owner: Awaited<ReturnType<typeof resolutionOwner>> | undefined;
  let canAssign = false;
  let canAccept = false;
  let displayed: Handover | undefined;
  let prior = predecessor;
  if (predecessor) {
    const task = view.taskEligibility.find((item) => item.taskKey === taskKey);
    const budget = await budgetScope(c, projectId);
    owner = await resolutionOwner(c, projectId, view.plan?.author.id ?? null, predecessor.actor_id);
    if (!contained(predecessor)) status = "awaiting_stop";
    else {
      status = "awaiting_assignment";
      canAssign =
        view.eligibility.canManage &&
        actor !== predecessor.actor_id &&
        !!task &&
        // HANDOVER_REQUIRED keeps the team-wide waits out of a suspended task (HANDOVER-SLOT-01).
        task.blockedReasons.every(
          (reason) => reason === "MISSING_CAPABILITY" || reason === "HANDOVER_REQUIRED",
        ) &&
        budget.available &&
        (!budget.id || maximumCents(view, taskKey) !== null);
      if (
        grant &&
        exactSubject(grant, predecessor, view, taskKey, budget) &&
        (await currentPerson(
          c,
          projectId,
          grant.manager_id,
          "project.manage_workflow",
          grant.manager_generation,
        )) &&
        (await currentPerson(
          c,
          projectId,
          grant.successor_id,
          "project.admit_recipe",
          grant.successor_generation,
        ))
      ) {
        const eligible =
          actor === grant.successor_id
            ? task
            : (await dto(c, store, s, projectId, view.id, grant.successor_id)).taskEligibility.find(
                (item) => item.taskKey === taskKey,
              );
        if (
          eligible &&
          admissibleBySuccessor(eligible) &&
          grant.business_dependency_hash === (eligible.businessDependencyHash ?? null)
        ) {
          status = "assigned";
          displayed = grant;
          canAccept = actor === grant.successor_id;
        }
      }
    }
  }
  if (replay || (!predecessor && grant?.accepted_run_id)) {
    const historical = replay ?? grant;
    if (historical?.accepted_run_id) status = "accepted";
    else if (historical?.id !== displayed?.id && status === "assigned")
      status = "awaiting_assignment";
    if (historical?.id !== displayed?.id) {
      canAccept = false;
      displayed = historical;
      const {
        rows: [original],
      } = await c.query<Attempt>(
        "SELECT id,actor_id FROM workflow_runs WHERE id=$1 AND request_id=$2",
        [historical?.predecessor_run_id, view.id],
      );
      prior = original;
    }
  }
  return {
    status,
    requestVersion: view.version,
    planRevision: view.plan?.revision ?? null,
    basisHash: view.approvalBasisHash,
    predecessor: prior ? { id: prior.id, actorId: prior.actor_id } : null,
    grant: displayed ? grantDto(displayed) : null,
    resolutionOwnerId: owner?.owner ?? null,
    waitingOn:
      owner && ["awaiting_stop", "awaiting_assignment"].includes(status) ? owner.waitingOn : "none",
    canAssign,
    canAccept,
  };
}

const params = E3RequestParamsSchema.extend({
  taskKey: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/),
});
const acceptParams = params.extend({ handoverId: z.uuid() });

export function registerHandoverRoutes(
  app: FastifyInstance,
  s: ApplicationServices,
  store: SnapshotStore,
  worker: WorkflowWorker,
) {
  const path = "/api/e3/projects/:projectId/requests/:requestId/tasks/:taskKey/handover";
  app.get(path, { onRequest: s.access.gate() }, async (r) => {
    const { projectId, requestId, taskKey } = parseE3(params, r.params);
    return transaction(s, r, projectId, undefined, async (c, actor) => {
      const view = await dto(c, store, s, projectId, requestId, actor);
      const context = await attemptContext(c, requestId, taskKey);
      if (
        !view.taskEligibility.some((item) => item.taskKey === taskKey) &&
        !context.predecessor &&
        !context.grant
      )
        throw new E1Error("NOT_FOUND");
      return E3HandoverResponseSchema.parse(
        await projectHandoverState(c, s, store, projectId, actor, view, taskKey, context),
      );
    });
  });
  app.post(path, { onRequest: s.access.gate(true) }, async (r, reply) => {
    const { projectId, requestId, taskKey } = parseE3(params, r.params);
    const body = parseE3(E3HandoverIssueBodySchema, r.body);
    const fingerprint = hashCanonical({ ...body, taskKey });
    const result = await transaction(
      s,
      r,
      projectId,
      "project.manage_workflow",
      async (c, actor) => {
        const row = await requestRow(c, projectId, requestId);
        const {
          rows: [old],
        } = await c.query<Handover>(
          "SELECT * FROM workflow_task_handovers WHERE request_id=$1 AND manager_id=$2 AND request_key=$3",
          [requestId, actor, body.requestKey],
        );
        if (old && old.fingerprint !== fingerprint) throw new WorkflowError("REQUEST_CONFLICT");
        if (!old) expected(row, body.expectedVersion);
        const view = await dto(c, store, s, projectId, requestId, actor);
        const context = await attemptContext(c, requestId, taskKey);
        if (old) {
          return {
            replay: true,
            projection: await projectHandoverState(
              c,
              s,
              store,
              projectId,
              actor,
              view,
              taskKey,
              context,
              old,
            ),
          };
        }
        const { predecessor } = context;
        if (
          !predecessor ||
          predecessor.id !== body.predecessorRunId ||
          body.planRevision !== view.plan?.revision ||
          body.basisHash !== view.approvalBasisHash
        )
          throw new WorkflowError("REVISION_CONFLICT");
        if (!contained(predecessor)) throw new WorkflowError("CAPACITY_BUSY");
        if (
          actor === predecessor.actor_id ||
          actor === body.successorId ||
          body.successorId === predecessor.actor_id ||
          !(await authority(c, projectId, body.successorId, "project.admit_recipe"))
        )
          throw new E1Error("FORBIDDEN");
        const next = await dto(c, store, s, projectId, requestId, body.successorId);
        const task = next.taskEligibility.find((item) => item.taskKey === taskKey);
        if (!task || !admissibleBySuccessor(task)) throw new WorkflowError("DECISION_REQUIRED");
        await requireOpenAdmissions(c);
        const budget = await budgetScope(c, projectId, true);
        const maximum = maximumCents(next, taskKey);
        if (!budget.available || (budget.id && maximum === null))
          throw new WorkflowError("COST_UNKNOWN");
        const {
          rows: [grant],
        } = await c.query<Handover>(
          `INSERT INTO workflow_task_handovers(id,project_id,request_id,request_version,request_revision,
          plan_revision,task_key,predecessor_run_id,manager_id,manager_generation,successor_id,
          successor_generation,request_key,fingerprint,basis_hash,business_dependency_hash,profile_id,
          max_cost_cents,budget_binding_id)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
         RETURNING *`,
          [
            randomUUID(),
            projectId,
            requestId,
            view.version + 1,
            view.revision,
            body.planRevision,
            taskKey,
            predecessor.id,
            actor,
            await generation(c, projectId, actor),
            body.successorId,
            await generation(c, projectId, body.successorId),
            body.requestKey,
            fingerprint,
            body.basisHash,
            task.businessDependencyHash ?? null,
            E3HandoverProfile,
            maximum,
            budget.id,
          ],
        );
        await version(c, requestId);
        return {
          replay: false,
          projection: await projectHandoverState(
            c,
            s,
            store,
            projectId,
            actor,
            { ...view, version: view.version + 1 },
            taskKey,
            { predecessor, grant },
          ),
        };
      },
    );
    reply.code(result.replay ? 200 : 201);
    return E3HandoverResponseSchema.parse(result.projection);
  });
  app.post(`${path}/:handoverId/accept`, { onRequest: s.access.gate(true) }, async (r, reply) => {
    const { projectId, requestId, taskKey, handoverId } = parseE3(acceptParams, r.params);
    const body = parseE3(E3AdmitBodySchema, r.body);
    const fingerprint = hashCanonical({ ...body, taskKey, handoverId });
    if (await enterRestoreQuarantine(s.pool)) throw new E1Error("RESTORE_QUARANTINED");
    const result = await transaction(
      s,
      r,
      projectId,
      "project.admit_recipe",
      async (c, actor, session) => {
        const row = await requestRow(c, projectId, requestId);
        const {
          rows: [old],
        } = await c.query(
          "SELECT * FROM workflow_runs WHERE request_id=$1 AND actor_id=$2 AND request_key=$3",
          [requestId, actor, body.requestKey],
        );
        if (old) {
          if (old.fingerprint !== fingerprint) throw new WorkflowError("REQUEST_CONFLICT");
          return { replay: true, result: { run: runDto(old), requestVersion: row.version } };
        }
        expected(row, body.expectedVersion);
        const view = await dto(c, store, s, projectId, requestId, actor);
        return {
          replay: false,
          result: await worker.admissions.admit(
            c,
            { projectId, actor, session },
            view,
            taskKey,
            body,
            handoverId,
          ),
        };
      },
    );
    reply.code(result.replay ? 200 : 202);
    return E3AdmitResponseSchema.parse(result.result);
  });
}
