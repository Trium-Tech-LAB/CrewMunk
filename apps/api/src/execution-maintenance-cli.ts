// The host's own way to close, read and reopen admissions outside an update plan (E9 S1.5, S1.9):
// after `restore-reconcile.js resume` they stay drained, and nothing else reopens them. The same
// library as the updater's (execution-maintenance.js), the same busy and refusal handling as
// restore-reconcile.js. `status` only reads. `drain` and `resume` name the audited actor (the D67 rule of
// restore-reconcile.js, and a sign-in not revoked), and audit a change in restore_audit_events in the
// transaction that makes it; a repeat changes and audits nothing. Both enter a pending restore
// quarantine first, as the API would. `resume` is refused while the
// database is in a restore quarantine (D67), while a backup holds its marker, and while the
// updater holds its operator lock (a run of infra/update-host-release.mjs). It cannot see a plan
// the updater has left between two runs (awaiting-stop, awaiting-start, awaiting-drain): the
// update root is a host directory this command does not reach. The operator checks the updater's
// `status` first (VPS_DEPLOY_RUNBOOK.md, section 16).
import type { PoolClient } from "@crewmunk/db";
import { readExecutionDrain } from "./execution-maintenance.js";
import {
  type HostPool,
  Refusal,
  actorOf,
  cause,
  hostTransaction,
  runHostCommand,
  withClient,
} from "./host-operator.js";
import { enterRestoreQuarantine } from "./restore-continuity.js";

const usage = "usage: execution-maintenance.js status | drain <actor email> | resume <actor email>";
// infra/update-host-release.mjs `operatorLock`: a bigint advisory lock, so classid 0 and objsubid 1,
// held on its own session for the whole run, on the `postgres` database (pg_locks lists all).
const UPDATER_LOCK = 7_202_611;
const updaterRunning = `EXISTS (SELECT 1 FROM pg_locks WHERE locktype='advisory' AND granted
  AND classid=0 AND objid=${UPDATER_LOCK}::oid AND objsubid=1)`;

async function guards(pool: HostPool) {
  const {
    rows: [row],
  } = await pool.query<{
    quarantined: boolean;
    backupInProgress: boolean;
    updateInProgress: boolean;
  }>(
    `SELECT restore_quarantined() AS quarantined,
       COALESCE((SELECT backup_in_progress IS NOT NULL FROM restore_continuity WHERE singleton), false)
         AS "backupInProgress",
       ${updaterRunning} AS "updateInProgress"`,
  );
  if (!row) throw new Error("État de maintenance indisponible.");
  const { quarantined, backupInProgress, updateInProgress } = row;
  return { restore: { quarantined, backupInProgress }, updateInProgress };
}

async function report(pool: HostPool) {
  return { ...(await readExecutionDrain(pool)), ...(await guards(pool)) };
}

async function change(c: PoolClient, email: string, draining: boolean) {
  // The D67 rule of restore-reconcile.js, and a sign-in that staging-accounts revoke has not removed.
  const actor = await actorOf(c, email);
  const { rowCount: signIn } = await c.query(
    "SELECT 1 FROM account WHERE user_id=$1 AND provider_id='credential'",
    [actor],
  );
  if (!signIn) throw new Refusal("ACTOR_REVOKED: the actor's sign-in was revoked.");
  if (!draining) {
    // The marker row is locked until the commit: a backup that begins meanwhile waits for it.
    const {
      rows: [state],
    } = await c.query<{ quarantined: boolean; backup: boolean }>(
      `SELECT quarantined, backup_in_progress IS NOT NULL AS backup
       FROM restore_continuity WHERE singleton FOR SHARE NOWAIT`,
    );
    if (!state) throw new Refusal("No restore continuity row: run the migrations first.");
    if (state.quarantined)
      throw new Refusal(
        "RESTORE_QUARANTINED: this database is in a restore quarantine; reconcile it with restore:reconcile first.",
      );
    if (state.backup)
      throw new Refusal("BACKUP_IN_PROGRESS: a backup holds its marker; wait for it to end.");
    if ((await c.query(`SELECT ${updaterRunning} AS running`)).rows[0]?.running)
      throw new Refusal("UPDATE_IN_PROGRESS: the updater holds its operator lock; wait for it.");
  }
  const { rowCount } = await c.query(
    "UPDATE execution_maintenance SET draining=$1 WHERE singleton AND draining<>$1",
    [draining],
  );
  if (rowCount)
    await c.query(
      "INSERT INTO restore_audit_events(type,actor_id,payload) VALUES($1,$2,$3::jsonb)",
      [draining ? "admissions_drained" : "admissions_reopened", actor, "{}"],
    );
  return { changed: rowCount === 1, draining };
}

await runHostCommand(
  "execution-maintenance",
  {
    commitUnknown: "Run status before anything else.",
    busy: "CAPACITY_BUSY: another change holds these rows; nothing changed. Wait for it, then rerun.",
  },
  () => {
    const [command, actor, ...extra] = process.argv.slice(2);
    const read = command === "status" && actor === undefined;
    if (extra.length || !(read || ((command === "drain" || command === "resume") && actor)))
      throw new Refusal(usage);
    if (read) return report;
    return async (pool) => {
      // A copy restored since the last API start is entered first, as the API would.
      await enterRestoreQuarantine(pool);
      const changed = await withClient(pool, (c) =>
        hostTransaction(c, () => change(c, actor as string, command === "drain")),
      );
      // The change has committed: a status that cannot be read now must not read as a refusal.
      const state = await report(pool).catch((error) => ({ statusError: cause(error) }));
      return { ...state, ...changed };
    };
  },
);
