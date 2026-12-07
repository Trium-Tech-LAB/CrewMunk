// The host's own drain, status and resume of admissions (apps/api/src/execution-maintenance-cli.ts),
// run as the operator runs it, against PostgreSQL 18. Runs only with CREWMUNK_PG_BIN_DIR set to
// PostgreSQL 18 binaries (initdb, pg_ctl, postgres), after `pnpm build`.
import { spawnSync } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createDatabase, migrateDatabase } from "@crewmunk/db";
import { WORKFLOW_QUEUE_SCHEMA } from "@crewmunk/domain";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { admissionsOpen } from "../src/execution-maintenance.js";

const bin = process.env.CREWMUNK_PG_BIN_DIR;
const migrations = fileURLToPath(new URL("../../../packages/db/migrations", import.meta.url));
const cli = fileURLToPath(new URL("../dist/execution-maintenance-cli.js", import.meta.url));
// The updater's operator lock (infra/update-host-release.mjs, `operatorLock`).
const UPDATER_LOCK = 7_202_611;

function tool(name: string, args: string[], input?: string) {
  const result = spawnSync(path.join(bin ?? "", name), args, { encoding: "utf8", input });
  if (result.status !== 0) throw new Error(`${name}: ${result.stderr}`);
}
async function freePort() {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen({ host: "127.0.0.1", port: 0 }, resolve));
  const { port } = server.address() as { port: number };
  await new Promise((resolve) => server.close(resolve));
  return port;
}

describe.skipIf(!bin)("host maintenance command with PostgreSQL 18 binaries", () => {
  let root = "";
  let data = "";
  let url = "";
  let port = 0;
  let pool: ReturnType<typeof createDatabase>["pool"];
  const alice = "alice";

  // The operator's invocation: the built entrypoint, the database URL in its environment.
  const run = (...args: string[]) => {
    const result = spawnSync(process.execPath, [cli, ...args], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, CREWMUNK_DATABASE_URL: url },
    });
    return {
      code: result.status,
      err: result.stderr,
      // A refused run has no JSON: reading it says why.
      get json() {
        if (result.status !== 0) throw new Error(`exit ${result.status}: ${result.stderr}`);
        return JSON.parse(result.stdout);
      },
    };
  };
  const events = async () =>
    (
      await pool.query(
        "SELECT type, actor_id AS actor, backup_id AS backup FROM restore_audit_events ORDER BY created_at, id",
      )
    ).rows;
  const draining = async () =>
    (await pool.query("SELECT draining FROM execution_maintenance")).rows[0].draining;

  beforeAll(async () => {
    root = await realpath(await mkdtemp(path.join(tmpdir(), "crewmunk-host-maintenance-")));
    data = path.join(root, "data");
    tool("initdb", ["-D", data, "-U", "crewmunk", "--auth=trust"]);
    tool("postgres", ["--single", "-D", data, "postgres"], "CREATE DATABASE crewmunk_test;\n");
    port = await freePort();
    tool("pg_ctl", [
      "-D",
      data,
      "-o",
      `-p ${port} -k "" -h 127.0.0.1`,
      "-l",
      `${data}.log`,
      "-w",
      "start",
    ]);
    url = `postgresql://crewmunk:x@127.0.0.1:${port}/crewmunk_test`;
    const database = createDatabase(url);
    pool = database.pool;
    await migrateDatabase(database.db, migrations);
    // The queue's own schema is made by the worker at runtime; the drain only reads its jobs.
    await pool.query(`CREATE SCHEMA ${WORKFLOW_QUEUE_SCHEMA};
      CREATE TABLE ${WORKFLOW_QUEUE_SCHEMA}.job (id uuid, name text, state text)`);
    await pool.query(`INSERT INTO "user" (id,name,email) VALUES
      ('alice','Alice','alice@example.test'), ('mallory','Mallory','mallory@example.test'),
      ('bob','Bob','bob@example.test'), ('carol','Carol','carol@example.test')`);
    // Alice, Bob and Mallory can sign in; Carol's sign-in was revoked (staging-accounts revoke).
    // Mallory has no membership: she must be refused for that, not for a missing sign-in.
    await pool.query(`INSERT INTO account (id,account_id,provider_id,user_id,updated_at) VALUES
      ('a-alice','alice','credential','alice',now()), ('a-bob','bob','credential','bob',now()),
      ('a-mallory','mallory','credential','mallory',now())`);
    await pool.query("INSERT INTO organizations (id,name) VALUES (gen_random_uuid(),'Org')");
    await pool.query(
      "INSERT INTO organization_memberships (organization_id,user_id) SELECT id,u FROM organizations, unnest(ARRAY['alice','carol']) u",
    );
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    if (data) tool("pg_ctl", ["-D", data, "-m", "fast", "-w", "stop"]);
    if (root) await rm(root, { recursive: true, force: true });
  });

  // An ordinary live database again, as data.
  beforeEach(async () => {
    await pool.query(`DELETE FROM restore_audit_events;
      DELETE FROM restore_reauthorizations;
      DELETE FROM organization_memberships WHERE user_id='bob';
      DELETE FROM organizations WHERE name='Org2';
      DELETE FROM github_pr_analysis_admissions;
      UPDATE restore_continuity SET quarantined=false, quarantined_at=NULL,
        quarantine_backup_id=NULL, quarantine_backup_at=NULL, quarantine_cause=NULL,
        backup_in_progress=NULL;
      UPDATE execution_maintenance SET draining=false`);
  });

  test("status reads and writes nothing", async () => {
    const result = run("status");
    expect(result.json).toMatchObject({
      state: "open",
      restore: { quarantined: false, backupInProgress: false },
      updateInProgress: false,
    });
    expect(await events()).toEqual([]);
    expect(await draining()).toBe(false);
    expect(run("status", "alice@example.test").code).toBe(1);
  }, 60_000);

  test("drain closes admissions, reports draining while work is in flight, drained after", async () => {
    await pool.query("INSERT INTO github_pr_analysis_admissions (id) VALUES (gen_random_uuid())");
    const first = run("drain", "alice@example.test");
    expect(first.json).toMatchObject({ state: "draining", changed: true });
    expect(await draining()).toBe(true);
    await pool.query("DELETE FROM github_pr_analysis_admissions");
    expect(run("status").json).toMatchObject({ state: "drained" });
    // Idempotent: nothing changes, nothing more is audited.
    expect(run("drain", "alice@example.test").json).toMatchObject({
      state: "drained",
      changed: false,
    });
    expect(await events()).toEqual([{ type: "admissions_drained", actor: alice, backup: null }]);
  }, 60_000);

  test("resume reopens admissions, and a new admission is accepted", async () => {
    run("drain", "alice@example.test");
    const client = await pool.connect();
    try {
      expect(await admissionsOpen(client)).toBe(false);
    } finally {
      client.release();
    }
    expect(run("resume", "alice@example.test").json).toMatchObject({
      state: "open",
      changed: true,
    });
    const reopened = await pool.connect();
    try {
      expect(await admissionsOpen(reopened)).toBe(true);
    } finally {
      reopened.release();
    }
    expect(run("resume", "alice@example.test").json).toMatchObject({ changed: false });
    expect((await events()).map(({ type }) => type)).toEqual([
      "admissions_drained",
      "admissions_reopened",
    ]);
  }, 60_000);

  test("an unknown actor, and an account with no membership, are refused and nothing changes", async () => {
    for (const command of ["drain", "resume"]) {
      for (const email of ["nobody@example.test", "mallory@example.test"]) {
        const result = run(command, email);
        expect(result.code, `${command} ${email}`).toBe(1);
        expect(result.err).toMatch(/^execution-maintenance: (NOT_FOUND|NOT_MEMBER):/);
      }
    }
    expect(await draining()).toBe(false);
    expect(await events()).toEqual([]);
  }, 60_000);

  test("the actor must be a member of every organisation that has members (D67)", async () => {
    await pool.query("INSERT INTO organizations (id,name) VALUES (gen_random_uuid(),'Org2')");
    await pool.query(
      "INSERT INTO organization_memberships (organization_id,user_id) SELECT id,'bob' FROM organizations WHERE name='Org2'",
    );
    for (const command of ["drain", "resume"]) {
      const result = run(command, "alice@example.test");
      expect(result.code, command).toBe(1);
      expect(result.err).toMatch(/^execution-maintenance: NOT_MEMBER:/);
    }
    expect(await draining()).toBe(false);
    expect(await events()).toEqual([]);
  }, 60_000);

  test("an actor removed by the restore reconciliation is refused", async () => {
    await pool.query(`INSERT INTO restore_reauthorizations
      (user_id,quarantine_backup_id,decision,decided_by,decided_at)
      VALUES ('alice',gen_random_uuid(),'remove','alice',now())`);
    const result = run("drain", "alice@example.test");
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/^execution-maintenance: ACTOR_REMOVED:/);
    expect(await events()).toEqual([]);
  }, 60_000);

  test("an actor whose sign-in was revoked is refused", async () => {
    for (const command of ["drain", "resume"]) {
      const result = run(command, "carol@example.test");
      expect(result.code, command).toBe(1);
      expect(result.err).toMatch(/^execution-maintenance: ACTOR_REVOKED:/);
    }
    expect(await draining()).toBe(false);
    expect(await events()).toEqual([]);
  }, 60_000);

  test("a status that fails after the commit still reports the committed change", async () => {
    await pool.query(
      `ALTER SCHEMA ${WORKFLOW_QUEUE_SCHEMA} RENAME TO ${WORKFLOW_QUEUE_SCHEMA}_off`,
    );
    try {
      const result = run("drain", "alice@example.test");
      expect(result.err).not.toContain("nothing changed");
      expect(result.code).toBe(0);
      expect(result.json).toMatchObject({
        changed: true,
        draining: true,
        statusError: expect.stringContaining("42P01"),
      });
      expect(await draining()).toBe(true);
      expect(await events()).toEqual([{ type: "admissions_drained", actor: alice, backup: null }]);
    } finally {
      await pool.query(
        `ALTER SCHEMA ${WORKFLOW_QUEUE_SCHEMA}_off RENAME TO ${WORKFLOW_QUEUE_SCHEMA}`,
      );
    }
  }, 60_000);

  test("resume is refused under a restore quarantine, and reopens once it is resumed", async () => {
    await pool.query(`UPDATE restore_continuity SET quarantined=true, quarantined_at=now(),
        quarantine_backup_id=gen_random_uuid(), quarantine_cause='restored_copy';
      UPDATE execution_maintenance SET draining=true`);
    expect(run("status").json).toMatchObject({ restore: { quarantined: true } });
    const refused = run("resume", "alice@example.test");
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("RESTORE_QUARANTINED");
    expect(await draining()).toBe(true);
    expect(await events()).toEqual([]);
    // What `restore:reconcile resume` does, then the host reopens.
    await pool.query("UPDATE restore_continuity SET quarantined=false, resumed_at=now()");
    expect(run("resume", "alice@example.test").json).toMatchObject({ state: "open" });
  }, 60_000);

  test("resume is refused while a backup holds its marker, and reopens after it", async () => {
    const backup = await pool.connect();
    try {
      const { rows } = await backup.query(
        "SELECT id FROM (SELECT gen_random_uuid() AS id) x WHERE restore_backup_begin(id)",
      );
      expect(rows).toHaveLength(1);
      await pool.query("UPDATE execution_maintenance SET draining=true");
      expect(run("status").json).toMatchObject({ restore: { backupInProgress: true } });
      const refused = run("resume", "alice@example.test");
      expect(refused.code).toBe(1);
      expect(refused.err).toContain("BACKUP_IN_PROGRESS");
      expect(await draining()).toBe(true);
      await backup.query("SELECT restore_backup_end($1)", [rows[0].id]);
      await backup.query("SELECT restore_backup_release()");
    } finally {
      backup.release(true);
    }
    expect(run("resume", "alice@example.test").json).toMatchObject({ state: "open" });
  }, 60_000);

  test("resume is refused while the updater holds its operator lock", async () => {
    await pool.query("UPDATE execution_maintenance SET draining=true");
    // As the updater does: a session of its own on the `postgres` database, not the instance's.
    const { Client } = createRequire(
      fileURLToPath(new URL("../../../packages/db/package.json", import.meta.url)),
    )("pg");
    const updater = new Client({
      host: "127.0.0.1",
      port,
      user: "crewmunk",
      password: "x",
      database: "postgres",
    });
    await updater.connect();
    try {
      await updater.query("SELECT pg_advisory_lock($1)", [UPDATER_LOCK]);
      expect(run("status").json).toMatchObject({ updateInProgress: true });
      const refused = run("resume", "alice@example.test");
      expect(refused.code).toBe(1);
      expect(refused.err).toContain("UPDATE_IN_PROGRESS");
      expect(await draining()).toBe(true);
      // Draining stays possible: the updater itself drains.
      expect(run("drain", "alice@example.test").json).toMatchObject({ changed: false });
      await updater.query("SELECT pg_advisory_unlock($1)", [UPDATER_LOCK]);
    } finally {
      await updater.end();
    }
    expect(run("resume", "alice@example.test").json).toMatchObject({ state: "open" });
  }, 60_000);

  test("arguments are checked before any connection", () => {
    for (const args of [[], ["bogus"], ["drain"], ["resume"], ["status", "x"], ["drain", "a", "b"]])
      expect(run(...args).err, args.join(" ")).toMatch(/^execution-maintenance: usage:/);
  }, 60_000);
});
