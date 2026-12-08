// The E2 PostgreSQL resource on a native PostgreSQL 18 (CREWMUNK_CONTAINER_RUNTIME=native), for
// Linux CI runners, which cannot run Apple `container`. Same contract as the container resource:
// an owned private state root, a loopback-only cluster on a free port, the same handoff, stop,
// start, destroy and preservation proof. The cluster lives in <stateRoot>/pgdata; nothing outside
// the state root is created, so the proof has no engine, kernel or volume to compare.
import { execFile } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
export const NATIVE_TOOLS = ["initdb", "pg_ctl", "postgres"];

const hasTools = (dir) => NATIVE_TOOLS.every((tool) => existsSync(path.join(dir, tool)));

/**
 * CREWMUNK_PG_BIN_DIR, or else the first PATH directory that holds all the tools: PATH reaches
 * the children that labs and launchers start with an allowlisted environment, the variable not.
 */
export function nativeBinDir(env = process.env) {
  const bin = env.CREWMUNK_PG_BIN_DIR;
  if (bin) {
    for (const tool of NATIVE_TOOLS)
      if (!existsSync(path.join(bin, tool))) throw new Error(`PostgreSQL tool missing: ${tool}`);
    return bin;
  }
  const found = (env.PATH ?? "")
    .split(path.delimiter)
    .find((dir) => path.isAbsolute(dir) && hasTools(dir));
  if (!found)
    throw new Error(
      "Native PostgreSQL resource: set CREWMUNK_PG_BIN_DIR or put PostgreSQL 18's bin on PATH.",
    );
  return found;
}

// Values of a query, psql --tuples-only --no-align style: columns joined by |, rows by newlines.
/**
 * What the native resource adds to its owned state root, when the root's resource.json says it is
 * native: a reset accepts these entries there, and nowhere else.
 */
export function nativeStateEntries(stateRoot) {
  try {
    const marker = JSON.parse(readFileSync(path.join(stateRoot, "resource.json"), "utf8"));
    return marker.runtime === "native" ? ["pgdata", "postgres.log"] : [];
  } catch {
    return [];
  }
}

/**
 * Whether the cluster in this state root runs: `pg_ctl status` exits 0 when it does and 3 when it
 * does not (a stale postmaster.pid included). Anything else is not a proof of inactivity.
 */
export async function nativeClusterRunning(stateRoot, env = process.env) {
  const data = path.join(stateRoot, "pgdata");
  if (!existsSync(data)) return false;
  try {
    await run(path.join(nativeBinDir(env), "pg_ctl"), ["-D", data, "status"]);
    return true;
  } catch (error) {
    if (error.code === 3) return false;
    throw error;
  }
}

const flatten = (rows) =>
  rows
    .map((row) => Object.values(row).map((v) => (v === null ? "" : String(v))))
    .map((cells) => cells.join("|"))
    .join("\n");

export async function startNativePostgres({
  root,
  evidenceDir,
  stateRoot,
  names,
  port,
  password,
  databaseUrl,
  authSecret,
  marker,
  markerPath,
  resume,
}) {
  const bin = nativeBinDir();
  const { Pool } = createRequire(path.join(root, "packages/db/package.json"))("pg");
  const data = path.join(stateRoot, "pgdata");
  const log = path.join(stateRoot, "postgres.log");
  const pgCtl = (...args) => run(path.join(bin, "pg_ctl"), ["-D", data, ...args]);
  const save = () => writeFileSync(markerPath, JSON.stringify(marker, null, 2), { mode: 0o600 });
  let running = false;
  let destroyed = false;
  // Steps and failures of this resource, without credentials (they never reach argv or messages).
  mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
  const trace = (line) =>
    appendFileSync(path.join(evidenceDir, "native-postgres.log"), `${line}\n`, { mode: 0o600 });
  const checkOwner = () => {
    const actual = JSON.parse(readFileSync(markerPath, "utf8"));
    if (actual.resourceId !== marker.resourceId || actual.runtime !== "native")
      throw new Error("Ownership E2 incohérent ; nettoyage refusé.");
  };
  async function start() {
    checkOwner();
    if (running) throw new Error("Instance PG possédée déjà active.");
    await pgCtl(
      "-w",
      "-t",
      "45",
      "-l",
      log,
      "-o",
      `-c listen_addresses=127.0.0.1 -c port=${port} -c unix_socket_directories= -c lc_messages=C`,
      "start",
    );
    running = true;
  }
  async function stop() {
    checkOwner();
    if (!running) return;
    await pgCtl("-w", "-m", "fast", "stop");
    running = false;
  }
  async function verifyPreservation() {
    // Nothing shared exists to compare; the proof records what the native resource owns.
    return {
      runtime: "native",
      listsKnown: true,
      initialAll: [],
      initialRunning: [],
      finalAll: running ? [names.containerName] : [],
      finalRunning: running ? [names.containerName] : [],
      initialVolumes: [],
      finalVolumes: [],
      preserved: true,
    };
  }
  async function destroy() {
    checkOwner();
    if (destroyed) return;
    if (running) await stop();
    rmSync(stateRoot, { recursive: true, force: false });
    destroyed = true;
  }
  async function sql(query) {
    const pool = new Pool({ connectionString: databaseUrl, max: 1 });
    try {
      return flatten((await pool.query(query)).rows).trim();
    } finally {
      await pool.end();
    }
  }
  try {
    if (!resume) {
      marker.volumeAttempted = true;
      save();
      const secret = path.join(stateRoot, "pg.secret");
      writeFileSync(secret, password, { mode: 0o600, flag: "wx" });
      try {
        await run(path.join(bin, "initdb"), [
          "-D",
          data,
          "-U",
          "crewmunk",
          `--pwfile=${secret}`,
          "--auth=scram-sha-256",
          "-E",
          "UTF8",
          "--locale=C",
        ]);
      } finally {
        rmSync(secret, { force: true });
      }
    }
    marker.containerAttempted = true;
    save();
    await start();
    trace(`started on 127.0.0.1:${port}${resume ? " (resumed)" : ""}`);
    if (!resume) {
      const admin = new Pool({ connectionString: databaseUrl.replace(/\/[^/]+$/, "/postgres") });
      try {
        await admin.query("CREATE DATABASE crewmunk_test OWNER crewmunk");
      } finally {
        await admin.end();
      }
    }
    return {
      names,
      stateRoot,
      handoff: {
        databaseUrl,
        authSecret,
        apiOrigin: "http://127.0.0.1:3202",
        webOrigin: "http://127.0.0.1:4174",
        artifactRoot: path.join(stateRoot, "artifacts"),
        resourceId: marker.resourceId,
        stateRoot,
      },
      stop,
      start,
      destroy,
      verifyPreservation,
      async exec() {
        throw new Error("The native PostgreSQL resource has no container to exec into.");
      },
      sql,
      async handoffRunning() {
        if (!running) await start();
        if ((await sql("SELECT 1")) !== "1")
          throw new Error("PG détaché n’est pas prêt ; handoff refusé.");
      },
      async closeCommands() {},
    };
  } catch (error) {
    const tail = existsSync(log) ? readFileSync(log, "utf8").split("\n").slice(-20).join("\n") : "";
    trace(`failed: ${error.message}\n${error.stderr ?? ""}\n--- postgres.log tail ---\n${tail}`);
    try {
      if (resume) await stop();
      else await destroy();
    } catch {}
    throw error;
  }
}
