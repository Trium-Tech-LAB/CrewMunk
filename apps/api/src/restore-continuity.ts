// COLLAB19, D67 (contract 2.11, CR-09): the API's side of migration 0067. A restored copy carries
// its backup's marker with no lock holder; the first check here turns it into a quarantine, at
// boot before the worker starts, at the top of each worker pass and before each admission, so a
// restore under a running process is caught as well. The access gate then refuses every session
// route but the session and factor ones until the operator's reconciliation
// (restore-reconcile.js) resumes the copy, and a member awaiting a decision until it is made.
import type { Pool, PoolClient } from "@crewmunk/db";
import { E1Error } from "./access.js";

/** Idempotent and fail-closed; its own READ COMMITTED statement, never inside a transaction. */
export async function enterRestoreQuarantine(pool: Pool): Promise<boolean> {
  const { rows } = await pool.query<{ quarantined: boolean }>(
    "SELECT enter_restore_quarantine_if_restored() AS quarantined",
  );
  return rows[0]?.quarantined === true;
}

/** The clearance as columns of a query that already runs, for the user id bound at `userParam`. */
export const restoreClearanceColumns = (userParam: string) =>
  `restore_quarantined() AS restore_quarantined, EXISTS (
     SELECT 1 FROM restore_reauthorizations WHERE user_id=${userParam} AND decision IS NULL
   ) AS restore_pending`;

/** Refuses a member awaiting the operator's decision, or anyone while quarantined. */
export function assertRestoreClearance(
  state: { restore_quarantined: boolean; restore_pending: boolean } | undefined,
) {
  if (!state || state.restore_pending) throw new E1Error("REAUTHORIZATION_REQUIRED");
  if (state.restore_quarantined) throw new E1Error("RESTORE_QUARANTINED");
}

/** The gate's check, on its own: the gate's session read is better-auth's, which takes no column. */
export async function requireRestoreClearance(connection: Pool | PoolClient, userId: string) {
  const { rows } = await connection.query(`SELECT ${restoreClearanceColumns("$1")}`, [userId]);
  assertRestoreClearance(rows[0]);
}
