import type { Pool, PoolClient } from "@crewmunk/db";
import { WORKFLOW_QUEUE, WORKFLOW_QUEUE_SCHEMA } from "@crewmunk/domain";
import { E1Error } from "./access.js";

export async function admissionsOpen(client: PoolClient): Promise<boolean> {
  // Hold the lock until both the admission state and the job are committed.
  const { rows } = await client.query<{ draining: boolean }>(
    "SELECT draining FROM execution_maintenance WHERE singleton FOR SHARE",
  );
  return rows[0]?.draining === false;
}

export async function requireOpenAdmissions(client: PoolClient): Promise<void> {
  if (!(await admissionsOpen(client))) throw new E1Error("MAINTENANCE_DRAINING");
}

/** Losing the maintenance connection must not reopen admissions. */
export async function setExecutionDrain(pool: Pool, draining: boolean): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '3s'; SET LOCAL statement_timeout = '4s'");
    const result = await client.query(
      "UPDATE execution_maintenance SET draining=$1 WHERE singleton",
      [draining],
    );
    if (result.rowCount !== 1) throw new Error("État de maintenance indisponible.");
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release(true);
  }
}

export async function readExecutionDrain(pool: Pool) {
  // A run can finish before pg-boss acknowledges its job. Read both from the same snapshot.
  const { rows } = await pool.query<{
    draining: boolean;
    workshop: boolean;
    workflow: boolean;
    prAnalyses: boolean;
    reservations: boolean;
    queue: boolean;
    githubPublications: boolean;
    pilotOperations: boolean;
    orphanedWorkflow: boolean;
  }>(
    `SELECT draining,
       EXISTS (SELECT 1 FROM workshop_attempts WHERE state='running') AS workshop,
       (EXISTS (SELECT 1 FROM workflow_runs WHERE state IN ('queued','running'))
         OR EXISTS (SELECT 1 FROM project_git_builds WHERE status='running')
         OR workflow_effects_pending()) AS workflow,
       EXISTS (SELECT 1 FROM github_pr_analysis_admissions) AS "prAnalyses",
       EXISTS (SELECT 1 FROM workflow_reservations) AS reservations,
       EXISTS (SELECT 1 FROM ${WORKFLOW_QUEUE_SCHEMA}.job
         WHERE name=$1 AND state IN ('created','retry','active')) AS queue,
       (EXISTS (SELECT 1 FROM github_publications WHERE status IN ('pushing','opening'))
         OR EXISTS (SELECT 1 FROM github_request_pulls WHERE status='sending')
         OR EXISTS (SELECT 1 FROM github_pr_advice WHERE status='sending')
         OR EXISTS (SELECT 1 FROM github_pr_advice_detached WHERE reconciled_at IS NULL))
         AS "githubPublications",
       EXISTS (SELECT 1 FROM project_pilot_operations o WHERE o.status='authorized'
         OR (o.status='unknown' AND (o.approved_at >= clock_timestamp() - interval '2 minutes'
           OR EXISTS (SELECT 1 FROM project_pilot_handoffs h WHERE h.operation_id=o.id))))
         AS "pilotOperations",
       EXISTS (SELECT 1 FROM workflow_runs run WHERE run.state IN ('queued','running')
         AND NOT EXISTS (SELECT 1 FROM ${WORKFLOW_QUEUE_SCHEMA}.job job
           WHERE job.name=$1 AND job.id=run.id AND job.state IN ('created','retry','active')))
         AS "orphanedWorkflow"
     FROM execution_maintenance WHERE singleton`,
    [WORKFLOW_QUEUE],
  );
  if (!rows[0]) throw new Error("État de maintenance indisponible.");
  const { draining, orphanedWorkflow, ...pending } = rows[0];
  return {
    state: draining ? (Object.values(pending).some(Boolean) ? "draining" : "drained") : "open",
    pending,
    orphanedWorkflow,
  };
}
