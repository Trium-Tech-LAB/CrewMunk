import { randomUUID } from "node:crypto";
import type { PoolClient } from "@crewmunk/db";
import { WorkflowError } from "@crewmunk/domain";
import { lockAttributedBudget } from "./plan-budget.js";

export type EffectEnvelope = {
  id: string;
  run_id: string;
  parent_id: string | null;
  envelope_key: string;
  max_cents: number;
};

type EffectState = "prepared" | "sending" | "unknown" | "observed" | "not_sent";
export type EffectIntent = {
  id: string;
  run_id: string;
  envelope_id: string | null;
  effect_key: string;
  kind: string;
  target_hash: string;
  scope_hash: string;
  input_hash: string;
  max_cents: number;
  lease_generation: string;
  state: EffectState;
  observed_cost_cents: number | null;
  observation_hash: string | null;
};

type EnvelopeInput = { parentId?: string | null; key: string; maxCents: number };
type IntentInput = {
  envelopeId?: string | null;
  key: string;
  kind: string;
  targetHash: string;
  scopeHash: string;
  inputHash: string;
  maxCents: number;
};
type Observation =
  | { state: "unknown"; observationHash: string; costCents?: never }
  | { state: "observed"; observationHash: string; costCents?: number };

const maxStoredCents = 2_147_483_647;
const keyPattern = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,79}$/;
const digestPattern = /^[a-f0-9]{64}$/;

function validCents(value: number) {
  return Number.isInteger(value) && value >= 0 && value <= maxStoredCents;
}

// Callers start the transaction and take the project lock before consulting this ledger.
// The worker separately checks the current actor, exact subject, shared caps and resource owner.
async function lockRun(c: PoolClient, runId: string) {
  const {
    rows: [run],
  } = await c.query<{
    budget_binding_id: string | null;
    budget_reserved_cents: number | null;
    budget_spent_cents: number | null;
    local_dispatch_generation: string | null;
    local_stopped_at: Date | null;
  }>(
    `SELECT budget_binding_id,budget_reserved_cents,budget_spent_cents,local_dispatch_generation,
       local_stopped_at
     FROM workflow_runs WHERE id=$1 FOR UPDATE`,
    [runId],
  );
  if (!run) throw new WorkflowError("REVISION_CONFLICT");
  return run;
}

async function lockRunningEnvelope(c: PoolClient, runId: string, generation: string) {
  const run = await lockRun(c, runId);
  // Check the clock after obtaining the run lock, which may wait behind another transaction.
  const claim = await c.query(
    `SELECT FROM workflow_runs WHERE id=$1 AND state='running'
       AND lease_generation=$2 AND local_dispatch_generation=$2 AND local_stopped_at IS NULL
       AND lease_until>clock_timestamp()`,
    [runId, generation],
  );
  if (!claim.rowCount) throw new WorkflowError("REVISION_CONFLICT");
  if (
    run.budget_binding_id === null ||
    run.budget_reserved_cents === null ||
    run.budget_spent_cents !== null
  )
    throw new WorkflowError("COST_UNKNOWN");
  return run.budget_reserved_cents;
}

export async function requireNoEffectOverrun(c: PoolClient, runId: string) {
  const exceeded = await c.query(
    `SELECT FROM workflow_effect_intents
     WHERE run_id=$1 AND observed_cost_cents>max_cents LIMIT 1`,
    [runId],
  );
  if (exceeded.rowCount) throw new WorkflowError("BUDGET_EXHAUSTED");
}

async function assertRoom(
  c: PoolClient,
  runId: string,
  parentId: string | null,
  rootCents: number,
  requestedCents: number,
) {
  await requireNoEffectOverrun(c, runId);
  let limit = rootCents;
  if (parentId) {
    const {
      rows: [parent],
    } = await c.query<{ max_cents: number }>(
      "SELECT max_cents FROM workflow_effect_envelopes WHERE run_id=$1 AND id=$2",
      [runId, parentId],
    );
    if (!parent) throw new WorkflowError("REVISION_CONFLICT");
    limit = parent.max_cents;
  }
  const {
    rows: [used],
  } = await c.query<{ cents: string }>(
    `SELECT (
       COALESCE((SELECT sum(max_cents) FROM workflow_effect_envelopes
         WHERE run_id=$1 AND parent_id IS NOT DISTINCT FROM $2::uuid),0)
       + COALESCE((SELECT sum(CASE WHEN state='not_sent' THEN 0
           ELSE COALESCE(observed_cost_cents,max_cents) END)
         FROM workflow_effect_intents
         WHERE run_id=$1 AND envelope_id IS NOT DISTINCT FROM $2::uuid),0)
     )::text AS cents`,
    [runId, parentId],
  );
  if (!used) throw new WorkflowError("INTERNAL_ERROR");
  // Count direct reservations only. A child's subtree already fits in its immutable slice.
  if (BigInt(used.cents) + BigInt(requestedCents) > BigInt(limit))
    throw new WorkflowError("BUDGET_EXHAUSTED");
}

export async function reserveEffectEnvelope(
  c: PoolClient,
  runId: string,
  generation: string,
  { parentId = null, key, maxCents }: EnvelopeInput,
) {
  if (!keyPattern.test(key) || !validCents(maxCents) || maxCents === 0)
    throw new WorkflowError("REQUEST_CONFLICT");
  const budget = await lockRunningEnvelope(c, runId, generation);
  const {
    rows: [existing],
  } = await c.query<EffectEnvelope>(
    "SELECT * FROM workflow_effect_envelopes WHERE run_id=$1 AND envelope_key=$2",
    [runId, key],
  );
  if (existing) {
    if (existing.parent_id !== parentId || existing.max_cents !== maxCents)
      throw new WorkflowError("REQUEST_CONFLICT");
    return existing;
  }
  await assertRoom(c, runId, parentId, budget, maxCents);
  const {
    rows: [created],
  } = await c.query<EffectEnvelope>(
    `INSERT INTO workflow_effect_envelopes(id,run_id,parent_id,envelope_key,max_cents)
     VALUES($1,$2,$3,$4,$5) RETURNING *`,
    [randomUUID(), runId, parentId, key, maxCents],
  );
  if (!created) throw new WorkflowError("INTERNAL_ERROR");
  return created;
}

export async function prepareEffectIntent(
  c: PoolClient,
  runId: string,
  generation: string,
  { envelopeId = null, key, kind, targetHash, scopeHash, inputHash, maxCents }: IntentInput,
) {
  if (
    !keyPattern.test(key) ||
    // Migration 0047 also binds the kind to the run's execution mode.
    !["append_fixture_marker", "go_pilot_call"].includes(kind) ||
    ![targetHash, scopeHash, inputHash].every((hash) => digestPattern.test(hash)) ||
    !validCents(maxCents) ||
    maxCents === 0
  )
    throw new WorkflowError("REQUEST_CONFLICT");
  const budget = await lockRunningEnvelope(c, runId, generation);
  const {
    rows: [existing],
  } = await c.query<EffectIntent>(
    "SELECT * FROM workflow_effect_intents WHERE run_id=$1 AND effect_key=$2",
    [runId, key],
  );
  if (existing) {
    if (
      existing.envelope_id !== envelopeId ||
      existing.kind !== kind ||
      existing.target_hash !== targetHash ||
      existing.scope_hash !== scopeHash ||
      existing.input_hash !== inputHash ||
      existing.max_cents !== maxCents ||
      existing.lease_generation !== generation
    )
      throw new WorkflowError("REQUEST_CONFLICT");
    return existing;
  }
  await assertRoom(c, runId, envelopeId, budget, maxCents);
  const {
    rows: [created],
  } = await c.query<EffectIntent>(
    `INSERT INTO workflow_effect_intents(id,run_id,envelope_id,effect_key,kind,target_hash,
       scope_hash,input_hash,max_cents,lease_generation,state)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'prepared') RETURNING *`,
    [
      randomUUID(),
      runId,
      envelopeId,
      key,
      kind,
      targetHash,
      scopeHash,
      inputHash,
      maxCents,
      generation,
    ],
  );
  if (!created) throw new WorkflowError("INTERNAL_ERROR");
  return created;
}

export async function readEffectIntent(
  c: PoolClient,
  runId: string,
  intentId: string,
): Promise<EffectIntent | undefined> {
  const {
    rows: [intent],
  } = await c.query<EffectIntent>(
    "SELECT * FROM workflow_effect_intents WHERE run_id=$1 AND id=$2",
    [runId, intentId],
  );
  return intent;
}

// A true result grants no transport call until this transaction commits and the dispatcher
// independently rechecks authority and the same persistent 'sending' intent.
export async function beginEffectIntent(
  c: PoolClient,
  runId: string,
  generation: string,
  intentId: string,
) {
  await lockRunningEnvelope(c, runId, generation);
  const intent = await readEffectIntent(c, runId, intentId);
  if (!intent || intent.lease_generation !== generation)
    throw new WorkflowError("REVISION_CONFLICT");
  if (intent.state !== "prepared") return false;
  await requireNoEffectOverrun(c, runId);
  try {
    const changed = await c.query(
      `UPDATE workflow_effect_intents SET state='sending'
       WHERE run_id=$1 AND id=$2 AND lease_generation=$3 AND state='prepared'`,
      [runId, intentId, generation],
    );
    return changed.rowCount === 1;
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "23505" &&
      "constraint" in error &&
      error.constraint === "workflow_effect_intents_active_target"
    )
      throw new WorkflowError("CAPACITY_BUSY");
    throw error;
  }
}

// Observation is read-only at the target and cannot grant a fresh dispatch. Its caller separately
// verifies the source and authority for the pinned intent, including when an old worker has stopped.
export async function observeEffectIntent(
  c: PoolClient,
  runId: string,
  intentId: string,
  { state, observationHash, costCents }: Observation,
) {
  if (
    !digestPattern.test(observationHash) ||
    (costCents !== undefined && (state !== "observed" || !validCents(costCents)))
  )
    throw new WorkflowError("REQUEST_CONFLICT");
  const run = await lockRun(c, runId);
  const intent = await readEffectIntent(c, runId, intentId);
  if (!intent) throw new WorkflowError("REVISION_CONFLICT");
  // A delayed transport failure is weaker evidence than an already verified receipt.
  if (intent.state === "observed" && state === "unknown") return intent;
  const amount = costCents ?? null;
  const sameObservation = intent.state === state && intent.observation_hash === observationHash;
  // A later observer may see only the same receipt, even after usage was independently confirmed.
  if (sameObservation && (amount === null || intent.observed_cost_cents === amount)) return intent;
  const initialObservation =
    (intent.state === "sending" && (state === "unknown" || state === "observed")) ||
    (intent.state === "unknown" && state === "observed");
  const enrichedCost =
    sameObservation &&
    state === "observed" &&
    intent.observed_cost_cents === null &&
    amount !== null;
  if (!initialObservation && !enrichedCost) throw new WorkflowError("REQUEST_CONFLICT");
  // Order cost observations with shared admissions before updating the target capacity hold.
  await lockAttributedBudget(c, run.budget_binding_id);
  const {
    rows: [observed],
  } = await c.query<EffectIntent>(
    `UPDATE workflow_effect_intents SET state=$3,observation_hash=$4,observed_cost_cents=$5
     WHERE run_id=$1 AND id=$2 RETURNING *`,
    [runId, intentId, state, observationHash, amount],
  );
  if (!observed) throw new WorkflowError("INTERNAL_ERROR");
  return observed;
}

// Only the original dispatcher may attest that its own start callback was never invoked.
// A missing target reply, a crash or absence during read-only reconciliation cannot attest this.
export async function confirmEffectNotSent(
  c: PoolClient,
  runId: string,
  generation: string,
  intentId: string,
  observationHash: string,
) {
  if (!digestPattern.test(observationHash)) throw new WorkflowError("REQUEST_CONFLICT");
  const run = await lockRun(c, runId);
  const intent = await readEffectIntent(c, runId, intentId);
  if (
    !intent ||
    run.local_dispatch_generation !== generation ||
    intent.lease_generation !== generation
  )
    throw new WorkflowError("REVISION_CONFLICT");
  if (intent.state === "not_sent" && intent.observation_hash === observationHash) return intent;
  // After its stop witness the dispatcher no longer attests, as migration 0042 enforces.
  if (run.local_stopped_at !== null) throw new WorkflowError("REVISION_CONFLICT");
  if (!["prepared", "sending", "unknown"].includes(intent.state))
    throw new WorkflowError("REQUEST_CONFLICT");
  await lockAttributedBudget(c, run.budget_binding_id);
  const {
    rows: [observed],
  } = await c.query<EffectIntent>(
    `UPDATE workflow_effect_intents SET state='not_sent',observation_hash=$3
     WHERE run_id=$1 AND id=$2 RETURNING *`,
    [runId, intentId, observationHash],
  );
  if (!observed) throw new WorkflowError("INTERNAL_ERROR");
  return observed;
}

export async function readEffectSettlement(c: PoolClient, runId: string) {
  const {
    rows: [summary],
  } = await c.query<{
    has_intents: boolean;
    uncontained: boolean;
    unknown: boolean;
    pending: boolean;
    observed_cents: string;
    overrun: boolean;
  }>(
    `SELECT count(*)>0 AS has_intents,
       COALESCE(bool_or(state IN ('sending','unknown')),false) AS uncontained,
       COALESCE(bool_or(state='unknown'),false) AS unknown,
       COALESCE(bool_or(state IN ('sending','unknown') OR
         (state='observed' AND observed_cost_cents IS NULL)),false) AS pending,
       COALESCE(sum(observed_cost_cents),0)::text AS observed_cents,
       COALESCE(bool_or(observed_cost_cents>max_cents),false) AS overrun
     FROM workflow_effect_intents WHERE run_id=$1`,
    [runId],
  );
  if (!summary) throw new WorkflowError("INTERNAL_ERROR");
  const observed = BigInt(summary.observed_cents);
  const overflow = observed > BigInt(maxStoredCents);
  return {
    hasIntents: summary.has_intents,
    pending: summary.pending || overflow,
    uncontained: summary.uncontained,
    unknown: summary.unknown,
    knownCostCents: overflow ? undefined : Number(observed),
    overrun: summary.overrun || overflow,
  };
}
