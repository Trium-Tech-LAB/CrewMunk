import type { PoolClient } from "@crewmunk/db";
import { version } from "./data.js";
import { readEffectSettlement } from "./effect-ledger.js";
import { isGoPilotRun } from "./go-pilot.js";
import { settlePlanBudget, sharedBudgetFailure, validObservedCost } from "./plan-budget.js";

// The executor can spend until its local stop witness, so a run with effect intents keeps its
// whole reservation until then. Its own reported cost then adds to the observed effects (CLR-B7).
export async function readEffectRunCost(c: PoolClient, runId: string) {
  const effects = await readEffectSettlement(c, runId);
  const {
    rows: [run],
  } = await c.query<{ stopped: boolean; executor: number | null }>(
    `SELECT local_stopped_at IS NOT NULL AS stopped,local_executor_cost_cents AS executor
     FROM workflow_runs WHERE id=$1`,
    [runId],
  );
  const executor = run?.stopped ? (run.executor ?? undefined) : undefined;
  const costCents =
    effects.pending || effects.knownCostCents === undefined || executor === undefined
      ? undefined
      : effects.knownCostCents + executor;
  return { ...effects, costCents, stopped: run?.stopped === true };
}

// A pilot call is unknown once recorded so, or once still 'sending' after the executor's stop
// witness: no driver is left to attest it unsent (DECISIONS, item 7).
export function pilotCallUnknown(
  run: Record<string, unknown>,
  effects: { unknown: boolean; uncontained: boolean; stopped: boolean },
) {
  return (
    isGoPilotRun(run.execution_mode) &&
    (effects.unknown || (effects.uncontained && effects.stopped))
  );
}

// An invalid reported cost is stored as NULL at the stop, so only the reporting call can flag it.
// It is reviewed as on a run without intents; a missing cost keeps the hold without review (L5 D2).
export function invalidExecutorCost(costCents?: number) {
  return costCents !== undefined && !validObservedCost(costCents);
}

export async function settleTerminalEffectRun(
  c: PoolClient,
  run: Record<string, unknown>,
  publish = true,
  executorCostCents?: number,
) {
  if (run.state === "queued" || run.state === "running") return false;
  const id = String(run.id);
  const effects = await readEffectRunCost(c, id);
  if (!effects.hasIntents) return false;

  let changed = false;
  const { costCents } = effects;
  const review =
    // A pilot call that becomes unknown after the run ended still needs its budget review.
    pilotCallUnknown(run, effects) ||
    effects.overrun ||
    invalidExecutorCost(executorCostCents) ||
    (costCents !== undefined && sharedBudgetFailure(run, String(run.state), costCents));
  if (review && run.budget_review_required !== true) {
    await c.query("UPDATE workflow_runs SET budget_review_required=true WHERE id=$1", [id]);
    changed = true;
  }
  if (costCents !== undefined && run.budget_spent_cents == null) {
    await settlePlanBudget(c, id, costCents);
    changed = true;
  }
  if (changed && publish) await version(c, String(run.request_id));
  return true;
}
