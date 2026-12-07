// D67 (CR-09): a backup interrupted on its own server, and a disk-level copy taken while a backup
// held its marker, are told apart. Runs only with CREWMUNK_PG_BIN_DIR set to PostgreSQL 18
// binaries (initdb, pg_ctl, postgres), after `pnpm build`.
import { spawnSync } from "node:child_process";
import { cp, mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createDatabase, migrateDatabase } from "@crewmunk/db";
import { describe, expect, test } from "vitest";

const bin = process.env.CREWMUNK_PG_BIN_DIR;
const migrations = fileURLToPath(new URL("../../../packages/db/migrations", import.meta.url));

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
const start = (data: string, port: number) =>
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
const stop = (data: string, mode: "fast" | "immediate") =>
  tool("pg_ctl", ["-D", data, "-m", mode, "-w", "stop"]);
const connect = (port: number) => {
  const database = createDatabase(`postgresql://crewmunk:x@127.0.0.1:${port}/crewmunk_test`);
  // A backend ended under the pool (terminated, or its server stopped) is expected here.
  database.pool.on("error", () => {});
  return database;
};
type Pool = ReturnType<typeof createDatabase>["pool"];
async function entry(pool: Pool) {
  const [{ quarantined }] = (
    await pool.query("SELECT enter_restore_quarantine_if_restored() AS quarantined")
  ).rows;
  const [{ cause }] = (await pool.query("SELECT quarantine_cause AS cause FROM restore_continuity"))
    .rows;
  return { quarantined, cause };
}
async function beginHeld(pool: Pool) {
  const session = await pool.connect();
  session.on("error", () => {});
  const [{ pid, begun }] = (
    await session.query(
      "SELECT pg_backend_pid() AS pid, restore_backup_begin(gen_random_uuid()) AS begun",
    )
  ).rows;
  expect(begun).toBe(true);
  return { session, pid };
}

describe.skipIf(!bin)("restore cause with PostgreSQL 18 binaries (D67)", () => {
  test("an interrupted backup reads interrupted_backup; a disk copy and a restart, restored_copy", async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "crewmunk-restore-cause-")));
    const live = path.join(root, "live");
    const copy = path.join(root, "copy");
    const running = new Set<string>();
    try {
      tool("initdb", ["-D", live, "-U", "crewmunk", "--auth=trust"]);
      tool("postgres", ["--single", "-D", live, "postgres"], "CREATE DATABASE crewmunk_test;\n");
      const livePort = await freePort();
      start(live, livePort);
      running.add(live);
      const first = connect(livePort);
      let pool = first.pool;
      await migrateDatabase(first.db, migrations);

      // A backup whose session dies while its server keeps running.
      const dying = await beginHeld(pool);
      await pool.query("SELECT pg_terminate_backend($1)", [dying.pid]);
      dying.session.release(true);
      for (let i = 0; i < 100; i++) {
        const [{ held }] = (await pool.query("SELECT restore_backup_held() AS held")).rows;
        if (!held) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(await entry(pool)).toEqual({ quarantined: true, cause: "interrupted_backup" });
      // Back to an ordinary live database, as data.
      await pool.query(`DELETE FROM restore_backup_sessions;
        UPDATE restore_continuity SET quarantined=false, quarantined_at=NULL,
          quarantine_backup_id=NULL, quarantine_backup_at=NULL, quarantine_cause=NULL,
          backup_in_progress=NULL`);

      // A disk-level copy while a backup holds its marker: the server stops as a snapshot finds
      // it (immediate), and the copy keeps the marker row, its xmin and the backup's session row.
      const held = await beginHeld(pool);
      stop(live, "immediate");
      running.delete(live);
      held.session.release(true);
      await pool.end();
      await cp(live, copy, { recursive: true });
      const copyPort = await freePort();
      start(copy, copyPort);
      running.add(copy);
      const copied = connect(copyPort);
      try {
        expect(await entry(copied.pool)).toEqual({ quarantined: true, cause: "restored_copy" });
      } finally {
        await copied.pool.end();
      }

      // The interrupted backup's own server restarted before the check: the safe direction.
      start(live, livePort);
      running.add(live);
      pool = connect(livePort).pool;
      try {
        expect(await entry(pool)).toEqual({ quarantined: true, cause: "restored_copy" });
      } finally {
        await pool.end();
      }
    } finally {
      for (const data of running) stop(data, "fast");
      await rm(root, { recursive: true, force: true });
    }
  }, 120_000);
});
