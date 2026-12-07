import { setTimeout as wait } from "node:timers/promises";

const database = "(SELECT oid FROM pg_database WHERE datname=current_database())";

// Backends waiting on a workflow_requests row lock behind the live transaction `pid`, whatever
// their statement text (PUB-DUP-01, R0-DUP-01).
export async function rowWaiters(pool, pid) {
  const { rows } = await pool.query(
    `SELECT count(DISTINCT a.pid)::int AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid=l.pid
     WHERE l.locktype='tuple' AND l.database=${database}
       AND l.relation='workflow_requests'::regclass
       AND a.wait_event_type='Lock' AND $1::int=ANY(pg_blocking_pids(a.pid))`,
    [pid],
  );
  return rows[0].n;
}

// True once one backend waits behind `pid`; false as soon as `settled`, the duplicate's own
// promise, ends without having queued. The cap only bounds a hung duplicate, not a slow one.
export async function waitsBehind(pool, pid, settled, cap = 60_000) {
  let done = false;
  settled.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    },
  );
  for (const end = performance.now() + cap; performance.now() < end; await wait(20)) {
    if ((await rowWaiters(pool, pid)) === 1) return true;
    if (done) return false;
  }
  return false;
}
