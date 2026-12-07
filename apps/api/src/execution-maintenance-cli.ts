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
import { type PoolClient, createDatabase } from "@crewmunk/db";
import { readExecutionDrain } from "./execution-maintenance.js";
import { Refusal, actorOf } from "./host-operator.js";
import { enterRestoreQuarantine } from "./restore-continuity.js";

// The COMMIT itself failed: the transaction may or may not have committed.
class CommitUnknown extends Error {}

const usage = "usage: execution-maintenance.js status | drain <actor email> | resume <actor email>";
// infra/update-host-release.mjs `operatorLock`: a bigint advisory lock, so classid 0 and objsubid 1,
// held on its own session for the whole run, on the `postgres` database (pg_locks lists all).
const UPDATER_LOCK = 7_202_611;
const updaterRunning = `EXISTS (SELECT 1 FROM pg_locks WHERE locktype='advisory' AND granted
  AND classid=0 AND objid=${UPDATER_LOCK}::oid AND objsubid=1)`;

async function guards(pool: ReturnType<typeof createDatabase>["pool"]) {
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

async function report(pool: ReturnType<typeof createDatabase>["pool"]) {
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

async function transaction<T>(c: PoolClient, work: () => Promise<T>) {
  await c.query("BEGIN");
  try {
    await c.query("SET LOCAL lock_timeout = '3s'");
    const result = await work();
    try {
      await c.query("COMMIT");
    } catch (cause) {
      throw new CommitUnknown("commit failed", { cause });
    }
    return result;
  } catch (error) {
    await c.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

// Busy rows, a deadlock or a lock held past the timeout: wait for it, then rerun.
const busy = (error: unknown) =>
  ["55P03", "40P01"].includes(((error ?? {}) as { code?: string }).code ?? "");
// The error's class, PostgreSQL code and message, never the connection URL, which no error carries.
const cause = (error: unknown) => {
  const { code, message } = (error ?? {}) as { code?: string; message?: string };
  return `${(error as object | null)?.constructor?.name ?? "Error"}${code ? ` ${code}` : ""}: ${message ?? String(error)}`;
};

let pool: ReturnType<typeof createDatabase>["pool"] | undefined;
try {
  const [command, actor, ...extra] = process.argv.slice(2);
  const read = command === "status" && actor === undefined;
  if (extra.length || !(read || ((command === "drain" || command === "resume") && actor)))
    throw new Refusal(usage);
  const url = process.env.CREWMUNK_DATABASE_URL;
  if (!url) throw new Refusal("CREWMUNK_DATABASE_URL is not set.");
  pool = createDatabase(url, true).pool;
  if (read) console.log(JSON.stringify(await report(pool)));
  else {
    // A copy restored since the last API start is entered first, as the API would.
    await enterRestoreQuarantine(pool);
    const c = await pool.connect();
    let changed: { changed: boolean; draining: boolean };
    try {
      changed = await transaction(c, () => change(c, actor as string, command === "drain"));
    } finally {
      c.release();
    }
    // The change has committed: a status that cannot be read now must not read as a refusal.
    const state = await report(pool).catch((error) => ({ statusError: cause(error) }));
    console.log(JSON.stringify({ ...state, ...changed }));
  }
} catch (error) {
  console.error(
    `execution-maintenance: ${
      error instanceof Refusal
        ? error.message
        : error instanceof CommitUnknown
          ? `the commit failed (${cause(error.cause)}); the state is unknown. Run status before anything else.`
          : busy(error)
            ? "CAPACITY_BUSY: another change holds these rows; nothing changed. Wait for it, then rerun."
            : `refused (${cause(error)}); nothing changed.`
    }`,
  );
  process.exitCode = 1;
} finally {
  await pool?.end();
}
