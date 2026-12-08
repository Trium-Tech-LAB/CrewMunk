// What the host's operator commands share (restore-reconcile.js, execution-maintenance-cli.js,
// budget-binding.js, and go-bridge.js for its busy rule): a refusal, which the command prints as
// its answer, the transaction and its unknown commit, the busy rules, the one way a command runs
// and answers, and the D67 rule for the audited actor.
import { type PoolClient, createDatabase } from "@crewmunk/db";

export class Refusal extends Error {}
// The COMMIT itself failed: the transaction may or may not have committed.
export class CommitUnknown extends Error {}

/** One transaction with a 3 s lock timeout; a failed COMMIT is CommitUnknown, anything else rolls back. */
export async function hostTransaction<T>(c: PoolClient, work: () => Promise<T>) {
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

const codeOf = (error: unknown) => ((error ?? {}) as { code?: string }).code ?? "";
/** Busy rows, a deadlock or a lock held past the timeout: wait for it, then rerun. */
export const lockBusy = (error: unknown) => ["55P03", "40P01"].includes(codeOf(error));
/**
 * Budget changes: also work in flight (0037, 0039 refuse with "drained") and a concurrent first
 * binding (the scope index).
 */
export const budgetBusy = (error: unknown) =>
  lockBusy(error) ||
  codeOf(error) === "23505" ||
  (codeOf(error) === "23514" && /drained/.test((error as { message?: string }).message ?? ""));

/**
 * The error's class, PostgreSQL code and message, to diagnose it; never the connection URL, which
 * no error carries, nor a stack.
 */
export const cause = (error: unknown) => {
  const { code, message } = (error ?? {}) as { code?: string; message?: string };
  return `${(error as object | null)?.constructor?.name ?? "Error"}${code ? ` ${code}` : ""}: ${message ?? String(error)}`;
};

export type HostPool = ReturnType<typeof createDatabase>["pool"];

/**
 * Runs one operator command: `prepare` reads the arguments (a Refusal prints the usage), the pool
 * comes from CREWMUNK_DATABASE_URL, the answer goes to stdout as JSON. Any failure prints one line
 * `<name>: <reason>` on stderr and sets the exit code to 1; the pool always ends.
 */
export async function runHostCommand(
  name: string,
  answers: { commitUnknown: string; busy: string; isBusy?: (error: unknown) => boolean },
  prepare: () => (pool: HostPool) => Promise<unknown>,
) {
  const { isBusy = lockBusy } = answers;
  let pool: HostPool | undefined;
  try {
    const run = prepare();
    const url = process.env.CREWMUNK_DATABASE_URL;
    if (!url) throw new Refusal("CREWMUNK_DATABASE_URL is not set.");
    pool = createDatabase(url, true).pool;
    console.log(JSON.stringify(await run(pool)));
  } catch (error) {
    console.error(
      `${name}: ${
        error instanceof Refusal
          ? error.message
          : error instanceof CommitUnknown
            ? `the commit failed (${cause(error.cause)}); the state is unknown. ${answers.commitUnknown}`
            : isBusy(error)
              ? answers.busy
              : `refused (${cause(error)}); nothing changed.`
      }`,
    );
    process.exitCode = 1;
  } finally {
    await pool?.end();
  }
}

/** A pooled client for `work`, always released. */
export async function withClient<T>(pool: HostPool, work: (c: PoolClient) => Promise<T>) {
  const c = await pool.connect();
  try {
    return await work(c);
  } finally {
    c.release();
  }
}

// The audited actor: an existing member of every organisation that has members on the copy, read
// under share locks so a concurrent removal is busy. A removed actor has no membership left.
export async function actorOf(c: PoolClient, email: string) {
  const {
    rows: [actor],
  } = await c.query<{ id: string; organizations: number; member: number; decision: string | null }>(
    `SELECT u.id,
       (SELECT count(*)::int FROM organizations o
         WHERE EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id=o.id))
         AS organizations,
       (SELECT count(*)::int FROM organization_memberships om WHERE om.user_id=u.id) AS member,
       (SELECT decision FROM restore_reauthorizations r WHERE r.user_id=u.id) AS decision
     FROM "user" u WHERE u.email=$1`,
    [email.toLowerCase()],
  );
  if (!actor) throw new Refusal("NOT_FOUND: no account has the actor's email.");
  if (actor.decision === "remove")
    throw new Refusal("ACTOR_REMOVED: the actor was removed from the restored copy.");
  await c.query("SELECT 1 FROM organization_memberships WHERE user_id=$1 FOR SHARE NOWAIT", [
    actor.id,
  ]);
  if (actor.organizations === 0 || actor.member !== actor.organizations)
    throw new Refusal(
      "NOT_MEMBER: the actor must be a member of every organisation that has members on the restored copy.",
    );
  return actor.id;
}
