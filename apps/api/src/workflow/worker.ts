import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  type E3ExtraCheckSuggestion,
  E3ExtraCheckSuggestionsSchema,
  type E3PlanPayload,
  type E3SimulationReceipt,
  E3SimulationReceiptSchema,
  type E4PilotReceipt,
  E4PilotReceiptSchema,
  canonicalJson,
} from "@crewmunk/contracts";
import { type PoolClient, assertDatabaseMigrationsCurrent } from "@crewmunk/db";
import {
  WORKFLOW_QUEUE,
  WORKFLOW_QUEUE_SCHEMA,
  WorkflowError,
  hashCanonical,
  workflowBoss,
} from "@crewmunk/domain";
import { E1Error } from "../access.js";
import { requireOpenAdmissions } from "../execution-maintenance.js";
import { enterRestoreQuarantine } from "../restore-continuity.js";
import type { ApplicationServices } from "../services.js";
import {
  WorkflowAdmissions,
  requireCurrentHandoverIssuer,
  requireRunAuthority,
} from "./admissions.js";
import { acquireWorkflowWorkerLease } from "./capacity.js";
import { basis, outbox, requestRow, updateRequestRunState, version } from "./data.js";
import type { LocalEffectHost } from "./effect-dispatch.js";
import {
  type LocalEffectCalls,
  createGoPilotCalls,
  createLocalEffectCalls,
} from "./effect-runtime.js";
import {
  invalidExecutorCost,
  pilotCallUnknown,
  readEffectRunCost,
  settleTerminalEffectRun,
} from "./effect-settlement.js";
import {
  extraCheckDeliverable,
  extraCheckHoldCents,
  recordExtraCheckSuggestions,
  requireAutomaticTests,
} from "./extra-checks.js";
import type { GoPilotCalls } from "./go-pilot-executor.js";
import {
  GO_PILOT_EXECUTOR_PROTOCOL,
  GO_PILOT_LEASE_MARGIN_SECONDS,
  type GoPilotConfig,
  createGoPilotEffectHost,
  goPilotLeaseSeconds,
  isGoPilotRun,
  pilotCallCounts,
  pilotTerminalState,
  resolveExecutionProfile,
} from "./go-pilot.js";
import {
  hasTaskReservation,
  lockAttributedBudget,
  requireSharedBudget,
  settlePlanBudget,
  sharedBudgetFailure,
  validObservedCost,
} from "./plan-budget.js";
import { acceptedTaskProof, businessDependencyHash, dto } from "./request-view.js";
import type { SnapshotStore } from "./storage.js";
export const RECIPE_EXECUTOR_PROTOCOL = Object.freeze({
  version: 1,
  capability: "local-simulation",
  envelope: "e3-plan-v1",
});
const WORKER_STOP_TIMEOUT_MS = 5_000;

type RecipePlanInput = {
  task: E3PlanPayload["tasks"][number];
  planHash: string;
  // E4 pilot only: the profile and Git base pinned by the admission.
  pins?: { profileSha256: string; gitBaseSha: string };
  // E4 pilot only: the server's attempt deadline (epoch ms), the claim's lease minus its margin.
  deadline?: number;
  // D82, pilot only: the check a check run performs, on the candidate of the task run it names.
  check?: { parentRunId: string; family: string; title: string };
};

type AuthorityStop = "AUTHORIZATION_CHANGED" | "SESSION_ENDED";

// UNAUTHENTICATED follows the authority and generation checks: only the admitted session ended,
// so the same member may start a new attempt without a handover (CLR-B11).
function authorityStop(error: unknown): AuthorityStop | undefined {
  if (!(error instanceof WorkflowError || error instanceof E1Error)) return undefined;
  if (error.code === "UNAUTHENTICATED") return "SESSION_ENDED";
  return error.code === "FORBIDDEN" ? "AUTHORIZATION_CHANGED" : undefined;
}

function isAuthorityStop(reason: string | null) {
  return reason === "AUTHORIZATION_CHANGED" || reason === "SESSION_ENDED";
}

function contextFailure(error: unknown) {
  return authorityStop(error) ?? "CONTEXT_CHANGED";
}

// D82: the driver's text names the exported candidate; a run without one has nothing to check.
function pilotCandidate(text: string) {
  try {
    return (JSON.parse(text) as { candidate?: unknown }).candidate != null;
  } catch {
    return false;
  }
}

// D82: a check run's test result, as the executor kept it from the host's receipt.
function pilotCheck(text: string) {
  const check = (JSON.parse(text) as { check?: Record<string, unknown> }).check;
  if (!check) return undefined;
  const { parentRunId: _parent, family: _family, ...result } = check;
  return result;
}

// E10 lot 4: a task run's agent may suggest extra checks for its candidate (never a check's run).
type RecipeResult = { text: string; costCents?: number; extraChecks?: unknown };
type LocalOutcome = { text?: string; costCents?: number; extraChecks?: E3ExtraCheckSuggestion[] };
type LocalExecution = {
  input: RecipePlanInput;
  stopped: Promise<LocalOutcome>;
};

export interface RecipeExecutor {
  readonly protocol: Readonly<{ version: number; capability: string; envelope: string }>;
  // The closed local simulation must settle only after all work it owns has stopped.
  run(
    input: RecipePlanInput & { runId: string },
    signal: AbortSignal,
    effects?: LocalEffectCalls | GoPilotCalls,
  ): Promise<RecipeResult>;
  // The pilot's: whether a trusted-host driver is connected and idle, so a check admitted now
  // finds one (D82). Absent: always ready.
  ready?(): boolean;
}
export const deterministicExecutor: RecipeExecutor = {
  protocol: RECIPE_EXECUTOR_PROTOCOL,
  async run({ task, planHash }, signal) {
    signal.throwIfAborted();
    return {
      costCents: 0,
      text: canonicalJson({
        kind: "simulated",
        taskKey: task.key,
        planHash,
        deliverable: task.deliverable,
        criteria: task.criteria,
        externalCalls: 0,
      }),
    };
  },
};
export class WorkflowWorker {
  readonly boss: ReturnType<typeof workflowBoss>;
  readonly admissions: WorkflowAdmissions;
  private lease: PoolClient | undefined;
  private leaseWork = Promise.resolve();
  private started = false;
  private healthy = false;
  private leaseLost = false;
  private closing = false;
  private sweepTimer: ReturnType<typeof setTimeout> | undefined;
  private pendingSweep: Promise<void> | undefined;
  private readonly owner = randomUUID();
  private readonly controllers = new Map<string, AbortController>();
  private readonly leaseSeconds: number;
  private readonly goHost: ReturnType<typeof createGoPilotEffectHost> | undefined;
  constructor(
    private readonly services: ApplicationServices,
    private readonly store: SnapshotStore,
    private readonly executor: RecipeExecutor = deterministicExecutor,
    private readonly restrictedRuntime = false,
    private readonly localEffectHost?: LocalEffectHost,
    private readonly parallelWorkers = false,
    private readonly pilot?: GoPilotConfig,
  ) {
    this.boss = workflowBoss(services.pool, false, restrictedRuntime);
    this.leaseSeconds = pilot ? goPilotLeaseSeconds(pilot) : 30;
    this.goHost = pilot && createGoPilotEffectHost(pilot);
    this.admissions = new WorkflowAdmissions(services, store, this.boss, parallelWorkers, pilot);
    this.boss.on("error", this.lost);
  }
  private lost = () => {
    if (this.leaseLost) return;
    this.leaseLost = true;
    this.healthy = false;
    clearTimeout(this.sweepTimer);
    this.releaseLease();
    for (const c of this.controllers.values()) c.abort();
    // Stop polling and let the in-flight job report its own failure to pg-boss.
    void this.boss.offWork(WORKFLOW_QUEUE, { wait: false }).catch(() => {});
  };
  assertHealthy() {
    if (!this.healthy || this.closing) throw new WorkflowError("INTERNAL_ERROR");
  }
  private releaseLease() {
    const lease = this.lease;
    if (!lease) return;
    this.lease = undefined;
    lease.removeListener("error", this.lost);
    lease.removeListener("end", this.lost);
    lease.release(true);
  }
  private withLease<T>(action: (lease: PoolClient) => Promise<T>): Promise<T> {
    // A transaction on this session cannot commit after PostgreSQL releases its advisory lock.
    const work = this.leaseWork.then(() => {
      const lease = this.lease;
      if (!lease || this.leaseLost) throw new WorkflowError("RUN_NOT_ACTIVE");
      return action(lease);
    });
    this.leaseWork = work.then(
      () => undefined,
      () => undefined,
    );
    return work;
  }
  async start(prepare?: () => Promise<void>) {
    if (this.started || this.closing) throw new Error("Démarrage du worker E3 déjà engagé.");
    if (this.parallelWorkers && this.restrictedRuntime) {
      throw new Error("Parallel workflow workers require the qualified local profile.");
    }
    const protocol = this.executor?.protocol;
    const execute = this.executor?.run;
    const expected = this.pilot ? GO_PILOT_EXECUTOR_PROTOCOL : RECIPE_EXECUTOR_PROTOCOL;
    // Check compatibility before subscribing because pg-boss hands the callback an active job.
    if (
      protocol?.version !== expected.version ||
      protocol.capability !== expected.capability ||
      protocol.envelope !== expected.envelope ||
      typeof execute !== "function"
    )
      throw new Error("Protocole de recette E3 incompatible.");
    const runRecipe = execute.bind(this.executor);
    this.started = true;
    try {
      const lease = await this.services.pool.connect();
      if (this.closing) {
        lease.release(true);
        throw new Error("Démarrage du worker E3 interrompu.");
      }
      this.lease = lease;
      lease.on("error", this.lost);
      lease.on("end", this.lost);
      await acquireWorkflowWorkerLease(lease, this.parallelWorkers);
      if (this.parallelWorkers) await assertDatabaseMigrationsCurrent(this.services.pool);
      this.healthy = !this.leaseLost;
      this.assertHealthy();
      // COLLAB19: a restored copy enters quarantine before this worker recovers or claims.
      await enterRestoreQuarantine(this.services.pool);
      await prepare?.();
      this.assertHealthy();
      await this.boss.start({ attempts: 1 });
      if (this.restrictedRuntime && !(await this.boss.getQueue(WORKFLOW_QUEUE)))
        throw new Error("File E3 de staging absente.");
      this.assertHealthy();
      await this.recover();
      this.assertHealthy();
      await this.boss.work<{ runId: string }>(WORKFLOW_QUEUE, { batchSize: 1 }, async (jobs) => {
        for (const job of jobs) await this.execute(job.data.runId, job.retryCount, runRecipe);
      });
      this.assertHealthy();
      this.scheduleSweep();
    } catch (e) {
      await this.close();
      throw e;
    }
  }
  private tx<T>(
    id: string,
    fn: (c: PoolClient, row: Record<string, unknown>) => Promise<T>,
    bounded = false,
    locked = true,
  ) {
    return this.withLease(async (c) => {
      await c.query("BEGIN");
      try {
        if (bounded)
          await c.query("SET LOCAL lock_timeout='500ms'; SET LOCAL statement_timeout='500ms'");
        const ref = (
          await c.query(
            "SELECT r.project_id FROM workflow_runs x JOIN workflow_requests r ON r.id=x.request_id WHERE x.id=$1",
            [id],
          )
        ).rows[0];
        if (!ref) {
          await c.query("ROLLBACK");
          return undefined;
        }
        if (locked)
          await c.query("SELECT id FROM projects WHERE id=$1 FOR UPDATE", [ref.project_id]);
        const row = (
          await c.query(
            `SELECT x.*,r.project_id FROM workflow_runs x JOIN workflow_requests r ON r.id=x.request_id WHERE x.id=$1${locked ? " FOR UPDATE OF x" : ""}`,
            [id],
          )
        ).rows[0];
        const result = await fn(c, row);
        await c.query("COMMIT");
        return result;
      } catch (error) {
        if (this.lease === c) await c.query("ROLLBACK").catch(this.lost);
        throw error;
      }
    });
  }
  async recover() {
    const recoverable =
      "state IN('queued','running') AND (lease_until IS NULL OR lease_until<=clock_timestamp())";
    const { rows } = await this.services.pool.query<{ id: string }>(
      `SELECT id FROM workflow_runs WHERE ${recoverable}`,
    );
    for (const { id } of rows) {
      this.assertHealthy();
      await this.tx(id, async (c, r) => {
        this.assertHealthy();
        if (!["queued", "running"].includes(String(r.state))) return;
        const job = await this.boss.getJobById(WORKFLOW_QUEUE, id, {
          db: { executeSql: (query, values) => c.query(query, values) },
        });
        // Another worker may have taken over the lease since the initial read.
        const current = await c.query(
          `SELECT 1 FROM workflow_runs WHERE id=$1 AND ${recoverable}`,
          [id],
        );
        this.assertHealthy();
        if (!current.rowCount) return;
        if (await this.stopIfRevoked(c, r)) return;

        if (
          this.pendingLocalStop(r) ||
          !job ||
          ["failed", "cancelled", "completed"].includes(job.state)
        ) {
          await this.terminal(c, r, "uncertain", "RECOVERY_REQUIRED", null);
        } else if (r.state === "running") await this.requeue(c, r);
        this.assertHealthy();
      });
    }
  }

  private async requeue(c: PoolClient, r: Record<string, unknown>) {
    await c.query(
      `UPDATE workflow_runs SET state='queued',started_at=NULL,lease_owner=NULL,lease_until=NULL,
         lease_generation=lease_generation+1 WHERE id=$1`,
      [r.id],
    );
    // Preserve the admitted slot through redelivery; the next claim replaces its fencing token.
    await updateRequestRunState(c, String(r.request_id), "queued");
  }
  private scheduleSweep() {
    if (!this.healthy || this.closing) return;
    this.sweepTimer = setTimeout(() => {
      this.pendingSweep = enterRestoreQuarantine(this.services.pool)
        .then(async (quarantined) => {
          await this.recoverOrphanedRuns();
          return quarantined;
        })
        .then((quarantined) =>
          // The pilot instance has no task scheduler: only a human POST admits a metered task
          // run; D82 lets it admit extra checks within the approved envelope, when configured.
          // A quarantined copy schedules nothing either (COLLAB19); a failed entry stops the pass.
          // A check is decided only while a driver waits for it: admitted with none, it would
          // fail at its claim, and a check is decided once.
          quarantined ||
          (this.pilot && (!this.pilot.extraChecks || this.executor.ready?.() === false))
            ? undefined
            : this.withLease((lease) =>
                this.pilot
                  ? this.admissions.decideExtraChecks(lease, () => this.assertHealthy())
                  : this.admissions.schedule(lease, () => this.assertHealthy()),
              ),
        )
        .catch(() => {
          // Both probes replay from durable state after a transient failure.
        })
        .finally(() => {
          this.pendingSweep = undefined;
          this.scheduleSweep();
        });
    }, 2000).unref();
  }
  private async recoverOrphanedRuns() {
    const orphan = `run.state IN ('queued','running')
      AND (run.lease_until IS NULL OR run.lease_until<=clock_timestamp())
      AND NOT EXISTS (
        SELECT 1 FROM ${WORKFLOW_QUEUE_SCHEMA}.job job
        WHERE job.name=$1 AND job.id=run.id AND job.state IN ('created','retry','active')
      )`;
    const { rows } = await this.services.pool.query<{ id: string }>(
      `SELECT run.id FROM workflow_runs run WHERE ${orphan} ORDER BY run.queued_at,run.id LIMIT 8`,
      [WORKFLOW_QUEUE],
    );
    for (const { id } of rows) {
      if (!this.healthy || this.closing) return;
      const recovered = await this.tx(
        id,
        async (c, run) => {
          const stillOrphaned = await c.query(
            `SELECT 1 FROM workflow_runs run WHERE run.id=$2 AND ${orphan}`,
            [WORKFLOW_QUEUE, id],
          );
          if (!stillOrphaned.rowCount || !this.healthy || this.closing) return false;
          if (!(await this.stopIfRevoked(c, run)))
            await this.terminal(c, run, "uncertain", "RECOVERY_REQUIRED", null);
          return true;
        },
        true,
      );
      if (recovered) this.abortOwned([id]);
    }
  }

  private async requireAuthority(c: PoolClient, r: Record<string, unknown>) {
    const projectId = String(r.project_id);
    // Every authority change is checked before the session, so it is never recorded as one.
    await requireCurrentHandoverIssuer(c, projectId, String(r.id));
    await requireRunAuthority(
      c,
      {
        projectId,
        actor: String(r.actor_id),
        session: String(r.admitted_session_id),
        generation: String(r.admitted_generation),
      },
      isGoPilotRun(r.execution_mode),
    );
    if (r.extra_check_id != null) await requireAutomaticTests(c, projectId);
  }

  private async context(c: PoolClient, r: Record<string, unknown>) {
    await this.requireAuthority(c, r);
    const row = await requestRow(c, String(r.project_id), String(r.request_id));
    const plan = (
      await c.query("SELECT * FROM workflow_plans WHERE request_id=$1 AND revision=$2", [
        r.request_id,
        r.plan_revision,
      ])
    ).rows[0];
    const rule = (
      await c.query("SELECT * FROM workflow_decision_rules WHERE request_id=$1 AND revision=$2", [
        r.request_id,
        row.rule_revision,
      ])
    ).rows[0];
    if (
      !plan ||
      row.plan_revision !== r.plan_revision ||
      (await basis(c, row, plan, rule)) !== r.basis_hash
    )
      throw new WorkflowError("REVISION_CONFLICT");
    const projectId = String(r.project_id);
    if (r.extra_check_id != null)
      return this.extraCheckContext(c, r, plan.payload as E3PlanPayload, plan.sha256);
    const actorId = String(r.actor_id);
    const proofFor = acceptedTaskProof(c, this.services, projectId, actorId);
    const view = await dto(
      c,
      this.store,
      this.services,
      projectId,
      String(r.request_id),
      actorId,
      proofFor,
    );
    const eligibility = view.taskEligibility.find((x) => x.taskKey === r.task_key);
    if (!eligibility || eligibility.blockedReasons.some((x) => x !== "RUN_ACTIVE"))
      throw new WorkflowError("REVISION_CONFLICT");
    const payload = plan.payload as E3PlanPayload;
    const task = payload.tasks.find((t) => t.key === r.task_key);
    if (!task) throw new WorkflowError("PLAN_INVALID");
    const businessProof = await businessDependencyHash(task.dependencies, proofFor);
    if (businessProof === undefined || businessProof !== r.business_dependency_hash)
      throw new WorkflowError("REVISION_CONFLICT");
    if (payload.budgetEur !== undefined && !hasTaskReservation(r, task))
      throw new WorkflowError("REVISION_CONFLICT");
    await requireSharedBudget(c, projectId, r);
    if (!isGoPilotRun(r.execution_mode)) return { task, planHash: plan.sha256 };
    const pins = {
      profileSha256: String(r.execution_profile_sha256),
      gitBaseSha: String(r.git_base_sha),
    };
    const deadline =
      new Date(r.lease_until as Date).getTime() - GO_PILOT_LEASE_MARGIN_SECONDS * 1000;
    return { task, planHash: plan.sha256, pins, deadline };
  }
  // E10 lot 4: an extra check runs on its task's candidate, within the task's approved envelope,
  // only while that task run stands and the hold admitted for it is still the envelope's share.
  private async extraCheckContext(
    c: PoolClient,
    r: Record<string, unknown>,
    payload: E3PlanPayload,
    planHash: string,
  ): Promise<RecipePlanInput> {
    const check = (
      await c.query(
        `SELECT ec.*,p.task_key AS parent_task_key,p.state AS parent_state,
           p.execution_mode AS parent_mode,p.execution_profile_sha256 AS parent_profile,
           p.git_base_sha AS parent_git_base
         FROM workflow_extra_checks ec JOIN workflow_runs p ON p.id=ec.parent_run_id
         WHERE ec.id=$1 AND ec.decision='admitted' AND p.request_id=$2 AND p.plan_revision=$3`,
        [r.extra_check_id, r.request_id, r.plan_revision],
      )
    ).rows[0];
    // A check runs in its task run's own mode, profile and Git base, on that run's candidate.
    const pilot = isGoPilotRun(r.execution_mode);
    if (
      !check ||
      check.parent_state !== (pilot ? "completed" : "simulated") ||
      check.parent_mode !== r.execution_mode ||
      check.parent_profile !== r.execution_profile_sha256 ||
      check.parent_git_base !== r.git_base_sha
    )
      throw new WorkflowError("REVISION_CONFLICT");
    const task = payload.tasks.find((t) => t.key === check.parent_task_key);
    const envelope = task?.extraChecks;
    if (!task || !envelope || !envelope.families.includes(check.family))
      throw new WorkflowError("PLAN_INVALID");
    if (
      r.budget_spent_cents !== null ||
      r.budget_reserved_cents === null ||
      r.budget_reserved_cents !== extraCheckHoldCents(envelope)
    )
      throw new WorkflowError("REVISION_CONFLICT");
    await requireSharedBudget(c, String(r.project_id), r);
    const input: RecipePlanInput = {
      task: {
        key: task.key,
        title: task.title,
        deliverable: extraCheckDeliverable(check.family),
        criteria: [check.title],
        dependencies: [],
      },
      planHash,
    };
    if (!pilot) return input;
    return {
      ...input,
      pins: {
        profileSha256: String(r.execution_profile_sha256),
        gitBaseSha: String(r.git_base_sha),
      },
      // The envelope's maxMinutes bounds the check, inside the lease like any pilot attempt.
      deadline: Math.min(
        new Date(r.lease_until as Date).getTime() - GO_PILOT_LEASE_MARGIN_SECONDS * 1000,
        Date.now() + envelope.maxMinutes * 60_000,
      ),
      check: { parentRunId: String(check.parent_run_id), family: check.family, title: check.title },
    };
  }

  private async terminal(
    c: PoolClient,
    r: Record<string, unknown>,
    state: string,
    reason: string | null,
    receipt: E3SimulationReceipt | E4PilotReceipt | null,
    costCents?: number,
  ) {
    // With effect intents, the stop witness's recorded executor cost settles, never the argument.
    const effects = await readEffectRunCost(c, String(r.id));
    const cost = effects.hasIntents ? effects.costCents : costCents;
    // A pilot call recorded unknown, or still sending once the executor stopped, needs a budget
    // review. Before the stop a sending call may yet be attested not_sent; it keeps its hold.
    const pilotUnknown = pilotCallUnknown(r, effects);
    const meteringFailure = effects.hasIntents
      ? pilotUnknown ||
        effects.overrun ||
        invalidExecutorCost(costCents) ||
        (cost !== undefined && sharedBudgetFailure(r, state, cost))
      : sharedBudgetFailure(r, state, cost);
    const unresolved = effects.hasIntents && (effects.pending || state === "simulated");
    const needsRecovery = meteringFailure || unresolved;
    const terminalState =
      pilotUnknown || (needsRecovery && (!effects.hasIntents || !isAuthorityStop(reason)))
        ? "uncertain"
        : state;
    // Under the row lock, a null pin proves non-dispatch for the owner or for any pin-protocol claim.
    const knownNotDispatched =
      r.local_dispatch_generation == null &&
      (r.lease_owner === this.owner || r.dispatch_pin_claim === true);
    const changed = await c.query(
      `UPDATE workflow_runs SET state=$2,reason=$3,receipt=$4,budget_review_required=$5,
       started_at=CASE WHEN $6 THEN NULL ELSE started_at END,
       finished_at=clock_timestamp(),lease_generation=lease_generation+1,lease_owner=NULL,lease_until=NULL
       WHERE id=$1 AND state IN('queued','running') RETURNING id`,
      [
        r.id,
        terminalState,
        // An authority loss or a user's cancellation stays on record when the outcome is unknown.
        needsRecovery && !isAuthorityStop(reason) && reason !== "CANCELLED_BY_USER"
          ? "RECOVERY_REQUIRED"
          : reason,
        receipt && !needsRecovery ? JSON.stringify(receipt) : null,
        meteringFailure,
        knownNotDispatched,
      ],
    );
    if (changed.rowCount) {
      const neverStarted =
        r.state === "queued" && String(r.lease_generation) === "0" && terminalState !== "uncertain";
      await settlePlanBudget(
        c,
        String(r.id),
        cost ?? (neverStarted || knownNotDispatched ? 0 : undefined),
      );
      if (!this.pendingLocalStop(r))
        await c.query("DELETE FROM workflow_reservations WHERE run_id=$1", [r.id]);
      await updateRequestRunState(c, String(r.request_id), terminalState);
      await version(c, String(r.request_id));
      await outbox(
        c,
        String(r.project_id),
        String(r.actor_id),
        "workflow.run_terminal",
        String(r.id),
      );
    }
  }

  private pendingLocalStop(r: Record<string, unknown>) {
    return r.local_dispatch_generation != null && r.local_stopped_at == null;
  }
  private ownsClaim(r: Record<string, unknown>, token: string) {
    return (
      r.state === "running" && String(r.lease_generation) === token && r.lease_owner === this.owner
    );
  }

  private async claimContext(
    c: PoolClient,
    r: Record<string, unknown>,
    token: string,
    costCents?: number,
  ) {
    if (!this.ownsClaim(r, token)) {
      if (r.state === "queued" || r.state === "running")
        throw new Error("Prise de job E3 remplacée.");
      return;
    }
    let input: RecipePlanInput | undefined;
    let failure: ReturnType<typeof contextFailure> | undefined;
    try {
      input = await this.context(c, r);
    } catch (error) {
      failure = contextFailure(error);
      // Context can fail before it locks the caps. A late charge still uses the original scope.
      await lockAttributedBudget(c, r.budget_binding_id);
    }
    // Lock the row before checking expiry. PostgreSQL may wait for the lock after evaluating a filter.
    const keys = [r.id, token, this.owner];
    const reserved = await c.query(
      `SELECT 1 FROM workflow_reservations WHERE run_id=$1
       AND lease_generation=$2 AND lease_owner=$3 FOR UPDATE`,
      keys,
    );
    const claim = reserved.rowCount
      ? (
          await c.query<{ session_active: boolean }>(
            `SELECT EXISTS (
               SELECT 1 FROM session s WHERE s.id=x.admitted_session_id AND s.user_id=x.actor_id
                 AND s.expires_at>clock_timestamp()
             ) AS session_active
             FROM workflow_reservations reserved JOIN workflow_runs x ON x.id=reserved.run_id
             WHERE x.id=$1
               AND reserved.lease_generation=$2 AND reserved.lease_owner=$3
               AND reserved.lease_until>clock_timestamp() AND x.lease_until>clock_timestamp()`,
            keys,
          )
        ).rows[0]
      : undefined;
    if (!this.healthy || !claim) {
      if (failure && isAuthorityStop(failure))
        await this.terminal(c, r, "failed", failure, null, costCents);
      else if (!(await this.stopIfRevoked(c, r, costCents)))
        await this.terminal(c, r, "uncertain", "LEASE_LOST", null, costCents);
      return;
    }
    const reason =
      claim.session_active || failure === "AUTHORIZATION_CHANGED" ? failure : "SESSION_ENDED";
    if (reason) await this.terminal(c, r, "failed", reason, null, costCents);
    else if (this.closing)
      await this.terminal(c, r, "uncertain", "RECOVERY_REQUIRED", null, costCents);
    else return input;
  }

  private async localResult(
    executionInput: RecipePlanInput & { runId: string },
    runRecipe: RecipeExecutor["run"],
    signal: AbortSignal,
    claimGeneration: string,
  ): Promise<LocalOutcome> {
    const lifetime = this.localEffectHost || this.goHost ? new AbortController() : undefined;
    try {
      const effects = lifetime
        ? this.effectCalls(
            executionInput.runId,
            claimGeneration,
            AbortSignal.any([signal, lifetime.signal]),
          )
        : undefined;
      const result = await (effects
        ? runRecipe(executionInput, signal, effects)
        : runRecipe(executionInput, signal));
      const validText =
        typeof result.text === "string" &&
        !result.text.includes("\0") &&
        Buffer.byteLength(result.text) <= 16384 &&
        ![...result.text].some((c) => {
          const n = c.codePointAt(0) ?? 0;
          return n >= 0xd800 && n <= 0xdfff;
        });
      // Malformed suggestions are dropped; the run's own result stands.
      const suggested = E3ExtraCheckSuggestionsSchema.safeParse(result.extraChecks ?? []);
      return {
        text: validText ? result.text : undefined,
        costCents: result.costCents,
        ...(suggested.success && suggested.data.length > 0 && { extraChecks: suggested.data }),
      };
    } catch {
      // A pilot executor spends nothing itself: the relay sends no Go call without a granted
      // intent, so every charge is an intent's and stays held until that intent is known.
      return this.pilot ? { costCents: 0 } : {};
    } finally {
      lifetime?.abort();
    }
  }

  private effectCalls(id: string, generation: string, signal: AbortSignal) {
    const transact = <T>(action: (c: PoolClient, run: Record<string, unknown>) => Promise<T>) =>
      this.tx(id, action);
    // Every effect, a pilot Go call included, re-runs the full claim context under the locks.
    const authorize = async (c: PoolClient, run: Record<string, unknown>) => {
      if (signal.aborted || !this.healthy || !this.ownsClaim(run, generation)) return false;
      if (run.budget_binding_id == null || run.budget_reserved_cents == null)
        throw new WorkflowError("COST_UNKNOWN");
      await requireOpenAdmissions(c);
      return !!(await this.claimContext(c, run, generation)) && this.healthy && !signal.aborted;
    };
    if (this.goHost)
      return createGoPilotCalls(this.goHost, id, generation, signal, transact, authorize);
    if (!this.localEffectHost) throw new Error("No effect host is configured.");
    return createLocalEffectCalls(
      this.localEffectHost,
      id,
      generation,
      signal,
      transact,
      authorize,
    );
  }

  private async lostAuthority(c: PoolClient, r: Record<string, unknown>) {
    try {
      await this.requireAuthority(c, r);
      return undefined;
    } catch (error) {
      const stop = authorityStop(error);
      if (!stop) throw error;
      return stop;
    }
  }

  private async stopIfRevoked(c: PoolClient, r: Record<string, unknown>, cost?: number) {
    const reason = await this.lostAuthority(c, r);
    if (!reason) return false;
    await this.terminal(c, r, "failed", reason, null, cost);
    return true;
  }

  private async monitorActive(
    id: string,
    token: string,
    controller: AbortController,
    complete: AbortSignal,
  ) {
    try {
      while (!controller.signal.aborted) {
        await delay(500, undefined, { ref: false, signal: complete });
        if (controller.signal.aborted) return;
        // A healthy run is observed without the project lock, which a request can hold across
        // remote I/O. Only a suspected change takes the lock to make the stop durable (CLR-B4).
        const current =
          (await this.tx(
            id,
            async (c, r) => this.ownsClaim(r, token) && !(await this.lostAuthority(c, r)),
            true,
            false,
          )) ||
          (await this.tx(
            id,
            async (c, r) => this.ownsClaim(r, token) && !(await this.stopIfRevoked(c, r)),
            true,
          ));
        // A revoked attempt becomes durable before its executor is signalled.
        if (!current) controller.abort();
      }
    } catch {
      // Losing the observation path also stops work. Its committed dispatch intent keeps the slot.
      if (!complete.aborted) controller.abort();
    }
  }

  private async finishLocalAttempt(
    id: string,
    token: string,
    outcome: { result?: LocalOutcome; promote?: LocalExecution["input"]; noDispatch?: true },
  ) {
    await this.tx(id, async (c, r) => {
      if (!this.pendingLocalStop(r) || String(r.local_dispatch_generation) !== token) return;
      const held = await c.query(
        `SELECT 1 FROM workflow_reservations WHERE run_id=$1
           AND lease_owner=$2 AND lease_generation=$3 FOR UPDATE`,
        [id, this.owner, token],
      );
      if (!held.rowCount) return;
      const cost = outcome.noDispatch ? 0 : outcome.result?.costCents;
      // The database clock can step back (NTP, a VM resumed): a stop stamped before the start
      // would break workflow_run_local_dispatch and leave the run running for good. The stop is
      // never earlier than the start it closes.
      await c.query(
        `UPDATE workflow_runs SET local_stopped_at=greatest(clock_timestamp(),started_at),
           local_executor_called=$2,
           local_executor_cost_cents=$3 WHERE id=$1`,
        [id, !outcome.noDispatch, cost !== undefined && validObservedCost(cost) ? cost : null],
      );
      const stopped = { ...r, local_stopped_at: true };
      if (!this.ownsClaim(r, token)) {
        if (!(await settleTerminalEffectRun(c, r, false, cost))) {
          if (sharedBudgetFailure(r, String(r.state), cost))
            await c.query("UPDATE workflow_runs SET budget_review_required=true WHERE id=$1", [id]);
          await settlePlanBudget(c, id, cost);
        }
        await c.query(
          `DELETE FROM workflow_reservations WHERE run_id=$1
             AND lease_owner=$2 AND lease_generation=$3`,
          [id, this.owner, token],
        );
        // Stop is an independent durable observation. Connected readers must see the progress.
        await version(c, String(r.request_id));
        return;
      }
      if (!outcome.promote) {
        if (!(await this.stopIfRevoked(c, stopped, cost)))
          await this.terminal(c, stopped, "uncertain", "RECOVERY_REQUIRED", null, cost);
        return;
      }
      if (!(await this.claimContext(c, stopped, token, cost))) return;
      if (outcome.result?.text === undefined) {
        await this.terminal(c, stopped, "failed", "EXECUTION_FAILED", null, cost);
        return;
      }
      if (isGoPilotRun(r.execution_mode)) {
        await this.completePilot(
          c,
          stopped,
          outcome.promote,
          outcome.result.text,
          cost,
          outcome.result.extraChecks,
        );
        return;
      }
      const receipt = E3SimulationReceiptSchema.parse({
        kind: "simulated",
        // An extra check's run is keyed apart from its task; its receipt names the task.
        taskKey: outcome.promote.task.key,
        planHash: outcome.promote.planHash,
        artifactHash: hashCanonical({ text: outcome.result.text }),
        externalCalls: 0,
        modelTokens: null,
        modelLatencyMs: null,
        modelCostEur: null,
      });
      await this.terminal(c, stopped, "simulated", null, receipt, cost);
      if (outcome.result.extraChecks && r.extra_check_id == null)
        await recordExtraCheckSuggestions(c, id, outcome.result.extraChecks);
    });
  }

  // The pilot run completes only with every Go call settled; otherwise its outcome is unknown.
  private async completePilot(
    c: PoolClient,
    r: Record<string, unknown>,
    input: RecipePlanInput,
    text: string,
    cost?: number,
    extraChecks?: E3ExtraCheckSuggestion[],
  ) {
    const effects = await readEffectRunCost(c, String(r.id));
    if (pilotTerminalState(effects) !== "completed") {
      await this.terminal(c, r, "uncertain", "RECOVERY_REQUIRED", null, cost);
      return;
    }
    const {
      rows: [intents],
    } = await c.query<{ sent: number; notSent: number }>(
      `SELECT count(*) FILTER (WHERE state IN ('observed','unknown'))::int AS sent,
         count(*) FILTER (WHERE state='not_sent')::int AS "notSent"
       FROM workflow_effect_intents WHERE run_id=$1`,
      [r.id],
    );
    const counts = intents && pilotCallCounts(text, intents, r.execution_mode);
    if (!counts) {
      await this.terminal(c, r, "uncertain", "RECOVERY_REQUIRED", null, cost);
      return;
    }
    const check = r.extra_check_id != null ? pilotCheck(text) : undefined;
    const receipt = E4PilotReceiptSchema.parse({
      // The run's own mode names its receipt (0063 checks the two agree).
      kind: r.execution_mode,
      // An extra check's run is keyed apart from its task; its receipt names the task.
      taskKey: input.task.key,
      planHash: input.planHash,
      artifactHash: hashCanonical({ text }),
      attemptId: r.id,
      profileSha256: r.execution_profile_sha256,
      gitBaseSha: r.git_base_sha,
      ...counts,
      modelCostEur: 0,
      // D82: the executor checked this against the check the run was admitted for.
      ...(check && { check }),
    });
    await this.terminal(c, r, "completed", null, receipt, cost);
    // D82: a task run that produced a candidate may leave checks for it; a check's run never.
    if (extraChecks && r.extra_check_id == null && pilotCandidate(text))
      await recordExtraCheckSuggestions(c, String(r.id), extraChecks);
  }

  private observeLateStop(id: string, token: string, execution: LocalExecution) {
    void execution.stopped
      .then(async (result) => {
        if (this.healthy) await this.finishLocalAttempt(id, token, { result });
      })
      .catch(() => {
        // The stop witness and charge were not committed. Keep the durable hold.
      });
  }

  private async confirmNoDispatch(id: string, token: string) {
    if (this.healthy) await this.finishLocalAttempt(id, token, { noDispatch: true });
  }

  private async fenceInterrupted(id: string, token: string) {
    // After leader loss, recovery owns this transition even if this pool reconnects.
    if (!this.lease || this.leaseLost) return;
    try {
      await this.tx(
        id,
        async (c, r) => {
          if (!this.ownsClaim(r, token)) return;
          if (!(await this.stopIfRevoked(c, r)))
            await this.terminal(
              c,
              r,
              "uncertain",
              this.healthy ? "RECOVERY_REQUIRED" : "LEASE_LOST",
              null,
            );
        },
        true,
      );
    } catch (error) {
      if (this.healthy && !this.closing) throw error;
      // Recovery will fence the persisted dispatch; this worker cannot settle it.
    }
  }

  private async execute(id: string, retryCount: number, runRecipe: RecipeExecutor["run"]) {
    this.assertHealthy();
    // COLLAB19: a quarantined copy claims nothing; a failed entry throws before any claim.
    if (await enterRestoreQuarantine(this.services.pool)) throw new E1Error("RESTORE_QUARANTINED");
    if (this.controllers.has(id)) throw new Error("An E3 delivery is already executing.");
    // Use the same abort signal to claim the run and to execute it.
    const controller = new AbortController();
    this.controllers.set(id, controller);
    try {
      await this.claimAndRun(id, retryCount, runRecipe, controller);
    } catch (error) {
      controller.abort();
      throw error;
    } finally {
      if (this.controllers.get(id) === controller) this.controllers.delete(id);
    }
  }

  private async claimAndRun(
    id: string,
    retryCount: number,
    runRecipe: RecipeExecutor["run"],
    controller: AbortController,
  ) {
    const { signal } = controller;
    let token: string | undefined;
    await this.tx(id, async (c, r) => {
      this.assertHealthy();
      if (!["queued", "running"].includes(String(r.state))) return;
      const now = (await c.query("SELECT clock_timestamp() now")).rows[0].now;
      if (r.state === "running" && r.lease_until && r.lease_until > now)
        throw new Error("Bail d’exécution E3 encore détenu.");
      // A free executor cannot establish what an earlier attempt cost.
      const ambiguousCost = r.budget_reserved_cents != null && String(r.lease_generation) !== "0";
      if (this.pendingLocalStop(r) || retryCount > 2 || ambiguousCost) {
        if (!(await this.stopIfRevoked(c, r)))
          await this.terminal(c, r, "uncertain", "RECOVERY_REQUIRED", null);
        return;
      }
      try {
        // D65 rollback: a pilot run is claimed by a pilot worker only, never simulated by a
        // worker of the staged deterministic profile; nor does a pilot worker run a simulation.
        if (isGoPilotRun(r.execution_mode) !== Boolean(this.pilot))
          throw new WorkflowError("PROFILE_UNAVAILABLE");
        await this.context(c, r);
        // D33: a profile disabled while its run waited is refused at the claim; an attempt
        // already running keeps its profile (ADR-016).
        if (isGoPilotRun(r.execution_mode))
          await resolveExecutionProfile(c, {
            mode: r.execution_mode as GoPilotConfig["mode"],
            profileSha256: String(r.execution_profile_sha256),
          });
      } catch (error) {
        this.assertHealthy();
        await this.terminal(c, r, "failed", contextFailure(error), null);
        return;
      }
      const reservation = await c.query(
        "SELECT 1 FROM workflow_reservations WHERE run_id=$1 FOR UPDATE",
        [id],
      );
      if (!reservation.rowCount) {
        await this.terminal(c, r, "uncertain", "RECOVERY_REQUIRED", null);
        return;
      }
      const claimed = (
        await c.query(
          "UPDATE workflow_runs SET state='running',started_at=clock_timestamp(),dispatch_pin_claim=(dispatch_pin_claim OR lease_generation=0),lease_owner=$2,lease_until=clock_timestamp()+make_interval(secs=>$3),lease_generation=lease_generation+1 WHERE id=$1 RETURNING lease_generation,lease_until",
          [id, this.owner, this.leaseSeconds],
        )
      ).rows[0];
      token = String(claimed.lease_generation);
      await c.query(
        `UPDATE workflow_reservations SET lease_generation=$2,lease_owner=$3,lease_until=$4
           WHERE run_id=$1`,
        [id, token, this.owner, claimed.lease_until],
      );
      await updateRequestRunState(c, String(r.request_id), "running");
      this.assertHealthy();
    });
    const claimGeneration = token;
    if (!this.healthy || this.closing) {
      if (claimGeneration && !this.leaseLost)
        await this.tx(id, async (c, r) => {
          // During graceful shutdown, this session still owns the unstarted claim.
          if (!this.ownsClaim(r, claimGeneration)) return;
          await this.requeue(c, r);
        });
      this.assertHealthy();
    }
    if (!claimGeneration || signal.aborted) return;
    let intent: boolean | undefined;
    try {
      intent = await this.tx(id, async (c, r) => {
        const input = await this.claimContext(c, r, claimGeneration);
        if (!input || signal.aborted) return false;
        await c.query("UPDATE workflow_runs SET local_dispatch_generation=$2 WHERE id=$1", [
          id,
          claimGeneration,
        ]);
        return true;
      });
    } catch (error) {
      await this.confirmNoDispatch(id, claimGeneration).catch(() => {});
      throw error;
    }
    if (!intent) return;
    const complete = new AbortController();
    const dispatch: { execution?: LocalExecution; monitor?: Promise<void> } = {};
    try {
      await this.tx(id, async (c, r) => {
        const input = await this.claimContext(c, r, claimGeneration);
        if (!input || signal.aborted) return;
        // The committed intent survives a crash. The new lock orders the actual call with revoke.
        dispatch.execution = {
          input,
          stopped: this.localResult({ ...input, runId: id }, runRecipe, signal, claimGeneration),
        };
        dispatch.monitor = this.monitorActive(id, claimGeneration, controller, complete.signal);
      });
    } catch (error) {
      complete.abort();
      controller.abort();
      if (dispatch.execution) {
        this.observeLateStop(id, claimGeneration, dispatch.execution);
        await this.fenceInterrupted(id, claimGeneration);
      } else await this.confirmNoDispatch(id, claimGeneration).catch(() => {});
      await dispatch.monitor;
      throw error;
    }
    const execution = dispatch.execution;
    if (!execution) {
      await this.confirmNoDispatch(id, claimGeneration);
      return;
    }
    const interrupted = Symbol("execution interrupted");
    let onAbort: () => void = () => {};
    try {
      const aborted = new Promise<typeof interrupted>((resolve) => {
        onAbort = () => resolve(interrupted);
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      });
      const result = await Promise.race([execution.stopped, aborted]);
      if (result === interrupted) {
        this.observeLateStop(id, claimGeneration, execution);
        await this.fenceInterrupted(id, claimGeneration);
      } else if (this.healthy) {
        await this.finishLocalAttempt(id, claimGeneration, {
          result,
          promote: signal.aborted ? undefined : execution.input,
        });
      } else await this.fenceInterrupted(id, claimGeneration);
    } finally {
      signal.removeEventListener("abort", onAbort);
      complete.abort();
      await dispatch.monitor;
    }
  }
  async invalidatePlans(
    c: PoolClient,
    plans: readonly { request_id: string; plan_revision: number }[],
  ): Promise<string[]> {
    const ids: string[] = [];
    for (const p of plans) {
      const rows = (
        await c.query(
          "SELECT x.*,r.project_id FROM workflow_runs x JOIN workflow_requests r ON r.id=x.request_id WHERE x.request_id=$1 AND x.plan_revision=$2 AND x.state IN('queued','running') FOR UPDATE OF x",
          [p.request_id, p.plan_revision],
        )
      ).rows;
      for (const row of rows) {
        if (!(await this.stopIfRevoked(c, row)))
          await this.terminal(c, row, "failed", "CONTEXT_CHANGED", null);
        ids.push(row.id);
      }
    }
    return ids;
  }
  abortOwned(ids: readonly string[]) {
    for (const id of ids) this.controllers.get(id)?.abort();
  }
  async cancel(c: PoolClient, r: Record<string, unknown>) {
    if (!(await this.stopIfRevoked(c, r)))
      await this.terminal(c, r, "cancelled", "CANCELLED_BY_USER", null);
  }
  async close() {
    if (this.closing) return;
    this.closing = true;
    clearTimeout(this.sweepTimer);
    for (const c of this.controllers.values()) c.abort();
    const stopped = new AbortController();
    try {
      const drained = Promise.all([
        this.pendingSweep,
        this.boss.stop({ graceful: true, timeout: WORKER_STOP_TIMEOUT_MS, close: false }),
      ]).then(() => this.leaseWork);
      await Promise.race([
        drained,
        delay(WORKER_STOP_TIMEOUT_MS, undefined, { ref: false, signal: stopped.signal }),
      ]);
    } finally {
      stopped.abort();
      this.healthy = false;
      this.releaseLease();
    }
  }
}
