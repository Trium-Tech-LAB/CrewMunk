import type { PoolClient } from "@crewmunk/db";
import { E1Error } from "./access.js";

export function parseSimulationAdmissionLimit(value?: string | number): number | undefined {
  if (value === undefined) return;
  const limit =
    typeof value === "string" && !/^(0|[1-9][0-9]*)$/.test(value) ? Number.NaN : Number(value);
  if (!Number.isInteger(limit) || limit < 0 || limit > 100_000)
    throw new Error("Limite d’admissions simulées invalide.");
  return limit;
}

export async function assertSimulationAdmission(
  client: PoolClient,
  projectId: string,
  limit: number | undefined,
): Promise<void> {
  if (limit === undefined) return;
  if (limit === 0) throw new E1Error("SIMULATION_ADMISSION_LIMIT");

  // The caller holds this project's row lock through the admission and its COMMIT.
  const { rows } = await client.query<{ exhausted: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM workshop_conversations c
       JOIN workshop_attempts a ON a.conversation_id=c.id
       WHERE c.project_id=$1
       UNION ALL
       SELECT 1 FROM workflow_requests r
       JOIN workflow_runs w ON w.request_id=r.id
       WHERE r.project_id=$1
       LIMIT 1 OFFSET $2
     ) AS exhausted`,
    [projectId, limit - 1],
  );
  if (rows[0]?.exhausted !== false) throw new E1Error("SIMULATION_ADMISSION_LIMIT");
}
