// D11: the local solo server. One process: PostgreSQL (started here or already running), the API,
// the deterministic workflow worker and the web build, all on 127.0.0.1.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fstatSync } from "node:fs";
import { lstat, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  createDatabase,
  migrateDatabase,
  migrateKnownLocalDatabase,
  migrationCounts,
  prepareSoloDatabase,
} from "@crewmunk/db";
import { buildApp } from "./app.js";
import { validateRuntimeConfig } from "./auth.js";
import { ownerOnlyOrUnderLocalAppData } from "./owner-only.js";
import {
  PortInUse,
  SoloRefusal,
  assertClusterMajor,
  backupDatabase,
  lockDataDirectory,
  pgCtlStart,
  retryPortInUse,
  startFailure,
  stdinIsPipe,
} from "./solo-runtime.js";
import { prepareSoloInstance, readWebBuild, soloAccessDigest } from "./solo.js";
import {
  initializeStagingWorkflowStorage,
  stagingWorkflowPaths,
} from "./workflow/staging-storage.js";

const run = promisify(execFile);
const HOST = "127.0.0.1";
// PORT=0: this process picks a free loopback port and reports it in its ready line. Any other PORT
// (the desktop app passes the last launch's) is tried first, then falls back the same way.
const PORT = Number(process.env.PORT ?? 3001);
const {
  CREWMUNK_SOLO_DATA_DIR: dataRoot,
  // The superuser URL of a PostgreSQL already running (solo creates its own role and database
  // there), or else
  CREWMUNK_DATABASE_URL: suppliedDatabase,
  // the directory holding `initdb` and `pg_ctl`, for a server this process starts and stops.
  CREWMUNK_PG_BIN_DIR: postgresBin,
  CREWMUNK_WEB_ROOT: webPath = fileURLToPath(new URL("../../web/dist", import.meta.url)),
} = process.env;
// Resolved now: the data dir lock makes the data dir the current directory.
const webRoot = resolve(webPath);
// The superuser URL serves setup only: no child process and no later code may read it. (An
// `undefined` assignment would store the string "undefined".)
Reflect.deleteProperty(process.env, "CREWMUNK_DATABASE_URL");
// pg_ctl hands its paths to a shell (sh, or cmd on Windows): no character either would expand.
const shellSafe = (path: string | undefined): path is string =>
  Boolean(path && isAbsolute(path) && !/["$`%!^&]/.test(path));

async function privateDirectory(path: string) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const real = await realpath(path);
  const info = await lstat(real);
  if (!info.isDirectory() || !ownerOnlyOrUnderLocalAppData(real, info, 0o700) || !shellSafe(real))
    throw new Error("The solo data directory must be private.");
  return real;
}

async function freePort() {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: HOST, port: 0 }, resolve);
  });
  const { port } = server.address() as { port: number };
  await new Promise((resolve) => server.close(resolve));
  return port;
}

const exists = (path: string) =>
  lstat(path).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false;
      throw error;
    },
  );

async function startPostgres(bin: string, dataDir: string) {
  checkpoint("postgres-data");
  const pgdata = join(dataDir, "pg18");
  const secret = join(dataDir, "postgres.secret");
  if (!(await exists(pgdata))) {
    checkpoint("initdb");
    // initdb only ever writes this sibling, renamed once complete: a half-done one is redone.
    const pending = join(dataDir, "pg18.init");
    await rm(pending, { recursive: true, force: true });
    await rm(secret, { force: true });
    await writeFile(secret, randomBytes(32).toString("base64url"), { mode: 0o600, flag: "wx" });
    try {
      await run(join(bin, "initdb"), [
        "-D",
        pending,
        "-U",
        "crewmunk",
        `--pwfile=${secret}`,
        "--auth=scram-sha-256",
        "-E",
        "UTF8",
      ]);
      await writeFile(
        join(pending, "pg_hba.conf"),
        "host all crewmunk,crewmunk_solo 127.0.0.1/32 scram-sha-256\n",
      );
    } catch (error) {
      await rm(pending, { recursive: true, force: true });
      throw error;
    }
    await rename(pending, pgdata);
  } else {
    checkpoint("postgres-version");
    await assertClusterMajor(pgdata, bin);
  }
  checkpoint("postgres-secret");
  const password = (await readFile(secret, "utf8")).trim();
  const pgCtl = join(bin, "pg_ctl");
  const stop = () => run(pgCtl, ["-D", pgdata, "-m", "fast", "-w", "stop"]);
  checkpoint("postgres-orphan");
  // The data dir is this launch's alone (the desktop app holds its lock): a server still running
  // there is the orphan of a killed launch, stopped before starting a fresh one.
  if (
    await run(pgCtl, ["-D", pgdata, "status"]).then(
      () => true,
      () => false,
    )
  )
    await stop();
  const log = join(dataDir, "postgres.log");
  // A postmaster.pid still there belongs to a server this start did not launch: never stopped here.
  const running = await exists(join(pgdata, "postmaster.pid"));
  // The probed port may be taken before PostgreSQL binds it: three tries, each on a new port.
  const port = await retryPortInUse(async () => {
    checkpoint("postgres-port");
    const chosen = await freePort();
    const before = await stat(log).then(
      ({ size }) => size,
      () => 0,
    );
    checkpoint("postgres-start");
    try {
      await pgCtlStart(pgCtl, [
        "-D",
        pgdata,
        "-w",
        "-l",
        log,
        "-o",
        // English server messages, so that a taken port is recognised in the log.
        `-c listen_addresses=127.0.0.1 -c port=${chosen} -c unix_socket_directories= -c lc_messages=C`,
        "start",
      ]);
    } catch (error) {
      // `-w` may give up while the postmaster is still starting: stop it rather than leave it.
      if (!running) await stop().catch(() => {});
      throw (await startFailure(log, before)) ?? error;
    }
    return chosen;
  });
  return {
    url: `postgresql://crewmunk:${encodeURIComponent(password)}@127.0.0.1:${port}/crewmunk`,
    stop,
  };
}

async function migrate(databaseUrl: string, dataDir: string, bin: string | undefined) {
  const database = createDatabase(databaseUrl, true);
  try {
    const { rows } = await database.pool.query<{ table: string | null }>(
      "SELECT to_regclass('drizzle.__drizzle_migrations')::text AS table",
    );
    if (rows[0]?.table) {
      const { applied, known } = await migrationCounts(database.pool);
      if (applied > known)
        throw new SoloRefusal(
          "This data was written by a newer version of CrewMunk; install that version or a later one.",
        );
      // Before new migrations, a pg_dump the owner can restore (the last two are kept).
      if (applied < known) {
        if (!bin) throw new SoloRefusal("An upgrade needs pg_dump: set CREWMUNK_PG_BIN_DIR.");
        await backupDatabase(bin, databaseUrl, await privateDirectory(join(dataDir, "backups")));
      }
      await migrateKnownLocalDatabase(database, AbortSignal.timeout(120_000));
    } else
      await migrateDatabase(
        database.db,
        fileURLToPath(new URL("../migrations", import.meta.resolve("@crewmunk/db"))),
      );
    await prepareSoloInstance(database.pool);
  } finally {
    await database.pool.end();
  }
}

// A stop asked while starting (stdin end, a signal, the ready line's reader gone) aborts at the
// next step, and the catch below stops PostgreSQL; once serving, it closes the API then PostgreSQL.
let stopRequested = false;
let shutdown: (() => void) | undefined;
const requestStop = () => {
  if (stopRequested) return;
  stopRequested = true;
  shutdown?.();
};
// The step a refused start stopped at; printed with the error's code, never its message, which
// may quote a connection URL or a path holding the secret.
let stage = "config";
function checkpoint(next?: string) {
  if (stopRequested) throw new Error("Stopped while starting.");
  if (next) stage = next;
}

let stopPostgres: (() => Promise<unknown>) | undefined;
try {
  process.once("SIGTERM", requestStop);
  process.once("SIGINT", requestStop);
  process.stdout.on("error", requestStop);
  // The desktop app holds stdin as a pipe (Windows has no SIGTERM): its end, the app closing or
  // crashing, stops the server. Any other stdin (a terminal, /dev/null) is left alone.
  const input = fstatSync(0);
  if (stdinIsPipe(input)) process.stdin.once("end", requestStop).resume();
  // stage "config": the port and the data dir path.
  if (!Number.isInteger(PORT) || PORT < 0 || PORT > 65535 || !shellSafe(dataRoot))
    throw new Error();
  checkpoint("data-dir");
  const dataDir = await privateDirectory(dataRoot);
  checkpoint("lock");
  await lockDataDirectory(dataDir);
  let adminUrl = suppliedDatabase;
  if (!adminUrl) {
    checkpoint("pg-bin");
    if (!shellSafe(postgresBin)) throw new Error();
    const postgres = await startPostgres(postgresBin, dataDir);
    stopPostgres = postgres.stop;
    adminUrl = postgres.url;
  }
  checkpoint("database");
  // Read-only refusals first; the superuser is used for setup only, the API runs as the owner.
  const databaseUrl = await prepareSoloDatabase(adminUrl);
  checkpoint("migrations");
  await migrate(databaseUrl, dataDir, postgresBin);
  checkpoint("workflow-dir");
  const { stateRoot } = stagingWorkflowPaths(await privateDirectory(join(dataDir, "workflow")));
  checkpoint("workflow-storage");
  const storage = createDatabase(databaseUrl, true);
  try {
    await initializeStagingWorkflowStorage(storage.pool, stateRoot);
  } finally {
    await storage.pool.end();
  }
  checkpoint("model-secrets");
  // D70: the key that seals model provider keys, made once in the private data dir and kept with
  // it, outside the database and its dumps (backups/). It is only ever read by this process.
  const modelKey = join(dataDir, "model-secrets.key");
  await writeFile(modelKey, `${randomBytes(32).toString("hex")}\n`, {
    mode: 0o600,
    flag: "wx",
  }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  process.env.CREWMUNK_MODEL_SECRETS_KEY_FILE = modelKey;
  checkpoint("web");

  const token = randomBytes(32).toString("base64url");
  const web = await readWebBuild(webRoot);
  // PORT may be taken, and a picked port too before the bind: three tries, each after the first
  // on a newly picked port.
  let wanted = PORT;
  const { app, origin } = await retryPortInUse(async () => {
    const port = wanted || (await freePort());
    wanted = 0;
    const origin = `http://${HOST}:${port}`;
    const config = validateRuntimeConfig({
      databaseUrl,
      // Nothing signed outlives the launch: sessions are cleared at every start.
      authSecret: randomBytes(32).toString("base64url"),
      apiOrigin: origin,
      webOrigin: origin,
      mode: "solo",
      soloLaunch: { accessTokenSha256: soloAccessDigest(token), web },
    });
    checkpoint("app");
    const app = buildApp(config, undefined, {
      ...stagingWorkflowPaths(stateRoot),
      simulationOnly: true,
      staging: true,
      solo: true,
    });
    checkpoint("listen");
    try {
      await app.listen({ host: HOST, port });
    } catch (error) {
      await app.close().catch(() => {});
      // EACCES: on Windows, a port the system has reserved since (an excluded port range).
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EADDRINUSE" || code === "EACCES")
        throw new PortInUse("API", "taken by another program or reserved by the system");
      throw error;
    }
    return { app, origin };
  });
  checkpoint();
  shutdown = () => {
    void app
      .close()
      .then(() => stopPostgres?.())
      .then(
        () => process.exit(0),
        () => process.exit(1),
      );
  };
  // The one line the desktop app reads from this process's stdout pipe; it carries the token.
  process.stdout.write(`${JSON.stringify({ event: "solo-ready", origin, token })}\n`);
} catch (error) {
  await stopPostgres?.().catch(() => {});
  if (stopRequested) process.exit(0);
  // A code is a short identifier (errno name, exit status, SQLSTATE); anything else is left out.
  const code = String((error as { code?: unknown } | undefined)?.code ?? "");
  // A SoloRefusal's message is written for the owner: plain words, no URL, path or secret.
  if (error instanceof SoloRefusal)
    console.error(`Solo start refused (${stage}): ${error.message}`);
  else
    console.error(`Solo start refused (${stage}${/^[\w-]{1,32}$/.test(code) ? `, ${code}` : ""}).`);
  process.exit(1);
}
