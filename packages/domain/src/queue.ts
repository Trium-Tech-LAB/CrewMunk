import type { Pool, PoolClient } from "@crewmunk/db";
import { PgBoss } from "pg-boss";
export const WORKFLOW_QUEUE = "e3-local-recipe-v1";
export const WORKFLOW_QUEUE_SCHEMA = "crewmunk_e3_jobs";
export function workflowBoss(
  pool: Pick<Pool, "query">,
  migrate = false,
  restrictedRuntime = false,
) {
  const boss = new PgBoss({
    schema: WORKFLOW_QUEUE_SCHEMA,
    db: { executeSql: (query, values) => pool.query(query, values) },
    migrate,
    schedule: false,
    ...(restrictedRuntime && { reindex: false, persistQueueStats: false }),
  });
  // Consumers own health handling; never log upstream errors or connection details.
  boss.on("error", () => {});
  return boss;
}
export async function initializeWorkflowQueue(pool: Pick<Pool, "query">): Promise<void> {
  const version = (await pool.query("SHOW server_version_num")).rows[0]?.server_version_num;
  if (Math.floor(Number(version) / 10000) !== 18) throw new Error("PostgreSQL18 requis.");
  const boss = workflowBoss(pool, true);
  try {
    await boss.start({ attempts: 1 });
    await boss.createQueue(WORKFLOW_QUEUE, {
      policy: "singleton",
      retryLimit: 2,
      retryDelay: 1,
      expireInSeconds: 30,
      deleteAfterSeconds: 0,
    });
  } finally {
    await boss.stop({ graceful: true, timeout: 5000, close: false });
  }
}
export async function validateWorkflowQueue(pool: Pool): Promise<void> {
  const boss = workflowBoss(pool, false);
  try {
    await boss.start({ attempts: 1 });
    if (!(await boss.getQueue(WORKFLOW_QUEUE))) throw new Error("File E3 absente.");
  } finally {
    await boss.stop({ graceful: true, timeout: 5000, close: false });
  }
}
export async function enqueueWorkflow(
  boss: PgBoss,
  client: PoolClient,
  runId: string,
  priority: number,
  parallel = false,
  // E4 pilot: one delivery, never retried, expiring with the run's fixed lease.
  pilot?: { leaseSeconds: number },
): Promise<void> {
  const job = await boss.send(
    WORKFLOW_QUEUE,
    { runId },
    {
      id: runId,
      ...(parallel && { singletonKey: runId }),
      priority,
      retryLimit: pilot ? 0 : 2,
      retryDelay: 1,
      expireInSeconds: pilot?.leaseSeconds ?? 30,
      db: { executeSql: (query, values) => client.query(query, values) },
    },
  );
  if (job !== runId) throw new Error("Admission de file E3 non établie.");
}
