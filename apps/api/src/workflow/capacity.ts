import { randomUUID } from "node:crypto";
import type { PoolClient } from "@crewmunk/db";
import { WorkflowError } from "@crewmunk/domain";

async function lockAvailableWorkerSlot(lease: PoolClient, slots: { resource: string }[]) {
  for (const { resource } of slots) {
    const { rows } = await lease.query<{ acquired: boolean }>(
      "SELECT pg_try_advisory_lock(hashtext('crewmunk-e3-worker-permit/' || $1)) acquired",
      [resource],
    );
    if (rows[0]?.acquired) return;
  }
  throw new Error("All workflow worker permits are occupied.");
}

export async function acquireWorkflowWorkerLease(lease: PoolClient, parallel: boolean) {
  const { rows } = await lease.query<{ acquired: boolean }>(
    parallel
      ? "SELECT pg_try_advisory_lock_shared(hashtext('crewmunk-e3-worker-v1')) acquired"
      : "SELECT pg_try_advisory_lock(hashtext('crewmunk-e3-worker-v1')) acquired",
  );
  if (!rows[0]?.acquired) throw new Error("The exclusive workflow worker lease is occupied.");
  const { rows: slots } = await lease.query<{ resource: string }>(
    "SELECT resource FROM workflow_execution_slots ORDER BY resource",
  );
  if (slots.length !== (parallel ? 2 : 1)) {
    throw new Error("The workflow worker mode must match the provisioned slot inventory.");
  }
  // The migration and exclusive worker still use the same global lock key.
  if (parallel) await lockAvailableWorkerSlot(lease, slots);
}

// D56: at most two runs, paid or not, hold a slot at once per instance (0040 allows two slot
// rows). A Go pilot server runs one worker on one slot; admission takes lockGoTarget and the
// Go target's active-intent index sends one call at a time.
export async function reserveWorkflowSlot(c: PoolClient, runId: string, leaseUntil: Date) {
  const { rows: slots } = await c.query<{ resource: string }>(
    `SELECT slot.resource FROM workflow_execution_slots slot WHERE NOT EXISTS (
       SELECT 1 FROM workflow_reservations r WHERE r.resource=slot.resource
     ) ORDER BY slot.resource`,
  );
  for (const { resource } of slots) {
    const { rows } = await c.query<{ acquired: boolean }>(
      "SELECT pg_try_advisory_xact_lock(hashtext('crewmunk-e3-slot-admission/' || $1)) acquired",
      [resource],
    );
    if (!rows[0]?.acquired) continue;
    const reserved = await c.query(
      `INSERT INTO workflow_reservations(resource,run_id,lease_generation,lease_owner,lease_until)
       VALUES($1,$2,1,$3,$4) ON CONFLICT(resource) DO NOTHING`,
      [resource, runId, randomUUID(), leaseUntil],
    );
    if (reserved.rowCount) return;
  }
  throw new WorkflowError("CAPACITY_BUSY");
}
