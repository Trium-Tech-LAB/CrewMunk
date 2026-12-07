// P5 (R10, COLLAB20): the host form of the signed update sequence (10_DEPLOYMENT_UPDATES.md,
// "Séquence de mise à jour sur VPS"). One operator and one plan at a time; every step is
// journaled before and after its effect, so a run killed anywhere resumes with the same command.
// The services are stopped and started by the operator (systemd), except in the VPS form below.
//
//   init     ROOT PACKAGE TRUST_KEY COMMIT   install the first release, point ROOT/release at it
//   plan     ROOT PACKAGE COMMIT             verify a candidate and its compatibility, write a plan
//   apply    ROOT PLAN                       stage, drain, back up, migrate, switch, check, reopen
//   rollback ROOT PLAN                       drain, return to the first release (restore if migrated)
//   reopen   ROOT PLAN [ACK]                 reopen admissions after a rollback; ACK acknowledges the
//                                            work it lists after the backup (postBackup); refused
//                                            (restore-quarantined) until the release's
//                                            restore-reconcile.js has resumed a restored copy (D67)
//   status   ROOT
//
// ROOT (operator-owned, 0700): trust.pem; packages/<commit>/ (the signed packages, kept for
// historical recovery); releases/<commit>/ (installed copies); release -> releases/<commit>, the
// one path the services run from, replaced by a single rename; plans/<id>/ (plan.json, journal,
// backup.dump, workflow/ captured with it, workflow-after/ after a rollback).
// Environment: CREWMUNK_DATABASE_URL (the migrator role on 127.0.0.1, which also opens the
// `postgres` database for the rollback's renames; its database is `crewmunk_test`, or the
// instance database `crewmunk` only with CREWMUNK_ALLOW_INSTANCE_DATABASE=1),
// CREWMUNK_PG_BIN_DIR (pg_dump and pg_restore of the server's major),
// CREWMUNK_WORKFLOW_STATE_ROOT, CREWMUNK_API_HEALTH (the API's loopback
// origin). Exit 0: done; 1: refused, stderr "update refused: <code>"; 3: waiting for the
// operator (stdout {"state":"awaiting-stop"|"awaiting-start"|"awaiting-drain"}), then rerun.
// The VPS form, CREWMUNK_SERVICES=compose (infra/vps/compose.yaml, VPS_DEPLOY_RUNBOOK.md 16): the
// updater stops and recreates api and web itself through `docker compose -f
// ROOT/release/infra/vps/compose.yaml`, takes pg_dump and pg_restore from the database container
// (no CREWMUNK_PG_BIN_DIR), and runs inside the pod's network namespace, where 127.0.0.1 is
// PostgreSQL's and the API's loopback (sudo nsenter --net=/proc/<pod pid>/ns/net).
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, createPublicKey, randomUUID } from "node:crypto";
import {
  constants,
  closeSync,
  cpSync,
  existsSync,
  fsyncSync,
  lchownSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { get as httpGet } from "node:http";
import { createRequire } from "node:module";
import { isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { InstallError, verifyPackage } from "./install-host-release.mjs";

const installer = fileURLToPath(new URL("./install-host-release.mjs", import.meta.url));
const journalPath = "packages/db/migrations/meta/_journal.json";
// One updater per PostgreSQL cluster, held on the `postgres` database for the whole run.
const operatorLock = 7_202_611;
const commitPattern = /^[0-9a-f]{40}$/;
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

class Refusal extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}
class Waiting extends Error {
  constructor(state, details = {}) {
    super(state);
    this.details = { state, ...details };
  }
}
const fail = (code) => {
  throw new Refusal(code);
};

// ---- Pure rules (unit-tested in quality/e8/update-host-release.test.mjs) --------------------------

// Each release raises its signed platform version (major.minor.patch): an older signed release,
// even one with the same schema, is a downgrade.
const platformVersion = (release) =>
  /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/
    .exec(release.manifest.versions.platform)
    ?.slice(1)
    .map(Number);

/** Why `to` cannot replace `from` in place; empty when it can. */
export function incompatibilities(from, to) {
  const signed = (release) => release.manifest.format === "crewmunk-release/v3";
  if (!signed(from) || !signed(to)) return ["manifest-format"];
  const reasons = [];
  if (from.commit === to.commit) reasons.push("same-release");
  const [applied, next] = [from.manifest.migrations, to.manifest.migrations];
  const [known, journal] = [from.journal.entries, to.journal.entries];
  if (next.length < applied.length) reasons.push("schema-downgrade");
  else if (
    applied.some(({ file, sha256 }, i) => next[i].file !== file || next[i].sha256 !== sha256)
  )
    reasons.push("migration-history");
  // Drizzle skips a migration not newer than the last applied one: a timestamp is part of history.
  else if (
    known.some((entry, i) => JSON.stringify(journal[i]) !== JSON.stringify(entry)) ||
    journal.slice(known.length).some((entry, i) => entry.when <= journal[known.length + i - 1].when)
  )
    reasons.push("migration-order");
  if (from.commit !== to.commit) {
    const [current, next] = [platformVersion(from), platformVersion(to)];
    const order = current && next && next.map((part, i) => part - current[i]).find(Boolean);
    if (!current || !next) reasons.push("release-version");
    else if (order === undefined) reasons.push("same-version");
    else if (order < 0) reasons.push("release-downgrade");
  }
  // Installed desktop clients check this value before every connection (connection.rs).
  if (from.manifest.versions.desktopProtocol !== to.manifest.versions.desktopProtocol)
    reasons.push("desktop-protocol");
  return reasons;
}

/** The `drizzle.__drizzle_migrations` rows a release's migrator leaves, in order. */
export const expectedHistory = (release) =>
  release.manifest.migrations.map(({ sha256 }, i) => [sha256, release.journal.entries[i].when]);

function withFile(path, flags, run) {
  const fd = openSync(path, flags, 0o600);
  try {
    return run(fd);
  } finally {
    closeSync(fd);
  }
}

export function chownTree(path, uid, gid) {
  lchownSync(path, uid, gid);
  if (lstatSync(path).isDirectory())
    for (const name of readdirSync(path)) chownTree(join(path, name), uid, gid);
}

function syncDirectory(directory) {
  const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

// A recipe interruption point (quality/e8/p5-update-local.mjs): never set for a service. Each
// step pauses at `<command>:<step>` after its effect; a pause inside a step has its own suffix.
function pause(label) {
  if (process.env.CREWMUNK_UPDATE_PAUSE_AT !== label) return;
  writeSync(1, `${JSON.stringify({ paused: label })}\n`);
  readSync(0, Buffer.alloc(1), 0, 1, null);
  throw new Error("Paused run released.");
}

/** Points ROOT/release at releases/<commit> with one rename; replaying it changes nothing. */
export function switchRelease(root, commit, label) {
  if (!commitPattern.test(commit) || !lstatSync(join(root, "releases", commit)).isDirectory())
    throw new Error("Release absente.");
  const target = `releases/${commit}`;
  const next = join(root, "release.next");
  // A link left by a run killed before its rename is never the active one.
  rmSync(next, { force: true });
  if (readlinkSync(join(root, "release")) === target) return "unchanged";
  symlinkSync(target, next);
  if (label) pause(label);
  renameSync(next, join(root, "release"));
  syncDirectory(root);
  return "switched";
}

/** The journal's complete records; a last line torn by a kill was never acknowledged. */
export function readJournal(dir) {
  let text;
  try {
    text = readFileSync(join(dir, "journal"), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const lines = text.split("\n");
  return lines.flatMap((line, index) => {
    if (!line) return [];
    try {
      return [JSON.parse(line)];
    } catch (error) {
      if (index === lines.length - 1) return [];
      throw error;
    }
  });
}

function record(dir, entry) {
  const file = join(dir, "journal");
  if (existsSync(file)) {
    const text = readFileSync(file);
    const end = text.lastIndexOf(0x0a) + 1;
    if (end !== text.length) truncateSync(file, end);
  }
  const fd = openSync(
    file,
    constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    writeSync(fd, `${JSON.stringify({ ...entry, at: new Date().toISOString() })}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function progress(entries) {
  const key = ({ command, step }) => `${command}:${step}`;
  const done = new Map(entries.filter((e) => e.phase === "done").map((e) => [key(e), e]));
  const started = new Set(entries.filter((e) => e.phase === "start").map(key));
  return { done, started };
}

function planState(entries) {
  const { done, started } = progress(entries);
  if (done.has("reopen:reopen")) return "reopened";
  if (done.has("rollback:health")) return "rolled-back";
  if ([...started].some((key) => key.startsWith("rollback:"))) return "rolling-back";
  if (done.has("apply:reopen")) return "done";
  return started.size ? "applying" : "planned";
}

// ---- Host layout and signed packages ------------------------------------------------------------

function ownedDirectory(path) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (
    !info?.isDirectory() ||
    info.uid !== process.getuid() ||
    (info.mode & 0o077) !== 0 ||
    realpathSync(path) !== path
  )
    fail("root-permissions");
}

function activeCommit(root) {
  let target;
  try {
    target = readlinkSync(join(root, "release"));
  } catch {
    fail("no-active-release");
  }
  return /^releases\/([0-9a-f]{40})$/.exec(target)?.[1] ?? fail("active-release");
}

const installRefusals = new Map([
  ["Signature hôte invalide.", "host-signature"],
  ["Le manifeste ne correspond pas au commit ou à cet hôte.", "host-mismatch"],
  ["L’inventaire des fichiers signés est invalide.", "inventory"],
  ["L’inventaire signé du profil staging est incomplet.", "inventory"],
  ["Le contenu de l’installation diffère de l’inventaire signé.", "payload-digest"],
  ["Un fichier diffère des octets signés.", "payload-digest"],
  ["Un fichier de release est hors limite.", "payload-digest"],
  ["L’attestation et le manifeste de release sont dissociés.", "manifest-mismatch"],
  ["Signature Ed25519 invalide.", "release-signature"],
  ["Format du manifeste invalide.", "release-manifest"],
  ["Les migrations locales ne correspondent pas au manifeste signé.", "migration-files"],
  ["Les migrations de staging diffèrent de l’inventaire signé.", "migration-files"],
  ["Le schéma signé du profil staging diffère du journal des migrations.", "migration-files"],
]);

function verified(root, packageDir, commit) {
  if (!commitPattern.test(commit)) fail("commit");
  try {
    const { payload, hostSha256, release } = verifyPackage(
      packageDir,
      join(root, "trust.pem"),
      commit,
      true,
    );
    // Covered by the signed inventory and by migrationJournalSha256, just verified.
    const journal = JSON.parse(readFileSync(join(payload, journalPath), "utf8"));
    // What the payload's API will announce on /api/desktop, from the signed bytes.
    const announced = /export const DESKTOP_PROTOCOL = "(\d+)";/.exec(
      readFileSync(join(payload, "packages/contracts/dist/e1.js"), "utf8"),
    )?.[1];
    return { commit, hostSha256, manifest: release, journal, announced, payload };
  } catch (error) {
    if (error instanceof InstallError) fail(installRefusals.get(error.message) ?? "package");
    fail("package");
  }
}

const summary = ({ commit, hostSha256, manifest }) => ({
  commit,
  hostSha256,
  schema: manifest.versions.schema,
  desktopProtocol: manifest.versions.desktopProtocol,
  migrations: manifest.migrations.length,
});

const passed = (keys) =>
  Object.fromEntries(
    keys.flatMap((key) => (process.env[key] === undefined ? [] : [[key, process.env[key]]])),
  );
const childEnv = () => passed(["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL"]);

// ---- The VPS form: services and PostgreSQL in the compose project --------------------------------

const postgresContainer = "crewmunk-postgres";

function composeForm() {
  const form = process.env.CREWMUNK_SERVICES ?? "";
  if (!["", "compose"].includes(form)) fail("services");
  return form === "compose";
}

const dockerEnv = () => ({
  ...childEnv(),
  ...passed(["DOCKER_HOST", "DOCKER_CONFIG", "DOCKER_CONTEXT"]),
});

function docker(args) {
  try {
    return execFileSync("docker", args, {
      env: dockerEnv(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      // Above the API's stop_grace_period (150 s, compose.yaml).
      timeout: 300_000,
    });
  } catch {
    fail("services");
  }
}

// The active release's compose file: the stop uses the release that runs, the start the new one.
const compose = (root, args) =>
  docker(["compose", "-f", join(root, "release/infra/vps/compose.yaml"), ...args]);

/** The VPS form's checks of a candidate's compose file, at `plan`. */
export function candidateCompose(root, payload) {
  // The updater stops and starts through the active release's compose file: once the candidate
  // is active, an unloadable one would leave neither its start nor a rollback's stop possible.
  // It recreates api and web only, so pod, postgres and edge must stay as the active release has them,
  // and so must the project name (its containers: the pod-namespace check finds the pod by it),
  // the database volume and the edge network. The model holds the env files' values: it is
  // compared here and never printed.
  const database = (release) => {
    try {
      const file = join(release, "infra/vps/compose.yaml");
      const { name, services, volumes, networks } = JSON.parse(
        docker(["compose", "-f", file, "config", "--format", "json"]),
      );
      return JSON.stringify([
        name,
        services.pod,
        services.postgres,
        services.edge,
        volumes,
        networks,
      ]);
    } catch {
      fail("compose-file");
    }
  };
  if (database(payload) !== database(join(root, "release"))) fail("compose-services");
}

// 127.0.0.1 is the pod's only from inside its network namespace; elsewhere it is the host's.
// PostgreSQL's too only while crewmunk-postgres shares that namespace (network_mode service:pod).
export function inPodNamespace(root, proc = "/proc") {
  const pod = compose(root, ["ps", "-q", "pod"]).trim();
  try {
    const pids = docker(["inspect", "--format", "{{.State.Pid}}", pod, postgresContainer])
      .trim()
      .split("\n");
    const own = readlinkSync(`${proc}/self/ns/net`);
    if (
      pod &&
      pids.length === 2 &&
      pids.every((pid) => /^[1-9]\d*$/.test(pid) && readlinkSync(`${proc}/${pid}/ns/net`) === own)
    )
      return;
  } catch {}
  fail("pod-namespace");
}

function install(root, commit, verifyOnly) {
  const result = spawnSync(
    process.execPath,
    [
      installer,
      join(root, "packages", commit),
      join(root, "trust.pem"),
      commit,
      join(root, "releases", commit),
      "--staging",
      ...(verifyOnly ? ["--verify-only"] : []),
    ],
    { env: childEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 300_000 },
  );
  if (result.status !== 0) fail(verifyOnly ? "installed-release" : "install");
  return JSON.parse(result.stdout);
}

// An installed copy is checked against its signed package again right before it is relied on.
function installedCopy(root, release) {
  if (install(root, release.commit, true).hostSha256 !== release.hostSha256)
    fail("installed-release");
}

// Copies a verified package under ROOT/packages; only a copy that verifies is renamed in place.
function keepPackage(root, packageDir, release) {
  const kept = join(root, "packages", release.commit);
  const same = (dir) => verified(root, dir, release.commit).hostSha256 === release.hostSha256;
  if (existsSync(kept)) {
    if (!same(kept)) fail("package-changed");
    return;
  }
  const partial = `${kept}.partial`;
  rmSync(partial, { recursive: true, force: true });
  cpSync(packageDir, partial, { recursive: true, errorOnExist: true });
  let copied = false;
  try {
    copied = same(partial);
  } finally {
    if (!copied) rmSync(partial, { recursive: true, force: true });
  }
  if (!copied) fail("package-changed");
  renameSync(partial, kept);
  syncDirectory(join(root, "packages"));
}

// ---- PostgreSQL, through the active release's own client ------------------------------------------

// The application database: `crewmunk_test`, or the instance database `crewmunk` only with
// CREWMUNK_ALLOW_INSTANCE_DATABASE=1, exactly as the release's createDatabase(url, true) allows.
function databaseConfig() {
  let url;
  try {
    url = new URL(process.env.CREWMUNK_DATABASE_URL ?? "");
  } catch {
    fail("database-url");
  }
  const optIn = process.env.CREWMUNK_ALLOW_INSTANCE_DATABASE ?? "";
  if (!["", "1"].includes(optIn)) fail("database-url");
  const database = optIn === "1" && url.pathname === "/crewmunk" ? "crewmunk" : "crewmunk_test";
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    url.hostname !== "127.0.0.1" ||
    !url.port ||
    url.pathname !== `/${database}` ||
    !url.username ||
    !url.password ||
    url.search ||
    url.hash
  )
    fail("database-url");
  return {
    url: url.href,
    database,
    host: url.hostname,
    port: Number(url.port),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
  };
}

export class Postgres {
  constructor(root, commit) {
    this.config = databaseConfig();
    this.root = root;
    this.Pool = createRequire(join(root, "releases", commit, "packages/db/package.json"))(
      "pg",
    ).Pool;
  }
  pool(database = this.config.database) {
    const { host, port, user, password } = this.config;
    // UTC: the rollback mirror writes timestamptz rows as text into columns that may have no zone.
    const options = "-c TimeZone=UTC";
    return new this.Pool({ host, port, user, password, database, max: 1, ssl: false, options });
  }
  async query(database, sql, params = []) {
    const pool = this.pool(database);
    try {
      return (await pool.query(sql, params)).rows;
    } finally {
      await pool.end();
    }
  }
  /** Holds the operator lock on `postgres`: the renames of a rollback need the database free. */
  async lock() {
    const pool = this.pool("postgres");
    const client = await pool.connect();
    const { rows } = await client.query("SELECT pg_try_advisory_lock($1) AS locked", [
      operatorLock,
    ]);
    this.control = {
      query: (sql, params) => client.query(sql, params).then(({ rows }) => rows),
      close: async () => {
        client.release();
        await pool.end();
      },
    };
    if (!rows[0].locked) {
      await this.close();
      fail("operator-busy");
    }
  }
  async close() {
    const control = this.control;
    this.control = undefined;
    await control?.close();
  }
  async names() {
    return new Set(
      (await this.control.query("SELECT datname FROM pg_database")).map((r) => r.datname),
    );
  }
  /** Other sessions on `database`, after a grace period for backends of pools just closed. */
  async sessions(database) {
    let connections = 0;
    for (let attempt = 0; attempt < 20; attempt++) {
      [{ connections }] = await this.control.query(
        "SELECT count(*)::int AS connections FROM pg_stat_activity WHERE datname=$1 AND pid<>pg_backend_pid()",
        [database],
      );
      if (!connections) return 0;
      await delay(150);
    }
    return connections;
  }
  async history(database = this.config.database) {
    const [{ table }] = await this.query(
      database,
      "SELECT to_regclass('drizzle.__drizzle_migrations')::text AS table",
    );
    if (!table) return [];
    return (
      await this.query(
        database,
        "SELECT hash, created_at FROM drizzle.__drizzle_migrations ORDER BY created_at, id",
      )
    ).map(({ hash, created_at }) => [hash, Number(created_at)]);
  }
  /** Drain through the release's own maintenance library (E8-LAB-06). */
  async drain(commit, draining) {
    const slot = join(this.root, "releases", commit);
    const { setExecutionDrain, readExecutionDrain } = await import(
      pathToFileURL(join(slot, "apps/api/dist/execution-maintenance.js")).href
    );
    const { createDatabase } = await import(
      pathToFileURL(join(slot, "packages/db/dist/index.js")).href
    );
    const { pool } = createDatabase(this.config.url, this.config.database === "crewmunk");
    try {
      if (draining !== undefined) await setExecutionDrain(pool, draining);
      return await readExecutionDrain(pool);
    } finally {
      await pool.end();
    }
  }
  /** The release migrator's argv: the instance database takes its explicit option. */
  migrator(slot) {
    const script = join(slot, "packages/db/dist/migrate-release.js");
    return this.config.database === "crewmunk" ? [script, "--instance-database"] : [script];
  }
  /** pg_dump or pg_restore, the dump on stdout or stdin (`output`, `input`: open descriptors). */
  tool(name, args, { input = "ignore", output = "pipe" } = {}) {
    const { password } = this.config;
    // The password never appears in the arguments; no other PG* setting is inherited.
    const env = { PGPASSWORD: password, PGSSLMODE: "disable", PGCONNECT_TIMEOUT: "5" };
    const bin = process.env.CREWMUNK_PG_BIN_DIR;
    const vps = composeForm();
    if (!vps && (!bin || !isAbsolute(bin))) fail("pg-bin");
    // The VPS form: the database container's own tools, of its very major; `--env KEY` passes
    // the value from docker's environment, and the dump streams through docker exec.
    const flags = Object.keys(env).flatMap((key) => ["--env", key]);
    const [file, prefix] = vps
      ? ["docker", ["exec", "-i", ...flags, postgresContainer, name]]
      : [join(bin, name), []];
    return execFileSync(file, [...prefix, ...args], {
      env: vps ? { ...dockerEnv(), ...env } : env,
      stdio: [input, output, "pipe"],
      maxBuffer: 64 * 1024 * 1024,
      timeout: 600_000,
    });
  }
  connection(database) {
    const { host, port, user } = this.config;
    return [`--host=${host}`, `--port=${port}`, `--username=${user}`, `--dbname=${database}`];
  }
}

const sameHistory = (left, right) => JSON.stringify(left) === JSON.stringify(right);

// ---- Operator boundaries: services stopped, then started ------------------------------------------

function loopbackOrigin(name, fallback = "") {
  const value = process.env[name] ?? fallback;
  let origin;
  try {
    origin = new URL(value);
  } catch {
    fail("health-origin");
  }
  if (origin.protocol !== "http:" || origin.hostname !== "127.0.0.1" || origin.origin !== value)
    fail("health-origin");
  return origin;
}
const healthOrigin = () => loopbackOrigin("CREWMUNK_API_HEALTH");
// The VPS form's web origin in the pod (infra/vps/origin.Caddyfile listens on :8080).
const webOrigin = () => loopbackOrigin("CREWMUNK_WEB_HEALTH", "http://127.0.0.1:8080");

function probe(path, { port } = healthOrigin()) {
  return new Promise((done) => {
    const request = httpGet({ host: "127.0.0.1", port, path, agent: false, timeout: 3000 }, (r) => {
      r.resume();
      r.once("end", () => done({ status: r.statusCode, headers: r.headers }));
    });
    request.once("timeout", () => request.destroy());
    request.once("error", () => done(null));
  });
}

// The VPS form's own service actions, journaled beside the steps (they never mark one done).
const servicesJournal = (dir, entries, command) => (phase) => {
  const entry = { command, step: "services", phase };
  record(dir, entry);
  entries.push(entry);
  pause(`${command}:services:${phase}`);
};

/** The API and its worker are stopped: nothing answers and no session holds the database. */
async function fence(root, postgres, journal) {
  // `stop` waits for each container to exit (stop_grace_period) and is a no-op when replayed.
  if (composeForm()) {
    compose(root, ["stop", "api", "web"]);
    journal("stopped");
  }
  const connections = await postgres.sessions(postgres.config.database);
  if (connections || (await probe("/readyz"))) throw new Waiting("awaiting-stop", { connections });
}

/** `release` was started: ready, that very commit, its protocol and its schema. */
export async function healthy(root, postgres, release, journal) {
  // The VPS form needs web too: a cut between the two starts, or a web origin that exited,
  // leaves the API serving alone.
  const serving = async () => [
    await probe("/readyz"),
    !composeForm() || (await probe("/", webOrigin()))?.status === 200,
  ];
  let [ready, web] = await serving();
  // The VPS form recreates api and web on ROOT/release (a new container mounts the link's new
  // target) unless both serve and the API runs that very commit; compose waits for their
  // health checks.
  if (composeForm() && (!web || ready?.headers["x-crewmunk-release"] !== release.commit)) {
    const up = ["up", "-d", "--wait", "--wait-timeout", "150", "--no-deps", "--force-recreate"];
    try {
      compose(root, [...up, "api", "web"]);
    } catch (error) {
      // A start that never turns healthy is the operator's to read (compose logs), then rerun.
      if (!(error instanceof Refusal)) throw error;
    }
    journal("started");
    [ready, web] = await serving();
  }
  if (!ready || !web) throw new Waiting("awaiting-start");
  const desktop = await probe("/api/desktop");
  if (
    ready.status !== 200 ||
    desktop?.status !== 204 ||
    desktop.headers["x-crewmunk-desktop-protocol"] !== release.manifest.versions.desktopProtocol
  )
    fail("health");
  // Same schema and protocol on both sides of a code-only update: only the commit tells.
  if (ready.headers["x-crewmunk-release"] !== release.commit) fail("health-release");
  if (!sameHistory(await postgres.history(), expectedHistory(release))) fail("health-schema");
}

// ---- Plans --------------------------------------------------------------------------------------

// plan.json is written once and never changed: it can be read before the operator lock.
function readPlan(root, id) {
  ownedDirectory(root);
  if (!/^[0-9a-f]{64}$/.test(id ?? "")) fail("plan");
  const dir = join(root, "plans", id);
  let bytes;
  try {
    bytes = readFileSync(join(dir, "plan.json"));
  } catch {
    fail("plan");
  }
  if (digest(bytes) !== id) fail("plan-digest");
  return { dir, plan: JSON.parse(bytes) };
}

function loadPlan(root, id) {
  const { dir, plan } = readPlan(root, id);
  return { dir, plan, entries: readJournal(dir) };
}

function otherPlansIdle(root, id) {
  const plans = join(root, "plans");
  for (const other of existsSync(plans) ? readdirSync(plans) : [])
    if (
      other !== id &&
      ["applying", "rolling-back"].includes(planState(readJournal(join(plans, other))))
    )
      fail("update-in-progress");
}

// Runs a journaled step once: "start" before its effect, "done" after it.
async function step(dir, entries, command, name, run) {
  const key = `${command}:${name}`;
  const { done: finishedSteps, started: startedSteps } = progress(entries);
  if (finishedSteps.has(key)) return finishedSteps.get(key);
  const resumed = startedSteps.has(key);
  const started = { command, step: name, phase: "start" };
  record(dir, started);
  entries.push(started);
  const details = (await run(resumed)) ?? {};
  pause(key);
  const finished = { command, step: name, phase: "done", ...details };
  record(dir, finished);
  entries.push(finished);
  return finished;
}

async function init(root, packageDir, trustKey, commit) {
  ownedDirectory(root);
  if (readdirSync(root).length) fail("root-not-empty");
  const pem = readFileSync(trustKey);
  if (createPublicKey(pem).asymmetricKeyType !== "ed25519") fail("trust-key");
  writeFileSync(join(root, "trust.pem"), pem, { mode: 0o600, flag: "wx" });
  for (const name of ["packages", "releases", "plans"])
    mkdirSync(join(root, name), { mode: 0o700 });
  const release = verified(root, packageDir, commit);
  keepPackage(root, packageDir, release);
  install(root, commit, false);
  install(root, commit, true);
  symlinkSync(`releases/${commit}`, join(root, "release"));
  syncDirectory(root);
  return { state: "installed", commit, hostSha256: release.hostSha256 };
}

// Journals are read and written under the operator lock only: another run may be writing them.
// A plan serves only the database it was made for (plan.json, so its digest; a plan from before
// that field was made on crewmunk_test): checked before any connection.
async function locked(root, run, id) {
  ownedDirectory(root);
  const postgres = new Postgres(root, activeCommit(root));
  if (
    id !== undefined &&
    (readPlan(root, id).plan.database ?? "crewmunk_test") !== postgres.config.database
  )
    fail("plan-database");
  if (composeForm()) inPodNamespace(root);
  await postgres.lock();
  try {
    return await run(postgres);
  } finally {
    await postgres.close();
  }
}

const plan = (root, packageDir, commit) =>
  locked(root, (postgres) => planLocked(root, postgres, packageDir, commit));

async function planLocked(root, postgres, packageDir, commit) {
  otherPlansIdle(root);
  const fromCommit = activeCommit(root);
  const from = verified(root, join(root, "packages", fromCommit), fromCommit);
  installedCopy(root, from);
  const to = verified(root, resolve(packageDir), commit);
  const reasons = incompatibilities(from, to);
  if (reasons.length) fail(reasons.join(","));
  // The signed protocol is the one the payload speaks, or the check above proved nothing.
  if (to.announced !== to.manifest.versions.desktopProtocol) fail("desktop-protocol-mismatch");
  if (composeForm()) candidateCompose(root, to.payload);
  const history = await postgres.history();
  if (!sameHistory(history, expectedHistory(from))) fail("database-history");
  keepPackage(root, resolve(packageDir), to);
  const added = to.manifest.migrations.slice(from.manifest.migrations.length);
  const bytes = Buffer.from(
    JSON.stringify({
      format: "crewmunk-update-plan/v1",
      createdAt: new Date().toISOString(),
      database: postgres.config.database,
      from: summary(from),
      to: summary(to),
      added,
      // Forward-only migrations: after one, the way back is the pre-update backup.
      rollback: added.length ? "restore-backup" : "previous-release",
      databaseHistorySha256: digest(JSON.stringify(history)),
    }),
  );
  const id = digest(bytes);
  const dir = join(root, "plans", id);
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(dir, "plan.json"), bytes, { mode: 0o600, flag: "wx" });
  syncDirectory(dir);
  return { state: "planned", plan: id, from: summary(from), to: summary(to), added };
}

// The plan's two releases, re-verified from the kept packages at every run.
function planReleases(root, plan) {
  const from = verified(root, join(root, "packages", plan.from.commit), plan.from.commit);
  const to = verified(root, join(root, "packages", plan.to.commit), plan.to.commit);
  if (from.hostSha256 !== plan.from.hostSha256 || to.hostSha256 !== plan.to.hostSha256)
    fail("package-changed");
  return { from, to };
}

const backupDetails = (entries) => progress(entries).done.get("apply:backup");

// Closes admissions through `commit`'s own library, then waits for the work in flight to finish.
async function drainWork(postgres, commit, label, waiting) {
  await postgres.drain(commit, true);
  pause(label);
  for (const until = Date.now() + 30_000; Date.now() < until; await delay(250)) {
    const drain = await postgres.drain(commit);
    if (drain.state === "drained" && !drain.orphanedWorkflow) return { drain: drain.state };
  }
  waiting("awaiting-drain");
}

const apply = (root, id) => locked(root, (postgres) => applyLocked(root, postgres, id), id);

export async function applyLocked(root, postgres, id) {
  const { dir, plan, entries } = loadPlan(root, id);
  const state = planState(entries);
  if (["rolling-back", "rolled-back", "reopened"].includes(state)) fail("plan-rolled-back");
  if (state === "done")
    return { state, plan: id, backupSha256: backupDetails(entries)?.backupSha256 };
  otherPlansIdle(root, id);
  // The backup would refuse this state root after the drain and the stop: refuse it now.
  if (!progress(entries).done.has("apply:backup")) plainTree(stateRootOf());
  const { from, to } = planReleases(root, plan);
  const active = activeCommit(root);
  if (active !== from.commit && active !== to.commit) fail("plan-stale");
  const history = await postgres.history();
  if (!sameHistory(history, expectedHistory(from)) && !sameHistory(history, expectedHistory(to)))
    fail("database-history");
  if (active === to.commit && !progress(entries).done.has("apply:migrate")) fail("plan-stale");
  const waiting = (state, details) => {
    throw new Waiting(state, {
      plan: id,
      backupSha256: backupDetails(entries)?.backupSha256,
      ...details,
    });
  };
  await step(dir, entries, "apply", "stage", (resumed) => {
    const slot = join(root, "releases", to.commit);
    if (existsSync(slot) && !existsSync(join(slot, ".crewmunk-host-install.json"))) {
      // Half-written by this plan's own killed stage; anything else is the operator's to look at.
      if (!resumed || activeCommit(root) === to.commit) fail("stage-occupied");
      rmSync(slot, { recursive: true, force: true });
    }
    install(root, to.commit, false);
    return { installed: install(root, to.commit, true).status };
  });
  await step(dir, entries, "apply", "drain", () =>
    drainWork(postgres, from.commit, "apply:drain:before-wait", waiting),
  );
  const services = servicesJournal(dir, entries, "apply");
  if (!progress(entries).done.has("apply:switch")) {
    await fence(root, postgres, services).catch((error) => {
      if (error instanceof Waiting) waiting("awaiting-stop", error.details);
      throw error;
    });
  }
  await step(dir, entries, "apply", "backup", async () => {
    // The capture is N's database: nothing has migrated it since the checks above.
    if (!sameHistory(await postgres.history(), expectedHistory(from))) fail("database-history");
    const stateRoot = stateRootOf();
    for (const name of ["backup.dump", "backup.dump.partial", "workflow", "workflow.partial"])
      rmSync(join(dir, name), { recursive: true, force: true });
    // Services stopped: the dump and the state root are one consistent capture.
    captureWorkflow(stateRoot, join(dir, "workflow.partial"));
    const backupAt = new Date().toISOString();
    const partial = join(dir, "backup.dump.partial");
    const marker = await backupMarker(postgres);
    // Logged before the dump: a backup that dies here leaves a marker this id names.
    if (marker.id)
      record(dir, { command: "apply", step: "backup", phase: "marker", backupId: marker.id });
    let dumped;
    try {
      withFile(partial, "wx", (output) => {
        postgres.tool(
          "pg_dump",
          [
            "--format=custom",
            "--no-password",
            // D67: the backup's own session row stays here, so a restore is never "interrupted".
            "--exclude-table-data=public.restore_backup_sessions",
            ...postgres.connection(postgres.config.database),
          ],
          { output },
        );
        fsyncSync(output);
      });
    } catch (error) {
      dumped = error;
    }
    // The dump's own failure is the one reported; the marker's is reported only after a dump.
    await marker.end().catch((error) => {
      if (!dumped) throw error;
    });
    if (dumped) throw dumped;
    withFile(partial, "r", (input) => postgres.tool("pg_restore", ["--list"], { input }));
    pause("apply:backup:before-rename");
    renameSync(join(dir, "backup.dump.partial"), join(dir, "backup.dump"));
    renameSync(join(dir, "workflow.partial"), join(dir, "workflow"));
    syncDirectory(dir);
    return {
      backupSha256: digest(readFileSync(join(dir, "backup.dump"))),
      stateRoot,
      backupAt,
      backupId: marker.id,
    };
  });
  await step(dir, entries, "apply", "migrate", async () => {
    installedCopy(root, to);
    const migrator = spawnSync(
      process.execPath,
      postgres.migrator(join(root, "releases", to.commit)),
      {
        env: { ...childEnv(), CREWMUNK_DATABASE_URL: postgres.config.url },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 600_000,
      },
    );
    if (migrator.status !== 0) fail("migration");
    if (!sameHistory(await postgres.history(), expectedHistory(to))) fail("migration-result");
    return { migrated: JSON.parse(migrator.stdout) };
  });
  await step(dir, entries, "apply", "switch", () => {
    installedCopy(root, to);
    return { switch: switchRelease(root, to.commit, "apply:switch:before-rename") };
  });
  await healthy(root, postgres, to, services).catch((error) => {
    if (error instanceof Waiting) waiting("awaiting-start");
    throw error;
  });
  await step(dir, entries, "apply", "reopen", async () => ({
    admissions: (await postgres.drain(to.commit, false)).state,
  }));
  return { state: "done", plan: id, backupSha256: backupDetails(entries).backupSha256 };
}

// Whether the database has a function: a release before 0067 has no restore quarantine.
const guarded = async (postgres, fn) =>
  (
    await postgres.query(postgres.config.database, "SELECT to_regprocedure($1) IS NOT NULL AS g", [
      fn,
    ])
  )[0].g;

// D67 (contract 2.11, migration 0067): a session of its own holds the backup lock for the whole
// dump and commits the backup's id first, so a restore of this dump finds a marker that nobody
// holds and quarantines itself. A release before 0067 has no marker to write.
async function backupMarker(postgres) {
  if (!(await guarded(postgres, "restore_backup_begin(uuid)"))) return { id: null, end() {} };
  // A database already in quarantine is the operator's to reconcile before it is updated.
  if (await quarantined(postgres)) fail("restore-quarantined");
  const pool = postgres.pool();
  const client = await pool.connect().catch(async (error) => {
    await pool.end();
    throw error;
  });
  const close = async () => {
    client.release();
    await pool.end();
  };
  const id = randomUUID();
  try {
    const [{ begun }] = (await client.query("SELECT restore_backup_begin($1) AS begun", [id])).rows;
    if (!begun) fail("backup-busy");
  } catch (error) {
    await close();
    throw error;
  }
  return {
    id,
    // The cleared marker commits before the lock is released (two statements), then the session
    // ends; a failure here leaves the marker, which quarantines the live database: fail closed.
    async end() {
      let cleared;
      try {
        [{ cleared }] = (await client.query("SELECT restore_backup_end($1) AS cleared", [id])).rows;
        await client.query("SELECT restore_backup_release()");
      } finally {
        await close();
      }
      // Another writer changed the marker during the dump: this backup is not the one it names.
      if (!cleared) fail("backup-marker");
    },
  };
}

const quarantined = async (postgres) =>
  (
    await postgres.query(
      postgres.config.database,
      "SELECT enter_restore_quarantine_if_restored() AS quarantined",
    )
  )[0].quarantined;

// Authority follows the updated database (contract 2.11, COLLAB20): a right present in the backup
// but absent after the update was revoked in between and stays revoked; one granted in between is
// current and is carried. Children first (the order removals take).
const authority = [
  ["workflow_role_assignments", ["project_id", "user_id", "role"]],
  // A sensitive right revoked and granted again after the backup has another grant id there: the
  // copy's row is removed and carried again under a fresh id, so no designation bound to the old
  // one revives (designationCurrent, git-recipes.ts).
  ["project_capabilities", ["project_id", "user_id", "capability"], ["grant_id"]],
  ["project_memberships", ["project_id", "user_id"]],
  ["organization_memberships", ["organization_id", "user_id"]],
];
// Sign-in material follows the updated database: a credential, factor or token revoked, reset or
// changed after the backup comes back neither in its old form nor at all (staging:accounts).
const signIn = ["account", "two_factor", "second_factor_enrolments", "verification"];
// Values the restore would otherwise take back to the backup's: [table, key, columns].
const currentValues = [
  ["user", ["id"], ["two_factor_enabled"]],
  [
    "organization_memberships",
    ["organization_id", "user_id"],
    ["can_create_projects", "can_reconcile_budget"],
  ],
  ["workflow_budget_caps", ["id"], ["limit_micros", "enabled"]],
  ["workflow_budget_bindings", ["id"], ["revoked_at"]],
];
// Carried only where both copies have them, so a rollback to an older release still restores: the
// organisation default cap (0061, D41 point 2) and the formal roles switch (0056, D37).
const optionalValues = [
  ["organizations", ["id"], ["default_cap_cents"]],
  ["projects", ["id"], ["formal_approval_roles"]],
];
// Authority counters only move forward (contract 2.11): votes, designations, gallery mandates and
// capability commands bind them, so where the copy and the updated database differ, each moves
// past both. Only the columns both copies have.
const counters = [
  [
    "workflow_authority_versions",
    ["project_id", "user_id"],
    ["generation", "capability_version", "plan_author_generation", "reviewer_generation"],
  ],
  ["projects", ["id"], ["formal_approval_roles_revision"]],
];
const hasColumn = async (on, [table, , [column]]) =>
  (
    await on.query(
      "SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 AND column_name=$2",
      [table, column],
    )
  ).rowCount > 0;
// What each cap counts, as admission does (sharedCapacity, plan-budget.ts): the committed cents of
// every run and Iris reply bound to it through any binding.
const capSpend = `
  SELECT scopes.id::text AS id, COALESCE(sum(spent.cents), 0)::text AS cents FROM (
    SELECT run.budget_binding_id AS binding, pos.committed_cents AS cents FROM workflow_runs run
    CROSS JOIN LATERAL workflow_run_budget_position(run.id) pos
    WHERE run.budget_binding_id IS NOT NULL
    UNION ALL SELECT budget_binding_id, committed_cents FROM chat_iris_calls) spent
  JOIN workflow_budget_bindings bound ON bound.id = spent.binding
  CROSS JOIN LATERAL (VALUES (bound.organization_cap_id), (bound.project_cap_id),
                             (bound.account_cap_id)) AS scopes(id)
  GROUP BY scopes.id`;

// Work that may have reached the outside (runs, effects, spend, merges): listed by id when
// admitted after the backup, or when changed in place after it (a pull merged, an intent sent),
// since the restore drops it and its requests must not be admitted again unseen.
const effects = [
  "workflow_runs",
  "workflow_effect_intents",
  "workflow_effect_envelopes",
  "workflow_reservations",
  "workflow_run_budget_reconciliations",
  "chat_iris_calls",
  "github_publications",
  "github_request_pulls",
  "github_pr_advice",
  "project_pilot_operations",
];

async function postBackupWork(updated, pool, kept, backupAt) {
  const rows = {};
  const changed = {};
  const columns = async (on, table) =>
    (
      await on.query(
        "SELECT coalesce(array_agg(attname::text), '{}') AS names FROM pg_attribute WHERE attrelid = to_regclass($1) AND attnum > 0 AND NOT attisdropped",
        [`public.${table}`],
      )
    ).rows[0].names;
  for (const table of effects) {
    const key = (
      await updated.query(
        `SELECT a.attname FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
         WHERE i.indrelid = to_regclass($1) AND i.indisprimary ORDER BY array_position(i.indkey::int2[], a.attnum)`,
        [`public.${table}`],
      )
    ).rows.map(({ attname }) => attname);
    if (!key.length) continue;
    const restoredColumns = kept.has(table) ? await columns(pool, table) : [];
    const shared = (await columns(updated, table)).filter((name) => restoredColumns.includes(name));
    // Each row's key, then a digest of the columns both copies have (both sessions in UTC).
    const select = {
      text: `SELECT ${key.map((k) => `${k}::text`).join(", ")},
        md5((SELECT jsonb_object_agg(key, value) FROM jsonb_each(to_jsonb(t)) WHERE key = ANY($1::text[]))::text)
        FROM "${table}" t ORDER BY ${key.map((_, i) => i + 1).join(", ")}`,
      values: [shared],
      rowMode: "array",
    };
    const before = new Map(
      kept.has(table)
        ? (await pool.query(select)).rows.map((row) => [
            JSON.stringify(row.slice(0, -1)),
            row.at(-1),
          ])
        : [],
    );
    rows[table] = [];
    changed[table] = [];
    for (const row of (await updated.query(select)).rows) {
      const id = row.slice(0, -1);
      const restored = before.get(JSON.stringify(id));
      if (restored === undefined) rows[table].push(id);
      else if (restored !== row.at(-1)) changed[table].push(id);
    }
  }
  const requests = (
    await updated.query(
      "SELECT DISTINCT request_id::text AS id FROM workflow_runs WHERE id::text = ANY($1::text[]) ORDER BY 1",
      [(rows.workflow_runs ?? []).map(([id]) => id)],
    )
  ).rows.map(({ id }) => id);
  const listed = { backupAt, rows, changed, requests };
  return { ...listed, acknowledgement: digest(JSON.stringify(listed)) };
}

// Inserts each row on its own: one the restored copy cannot hold, its user, project or organisation
// created after the backup (23503) or a value N's schema refuses (23514), does not exist in N. It
// is skipped and reported by key, fail closed, instead of aborting the reconcile on every rerun.
async function carryRows(client, table, rows, keys) {
  let added = 0;
  const skipped = [];
  for (const r of rows) {
    await client.query("SAVEPOINT carried_row");
    try {
      await client.query(
        `INSERT INTO ${table} SELECT (jsonb_populate_record(NULL::${table}, $1::jsonb)).*`,
        [r],
      );
      await client.query("RELEASE SAVEPOINT carried_row");
      added++;
    } catch (error) {
      if (!["23503", "23514"].includes(error?.code)) throw error;
      await client.query("ROLLBACK TO SAVEPOINT carried_row");
      skipped.push({
        table,
        key: Object.fromEntries(keys.map((k) => [k, r[k]])),
        code: error.code,
      });
    }
  }
  return { added, skipped };
}

async function reconcile(postgres, restored, backupAt) {
  const updated = postgres.pool();
  const pool = postgres.pool(restored);
  const tables = async (on) =>
    (
      await on.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename")
    ).rows.map(({ tablename }) => tablename);
  const count = async (on, table) =>
    (await on.query(`SELECT count(*)::int AS n FROM "${table}"`)).rows[0].n;
  // The documented loss window: what was written after the backup, kept aside for reconciliation.
  const window = [];
  const current = new Map();
  const mirrored = new Map();
  try {
    const kept = new Set(await tables(pool));
    const present = await tables(updated);
    for (const table of present) {
      const after = await count(updated, table);
      const before = kept.has(table) ? await count(pool, table) : null;
      if (after !== before) window.push({ table, after, restored: before });
    }
    for (const [table, keys, same = []] of authority) {
      const columns = [...keys, ...same];
      const { rows } = await updated.query(
        `SELECT ${columns.map((k) => `${k}::text`).join(",")} FROM ${table}`,
      );
      current.set(
        table,
        rows.map((row) => columns.map((k) => row[k])),
      );
    }
    const json = async (sql) => JSON.stringify((await updated.query(sql)).rows.map(({ r }) => r));
    // The rights themselves, whole rows, so a grant made after the backup is carried too (a
    // sensitive one takes a fresh grant id from the copy's own trigger, 0014).
    const granted = new Map();
    for (const [table] of authority)
      granted.set(table, await json(`SELECT to_jsonb(t) AS r FROM ${table} t`));
    for (const table of signIn)
      mirrored.set(table, await json(`SELECT to_jsonb(t) AS r FROM "${table}" t`));
    const both = async (value) =>
      (await hasColumn(pool, value)) && (await hasColumn(updated, value));
    const carried = [...currentValues];
    for (const value of optionalValues) if (await both(value)) carried.push(value);
    for (const [table, key, columns] of carried) {
      const fields = [...key, ...columns].map((c) => `'${c}', ${c}`).join(", ");
      mirrored.set(table, await json(`SELECT jsonb_build_object(${fields}) AS r FROM "${table}"`));
    }
    const forward = [];
    for (const [table, key, columns] of counters) {
      const present = [];
      for (const column of columns) if (await both([table, key, [column]])) present.push(column);
      const fields = [...key, ...present].map((c) => `'${c}', ${c}`).join(", ");
      if (present.length)
        forward.push([
          table,
          key,
          present,
          await json(`SELECT jsonb_build_object(${fields}) AS r FROM "${table}"`),
        ]);
    }
    const history = await json("SELECT to_jsonb(t) AS r FROM workflow_role_history t");
    const pending = (
      await updated.query(
        "SELECT id::text FROM invitations WHERE accepted_at IS NULL AND revoked_at IS NULL",
      )
    ).rows.map(({ id }) => id);
    // D32 personal memory follows the updated database: a note forgotten after the backup stays
    // forgotten, an edit stays, and each memory row keeps its switch and its barrier.
    const memory = {};
    for (const table of ["chat_memory_notes", "chat_memory_state"])
      if (kept.has(table) && present.includes(table))
        memory[table] = await json(`SELECT to_jsonb(t) AS r FROM "${table}" t`);
    const postBackup = await postBackupWork(updated, pool, kept, backupAt);
    // Spend the restore drops still happened: each cap keeps room for it no more (D14, D25).
    const before = new Map((await pool.query(capSpend)).rows.map(({ id, cents }) => [id, cents]));
    const dropped = (await updated.query(capSpend)).rows.flatMap(({ id, cents }) => {
      const extra = BigInt(cents) - BigInt(before.get(id) ?? 0);
      return extra > 0n ? [[id, String(extra)]] : [];
    });
    await updated.end();
    // One transaction on the restored copy; the database's own triggers move the generations.
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const reconciled = [];
      for (const [table, keys, same = []] of authority) {
        const match = [...keys, ...same]
          .map((k, i) => `r->>${i} IS NOT DISTINCT FROM t.${k}::text`)
          .join(" AND ");
        const { rowCount } = await client.query(
          `DELETE FROM ${table} t WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements($1::jsonb) r WHERE ${match})`,
          [JSON.stringify(current.get(table))],
        );
        reconciled.push({ table, rows: rowCount });
      }
      // Rights granted after the backup are current too (COLLAB20): carried parents first, each
      // row on its own (carryRows), one whose member, project, organisation or granting user the
      // copy lacks, or whose capability or role N's schema does not know, skipped and reported.
      for (const [table, keys] of [...authority].reverse()) {
        const match = keys.map((k) => `t.${k}::text = r->>'${k}'`).join(" AND ");
        const { rows: missing } = await client.query(
          `SELECT r FROM jsonb_array_elements($1::jsonb) r
           WHERE NOT EXISTS (SELECT 1 FROM ${table} t WHERE ${match})`,
          [granted.get(table)],
        );
        Object.assign(
          reconciled.find((entry) => entry.table === table),
          await carryRows(
            client,
            table,
            missing.map(({ r }) => r),
            keys,
          ),
        );
      }
      // A role's change count binds the gallery's mandates (CLR-B14): the copy takes the changes
      // made after the backup, each on its own (carryRows), so the count never goes back. Any
      // change it could not take (its author or target created after the backup, or an action
      // N's schema refuses) removes the role it counts, fail closed; each removed role is listed.
      const { rows: changes } = await client.query(
        `SELECT r FROM jsonb_array_elements($1::jsonb) r
         WHERE NOT EXISTS (SELECT 1 FROM workflow_role_history t WHERE t.id::text = r->>'id')`,
        [history],
      );
      const carriedChanges = await carryRows(
        client,
        "workflow_role_history",
        changes.map(({ r }) => r),
        ["id", "project_id", "target_id", "role"],
      );
      const { rows: removedRoles } = await client.query(
        `DELETE FROM workflow_role_assignments a USING jsonb_populate_recordset(NULL::workflow_role_history, $1::jsonb) s
         WHERE a.project_id = s.project_id AND a.user_id = s.target_id AND a.role = s.role
           AND NOT EXISTS (SELECT 1 FROM workflow_role_history t WHERE t.id = s.id)
         RETURNING a.project_id::text AS project_id, a.user_id, a.role`,
        [history],
      );
      reconciled.push({ table: "workflow_role_history", ...carriedChanges, removedRoles });
      for (const table of signIn) {
        // Rows the update no longer has as they are, then the update's rows the copy lacks.
        const { rowCount: removed } = await client.query(
          `DELETE FROM "${table}" t WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements($1::jsonb) r WHERE r = to_jsonb(t))`,
          [mirrored.get(table)],
        );
        const { rowCount: replaced } = await client.query(
          `INSERT INTO "${table}" SELECT (jsonb_populate_record(NULL::"${table}", r)).* FROM jsonb_array_elements($1::jsonb) r
           WHERE NOT EXISTS (SELECT 1 FROM "${table}" t WHERE to_jsonb(t) = r)
             AND (NOT r ? 'user_id' OR EXISTS (SELECT 1 FROM "user" u WHERE u.id = r->>'user_id'))`,
          [mirrored.get(table)],
        );
        reconciled.push({ table, rows: removed, replaced });
      }
      for (const [table, key, columns] of carried) {
        const list = (alias) => columns.map((c) => `${alias}.${c}`).join(", ");
        const { rowCount } = await client.query(
          `UPDATE "${table}" t SET ${columns.map((c) => `${c} = s.${c}`).join(", ")}
           FROM (SELECT (jsonb_populate_record(NULL::"${table}", r)).* FROM jsonb_array_elements($1::jsonb) r) s
           WHERE ${key.map((k) => `t.${k} = s.${k}`).join(" AND ")}
             AND (${list("t")}) IS DISTINCT FROM (${list("s")})`,
          [mirrored.get(table)],
        );
        reconciled.push({ table, rows: rowCount });
      }
      for (const [table, key, columns, values] of forward) {
        const list = (alias) => columns.map((c) => `${alias}.${c}`).join(", ");
        const { rowCount } = await client.query(
          `UPDATE "${table}" t SET ${columns
            .map(
              (c) =>
                `${c} = CASE WHEN t.${c} = s.${c} THEN t.${c} ELSE greatest(t.${c}, s.${c}) + 1 END`,
            )
            .join(", ")}
           FROM (SELECT (jsonb_populate_record(NULL::"${table}", r)).* FROM jsonb_array_elements($1::jsonb) r) s
           WHERE ${key.map((k) => `t.${k} = s.${k}`).join(" AND ")}
             AND (${list("t")}) IS DISTINCT FROM (${list("s")})`,
          [values],
        );
        reconciled.push({ table, rows: rowCount, moved: columns });
      }
      const { rowCount: lowered } = await client.query(
        `UPDATE workflow_budget_caps cap SET limit_micros = greatest(cap.limit_micros - d.cents * 10000, 0)
         FROM (SELECT r->>0 AS id, (r->>1)::bigint AS cents FROM jsonb_array_elements($1::jsonb) r) d
         WHERE cap.id::text = d.id`,
        [JSON.stringify(dropped)],
      );
      reconciled.push({
        table: "workflow_budget_caps",
        rows: lowered,
        droppedSpendCents: Object.fromEntries(dropped),
      });
      if (memory.chat_memory_notes) {
        const { rowCount: forgotten } = await client.query(
          `DELETE FROM chat_memory_notes t WHERE NOT EXISTS
             (SELECT 1 FROM jsonb_array_elements($1::jsonb) r WHERE r->>'id' = t.id::text)`,
          [memory.chat_memory_notes],
        );
        const { rowCount: edited } = await client.query(
          `UPDATE chat_memory_notes t SET text = s.text, updated_at = s.updated_at
           FROM jsonb_populate_recordset(NULL::chat_memory_notes, $1::jsonb) s
           WHERE t.id = s.id AND (t.text, t.updated_at) IS DISTINCT FROM (s.text, s.updated_at)`,
          [memory.chat_memory_notes],
        );
        reconciled.push({ table: "chat_memory_notes", rows: forgotten, edited });
      }
      if (memory.chat_memory_state) {
        // The cursor and the barrier only move forward (the table's guard): the later of the two.
        const { rowCount: moved } = await client.query(
          `UPDATE chat_memory_state t SET learning = s.learning, updated_at = s.updated_at,
             read_to = greatest(t.read_to, s.read_to), forgot_at = greatest(t.forgot_at, s.forgot_at)
           FROM jsonb_populate_recordset(NULL::chat_memory_state, $1::jsonb) s
           WHERE t.project_id = s.project_id AND t.owner_id = s.owner_id
             AND (t.learning, t.read_to, t.forgot_at, t.updated_at) IS DISTINCT FROM
               (s.learning, greatest(t.read_to, s.read_to), greatest(t.forgot_at, s.forgot_at), s.updated_at)`,
          [memory.chat_memory_state],
        );
        const { rowCount: added } = await client.query(
          `INSERT INTO chat_memory_state SELECT s.* FROM jsonb_populate_recordset(NULL::chat_memory_state, $1::jsonb) s
           WHERE NOT EXISTS (SELECT 1 FROM chat_memory_state t WHERE t.project_id = s.project_id AND t.owner_id = s.owner_id)
             AND EXISTS (SELECT 1 FROM projects p WHERE p.id = s.project_id)
             AND EXISTS (SELECT 1 FROM "user" u WHERE u.id = s.owner_id)`,
          [memory.chat_memory_state],
        );
        reconciled.push({ table: "chat_memory_state", rows: moved, added });
      }
      // An invitation accepted, revoked or gone after the backup can no longer be redeemed.
      const { rowCount: invitations } = await client.query(
        "UPDATE invitations SET revoked_at = clock_timestamp() WHERE accepted_at IS NULL AND revoked_at IS NULL AND NOT (id::text = ANY($1::text[]))",
        [pending],
      );
      reconciled.push({ table: "invitations", rows: invitations });
      // A fresh epoch: every session issued before the restore signs in again.
      const { rowCount: sessions } = await client.query("DELETE FROM session");
      reconciled.push({ table: "session", rows: sessions });
      await client.query("UPDATE execution_maintenance SET draining=true WHERE singleton");
      await client.query("COMMIT");
      return { window, reconciled, postBackup };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  } finally {
    if (!updated.ending) await updated.end();
    await pool.end();
  }
}

// The workflow state root belongs to the API's uid (read-write in its container on the VPS) while
// the updater may run as root: a link there could send a copy, a move or a chown to any host
// path, and a FIFO would hang or crash a copy. Only a real directory, with no link on its path,
// is ever used, and only plain trees (directories and regular files) are copied. The services
// are stopped at both steps, so nothing changes the tree between the check and the copy.
function realDirectory(path) {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory() || realpathSync(path) !== path)
    fail("workflow-state-root");
}

function plainTree(path) {
  realDirectory(path);
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }))
      if (entry.isDirectory()) walk(join(dir, entry.name));
      else if (!entry.isFile()) fail("workflow-state-root");
  };
  walk(path);
}

function stateRootOf() {
  const stateRoot = process.env.CREWMUNK_WORKFLOW_STATE_ROOT;
  if (!stateRoot || !isAbsolute(stateRoot)) fail("workflow-state-root");
  return stateRoot;
}

/** The backup's copy of the workflow state root. */
export function captureWorkflow(stateRoot, target) {
  plainTree(stateRoot);
  cpSync(stateRoot, target, { recursive: true });
}

/** The rollback's files step: the state root's entries aside, then the backup's copied back. */
export function restoreWorkflow(dir, entries, stateRoot) {
  // The entries moved aside may be anything (a rename never follows a link); the copy may not.
  realDirectory(stateRoot);
  plainTree(join(dir, "workflow"));
  const after = join(dir, "workflow-after");
  if (!entries.some((e) => e.command === "rollback" && e.step === "files" && e.phase === "aside")) {
    mkdirSync(after, { recursive: true, mode: 0o700 });
    for (const name of readdirSync(stateRoot)) renameSync(join(stateRoot, name), join(after, name));
    syncDirectory(after);
    const aside = { command: "rollback", step: "files", phase: "aside" };
    record(dir, aside);
    entries.push(aside);
  }
  pause("rollback:files:after-aside");
  // Anything here now is a partial copy of the backup from a killed run.
  for (const name of readdirSync(stateRoot)) rmSync(join(stateRoot, name), { recursive: true });
  for (const name of readdirSync(join(dir, "workflow")))
    cpSync(join(dir, "workflow", name), join(stateRoot, name), {
      recursive: true,
      errorOnExist: true,
    });
  // A copy belongs to the updater (root on the VPS); the API requires its own uid there.
  const { uid, gid } = lstatSync(stateRoot);
  if (uid !== process.getuid())
    for (const name of readdirSync(stateRoot)) chownTree(join(stateRoot, name), uid, gid);
  syncDirectory(stateRoot);
  return { stateRoot, kept: after };
}

const rollback = (root, id) => locked(root, (postgres) => rollbackLocked(root, postgres, id), id);

export async function rollbackLocked(root, postgres, id) {
  const { dir, plan, entries } = loadPlan(root, id);
  const state = planState(entries);
  const details = () => {
    const { done } = progress(entries);
    return {
      plan: id,
      aside: done.get("rollback:swap")?.aside,
      window: done.get("rollback:reconcile")?.window,
      reconciled: done.get("rollback:reconcile")?.reconciled,
      postBackup: done.get("rollback:reconcile")?.postBackup,
    };
  };
  if (state === "planned") fail("nothing-to-roll-back");
  if (state === "rolled-back" || state === "reopened") return { state, ...details() };
  otherPlansIdle(root, id);
  // A code-only update is undone by the link alone: restoring would discard every later write.
  const migrated = plan.added.length > 0 && progress(entries).started.has("apply:migrate");
  // The files step would refuse these after the database swap, the plan stuck between two
  // releases: refuse them before the drain, the stop and the restore.
  if (migrated && !progress(entries).done.has("rollback:files")) {
    realDirectory(backupDetails(entries)?.stateRoot ?? "");
    plainTree(join(dir, "workflow"));
  }
  const { from, to } = planReleases(root, plan);
  const active = activeCommit(root);
  if (active !== from.commit && active !== to.commit) fail("plan-stale");
  const short = id.slice(0, 8);
  const appDatabase = postgres.config.database;
  const restored = `${appDatabase}_restore_${short}`;
  const aside = `${appDatabase}_after_${short}`;
  // Before the drain the service never changed: only the staged copy exists, and it is kept.
  const drained = progress(entries).started.has("apply:drain");
  // Admissions close again (apply reopened them) before the services are asked to stop.
  if (drained)
    await step(dir, entries, "rollback", "drain", () =>
      drainWork(postgres, active, "rollback:drain:before-wait", (state) => {
        throw new Waiting(state, { plan: id });
      }),
    );
  const services = servicesJournal(dir, entries, "rollback");
  if (drained && !progress(entries).done.has("rollback:switch")) {
    await fence(root, postgres, services).catch((error) => {
      if (error instanceof Waiting)
        throw new Waiting("awaiting-stop", { ...error.details, plan: id });
      throw error;
    });
  }
  await step(dir, entries, "rollback", "begin", () => ({ migrated }));
  if (migrated) {
    await step(dir, entries, "rollback", "restore", async () => {
      const backup = backupDetails(entries);
      if (!backup || digest(readFileSync(join(dir, "backup.dump"))) !== backup.backupSha256)
        fail("backup-digest");
      const names = await postgres.names();
      // After the swap the original name already holds the restore.
      if (!names.has(appDatabase)) fail("database-missing");
      const [{ owner }] = await postgres.control.query(
        "SELECT quote_ident(pg_get_userbyid(datdba)) AS owner FROM pg_database WHERE datname=$1",
        [appDatabase],
      );
      // This plan's own scratch copy; a killed run's backend may still hold it.
      await postgres.control.query(`DROP DATABASE IF EXISTS ${restored} WITH (FORCE)`);
      await postgres.control.query(`CREATE DATABASE ${restored} OWNER ${owner} TEMPLATE template0`);
      withFile(join(dir, "backup.dump"), "r", (input) =>
        postgres.tool(
          "pg_restore",
          [
            "--single-transaction",
            "--exit-on-error",
            "--no-password",
            ...postgres.connection(restored),
          ],
          { input },
        ),
      );
      if (!sameHistory(await postgres.history(restored), expectedHistory(from)))
        fail("restore-history");
      return { restored };
    });
    await step(dir, entries, "rollback", "reconcile", () =>
      reconcile(postgres, restored, backupDetails(entries).backupAt),
    );
    await step(dir, entries, "rollback", "swap", async () => {
      // A rename needs the database free of every session, this run's closed pools included.
      const rename = async (name, to) => {
        if (await postgres.sessions(name)) fail("database-busy");
        await postgres.control.query(`ALTER DATABASE ${name} RENAME TO ${to}`);
      };
      let names = await postgres.names();
      if (names.has(appDatabase) && names.has(restored)) {
        if (names.has(aside)) fail("aside-exists");
        await rename(appDatabase, aside);
      }
      pause("rollback:swap:between-renames");
      names = await postgres.names();
      if (!names.has(appDatabase) && names.has(restored)) await rename(restored, appDatabase);
      names = await postgres.names();
      if (!names.has(appDatabase) || !names.has(aside) || names.has(restored)) fail("swap");
      // The copy kept aside is evidence, never a second authority: none of its sessions stays
      // valid and it opens read-only (COLLAB20-AUTHORITY-01). READ WRITE: a rerun finds it fenced.
      await postgres.query(aside, "BEGIN READ WRITE; DELETE FROM session; COMMIT");
      await postgres.control.query(
        `ALTER DATABASE ${aside} SET default_transaction_read_only = on`,
      );
      if (!sameHistory(await postgres.history(), expectedHistory(from))) fail("swap-history");
      return { aside };
    });
    await step(dir, entries, "rollback", "files", () =>
      restoreWorkflow(dir, entries, backupDetails(entries).stateRoot),
    );
  }
  await step(dir, entries, "rollback", "switch", () => {
    installedCopy(root, from);
    return { switch: switchRelease(root, from.commit, "rollback:switch:before-rename") };
  });
  await step(dir, entries, "rollback", "health", async () => {
    await healthy(root, postgres, from, services).catch((error) => {
      if (error instanceof Waiting) throw new Waiting("awaiting-start", details());
      throw error;
    });
    // Quarantine (contract 2.11): admissions stay closed until the operator runs reopen.
    if (drained && (await postgres.drain(from.commit)).state === "open") fail("rollback-open");
  });
  return { state: "rolled-back", ...details() };
}

const reopen = (root, id, acknowledgement) =>
  locked(root, (postgres) => reopenLocked(root, postgres, id, acknowledgement), id);

async function reopenLocked(root, postgres, id, acknowledgement) {
  const { dir, plan, entries } = loadPlan(root, id);
  const state = planState(entries);
  if (state === "reopened") return { state, plan: id };
  if (state !== "rolled-back") fail("not-rolled-back");
  // The operator has looked at what the restore dropped (rollback's postBackup) before reopening.
  const postBackup = progress(entries).done.get("rollback:reconcile")?.postBackup;
  const listed = [postBackup?.rows, postBackup?.changed].some((group) =>
    Object.values(group ?? {}).some((rows) => rows.length),
  );
  if ((listed || acknowledgement !== undefined) && acknowledgement !== postBackup?.acknowledgement)
    fail("post-backup-unacknowledged");
  const { from } = planReleases(root, plan);
  if (activeCommit(root) !== from.commit) fail("plan-stale");
  // D67: a restored copy stays quarantined until the operator's restore-reconcile.js resumes it.
  if (
    (await guarded(postgres, "enter_restore_quarantine_if_restored()")) &&
    (await quarantined(postgres))
  )
    fail("restore-quarantined");
  await healthy(root, postgres, from, servicesJournal(dir, entries, "reopen"));
  await step(dir, entries, "reopen", "reopen", async () => ({
    admissions: (await postgres.drain(from.commit, false)).state,
    acknowledged: listed ? acknowledgement : undefined,
  }));
  return { state: "reopened", plan: id };
}

function status(root) {
  ownedDirectory(root);
  const plans = join(root, "plans");
  return {
    active: activeCommit(root),
    plans: readdirSync(plans)
      .sort()
      .map((id) => ({ plan: id, state: planState(readJournal(join(plans, id))) })),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, root, ...args] = process.argv.slice(2);
  const commands = {
    init: [[3], init],
    plan: [[2], plan],
    apply: [[1], apply],
    rollback: [[1], rollback],
    reopen: [[1, 2], reopen],
    status: [[0], status],
  };
  try {
    const [arity, run] = commands[command] ?? [];
    if (!run || !root || !arity.includes(args.length)) fail("usage");
    const result = await run(resolve(root), ...args);
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    if (error instanceof Waiting) {
      process.stdout.write(`${JSON.stringify(error.details)}\n`);
      process.exitCode = 3;
    } else {
      // Never the message of an unexpected error: it may quote a connection string.
      const code =
        error instanceof Refusal ? error.code : `internal (${error?.code ?? error?.name})`;
      console.error(`update refused: ${code}`);
      if (process.env.CREWMUNK_UPDATE_DEBUG === "1") console.error(error?.stack);
      process.exitCode = 1;
    }
  }
}
