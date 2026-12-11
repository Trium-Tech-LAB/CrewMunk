import { type E3PlanBudget, type E3PlanPayload, E3PlanPayloadSchema } from "@crewmunk/contracts";
import type { PoolClient } from "@crewmunk/db";
import { WorkflowError } from "@crewmunk/domain";

type BudgetRun = {
  id: string;
  task_key: string;
  plan_revision: number;
  state: string;
  budget_reserved_cents: number | null;
  budget_spent_cents: number | null;
  // workflow_run_budget_position: the ledger amount raised by observed costs and acknowledgements.
  budget_committed_cents?: string | null;
};

export const cents = (eur: number) => Math.round(eur * 100);
const microsPerCent = 10_000n;

/**
 * What admission counts against one cap (sharedCapacity's rule, for one cap at a time): the
 * committed cents of every run and Iris reply bound to it through any binding, revoked ones
 * included, in any month. `cap` is an SQL expression for the cap's id, `slot` the binding column
 * that names a cap of its scope. sharedCapacity itself sums three caps in one pass and adds the
 * open-breach flag; infra/update-host-release.mjs keeps its own copy, as it reads older schemas.
 */
export const capCommittedCentsSql = (
  slot: "organization_cap_id" | "project_cap_id",
  cap: string,
) => `((SELECT COALESCE(sum(pos.committed_cents),0) FROM workflow_budget_bindings bound
        JOIN workflow_runs run ON run.budget_binding_id=bound.id
        CROSS JOIN LATERAL workflow_run_budget_position(run.id) pos
        WHERE bound.${slot}=${cap})
      + (SELECT COALESCE(sum(call.committed_cents),0) FROM workflow_budget_bindings bound
        JOIN chat_iris_calls call ON call.budget_binding_id=bound.id
        WHERE bound.${slot}=${cap}))`;

type BudgetBinding = {
  id: string;
  project_id: string;
  organization_id: string;
  organization_cap_id: string;
  project_cap_id: string;
  account_cap_id: string;
};

type BudgetCap = {
  id: string;
  scope: "organization" | "project" | "account";
  scope_id: string;
  limit_micros: string;
  enabled: boolean;
};

type ScopedRunBudget = Pick<BudgetRun, "budget_reserved_cents" | "budget_spent_cents"> & {
  budget_binding_id: string | null;
};

function capIds(
  binding: Pick<BudgetBinding, "organization_cap_id" | "project_cap_id" | "account_cap_id">,
) {
  return [binding.organization_cap_id, binding.project_cap_id, binding.account_cap_id];
}

async function currentBinding(
  c: PoolClient,
  projectId: string,
  lock = true,
): Promise<BudgetBinding | null> {
  const {
    rows: [binding],
  } = await c.query<BudgetBinding>(
    `SELECT project.organization_id, binding.id, binding.project_id, binding.organization_cap_id,
            binding.project_cap_id, binding.account_cap_id
     FROM projects project JOIN workflow_budget_bindings binding ON binding.project_id=project.id
     WHERE project.id=$1 AND binding.revoked_at IS NULL AND binding.model_account_id IS NULL${lock ? " FOR SHARE OF binding" : ""}`,
    [projectId],
  );
  if (binding) return binding;
  const {
    rows: [project],
  } = await c.query(
    `SELECT (EXISTS (SELECT 1 FROM workflow_budget_bindings previous WHERE previous.project_id=project.id)
        OR EXISTS (
          SELECT 1 FROM workflow_budget_caps cap
          WHERE (cap.scope='organization' AND cap.scope_id=project.organization_id)
             OR (cap.scope='project' AND cap.scope_id=project.id)
        )) AS configured
       FROM projects project WHERE project.id=$1`,
    [projectId],
  );
  if (!project || project.configured) throw new WorkflowError("COST_UNKNOWN");
  return null;
}

// All consumers lock the same stable cap IDs in the same order, even across projects.
async function lockCaps(c: PoolClient, ids: string[], lock = true) {
  const { rows } = await c.query<BudgetCap>(
    `SELECT id, scope, scope_id, limit_micros::text, enabled FROM workflow_budget_caps
     WHERE id=ANY($1::uuid[]) ORDER BY id${lock ? " FOR NO KEY UPDATE" : ""}`,
    [ids],
  );
  if (rows.length !== ids.length) throw new WorkflowError("COST_UNKNOWN");
  return rows;
}

// The binding identity: its three caps, locked in order, still match their scopes and are enabled.
async function lockBoundCaps(c: PoolClient, binding: BudgetBinding, lock = true) {
  const caps = await lockCaps(c, capIds(binding), lock);
  const scopes = new Map(caps.map((cap) => [cap.id, cap]));
  const org = scopes.get(binding.organization_cap_id);
  const project = scopes.get(binding.project_cap_id);
  const account = scopes.get(binding.account_cap_id);
  if (
    org?.scope !== "organization" ||
    org.scope_id !== binding.organization_id ||
    project?.scope !== "project" ||
    project.scope_id !== binding.project_id ||
    account?.scope !== "account" ||
    caps.some((cap) => !cap.enabled)
  )
    throw new WorkflowError("COST_UNKNOWN");
  return caps;
}

// Returns the shared-cap reason, if any, that refuses a reservation of addCents.
async function sharedCapacity(
  c: PoolClient,
  binding: BudgetBinding,
  caps: BudgetCap[],
  runId: string,
) {
  const ids = capIds(binding);

  // Old cents are trustworthy for the request but have no account attribution.
  // Quarantine opt-in at this organization until nonzero historical exposure is reconciled.
  const legacy = await c.query(
    `SELECT 1 FROM workflow_runs run JOIN workflow_requests request ON request.id=run.request_id
     JOIN projects project ON project.id=request.project_id
     WHERE project.organization_id=$1 AND run.id<>$2 AND run.budget_binding_id IS NULL
       AND (COALESCE(run.budget_spent_cents, run.budget_reserved_cents, 0)>0
         OR (run.budget_spent_cents IS NULL AND run.budget_reserved_cents IS NULL
           AND (run.started_at IS NOT NULL OR run.state='uncertain' OR run.lease_generation>1)
           AND NOT COALESCE(run.state='simulated' AND run.receipt->>'kind'='simulated'
                            AND run.receipt->>'externalCalls'='0',false)))
     LIMIT 1`,
    [binding.organization_id, runId],
  );
  if (legacy.rowCount) throw new WorkflowError("COST_UNKNOWN");

  // Read sums after the row locks are acquired. A waiting transaction sees the previous COMMIT.
  // Only an uncovered breach freezes; a covered amount still counts against every original cap.
  const { rows } = await c.query<{
    id: string;
    committed_cents: string;
    unresolved_bound: boolean;
  }>(
    `SELECT scopes.id, sum(pos.committed_cents)::text AS committed_cents,
        bool_or(pos.open_breach) AS unresolved_bound
     FROM workflow_budget_bindings previous
     JOIN workflow_runs run ON run.budget_binding_id=previous.id
     CROSS JOIN LATERAL workflow_run_budget_position(run.id) pos
     CROSS JOIN LATERAL (VALUES (previous.organization_cap_id), (previous.project_cap_id),
                                (previous.account_cap_id)) AS scopes(id)
     WHERE scopes.id=ANY($1::uuid[]) GROUP BY scopes.id`,
    [ids],
  );
  const totals = new Map(rows.map((row) => [row.id, row]));
  // Iris replies in Chat (M2 lot 2) count against the same caps. A settled amount never exceeds
  // its hold (chat_iris_calls_state), so they never leave an uncovered breach.
  const { rows: chat } = await c.query<{ id: string; committed_cents: string }>(
    `SELECT scopes.id, sum(call.committed_cents)::text AS committed_cents
     FROM workflow_budget_bindings previous
     JOIN chat_iris_calls call ON call.budget_binding_id=previous.id
     CROSS JOIN LATERAL (VALUES (previous.organization_cap_id), (previous.project_cap_id),
                                (previous.account_cap_id)) AS scopes(id)
     WHERE scopes.id=ANY($1::uuid[]) GROUP BY scopes.id`,
    [ids],
  );
  const chatTotals = new Map(chat.map((row) => [row.id, BigInt(row.committed_cents)]));
  return (addCents: number) => {
    if (caps.some((cap) => totals.get(cap.id)?.unresolved_bound)) return "SHARED_BUDGET_FROZEN";
    for (const cap of caps)
      if (
        (BigInt(totals.get(cap.id)?.committed_cents ?? 0) +
          (chatTotals.get(cap.id) ?? 0n) +
          BigInt(addCents)) *
          microsPerCent >
        BigInt(cap.limit_micros)
      )
        return "SHARED_BUDGET_EXHAUSTED";
    return null;
  };
}

// The one Go target (E4 decision 7): Chat and pilot admission both take this lock last, after their
// cap locks, so they serialize even on different caps, and no lock cycle can form between them.
export async function lockGoTarget(c: Pick<PoolClient, "query">) {
  await c.query("SELECT pg_advisory_xact_lock(hashtextextended('crewmunk-go-target',0))");
}

// M2 lot 2: an Iris reply is metered, so it needs the project's binding to the pinned Go account
// cap, at most the E4 account limit (assertGoPilotBinding's rule, D14, D25), and room for its hold
// under every shared cap. `lock` false is the lock-free projection the Chat screen shows;
// admission passes true and rechecks under the cap locks.
export async function chatBudgetAdmission(
  c: PoolClient,
  projectId: string,
  holdCents: number,
  account: { capId: string; maxMicros: bigint },
  lock: boolean,
): Promise<
  | { bindingId: string }
  | {
      refusal:
        | "COST_UNKNOWN"
        | "SHARED_BUDGET_EXHAUSTED"
        | "SHARED_BUDGET_FROZEN"
        | "SHARED_ACCOUNT_BUSY"
        | "SHARED_ACCOUNT_UNKNOWN";
    }
> {
  try {
    const binding = await currentBinding(c, projectId, lock);
    if (!binding) return { refusal: "COST_UNKNOWN" };
    const caps = await lockBoundCaps(c, binding, lock);
    const pinned = caps.find((cap) => cap.id === binding.account_cap_id);
    if (
      binding.account_cap_id !== account.capId ||
      !pinned ||
      BigInt(pinned.limit_micros) > account.maxMicros
    )
      return { refusal: "COST_UNKNOWN" };
    if (lock) await lockGoTarget(c);
    // No run is excluded from the legacy exposure check: the nil UUID matches none.
    const refuse = await sharedCapacity(c, binding, caps, "00000000-0000-0000-0000-000000000000");
    // E4 decision 7 for the shared Go account: one call at a time, and an unknown outcome blocks
    // every later call, Chat or pilot. Read under the Go target's lock, which E4 admission takes.
    // Pilot traffic, E4 or Pi-on-Go (every mode but simulation), counts whatever cap the pilot
    // pins: one Go target, as its targetHash assumes.
    // Money (held, unknown or spent) of the pilot or of Chat itself on another account cap would
    // split the one account's limit between two caps: no usable cap. Runs and calls settled at
    // zero cannot double-spend.
    // D70 lot 5: calls through a connected model account (account bindings) are another
    // account's money, never the Go account's.
    const { rows: shared } = await c.query<{ split: boolean; unknown: boolean; busy: boolean }>(
      `WITH account AS (SELECT id FROM workflow_budget_bindings WHERE account_cap_id=$1)
       SELECT EXISTS (SELECT FROM workflow_runs run
                        JOIN workflow_budget_bindings bound ON bound.id=run.budget_binding_id
                        CROSS JOIN LATERAL workflow_run_budget_position(run.id) pos
                      WHERE run.execution_mode<>'simulation' AND bound.account_cap_id<>$1
                        AND pos.committed_cents>0)
           OR EXISTS (SELECT FROM chat_iris_calls call
                        JOIN workflow_budget_bindings bound ON bound.id=call.budget_binding_id
                      WHERE bound.account_cap_id<>$1 AND bound.model_account_id IS NULL
                        AND call.committed_cents>0) AS split,
         EXISTS (SELECT FROM chat_iris_calls WHERE state='unknown'
                        AND budget_binding_id IN (SELECT id FROM account))
           OR EXISTS (SELECT FROM workflow_effect_intents
                      WHERE kind='go_pilot_call' AND state='unknown') AS unknown,
         EXISTS (SELECT FROM chat_iris_calls WHERE state='reserved'
                   AND budget_binding_id IN (SELECT id FROM account))
           OR EXISTS (SELECT FROM workflow_effect_intents
                      WHERE kind='go_pilot_call' AND state IN ('prepared','sending'))
           OR EXISTS (SELECT FROM workflow_runs WHERE execution_mode<>'simulation'
                        AND state IN ('queued','running')) AS busy`,
      [account.capId],
    );
    if (shared[0]?.split) return { refusal: "COST_UNKNOWN" };
    if (shared[0]?.unknown) return { refusal: "SHARED_ACCOUNT_UNKNOWN" };
    if (shared[0]?.busy) return { refusal: "SHARED_ACCOUNT_BUSY" };
    const refusal = refuse(holdCents);
    return refusal ? { refusal } : { bindingId: binding.id };
  } catch (error) {
    if (error instanceof WorkflowError && error.code === "COST_UNKNOWN")
      return { refusal: "COST_UNKNOWN" };
    throw error;
  }
}

// D70 lot 5: an Iris call through a connected model account. It needs the project's binding (the
// caps in force) and the project's account binding for that account, naming the same organisation
// and project caps and the account's own cap; then room for its hold under those three caps. A
// hold bounds the call's cost at the chosen price, so calls may overlap and an unknown outcome
// stays counted at its hold: neither the Go account's one-call rule nor its unknown block apply.
// An account binding left behind by a later binding of the project answers COST_UNKNOWN until the
// budget manager chooses the account again.
export async function accountChatAdmission(
  c: PoolClient,
  projectId: string,
  modelAccountId: string,
  holdCents: number,
  lock: boolean,
): Promise<
  | { bindingId: string }
  | { refusal: "COST_UNKNOWN" | "SHARED_BUDGET_EXHAUSTED" | "SHARED_BUDGET_FROZEN" }
> {
  try {
    const main = await currentBinding(c, projectId, lock);
    if (!main) return { refusal: "COST_UNKNOWN" };
    const {
      rows: [binding],
    } = await c.query<BudgetBinding>(
      `SELECT project.organization_id, binding.id, binding.project_id, binding.organization_cap_id,
              binding.project_cap_id, binding.account_cap_id
       FROM projects project JOIN workflow_budget_bindings binding ON binding.project_id=project.id
       WHERE project.id=$1 AND binding.revoked_at IS NULL AND binding.model_account_id=$2
       ${lock ? "FOR SHARE OF binding" : ""}`,
      [projectId, modelAccountId],
    );
    if (
      !binding ||
      binding.organization_cap_id !== main.organization_cap_id ||
      binding.project_cap_id !== main.project_cap_id
    )
      return { refusal: "COST_UNKNOWN" };
    const caps = await lockBoundCaps(c, binding, lock);
    // No run is excluded from the legacy exposure check: the nil UUID matches none.
    const refuse = await sharedCapacity(c, binding, caps, "00000000-0000-0000-0000-000000000000");
    const refusal = refuse(holdCents);
    return refusal ? { refusal } : { bindingId: binding.id };
  } catch (error) {
    if (error instanceof WorkflowError && error.code === "COST_UNKNOWN")
      return { refusal: "COST_UNKNOWN" };
    throw error;
  }
}

async function assertSharedCapacity(
  c: PoolClient,
  binding: BudgetBinding,
  runId: string,
  addCents: number,
) {
  const refuse = await sharedCapacity(c, binding, await lockBoundCaps(c, binding), runId);
  if (refuse(addCents)) throw new WorkflowError("BUDGET_EXHAUSTED");
}

// The request view projects admission's shared-cap refusal without its locks (CRV-18).
// Admission still rechecks under the locks; an unusable binding is left to it (COST_UNKNOWN).
export async function sharedBudgetProjection(c: PoolClient, projectId: string) {
  try {
    const binding = await currentBinding(c, projectId, false);
    if (!binding) return null;
    const caps = await lockBoundCaps(c, binding, false);
    // No run is excluded from the legacy exposure check: the nil UUID matches none.
    return await sharedCapacity(c, binding, caps, "00000000-0000-0000-0000-000000000000");
  } catch (error) {
    if (error instanceof WorkflowError && error.code === "COST_UNKNOWN") return null;
    throw error;
  }
}

// The Usage view's reading of the same checks as sharedBudgetProjection, without locks: in force
// (admission would count a run against the caps), blocking (it refuses every run: COST_UNKNOWN,
// including the organization's legacy exposure, a frozen cap or one already over), or none set.
export async function sharedCapStatus(c: PoolClient, projectId: string) {
  try {
    const binding = await currentBinding(c, projectId, false);
    if (!binding) return "none" as const;
    const caps = await lockBoundCaps(c, binding, false);
    // No run is excluded from the legacy exposure check: the nil UUID matches none.
    const refuse = await sharedCapacity(c, binding, caps, "00000000-0000-0000-0000-000000000000");
    return refuse(0) ? ("blocking" as const) : ("in_force" as const);
  } catch (error) {
    if (error instanceof WorkflowError && error.code === "COST_UNKNOWN") return "blocking" as const;
    throw error;
  }
}

export async function reserveSharedBudget(c: PoolClient, projectId: string, runId: string) {
  const binding = await currentBinding(c, projectId);
  if (!binding) return;
  const {
    rows: [run],
  } = await c.query<ScopedRunBudget>(
    "SELECT budget_reserved_cents,budget_spent_cents,budget_binding_id FROM workflow_runs WHERE id=$1",
    [runId],
  );
  if (!run || run.budget_reserved_cents === null || run.budget_spent_cents !== null)
    throw new WorkflowError("COST_UNKNOWN");
  if (run.budget_binding_id !== null && run.budget_binding_id !== binding.id)
    throw new WorkflowError("REVISION_CONFLICT");
  await assertSharedCapacity(
    c,
    binding,
    runId,
    run.budget_binding_id === null ? run.budget_reserved_cents : 0,
  );
  if (run.budget_binding_id === null)
    await c.query("UPDATE workflow_runs SET budget_binding_id=$2 WHERE id=$1", [runId, binding.id]);
}

export async function requireSharedBudget(
  c: PoolClient,
  projectId: string,
  run: Record<string, unknown>,
) {
  const binding = await currentBinding(c, projectId);
  if ((binding?.id ?? null) !== run.budget_binding_id) throw new WorkflowError("REVISION_CONFLICT");
  // An admitted run adds no spend here: an open breach freezes new admissions, not this run (CLR-B4).
  if (binding) await lockBoundCaps(c, binding);
}

export function validObservedCost(costCents: number) {
  return Number.isInteger(costCents) && costCents >= 0 && costCents <= 2_147_483_647;
}

export function sharedBudgetFailure(
  run: Record<string, unknown>,
  state: string,
  costCents?: number,
) {
  if (run.budget_binding_id == null) return false;
  if (costCents === undefined) return state === "simulated";
  return (
    !validObservedCost(costCents) ||
    typeof run.budget_reserved_cents !== "number" ||
    costCents > run.budget_reserved_cents
  );
}

export async function lockAttributedBudget(c: PoolClient, bindingId: unknown) {
  if (typeof bindingId !== "string") return;
  const {
    rows: [binding],
  } = await c.query<BudgetBinding>(
    `SELECT organization_cap_id,project_cap_id,account_cap_id
     FROM workflow_budget_bindings WHERE id=$1`,
    [bindingId],
  );
  if (!binding) throw new WorkflowError("COST_UNKNOWN");
  // Settle against the original caps even when trusted operators revoke the binding.
  await lockCaps(c, capIds(binding));
}

export function hasTaskReservation(
  run: Record<string, unknown>,
  task: E3PlanPayload["tasks"][number],
) {
  return (
    task.maxCostEur != null &&
    run.budget_reserved_cents === cents(task.maxCostEur) &&
    run.budget_spent_cents === null
  );
}

export function planBudget(
  plan: E3PlanPayload | undefined,
  runs: BudgetRun[],
): E3PlanBudget | null {
  if (plan?.budgetEur === undefined) return null;
  let spent = 0;
  let reserved = 0;
  for (const run of runs) {
    const committed = Number(run.budget_committed_cents ?? 0);
    if (run.budget_spent_cents !== null) spent += Math.max(run.budget_spent_cents, committed);
    else reserved += Math.max(run.budget_reserved_cents ?? 0, committed);
  }
  return {
    limitEur: plan.budgetEur,
    spentEur: spent / 100,
    reservedEur: reserved / 100,
    availableEur: Math.max(0, cents(plan.budgetEur) - spent - reserved) / 100,
  };
}

export function taskBudgetBlockReason(
  budget: E3PlanBudget | null,
  task: E3PlanPayload["tasks"][number],
  revision: number,
  runs: BudgetRun[],
  runId?: string,
) {
  if (!budget) return null;
  if (task.maxCostEur == null) return "COST_UNKNOWN";
  const maximum = cents(task.maxCostEur);
  if (
    runs.some(
      (run) =>
        (runId === undefined || run.id === runId) &&
        run.plan_revision === revision &&
        run.task_key === task.key &&
        ["queued", "running"].includes(run.state) &&
        hasTaskReservation(run, task),
    )
  )
    return null;
  return maximum + cents(budget.spentEur) + cents(budget.reservedEur) > cents(budget.limitEur)
    ? "BUDGET_EXHAUSTED"
    : null;
}

// Every admission and settlement locks the same request, including across plan revisions.
export async function lockBudget(c: PoolClient, runId: string) {
  const { rows } = await c.query<{ request_id: string; plan_revision: number }>(
    `SELECT req.id AS request_id, req.plan_revision FROM workflow_requests req
       JOIN workflow_runs run ON run.request_id=req.id
       WHERE run.id=$1 FOR NO KEY UPDATE OF req`,
    [runId],
  );
  if (!rows[0]) throw new WorkflowError("RUN_NOT_ACTIVE");
  return rows[0];
}

export async function reservePlanBudget(c: PoolClient, runId: string) {
  const request = await lockBudget(c, runId);
  const { rows } = await c.query(
    `SELECT plan.payload, run.plan_revision FROM workflow_plans plan JOIN workflow_runs run
       ON plan.request_id=run.request_id AND plan.revision=run.plan_revision WHERE run.id=$1`,
    [runId],
  );
  if (request.plan_revision !== rows[0]?.plan_revision)
    throw new WorkflowError("REVISION_CONFLICT");
  const plan = E3PlanPayloadSchema.parse(rows[0].payload);
  if (plan.budgetEur === undefined) return;
  const { rows: runs } = await c.query<BudgetRun>(
    `SELECT id,task_key,plan_revision,state,budget_reserved_cents,budget_spent_cents,
       (workflow_run_budget_position(id)).committed_cents::text AS budget_committed_cents
     FROM workflow_runs WHERE request_id=$1`,
    [request.request_id],
  );
  const run = runs.find((entry) => entry.id === runId);
  if (!run || !["queued", "running"].includes(run.state) || run.budget_spent_cents !== null)
    throw new WorkflowError("RUN_NOT_ACTIVE");
  const task = plan.tasks.find((entry) => entry.key === run.task_key);
  if (!task) throw new WorkflowError("PLAN_INVALID");
  // A different run of this task cannot borrow the existing run's reservation.
  const reason = taskBudgetBlockReason(
    planBudget(plan, runs),
    task,
    run.plan_revision,
    runs,
    runId,
  );
  if (reason) throw new WorkflowError(reason);
  if (task.maxCostEur == null) throw new WorkflowError("COST_UNKNOWN");
  if (run.budget_reserved_cents !== null && run.budget_reserved_cents !== cents(task.maxCostEur))
    throw new WorkflowError("REVISION_CONFLICT");
  if (run.budget_reserved_cents === null)
    await c.query("UPDATE workflow_runs SET budget_reserved_cents=$2 WHERE id=$1", [
      runId,
      cents(task.maxCostEur),
    ]);
}

export async function settlePlanBudget(c: PoolClient, runId: string, costCents?: number) {
  if (costCents === undefined) return;
  if (!validObservedCost(costCents)) return;
  await lockBudget(c, runId);
  const { rows } = await c.query<ScopedRunBudget>(
    "SELECT budget_reserved_cents,budget_spent_cents,budget_binding_id FROM workflow_runs WHERE id=$1",
    [runId],
  );
  const run = rows[0];
  if (!run || run.budget_reserved_cents === null) return;
  await lockAttributedBudget(c, run.budget_binding_id);
  if (run.budget_spent_cents !== null) {
    if (run.budget_spent_cents !== costCents) throw new WorkflowError("REQUEST_CONFLICT");
    return;
  }
  await c.query("UPDATE workflow_runs SET budget_spent_cents=$2 WHERE id=$1", [runId, costCents]);
}
