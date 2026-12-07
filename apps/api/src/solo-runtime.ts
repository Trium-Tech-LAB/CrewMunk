// D11 lot 3: what the solo start needs around PostgreSQL and its ports, apart from main-solo.ts.
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { type Server, connect, createServer } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/** A refusal whose message main-solo prints: plain words, no path, URL or secret. */
export class SoloRefusal extends Error {}
/** The port was taken (or, for the API, reserved) before the bind: the caller may pick another. */
export class PortInUse extends SoloRefusal {
  constructor(what: string, why = "taken by another program") {
    super(`The ${what} port was ${why} three times in a row; try again.`);
  }
}

/** Runs `start` up to three times while it fails with PortInUse. */
export async function retryPortInUse<T>(start: () => Promise<T>, tries = 3): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await start();
    } catch (error) {
      if (!(error instanceof PortInUse) || attempt >= tries) throw error;
    }
  }
}

/**
 * The lock's name: the socket file in the data dir, or on Windows a named pipe named after a
 * random value kept in the private data dir, so no other program can guess and take it first.
 */
export async function lockName(dataDir: string) {
  if (process.platform !== "win32") return "solo.lock";
  const kept = join(dataDir, "solo.lock.id");
  await writeFile(kept, randomBytes(32).toString("hex"), { mode: 0o600, flag: "wx" }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    },
  );
  const id = (await readFile(kept, "utf8")).trim();
  if (!/^[0-9a-f]{64}$/.test(id)) throw new SoloRefusal("The data folder's lock file is damaged.");
  return `\\\\.\\pipe\\crewmunk-solo-${id}`;
}

/**
 * An exclusive lock on the data dir for this process's life, held by the kernel: a Windows named
 * pipe, or a Unix socket in the data dir (the current directory, so its path stays short). After a
 * desktop crash the previous server may still be stopping; this one waits for it.
 * shortcut: a socket file left by a killed server is removed and bound again, which two
 * simultaneous starts could both do; the desktop app's own lock allows one start at a time.
 */
export async function lockDataDirectory(dataDir: string, waitMs = 20_000) {
  const windows = process.platform === "win32";
  const name = await lockName(dataDir);
  if (!windows) process.chdir(dataDir);
  const deadline = Date.now() + waitMs;
  for (;;) {
    const server = createServer((socket) => socket.destroy());
    const error = await new Promise<NodeJS.ErrnoException | undefined>((resolve) => {
      server.once("error", resolve);
      server.listen(name, () => resolve(undefined));
    });
    if (!error) return server.unref() as Server;
    if (error.code !== "EADDRINUSE") throw error;
    const alive = await new Promise<boolean>((resolve) => {
      const probe = connect(name);
      probe.once("connect", () => resolve(true)).once("error", () => resolve(false));
      probe.once("connect", () => probe.destroy());
    });
    if (!alive && !windows) await rm(name, { force: true });
    else if (Date.now() > deadline)
      throw new SoloRefusal("Another CrewMunk solo server is using this data.");
    else await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

/** The major version of the bundled PostgreSQL, from `postgres --version`. */
export async function bundledMajor(bin: string) {
  const { stdout } = await run(join(bin, "postgres"), ["--version"]);
  const major = /\(PostgreSQL\) (\d+)/.exec(stdout)?.[1];
  if (!major) throw new Error("Unknown PostgreSQL version.");
  return Number(major);
}

/** Refuses a cluster written by another PostgreSQL major: it would need pg_upgrade. */
export async function assertClusterMajor(pgdata: string, bin: string) {
  const cluster = Number((await readFile(join(pgdata, "PG_VERSION"), "utf8")).trim());
  const bundled = await bundledMajor(bin);
  if (cluster !== bundled)
    throw new SoloRefusal(
      `The local data was made by PostgreSQL ${cluster}; this CrewMunk bundles PostgreSQL ${bundled} and does not upgrade it.`,
    );
}

/**
 * `pg_ctl start` without pipes: on Windows the postmaster inherits them through cmd and keeps them
 * open, so waiting for their end (execFile) never returns. Its output goes to the `-l` log.
 */
export function pgCtlStart(pgCtl: string, args: string[]) {
  return new Promise<void>((resolve, reject) => {
    spawn(pgCtl, args, { stdio: "ignore", windowsHide: true })
      .once("error", reject)
      .once("exit", (code, signal) =>
        code === 0
          ? resolve()
          : reject(
              Object.assign(new Error(`pg_ctl start exited with ${code ?? signal}.`), {
                code: code ?? signal,
              }),
            ),
      );
  });
}

/**
 * Whether stdin is the desktop app's pipe (or a socket). By the mode bits: Node on Windows defines
 * no S_IFIFO, so `isFIFO()` is false there even for a pipe, whose mode still carries 0o010000.
 */
export const stdinIsPipe = (info: { mode: number; isSocket(): boolean }) =>
  (info.mode & 0o170000) === 0o010000 || info.isSocket();

/** A pg_ctl start's failure caused by a port taken since the probe, read from the log. */
export async function startFailure(log: string, before: number) {
  // `before` is the log's size in bytes, and an earlier log may hold multibyte characters.
  const text = await readFile(log).then(
    (bytes) => bytes.subarray(before).toString(),
    () => "",
  );
  // Windows: PostgreSQL logs WSAEADDRINUSE as "unrecognized winsock error 10048".
  return /could not bind .*(Address already in use|winsock error 10048)/i.test(text)
    ? new PortInUse("PostgreSQL")
    : undefined;
}

const DUMP = /^crewmunk-\d{8}T\d{9}Z\.dump$/;

/** A pg_dump -Fc of the database into `backups` before new migrations; the last two are kept. */
export async function backupDatabase(bin: string, databaseUrl: string, backups: string) {
  const url = new URL(databaseUrl);
  const name = `crewmunk-${new Date().toISOString().replace(/[-:.]/g, "")}.dump`;
  const partial = join(backups, `${name}.partial`);
  try {
    await run(
      join(bin, "pg_dump"),
      [
        "--format=custom",
        `--file=${partial}`,
        `--host=${url.hostname}`,
        `--port=${url.port}`,
        `--username=${decodeURIComponent(url.username)}`,
        `--dbname=${url.pathname.slice(1)}`,
        "--no-password",
      ],
      {
        // The password never appears in the arguments; no other PG* setting is inherited.
        env: {
          PGPASSWORD: decodeURIComponent(url.password),
          PGSSLMODE: "disable",
          ...(process.env.SystemRoot && { SystemRoot: process.env.SystemRoot }),
        },
      },
    );
    await chmod(partial, 0o600);
    await rename(partial, join(backups, name));
  } catch {
    await rm(partial, { force: true });
    throw new SoloRefusal("The backup before the upgrade failed; nothing was changed.");
  }
  // The dump just written stays; of the others, by age on disk, only the newest one.
  const others = [];
  for (const file of await readdir(backups))
    if (DUMP.test(file) && file !== name)
      others.push({ file, mtime: (await stat(join(backups, file))).mtimeMs });
  others.sort((a, b) => b.mtime - a.mtime);
  for (const { file } of others.slice(1)) await rm(join(backups, file));
}
