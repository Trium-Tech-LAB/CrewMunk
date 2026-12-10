import { createHash, randomUUID } from "node:crypto";
import {
  type E3ExtraCheckDto,
  type E3ExtraCheckReason,
  E3ExtraCheckReasonSchema,
  type E3ExtraCheckSuggestion,
  E3Limits,
  type E3PlanPayload,
  E3PlanPayloadSchema,
} from "@crewmunk/contracts";
import type { PoolClient } from "@crewmunk/db";
import { WorkflowError, enqueueWorkflow, hashCanonical, type workflowBoss } from "@crewmunk/domain";
import { E1Error } from "../access.js";
import { requireOpenAdmissions } from "../execution-maintenance.js";
import { currentTestSettings } from "../project-test-settings.js";
import type { ApplicationServices } from "../services.js";
import { assertSimulationAdmission } from "../simulation-admissions.js";
import { WorkshopError } from "../workshop/errors.js";
import { requireRunAuthority } from "./admissions.js";
import { reserveWorkflowSlot } from "./capacity.js";
import { outbox, updateRequestRunState, version } from "./data.js";
import {
  GO_PILOT_CALL_CENTS,
  type GoPilotConfig,
  assertGoPilotAdmission,
  assertGoPilotBinding,
  goPilotLeaseSeconds,
  isGoPilotRun,
} from "./go-pilot.js";
import { harnessOffered, plannedHarness } from "./harness.js";
import { cents, planBudget, reserveSharedBudget } from "./plan-budget.js";
import { dto } from "./request-view.js";
import type { SnapshotStore } from "./storage.js";

// E10 lot 4 (PROJECT_MEMORY_PLAN.md §4): an agent's suggested extra checks, decided once each.
// An admitted check runs as its own workflow run, keyed apart from every plan task (a plan key
// never holds "~"), so the task's views, handovers and proofs never take it for a task attempt.
// What a check's run is asked: a test of its task run's change, the last commit of the tree it gets
// (on the pilot, the host's committed candidate), without changing the code it checks.
export const extraCheckDeliverable = (family: string) =>
  `Vérification complémentaire (${family}) : ajouter un test qui vérifie le changement du dernier commit, sans modifier le code existant`;

export const extraCheckTaskKey = (taskKey: string, ordinal: number) => `${taskKey}~${ordinal}`;

// Each check holds an equal share of the task's extra-check maximum; with at most maxChecks
// admitted per task and plan revision, whatever the attempts, all of them fit in it.
export function extraCheckHoldCents(
  envelope: NonNullable<E3PlanPayload["tasks"][number]["extraChecks"]>,
) {
  if (envelope.maxCostEur === null) return null;
  const hold = Math.floor(cents(envelope.maxCostEur) / envelope.maxChecks);
  return hold > 0 ? hold : null;
}

// The run's request key derives from (parent run, ordinal): a replayed admission is one effect.
function stableRequestKey(parentRunId: string, ordinal: number) {
  const h = createHash("sha256").update(`e10-extra-check:${parentRunId}:${ordinal}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

// Recorded with the task run's own result, in its terminal transaction; nothing is decided here.
export async function recordExtraCheckSuggestions(
  c: PoolClient,
  runId: string,
  suggestions: readonly E3ExtraCheckSuggestion[],
) {
  for (const [index, item] of suggestions.entries())
    await c.query(
      `INSERT INTO workflow_extra_checks(id,parent_run_id,ordinal,family,title,source,test_sha256)
       SELECT $1,$2,$3,$4,$5,$6,$7 FROM workflow_runs
         WHERE id=$2 AND state IN ('simulated','completed') AND extra_check_id IS NULL
       ON CONFLICT (parent_run_id,ordinal) DO NOTHING`,
      [
        randomUUID(),
        runId,
        index + 1,
        item.family,
        item.title,
        item.source ? JSON.stringify(item.source) : null,
        item.testSha256 ?? null,
      ],
    );
}

// Only « Ajouter et exécuter les tests » lets an extra check's run go on: a switch back to
// « Proposer les tests » withdraws that automatic authority, like a revoked right.
export async function requireAutomaticTests(c: PoolClient, projectId: string) {
  if ((await currentTestSettings(c, projectId)).mode !== "auto_within_budget")
    throw new WorkflowError("FORBIDDEN");
}

type Pending = { id: string; projectId: string };
type Admission = {
  s: ApplicationServices;
  store: SnapshotStore;
  boss: ReturnType<typeof workflowBoss>;
  parallelWorkers: boolean;
  // D82: a pilot server admits its own metered checks when its configuration allows it.
  pilot: GoPilotConfig | undefined;
};
const known = new Set<string>(E3ExtraCheckReasonSchema.options);
const transient = new Set([
  "CAPACITY_BUSY",
  "MAINTENANCE_DRAINING",
  "RESTORE_QUARANTINED",
  // A deployment throttle, as it is for a task admission: the check waits instead.
  "SIMULATION_ADMISSION_LIMIT",
  // Storage pressure refuses a task admission for a while; the check waits for it too.
  "STORAGE_UNAVAILABLE",
]);
const refusal = (code: string): E3ExtraCheckReason =>
  known.has(code) ? (code as E3ExtraCheckReason) : "UNAVAILABLE";
class Proposal extends Error {
  constructor(readonly reason: E3ExtraCheckReason) {
    super(reason);
  }
}

// The checks set aside after an unexpected failure are left out, so they never fill the window
// and starve the ones behind them (PR 25 review). A server decides only the checks it could run:
// a simulation server the simulated ones, a pilot server (D82) its own modes and projects, so a
// check is never decided once and for all by a server of the other kind (PR 27 review).
export function extraCheckScope(pilot: GoPilotConfig | undefined) {
  return pilot
    ? {
        modes: [pilot.mode, ...(pilot.secondProfile ? [pilot.secondProfile.mode] : [])],
        projectIds: [...pilot.projectIds],
      }
    : { modes: ["simulation"], projectIds: null };
}
export async function pendingExtraChecks(
  c: PoolClient,
  setAside: string[] = [],
  scope: ReturnType<typeof extraCheckScope> = extraCheckScope(undefined),
) {
  return (
    await c.query<Pending>(
      `SELECT ec.id,r.project_id AS "projectId" FROM workflow_extra_checks ec
         JOIN workflow_runs p ON p.id=ec.parent_run_id
         JOIN workflow_requests r ON r.id=p.request_id
       WHERE ec.decision IS NULL AND NOT (ec.id=ANY($1::uuid[]))
         AND p.execution_mode=ANY($2::text[])
         AND ($3::uuid[] IS NULL OR r.project_id=ANY($3::uuid[]))
       ORDER BY ec.proposed_at,ec.parent_run_id,ec.ordinal LIMIT 20`,
      [setAside, scope.modes, scope.projectIds],
    )
  ).rows;
}

// One check, in the caller's transaction. Returns false when it must wait (a lock, the slot, a
// maintenance drain or restore quarantine, an unknown setting): it stays pending, undecided.
export async function decideExtraCheck(c: PoolClient, pending: Pending, a: Admission) {
  const project = await c.query("SELECT id FROM projects WHERE id=$1 FOR UPDATE SKIP LOCKED", [
    pending.projectId,
  ]);
  if (!project.rowCount) return false;
  const check = (
    await c.query(
      `SELECT ec.*,p.request_id,p.plan_revision,p.task_key AS parent_task_key,p.state AS parent_state,
         p.actor_id,p.admitted_session_id,p.admitted_generation,p.basis_hash,p.business_dependency_hash,
         p.execution_mode,p.execution_profile_sha256,p.git_base_sha
       FROM workflow_extra_checks ec JOIN workflow_runs p ON p.id=ec.parent_run_id
       WHERE ec.id=$1 AND ec.decision IS NULL FOR UPDATE OF ec`,
      [pending.id],
    )
  ).rows[0];
  if (!check) return false;
  try {
    await requireOpenAdmissions(c);
  } catch {
    return false;
  }
  const settings = await currentTestSettings(c, pending.projectId);
  const decide = async (reason: E3ExtraCheckReason | null) => {
    await c.query(
      `UPDATE workflow_extra_checks SET decision=$2,reason=$3,settings_revision=$4,
         decided_at=clock_timestamp() WHERE id=$1`,
      [check.id, reason ? "proposed" : "admitted", reason, settings.revision],
    );
    await version(c, String(check.request_id));
    return true;
  };
  if (settings.mode !== "auto_within_budget") return decide("MODE_PROPOSE");
  await c.query("SAVEPOINT extra_check");
  try {
    await admit(c, pending.projectId, check, a);
    await c.query("RELEASE SAVEPOINT extra_check");
    return decide(null);
  } catch (error) {
    await c.query("ROLLBACK TO SAVEPOINT extra_check");
    if (error instanceof Proposal) return decide(error.reason);
    if (error instanceof WorkshopError && transient.has(error.code)) return false;
    if (error instanceof WorkflowError || error instanceof E1Error) {
      if (transient.has(error.code)) return false;
      return decide(
        refusal(
          error.code === "FORBIDDEN" || error.code === "UNAUTHENTICATED"
            ? "AUTHORIZATION_CHANGED"
            : error.code,
        ),
      );
    }
    throw error;
  }
}

async function admit(
  c: PoolClient,
  projectId: string,
  check: Record<string, unknown>,
  { s, store, boss, parallelWorkers, pilot }: Admission,
) {
  const requestId = String(check.request_id);
  const actor = String(check.actor_id);
  // A check runs in its task run's mode: a simulation server runs the simulated ones, a pilot
  // server its own metered ones once configured to (D82), never the other's.
  const metered = isGoPilotRun(check.execution_mode);
  if (metered ? !pilot?.extraChecks : pilot || check.execution_mode !== "simulation")
    throw new Proposal("PROFILE_UNAVAILABLE");
  if (check.parent_state !== (metered ? "completed" : "simulated"))
    throw new Proposal("REVISION_CONFLICT");
  await requireRunAuthority(c, {
    projectId,
    actor,
    session: String(check.admitted_session_id),
    generation: String(check.admitted_generation),
  });
  const request = await dto(c, store, s, projectId, requestId, actor);
  const current = request.plan;
  if (
    !current ||
    current.revision !== check.plan_revision ||
    request.approvalBasisHash === null ||
    request.approvalBasisHash !== check.basis_hash
  )
    throw new Proposal("REVISION_CONFLICT");
  // The basis can stay while the approval lapses (a reviewer's right or generation, CRV-03), and
  // a request can be cancelled after the suggestion: a task admission refuses both, so does a
  // check (PR 25 review).
  if (request.state === "cancelled") throw new Proposal("REQUEST_CANCELLED");
  const parent = request.taskEligibility.find((item) => item.taskKey === check.parent_task_key);
  const blocked = new Set(parent?.blockedReasons ?? ["CONTEXT_STALE"]);
  if (blocked.has("REQUEST_CANCELLED")) throw new Proposal("REQUEST_CANCELLED");
  if (blocked.has("QUESTION_BLOCKED")) throw new Proposal("QUESTION_BLOCKED");
  if (
    ["DECISION_REJECTED", "NO_ELIGIBLE_REVIEWER", "DECISION_REQUIRED"].some((x) => blocked.has(x))
  )
    throw new Proposal("DECISION_REQUIRED");
  if (blocked.has("HANDOVER_REQUIRED") || blocked.has("MISSING_CAPABILITY"))
    throw new Proposal("AUTHORIZATION_CHANGED");
  // A dependency invalidated after the parent ran: the candidate's foundation no longer stands.
  if (
    ["CONTEXT_STALE", "CHANNEL_UNAVAILABLE", "RISK_BLOCKED", "DEPENDENCY_BLOCKED"].some((x) =>
      blocked.has(x),
    )
  )
    throw new Proposal("REVISION_CONFLICT");
  const plan = E3PlanPayloadSchema.parse(current.payload);
  const task = plan.tasks.find((item) => item.key === check.parent_task_key);
  const envelope = task?.extraChecks;
  if (!task || !envelope || !envelope.families.includes(check.family as never))
    throw new Proposal("SCOPE_EXCEEDED");
  // The envelope is the task's, across all its attempts under this plan revision (PR 25 review).
  const admitted = await c.query(
    `SELECT 1 FROM workflow_extra_checks ec JOIN workflow_runs p ON p.id=ec.parent_run_id
     WHERE p.request_id=$1 AND p.plan_revision=$2 AND p.task_key=$3 AND ec.decision='admitted'`,
    [requestId, check.plan_revision, check.parent_task_key],
  );
  if ((admitted.rowCount ?? 0) >= envelope.maxChecks) throw new Proposal("SCOPE_EXCEEDED");
  const hold = extraCheckHoldCents(envelope);
  if (hold === null) throw new Proposal("COST_UNKNOWN");
  const revision = { requestId, revision: current.revision };
  if (metered && pilot) {
    // D82: the share must buy one call; the profile the pilot picks now is the task run's own,
    // its actor still consents to spend, and the hold stays under that profile's run cap.
    if (hold < GO_PILOT_CALL_CENTS) throw new Proposal("BUDGET_TOO_SMALL");
    const profile = await assertGoPilotAdmission(
      c,
      pilot,
      { projectId, actor },
      {
        maxCostEur: hold / 100,
        harness: task.harness,
        deliverable: extraCheckDeliverable(String(check.family)),
        criteria: [String(check.title)],
      },
      revision,
    );
    if (
      profile.mode !== check.execution_mode ||
      profile.profile_sha256 !== check.execution_profile_sha256 ||
      pilot.gitBaseSha !== check.git_base_sha
    )
      throw new Proposal("PROFILE_UNAVAILABLE");
  } else if (!(await harnessOffered(c, await plannedHarness(c, task, revision))))
    throw new Proposal("PROFILE_UNAVAILABLE");
  // Every run of the request counts against the plan's envelope, the task runs and their checks.
  const { rows: runs } = await c.query(
    `SELECT id,task_key,plan_revision,state,budget_reserved_cents,budget_spent_cents,
       (workflow_run_budget_position(id)).committed_cents::text AS budget_committed_cents
     FROM workflow_runs WHERE request_id=$1`,
    [requestId],
  );
  if (runs.length >= E3Limits.runsPerRequest) throw new Proposal("LIMIT_EXCEEDED");
  const budget = planBudget(plan, runs);
  if (budget && hold > cents(budget.availableEur)) throw new Proposal("BUDGET_EXHAUSTED");
  await store.assertWritable();
  await assertSimulationAdmission(c, projectId, s.simulationAdmissionLimit);
  const runId = randomUUID();
  const run = (
    await c.query(
      `INSERT INTO workflow_runs(id,request_id,plan_revision,task_key,actor_id,admitted_session_id,
         request_key,fingerprint,basis_hash,admitted_generation,business_dependency_hash,
         admitted_request_version,execution_mode,execution_profile_sha256,git_base_sha,
         budget_reserved_cents,extra_check_id,lease_until)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,
         clock_timestamp()+make_interval(secs=>$18))
       RETURNING *`,
      [
        runId,
        requestId,
        check.plan_revision,
        extraCheckTaskKey(String(check.parent_task_key), Number(check.ordinal)),
        actor,
        check.admitted_session_id,
        stableRequestKey(String(check.parent_run_id), Number(check.ordinal)),
        hashCanonical({ extraCheck: check.id, parentRunId: check.parent_run_id }),
        check.basis_hash,
        check.admitted_generation,
        check.business_dependency_hash,
        request.version + 1,
        check.execution_mode,
        metered ? check.execution_profile_sha256 : null,
        metered ? check.git_base_sha : null,
        hold,
        check.id,
        metered && pilot ? goPilotLeaseSeconds(pilot) : 30,
      ],
    )
  ).rows[0];
  await reserveSharedBudget(c, projectId, runId);
  // The pilot account cap binds the check's hold as it binds a task run's (D82).
  if (metered && pilot) await assertGoPilotBinding(c, pilot, runId);
  await reserveWorkflowSlot(c, runId, run.lease_until);
  // A metered check is delivered once, never retried, expiring with its lease, as a task run is.
  await enqueueWorkflow(
    boss,
    c,
    runId,
    request.priority,
    parallelWorkers,
    metered && pilot ? { leaseSeconds: goPilotLeaseSeconds(pilot) } : undefined,
  );
  await outbox(c, projectId, actor, "workflow.run_admitted", runId);
  await updateRequestRunState(c, requestId, "queued");
}

// Representation 3 reads every suggestion of the request with its decision and its own run.
export async function extraCheckDtos(c: PoolClient, requestId: string): Promise<E3ExtraCheckDto[]> {
  const { rows } = await c.query(
    `SELECT ec.*,p.task_key AS parent_task_key,p.plan_revision,x.id AS run_id,x.state AS run_state,
       x.reason AS run_reason,x.queued_at,x.started_at,x.finished_at,x.receipt->>'artifactHash' AS artifact_hash,
       x.receipt->'check' AS test_result
     FROM workflow_extra_checks ec JOIN workflow_runs p ON p.id=ec.parent_run_id
       LEFT JOIN workflow_runs x ON x.extra_check_id=ec.id
     WHERE p.request_id=$1 ORDER BY ec.proposed_at,p.id,ec.ordinal`,
    [requestId],
  );
  const iso = (value: unknown) => (value ? new Date(value as string).toISOString() : null);
  return rows.map((row) => ({
    id: row.id,
    taskKey: row.parent_task_key,
    planRevision: row.plan_revision,
    parentRunId: row.parent_run_id,
    ordinal: row.ordinal,
    family: row.family,
    title: row.title,
    source: row.source ?? null,
    testSha256: row.test_sha256 ?? null,
    proposedAt: new Date(row.proposed_at).toISOString(),
    decision: row.decision ?? "pending",
    reason: row.reason ?? null,
    settingsRevision: row.settings_revision ?? null,
    run: row.run_id
      ? {
          id: row.run_id,
          state: row.run_state,
          reason: row.run_reason ?? null,
          queuedAt: new Date(row.queued_at).toISOString(),
          startedAt: iso(row.started_at),
          finishedAt: iso(row.finished_at),
          artifactHash: row.artifact_hash ?? null,
          test: row.test_result
            ? { exitCode: row.test_result.exitCode, durationMs: row.test_result.durationMs }
            : null,
        }
      : null,
  }));
}
