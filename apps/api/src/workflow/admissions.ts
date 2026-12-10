import { randomUUID } from "node:crypto";
import {
  type E3AdmissionBlockReason,
  type E3AdmitBody,
  type E3ErrorCode,
  E3Limits,
  type E3RequestDto,
} from "@crewmunk/contracts";
import type { PoolClient } from "@crewmunk/db";
import { WorkflowError, enqueueWorkflow, hashCanonical, type workflowBoss } from "@crewmunk/domain";
import { E1Error } from "../access.js";
import { requireOpenAdmissions } from "../execution-maintenance.js";
import type { ApplicationServices } from "../services.js";
import { assertSimulationAdmission } from "../simulation-admissions.js";
import { reserveWorkflowSlot } from "./capacity.js";
import { authority, generation, outbox, runDto, updateRequestRunState, version } from "./data.js";
import { assertEffortPriced, pilotAffordable } from "./effort-price.js";
import { decideExtraCheck, extraCheckScope, pendingExtraChecks } from "./extra-checks.js";
import {
  type GoPilotConfig,
  assertGoPilotAdmission,
  assertGoPilotBinding,
  goPilotLeaseSeconds,
} from "./go-pilot.js";
import { authorizeHandoverAdmission, consumeHandover, suspendedTaskKeys } from "./handover.js";
import { harnessOffered, harnessOfferedSql, plannedHarness } from "./harness.js";
import { reservePlanBudget, reserveSharedBudget } from "./plan-budget.js";
import { dto } from "./request-view.js";
import type { SnapshotStore } from "./storage.js";

const admissionErrors: Partial<Record<E3AdmissionBlockReason, E3ErrorCode>> = {
  CONTEXT_STALE: "REVISION_CONFLICT",
  QUESTION_BLOCKED: "QUESTION_BLOCKED",
  DEPENDENCY_BLOCKED: "DEPENDENCY_BLOCKED",
  BUDGET_EXHAUSTED: "BUDGET_EXHAUSTED",
  COST_UNKNOWN: "COST_UNKNOWN",
  RISK_BLOCKED: "RISK_BLOCKED",
  CHANNEL_UNAVAILABLE: "RISK_BLOCKED",
  RUN_ACTIVE: "CAPACITY_BUSY",
  EXECUTION_SLOT_HELD: "CAPACITY_BUSY",
  HANDOVER_REQUIRED: "REVISION_CONFLICT",
  SHARED_BUDGET_FROZEN: "BUDGET_EXHAUSTED",
  SHARED_BUDGET_EXHAUSTED: "BUDGET_EXHAUSTED",
};

type AdmissionActor = { projectId: string; actor: string; session: string };
type Mandate = AdmissionActor & { generation: string };
type PendingPlan = Mandate & { requestId: string; revision: number };

// A metered run also needs the right to spend, checked at every claim and dispatch.
export async function requireRunAuthority(c: PoolClient, mandate: Mandate, metered = false) {
  const { projectId, actor, session } = mandate;
  if (
    !(await authority(c, projectId, actor, "project.admit_recipe")) ||
    (metered && !(await authority(c, projectId, actor, "project.admit_metered_run"))) ||
    mandate.generation !== (await generation(c, projectId, actor))
  )
    throw new WorkflowError("FORBIDDEN");
  const active = await c.query(
    "SELECT 1 FROM session WHERE id=$1 AND user_id=$2 AND expires_at>clock_timestamp() FOR SHARE",
    [session, actor],
  );
  if (!active.rowCount) throw new WorkflowError("UNAUTHENTICATED");
}

export async function requireCurrentHandoverIssuer(
  c: PoolClient,
  projectId: string,
  runId: string,
) {
  const {
    rows: [grant],
  } = await c.query<{ manager_id: string; manager_generation: string }>(
    "SELECT manager_id,manager_generation FROM workflow_task_handovers WHERE project_id=$1 AND accepted_run_id=$2",
    [projectId, runId],
  );
  if (
    grant &&
    (!(await authority(c, projectId, grant.manager_id, "project.manage_workflow")) ||
      grant.manager_generation !== (await generation(c, projectId, grant.manager_id)))
  )
    throw new WorkflowError("FORBIDDEN");
}

// D34 (P2 review): a refused automatic admission waits 4 s, doubling up to this, before its next
// try, instead of every 2 s sweep. Which refusals only a person can lift (a limit, a cap, a right)
// is not known here, so every refusal waits, and a lifted one is picked up within a minute.
const MAX_REFUSED_WAIT_MS = 64_000;

export class WorkflowAdmissions {
  // Per plan revision; one the scheduler has not tried for a full wait past its own is forgotten.
  private readonly refused = new Map<string, { until: number; wait: number }>();
  // E10 lot 4: pending extra checks whose decision failed unexpectedly, until when to skip them.
  private readonly stuckChecks = new Map<string, number>();
  constructor(
    private readonly s: ApplicationServices,
    private readonly store: SnapshotStore,
    private readonly boss: ReturnType<typeof workflowBoss>,
    private readonly parallelWorkers = false,
    private readonly pilot?: GoPilotConfig,
  ) {}

  // Every caller holds the project and request locks until the job commits.
  async admit(
    c: PoolClient,
    { projectId, actor, session }: AdmissionActor,
    request: E3RequestDto,
    taskKey: string,
    body: E3AdmitBody,
    handoverId?: string,
  ) {
    const task = request.taskEligibility.find((item) => item.taskKey === taskKey);
    if (!task) throw new E1Error("NOT_FOUND");
    if (
      request.approvalBasisHash !== body.basisHash ||
      request.plan?.revision !== body.planRevision
    )
      throw new WorkflowError("REVISION_CONFLICT");
    const grant = await authorizeHandoverAdmission(
      c,
      projectId,
      actor,
      request,
      taskKey,
      handoverId,
    );
    // A verified named grant is the only way past a suspended predecessor.
    // A busy slot is advice for the views: reserving it, last, stays the authority (CAPACITY_BUSY,
    // after the drain and budget checks).
    const blocking = task.blockedReasons.filter(
      (x) => x !== "EXECUTION_SLOT_BUSY" && !(grant && x === "HANDOVER_REQUIRED"),
    );
    if (blocking.length > 0) {
      const reason = blocking[0];
      throw new WorkflowError((reason && admissionErrors[reason]) ?? "DECISION_REQUIRED");
    }
    const businessProof = task.businessDependencyHash ?? null;
    if ((body.businessDependencyHash ?? null) !== businessProof)
      throw new WorkflowError("REVISION_CONFLICT");
    // The request's views leave the extra checks' runs out; the cap counts every run (PR 25 review).
    const total = await c.query(
      "SELECT count(*)::int AS n FROM workflow_runs WHERE request_id=$1",
      [request.id],
    );
    if (total.rows[0].n >= E3Limits.runsPerRequest)
      throw new WorkflowError("LIMIT_EXCEEDED", "runsPerRequest");
    const pilot = this.pilot;
    const planned = request.plan?.payload.tasks.find((item) => item.key === taskKey) ?? {};
    const revision = { requestId: request.id, revision: body.planRevision };
    // The profile the run pins: on a two-harness server, the one the task's harness picks (T1).
    const profile =
      pilot && (await assertGoPilotAdmission(c, pilot, { projectId, actor }, planned, revision));
    // D33: the estimate counts the pinned profile's effort, under that profile's run cap.
    if (profile) assertEffortPriced(profile, profile.effort, planned);
    // D34 (ADR-016): a simulation stands no other harness in for the one the task was planned on.
    else if (!(await harnessOffered(c, await plannedHarness(c, planned, revision))))
      throw new WorkflowError("PROFILE_UNAVAILABLE");
    await this.store.assertWritable();
    await assertSimulationAdmission(c, projectId, this.s.simulationAdmissionLimit);
    await requireOpenAdmissions(c);
    const runId = randomUUID();
    const leaseSeconds = pilot ? goPilotLeaseSeconds(pilot) : 30;
    // The mode and its pins are fixed by this INSERT (migration 0047 forbids later changes).
    const run = (
      await c.query(
        `INSERT INTO workflow_runs(id,request_id,plan_revision,task_key,actor_id,admitted_session_id,
          request_key,fingerprint,basis_hash,admitted_generation,business_dependency_hash,admitted_request_version,
          execution_mode,execution_profile_sha256,git_base_sha,lease_until)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,clock_timestamp()+make_interval(secs=>$16))
         RETURNING *`,
        [
          runId,
          request.id,
          body.planRevision,
          taskKey,
          actor,
          session,
          body.requestKey,
          hashCanonical({ ...body, taskKey, ...(handoverId && { handoverId }) }),
          body.basisHash,
          await generation(c, projectId, actor),
          businessProof,
          request.version + 1,
          profile ? profile.mode : "simulation",
          profile?.profile_sha256 ?? null,
          pilot?.gitBaseSha ?? null,
          leaseSeconds,
        ],
      )
    ).rows[0];
    await reservePlanBudget(c, runId);
    await reserveSharedBudget(c, projectId, runId);
    if (pilot) await assertGoPilotBinding(c, pilot, runId);
    if (grant) await consumeHandover(c, grant, runId);
    // Acquire a slot after budget caps. Expiry never makes a reserved slot available.
    await reserveWorkflowSlot(c, runId, run.lease_until);
    await enqueueWorkflow(
      this.boss,
      c,
      runId,
      request.priority,
      this.parallelWorkers,
      pilot && { leaseSeconds },
    );
    await outbox(c, projectId, actor, "workflow.run_admitted", runId);
    await updateRequestRunState(c, request.id, "queued");
    await version(c, request.id);
    return { run: runDto(run), requestVersion: request.version + 1 };
  }

  private async admitPlan(c: PoolClient, plan: PendingPlan) {
    const project = await c.query("SELECT id FROM projects WHERE id=$1 FOR UPDATE SKIP LOCKED", [
      plan.projectId,
    ]);
    if (!project.rowCount) return false;
    await requireRunAuthority(c, plan);
    const request = await dto(c, this.store, this.s, plan.projectId, plan.requestId, plan.actor);
    if (request.plan?.revision !== plan.revision || !request.approvalBasisHash) return false;
    const suspended = await suspendedTaskKeys(c, request.id);
    let ready: E3RequestDto["taskEligibility"][number] | undefined;
    let unaffordable = false;
    for (const task of request.taskEligibility) {
      if (
        !task.canAdmit ||
        suspended.has(task.taskKey) ||
        request.runs.some((r) => r.planRevision === plan.revision && r.taskKey === task.taskKey)
      )
        continue;
      // D34: a task whose planned harness is withdrawn waits for a person; its siblings do not.
      const planned = request.plan.payload.tasks.find((item) => item.key === task.taskKey) ?? {};
      // D33: so does a task the pilot can never admit (under one call, over the run cap).
      if (this.pilot && !pilotAffordable(this.pilot, planned)) unaffordable = true;
      else if (await harnessOffered(c, await plannedHarness(c, planned, plan))) {
        ready = task;
        break;
      }
    }
    // Only such tasks left: a refusal, so the plan backs off instead of a detail read every sweep.
    if (!ready && unaffordable) throw new WorkflowError("BUDGET_EXHAUSTED");
    if (!ready) return false;
    await this.admit(c, plan, request, ready.taskKey, {
      requestKey: randomUUID(),
      expectedVersion: request.version,
      planRevision: plan.revision,
      basisHash: request.approvalBasisHash,
      ...(ready.businessDependencyHash && { businessDependencyHash: ready.businessDependencyHash }),
    });
    // The session can expire while the queue write is pending.
    await requireRunAuthority(c, plan);
    return true;
  }

  // E10 lot 4: each suggested extra check is decided once, in its own transaction; one that must
  // wait (a lock, the slot, a drain) stays pending for a later sweep.
  async decideExtraChecks(c: PoolClient, assertHealthy: () => void) {
    const now = Date.now();
    for (const [id, until] of this.stuckChecks) if (until < now) this.stuckChecks.delete(id);
    // A check that must wait holds back the later ones of its project in this pass, so a later
    // suggestion never takes the credit or the slot ahead of an earlier one.
    const waiting = new Set<string>();
    for (const pending of await pendingExtraChecks(
      c,
      [...this.stuckChecks.keys()],
      extraCheckScope(this.pilot),
    )) {
      if (waiting.has(pending.projectId)) continue;
      assertHealthy();
      await c.query("BEGIN");
      try {
        await c.query("SET LOCAL lock_timeout='500ms'; SET LOCAL statement_timeout='500ms'");
        const decided = await decideExtraCheck(c, pending, {
          s: this.s,
          store: this.store,
          boss: this.boss,
          parallelWorkers: this.parallelWorkers,
          pilot: this.pilot,
        });
        assertHealthy();
        await c.query("COMMIT");
        if (!decided) waiting.add(pending.projectId);
      } catch (error) {
        await c.query("ROLLBACK");
        assertHealthy();
        waiting.add(pending.projectId);
        // A lock or statement timeout leaves the check pending for the next sweep. Any other
        // failure sets this one check aside for a while, so it never starves the plan sweep
        // that follows (PR 25 review); it stays pending, never decided by an error.
        const code = (error as { code?: string }).code;
        if (code !== "55P03" && code !== "57014")
          this.stuckChecks.set(pending.id, Date.now() + MAX_REFUSED_WAIT_MS);
      }
    }
  }

  async schedule(c: PoolClient, assertHealthy: () => void) {
    assertHealthy();
    await this.decideExtraChecks(c, assertHealthy);
    const { rows } = await c.query<PendingPlan>(
      `SELECT r.project_id AS "projectId",p.request_id AS "requestId",p.revision,
        p.author_id AS actor,p.delegated_session_id AS session,p.delegated_generation AS generation
       FROM workflow_plans p JOIN workflow_requests r ON r.id=p.request_id AND r.plan_revision=p.revision
       JOIN session s ON s.id=p.delegated_session_id AND s.user_id=p.author_id AND s.expires_at>clock_timestamp()
       JOIN workflow_authority_versions a ON a.project_id=r.project_id AND a.user_id=p.author_id
         AND a.generation=p.delegated_generation
       WHERE p.payload ? 'budgetEur' AND r.cancelled_at IS NULL AND p.request_revision=r.revision
         AND r.channel='application' AND r.risk='low'
         AND EXISTS (SELECT 1 FROM workflow_decisions d JOIN workflow_decision_rules dr
             ON dr.request_id=d.request_id AND dr.revision=d.rule_revision
           WHERE d.request_id=r.id AND d.rule_revision=r.rule_revision AND d.choice='approve'
             AND d.invalidated_at IS NULL
             -- D16: a rule the plan's author set never governs it; skip such plans outright,
             -- except a solo decision (D17).
             AND (dr.actor_id<>p.author_id OR p.solo_decision))
         AND EXISTS (SELECT 1 FROM jsonb_array_elements(p.payload->'tasks') t
           WHERE jsonb_typeof(t->'maxCostEur')='number' AND NOT EXISTS (
             SELECT 1 FROM workflow_runs x WHERE x.request_id=r.id AND x.plan_revision=p.revision AND x.task_key=t->>'key')
             -- D34: only a task whose planned harness is still offered keeps its plan a
             -- candidate, until a person qualifies a profile or revises the plan.
             AND ${harnessOfferedSql("COALESCE(t->>'harness',p.harness)")})
         AND EXISTS (SELECT 1 FROM workflow_execution_slots slot WHERE NOT EXISTS (
           SELECT 1 FROM workflow_reservations held WHERE held.resource=slot.resource))
         AND EXISTS (SELECT 1 FROM execution_maintenance WHERE singleton AND NOT draining)
       ORDER BY r.priority DESC,r.updated_at,r.id`,
    );
    const now = Date.now();
    for (const [key, { until }] of this.refused)
      if (until + MAX_REFUSED_WAIT_MS < now) this.refused.delete(key);
    for (const plan of rows) {
      assertHealthy();
      const key = `${plan.requestId}:${plan.revision}`;
      const refused = this.refused.get(key);
      if (refused && refused.until > Date.now()) continue;
      await c.query("BEGIN");
      try {
        await c.query("SET LOCAL lock_timeout='500ms'; SET LOCAL statement_timeout='500ms'");
        const admitted = await this.admitPlan(c, plan);
        assertHealthy();
        await c.query("COMMIT");
        this.refused.delete(key);
        if (admitted) return;
      } catch (error) {
        await c.query("ROLLBACK");
        if (!(error instanceof WorkflowError || error instanceof E1Error)) throw error;
        const wait = Math.min((refused?.wait ?? 2_000) * 2, MAX_REFUSED_WAIT_MS);
        this.refused.set(key, { until: Date.now() + wait, wait });
      }
    }
  }
}
