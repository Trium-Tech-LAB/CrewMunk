// P5 (R10, COLLAB20): the server release (API, in-process worker, web bundle, migrations) updated
// N → N+1 on this Mac through infra/update-host-release.mjs, with signed test artefacts, refusals
// before any change, a kill at each step, and a rollback by restore of the pre-update backup.
// Prerequisites: `pnpm build`, and PostgreSQL 18 from `node apps/desktop/fetch-runtime.mjs` (or
// CREWMUNK_PG_BIN_DIR naming initdb, pg_ctl, postgres, pg_dump and pg_restore). No container and
// no network beyond loopback. The signing keys are generated in memory; only the public half of
// the trusted one is written, in the lab directory, which is removed at the end.
// COLLAB20: three clients and one attempt pinned before each of the update and the rollback, with
// tagged checks evaluated even when another fails. `--collab20` stops after the first rollback.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { once } from "node:events";
import {
  constants,
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { createRequire } from "node:module";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setExecutionDrain } from "../../apps/api/dist/execution-maintenance.js";
import { createFixture, createFixtureBootstrap } from "../../apps/api/dist/fixture.js";
import { issueEnrolmentCode } from "../../apps/api/dist/second-factor.js";
import { createDatabase } from "../../packages/db/dist/index.js";
import { WORKFLOW_QUEUE, WORKFLOW_QUEUE_SCHEMA } from "../../packages/domain/dist/index.js";
import { totp } from "../e1/totp.mjs";
import {
  executeWorkflowWitness,
  observeWorkflowReceipt,
  prepareWorkflowWitness,
} from "./workflow-witness.mjs";

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const updaterScript = join(ROOT, "infra/update-host-release.mjs");
const { Pool } = createRequire(join(ROOT, "packages/db/package.json"))("pg");
// The PostgreSQL image digest the host installer pins for recipe releases.
const postgresImage = "sha256:41fc5342eefba6cc2ccda736aaf034bbbb7c3df0fdb81516eba1ba33f360162c";
const migrationsPath = "packages/db/migrations";
const journalPath = `${migrationsPath}/meta/_journal.json`;
const webOrigin = "https://p5.crewmunk.test";
const appDatabase = "crewmunk_test";
const pgBin =
  process.env.CREWMUNK_PG_BIN_DIR ??
  join(ROOT, ".cache/desktop-runtime/extract/aarch64-apple-darwin/postgres/pgsql/bin");
const baseEnv = Object.fromEntries(
  ["PATH", "HOME", "TMPDIR", "LANG"].flatMap((key) =>
    process.env[key] === undefined ? [] : [[key, process.env[key]]],
  ),
);
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const args = process.argv.slice(2);
const focused = args.length === 1 && args[0] === "--collab20";
if (args.length && !focused) {
  console.error("Usage: node quality/e8/p5-update-local.mjs [--collab20]");
  process.exit(1);
}
const report = { control: "P5-UPDATE-LOCAL", scope: "LOCAL", status: "FAIL", checks: {} };
const passed = (name, value = true) => {
  report.checks[name] = value;
};
let phase = "preflight";

// ---- Lab, PostgreSQL 18 and the HTTP surface -------------------------------------------------

const lab = realpathSync(mkdtempSync(join(tmpdir(), "crewmunk-p5-")));
const state = join(lab, "state");
const packagesRoot = join(lab, "packages");
const workflowRoot = join(lab, "workflow");
const pgData = join(lab, "pg18");
const pgPassword = randomBytes(24).toString("hex");
let pgPort;
let apiPort;
let apiOrigin;
let dbUrl;
let api;
let webServer;
let webPort;

async function freePort() {
  const server = createNetServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((done) => server.close(done));
  return port;
}

async function portIsFree(port) {
  const server = createNetServer();
  try {
    server.listen(port, "127.0.0.1");
    await once(server, "listening");
    return true;
  } catch {
    return false;
  } finally {
    await new Promise((done) => server.close(() => done()));
  }
}

function pg(database) {
  return new Pool({
    host: "127.0.0.1",
    port: pgPort,
    user: "crewmunk",
    password: pgPassword,
    database,
    max: 2,
  });
}

async function query(database, sql, params = []) {
  const pool = pg(database);
  try {
    return (await pool.query(sql, params)).rows;
  } finally {
    await pool.end();
  }
}

async function databases() {
  return (await query("postgres", "SELECT datname FROM pg_database ORDER BY datname")).map(
    ({ datname }) => datname,
  );
}

// The migration history of the application database, or null while a rollback has it renamed.
async function history() {
  if (!(await databases()).includes(appDatabase)) return null;
  return (
    await query(
      appDatabase,
      "SELECT hash, created_at FROM drizzle.__drizzle_migrations ORDER BY created_at, id",
    )
  ).map(({ hash, created_at }) => [hash, Number(created_at)]);
}

async function startPostgres() {
  for (const tool of ["initdb", "pg_ctl", "postgres", "pg_dump", "pg_restore"])
    assert.ok(existsSync(join(pgBin, tool)), `PostgreSQL 18 tool missing: ${tool}`);
  assert.match(execFileSync(join(pgBin, "postgres"), ["--version"], { encoding: "utf8" }), / 18\./);
  const secret = join(lab, "pg.secret");
  writeFileSync(secret, pgPassword, { mode: 0o600 });
  execFileSync(join(pgBin, "initdb"), [
    "-D",
    pgData,
    "-U",
    "crewmunk",
    `--pwfile=${secret}`,
    "--auth=scram-sha-256",
    "-E",
    "UTF8",
    "--locale=C",
  ]);
  rmSync(secret);
  pgPort = await freePort();
  execFileSync(join(pgBin, "pg_ctl"), [
    "-D",
    pgData,
    "-w",
    "-l",
    join(lab, "postgres.log"),
    "-o",
    // UTC as in the PostgreSQL 18 image: better-auth's `timestamp` columns hold UTC wall times.
    `-c listen_addresses=127.0.0.1 -c port=${pgPort} -c unix_socket_directories= -c lc_messages=C -c timezone=UTC`,
    "start",
  ]);
  await query("postgres", `CREATE DATABASE ${appDatabase}`);
  dbUrl = `postgresql://crewmunk:${pgPassword}@127.0.0.1:${pgPort}/${appDatabase}`;
}

function stopPostgres() {
  if (existsSync(join(pgData, "postmaster.pid")))
    execFileSync(join(pgBin, "pg_ctl"), ["-D", pgData, "-m", "fast", "-w", "stop"]);
}

// Stands in for Caddy: every request reads the web bundle through the active release path.
async function startWeb() {
  webServer = createServer((request, response) => {
    const path = request.url === "/" ? "/index.html" : (request.url ?? "");
    if (!/^\/[A-Za-z0-9_./-]+$/.test(path) || path.includes("..")) {
      response.writeHead(400).end();
      return;
    }
    try {
      response.writeHead(200).end(readFileSync(join(state, "release/apps/web/dist", path)));
    } catch {
      response.writeHead(404).end();
    }
  });
  webServer.listen(0, "127.0.0.1");
  await once(webServer, "listening");
  webPort = webServer.address().port;
}

// `representation`: the project representation a client sends (3 current web, 2 API, none N-1).
function call(port, method, path, { cookie = "", body, origin = webOrigin, representation } = {}) {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((done, fail) => {
    const request = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method,
        path,
        agent: false,
        signal: AbortSignal.timeout(15_000),
        headers: {
          host: "p5.crewmunk.test",
          origin,
          "x-crewmunk-csrf": "1",
          ...(cookie && { cookie }),
          ...(representation && { "x-crewmunk-project-representation": representation }),
          ...(payload && {
            "content-type": "application/json",
            "content-length": String(Buffer.byteLength(payload)),
          }),
        },
      },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.once("error", fail);
        response.once("end", () => {
          const bytes = Buffer.concat(chunks);
          let json;
          try {
            json = JSON.parse(bytes.toString("utf8"));
          } catch {}
          done({ status: response.statusCode, headers: response.headers, bytes, json });
        });
      },
    );
    request.once("error", fail);
    request.end(payload);
  });
}

const apiCall = (method, path, options) => call(apiPort, method, path, options);

async function request(method, path, { cookie, expect = 200, body, representation } = {}) {
  const response = await apiCall(method, path, { cookie, body, representation });
  assert.equal(
    response.status,
    expect,
    `${method} ${path}: ${response.status} ${response.bytes.toString("utf8").slice(0, 200)}`,
  );
  return { json: response.json, headers: response.headers };
}

// ---- The API of the active release ------------------------------------------------------------

function apiEnv() {
  return {
    ...baseEnv,
    NODE_ENV: "production",
    PORT: String(apiPort),
    CREWMUNK_DATABASE_URL: dbUrl,
    CREWMUNK_AUTH_SECRET: authSecret,
    CREWMUNK_API_ORIGIN: apiOrigin,
    CREWMUNK_WEB_ORIGIN: webOrigin,
    CREWMUNK_WEB_TRANSPORT: "tls-proxy",
    CREWMUNK_WORKFLOW_MODE: "staging-deterministic",
    CREWMUNK_WORKFLOW_STATE_ROOT: workflowRoot,
    CREWMUNK_SIMULATION_ADMISSIONS_PER_PROJECT: "20",
  };
}

// Starts the API as its service unit would. `refused`: it must exit 1 before listening.
async function startApi({ release = join(state, "release"), refused = false } = {}) {
  assert.equal(api, undefined);
  const child = spawn(process.execPath, [join(release, "apps/api/dist/main.js")], {
    cwd: release,
    env: apiEnv(),
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = once(child, "exit");
  const ready = new Promise((done) =>
    createInterface({ input: child.stdout }).on("line", (line) => {
      if (line.includes('"e1-api-ready"')) done("ready");
    }),
  );
  const outcome = await Promise.race([
    ready,
    exited.then(([code]) => ({ code })),
    delay(30_000, "timeout"),
  ]);
  if (outcome === "ready") {
    api = { child, exited };
    if (refused) {
      await stopApi();
      assert.fail("the API served a release whose schema it does not match");
    }
    return "ready";
  }
  if (outcome === "timeout") child.kill("SIGKILL");
  assert.equal(refused, true, `the API did not start (${JSON.stringify(outcome)})`);
  assert.deepEqual(outcome, { code: 1 });
  assert.equal(await portIsFree(apiPort), true);
  return "refused";
}

async function stopApi() {
  if (!api) return;
  const { child, exited } = api;
  api = undefined;
  child.kill("SIGTERM");
  const outcome = await Promise.race([exited, delay(15_000, "timeout")]);
  if (outcome === "timeout") {
    child.kill("SIGKILL");
    assert.fail("the API did not stop on SIGTERM");
  }
  assert.deepEqual(outcome, [0, null]);
}

// ---- Signed test packages ---------------------------------------------------------------------

const keys = {
  trusted: generateKeyPairSync("ed25519"),
  other: generateKeyPairSync("ed25519"),
};
const trustKey = join(lab, "trust.pem");

function listFiles(root, folder = "") {
  return readdirSync(join(root, folder), { withFileTypes: true }).flatMap((entry) => {
    const path = folder ? `${folder}/${entry.name}` : entry.name;
    assert.ok(entry.isFile() || entry.isDirectory(), `unexpected entry ${path}`);
    return entry.isDirectory() ? listFiles(root, path) : [path];
  });
}

function copyInto(payload, path) {
  const source = join(ROOT, path);
  const info = lstatSync(source);
  assert.ok(!info.isSymbolicLink(), `link in the build: ${path}`);
  if (info.isDirectory()) {
    for (const name of readdirSync(source))
      if (name !== ".DS_Store") copyInto(payload, `${path}/${name}`);
    return;
  }
  const target = join(payload, path);
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  copyFileSync(source, target, constants.COPYFILE_EXCL);
  chmodSync(target, 0o600);
}

// N: the current build of this checkout, with what the host installer requires.
function buildBase() {
  const dir = join(packagesRoot, "n");
  const payload = join(dir, "payload");
  mkdirSync(payload, { recursive: true, mode: 0o700 });
  const manifests = ["apps", "packages"].flatMap((scope) =>
    readdirSync(join(ROOT, scope))
      .filter((name) => existsSync(join(ROOT, scope, name, "package.json")))
      .map((name) => `${scope}/${name}/package.json`),
  );
  const sql = readdirSync(join(ROOT, migrationsPath))
    .filter((name) => name.endsWith(".sql"))
    .map((name) => `${migrationsPath}/${name}`);
  for (const path of [
    ".npmrc",
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    ...manifests,
    "apps/api/dist",
    "apps/web/dist",
    "packages/contracts/dist",
    "packages/db/dist",
    "packages/domain/dist",
    "packages/git-integration/dist",
    ...sql,
    journalPath,
    "quality/e6/run.mjs",
  ])
    copyInto(payload, path);
  return dir;
}

function derive(base, name, change) {
  const dir = join(packagesRoot, name);
  mkdirSync(dir, { mode: 0o700 });
  cpSync(join(base, "payload"), join(dir, "payload"), { recursive: true });
  change(join(dir, "payload"));
  return dir;
}

// N+1: N with a higher signed platform version, one expansion migration (slow enough to be
// killed inside its transaction; none for a code-only update) and a marked web bundle, so the
// served bytes, the schema and the release commit tell which release is active. The migration also
// widens the capability and role history checks, as releases have (COLLAB20-RIGHTS-01: a right and
// a role change N cannot hold).
function nextRelease(name, version, { migration = true } = {}) {
  return (payload) => {
    const manifest = readJson(join(payload, "package.json"));
    writeFileSync(join(payload, "package.json"), `${JSON.stringify({ ...manifest, version })}\n`);
    if (migration) addProbeMigration(payload);
    const index = join(payload, "apps/web/dist/index.html");
    const html = readFileSync(index, "utf8");
    assert.ok(html.includes("<head>"));
    writeFileSync(
      index,
      html.replace("<head>", `<head><meta name="crewmunk-p5" content="${name}">`),
    );
  };
}

function addProbeMigration(payload) {
  {
    const journal = readJson(join(payload, journalPath));
    const last = journal.entries.at(-1);
    const tag = `${String(last.idx + 1).padStart(4, "0")}_p5_update_probe`;
    writeFileSync(
      join(payload, migrationsPath, `${tag}.sql`),
      [
        'CREATE TABLE "p5_update_probe" ("id" integer PRIMARY KEY, "note" text NOT NULL);',
        'ALTER TABLE "project_capabilities" DROP CONSTRAINT "project_capabilities_allowed";',
        `ALTER TABLE "project_capabilities" ADD CONSTRAINT "project_capabilities_allowed" CHECK ("capability" LIKE 'project.%');`,
        'ALTER TABLE "workflow_role_history" DROP CONSTRAINT "workflow_role_history_action";',
        `ALTER TABLE "workflow_role_history" ADD CONSTRAINT "workflow_role_history_action" CHECK ("action" ~ '^[a-z0-9_]+$');`,
        "SELECT pg_sleep(1.5);\n",
      ].join("\n--> statement-breakpoint\n"),
      { mode: 0o600 },
    );
    journal.entries.push({ ...last, idx: last.idx + 1, when: last.when + 1000, tag });
    writeFileSync(join(payload, journalPath), `${JSON.stringify(journal, null, 2)}\n`);
  }
}

function signPackage(
  dir,
  commit,
  { releaseKey = keys.trusted, hostKey = keys.trusted, declaredProtocol } = {},
) {
  const payload = join(dir, "payload");
  const files = listFiles(payload)
    .sort((left, right) => (left < right ? -1 : 1))
    .map((path) => {
      const bytes = readFileSync(join(payload, path));
      return { path, bytes: bytes.length, sha256: digest(bytes) };
    });
  const index = new Map(files.map((file) => [file.path, file]));
  const journal = readJson(join(payload, journalPath));
  const migrations = files
    .filter(({ path }) => /^packages\/db\/migrations\/[^/]+\.sql$/.test(path))
    .map(({ path, sha256 }) => ({ file: path.slice(migrationsPath.length + 1), sha256 }));
  const desktopProtocol = /export const DESKTOP_PROTOCOL = "([0-9]+)";/.exec(
    readFileSync(join(payload, "packages/contracts/dist/e1.js"), "utf8"),
  )?.[1];
  assert.ok(desktopProtocol, "the built contracts declare no desktop protocol");
  const version = (path) => readJson(join(payload, path)).version;
  const release = Buffer.from(
    JSON.stringify({
      format: "crewmunk-release/v3",
      commit,
      images: { postgres: postgresImage },
      versions: {
        platform: version("package.json"),
        schema: String(journal.entries.at(-1).idx),
        api: version("apps/api/package.json"),
        runner: version("apps/worker/package.json"),
        desktopProtocol: declaredProtocol ?? desktopProtocol,
      },
      migrations,
      migrationJournalSha256: index.get(journalPath).sha256,
    }),
  );
  const host = Buffer.from(
    JSON.stringify({
      format: "crewmunk-host-release/v1",
      commit,
      releaseSha256: digest(release),
      node: process.versions.node,
      platform: process.platform,
      arch: process.arch,
      files,
    }),
  );
  for (const [name, bytes, key] of [
    ["release", release, releaseKey],
    ["host", host, hostKey],
  ]) {
    writeFileSync(join(dir, `${name}.json`), bytes, { mode: 0o600 });
    writeFileSync(join(dir, `${name}.sig`), sign(null, bytes, key.privateKey), { mode: 0o600 });
  }
  return {
    dir,
    commit,
    hostSha256: digest(host),
    desktopProtocol,
    schema: String(journal.entries.at(-1).idx),
    history: migrations.map(({ sha256 }, position) => [sha256, journal.entries[position].when]),
  };
}

const derivedCommit = (label, base) =>
  createHash("sha1").update(`crewmunk-p5:${label}:${base}`).digest("hex");

// ---- The updater, run as the operator would --------------------------------------------------

// The updater runs in its own process group; cleanup() kills the groups still alive.
const updaterGroups = new Set();

function updater(args, { pauseAt, killWhen, timeoutMs = 180_000, env = {} } = {}) {
  const child = spawn(process.execPath, [updaterScript, ...args], {
    cwd: ROOT,
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...baseEnv,
      CREWMUNK_DATABASE_URL: dbUrl,
      CREWMUNK_PG_BIN_DIR: pgBin,
      CREWMUNK_WORKFLOW_STATE_ROOT: workflowRoot,
      CREWMUNK_API_HEALTH: apiOrigin,
      ...(pauseAt && { CREWMUNK_UPDATE_PAUSE_AT: pauseAt }),
      ...(process.env.CREWMUNK_UPDATE_DEBUG === "1" && { CREWMUNK_UPDATE_DEBUG: "1" }),
      ...env,
    },
  });
  updaterGroups.add(child.pid);
  let stdout = "";
  let stderr = "";
  let killed = false;
  // The updater and the installer or migrator it runs die together, as on a power cut.
  const kill = () => {
    if (killed) return;
    killed = true;
    process.kill(-child.pid, "SIGKILL");
  };
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    kill();
  }, timeoutMs);
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    stdout += chunk;
    if (pauseAt && stdout.includes(`{"paused":"${pauseAt}"}`)) kill();
  });
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    stderr += chunk;
  });
  const watcher = killWhen
    ? (async () => {
        const until = Date.now() + 120_000;
        while (!killed && child.exitCode === null && Date.now() < until) {
          if (await killWhen()) kill();
          else await delay(50);
        }
      })()
    : undefined;
  return new Promise((done) =>
    child.once("close", async (code, signal) => {
      clearTimeout(timer);
      updaterGroups.delete(child.pid);
      await watcher;
      let json;
      try {
        json = JSON.parse(stdout.trim().split("\n").at(-1));
      } catch {}
      done({ code, signal, killed, timedOut, json, stderr: stderr.trim() });
    }),
  );
}

async function expectOutcome(args, code, state, options) {
  const result = await updater(args, options);
  assert.equal(result.killed, false, `${args[0]} was killed`);
  assert.equal(result.code, code, `${args.join(" ")} → ${result.code}: ${result.stderr}`);
  if (state) assert.equal(result.json?.state, state, JSON.stringify(result.json));
  return result.json;
}

async function expectRefusal(args, reason) {
  const result = await updater(args);
  assert.equal(result.code, 1, `${args.join(" ")} was not refused: ${JSON.stringify(result.json)}`);
  assert.equal(result.stderr.split("\n")[0], `update refused: ${reason}`);
  return reason;
}

// D67: the active release's restore-reconcile.js, as the operator runs it after a restore. Every
// member is kept (the rollback already dropped the rights revoked after the backup), no effect is
// left to settle, and no spend beyond what the rollback lowered the caps by; then resume. Null
// when the database is not in a restore quarantine.
function reconcileRestore() {
  const cli = (...args) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [join(state, "release/apps/api/dist/restore-reconcile.js"), ...args],
        { cwd: join(state, "release"), env: { ...baseEnv, CREWMUNK_DATABASE_URL: dbUrl } },
      ),
    );
  const status = cli("status");
  if (!status.quarantined) return null;
  // The audited actor: a member of every organisation with members (the budget one has none).
  const owner = fixture.identities.accessOnly.email;
  for (const email of status.members.pending) cli("member", email, "keep", owner);
  assert.deepEqual(status.effects.intents, [], "an effect intent left sending or unknown");
  cli("spend", "0", "--evidence", "P5 rollback: the updater lowered the caps", owner);
  return { status, resumed: cli("resume", owner) };
}

// Reopens after a rollback, acknowledging the work after the backup when the rollback listed any,
// once a restored copy (`restored`) has been reconciled out of its quarantine.
async function reopenAfter(planId, rolledBack, restored) {
  const listed = [rolledBack.postBackup?.rows, rolledBack.postBackup?.changed].some((group) =>
    Object.values(group ?? {}).some((rows) => rows.length),
  );
  const ack = listed ? [rolledBack.postBackup.acknowledgement] : [];
  if (restored) await expectRefusal(["reopen", state, planId, ...ack], "restore-quarantined");
  assert.equal(reconcileRestore() !== null, restored, `${planId}: restore quarantine`);
  return expectOutcome(["reopen", state, planId, ...ack], 0, "reopened");
}

async function killAt(args, pauseAt) {
  const result = await updater(args, { pauseAt });
  assert.equal(result.timedOut, false, `${pauseAt}: the run timed out`);
  assert.equal(result.killed, true, `${pauseAt} was never reached: ${result.stderr}`);
  return result;
}

// ---- Witnesses -----------------------------------------------------------------------------

const authSecret = randomBytes(32).toString("base64url");
let fixture;
const sessions = new Map();
const authenticators = new Map();

// The last non-empty value each cookie name is given (a response may also expire the old one).
const sessionCookie = (response) => {
  const values = new Map();
  for (const line of response.headers["set-cookie"] ?? []) {
    const [pair] = line.split(";", 1);
    const [name, value] = [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)];
    if (value) values.set(name, value);
    else values.delete(name);
  }
  return [...values].map(([name, value]) => `${name}=${value}`).join("; ");
};

async function login(person) {
  const cached = sessions.get(person.id);
  if (cached) return cached;
  const first = await apiCall("POST", "/api/e1/login", {
    body: { email: person.email, password: person.password },
  });
  assert.equal(first.status, 200, first.bytes.toString());
  const pending = sessionCookie(first);
  let done;
  if (first.json.secondFactor === "required") {
    for (let attempt = 0; attempt < 2; attempt++) {
      done = await apiCall("POST", "/api/e1/login/second-factor", {
        cookie: pending,
        body: { kind: "totp", code: totp(authenticators.get(person.email)) },
      });
      if (done.status === 200) break;
      await delay(30_500 - (Date.now() % 30_000));
    }
  } else {
    assert.equal(first.json.secondFactor, "enrolment_required");
    // A pool of its own, closed at once: the updater's fence counts every connection.
    const database = createDatabase(dbUrl);
    const { code } = await issueEnrolmentCode(database.pool, person.id).finally(() =>
      database.pool.end(),
    );
    const enrolment = await apiCall("POST", "/api/e1/second-factor/enrol", {
      cookie: pending,
      body: { password: person.password, token: code },
    });
    assert.equal(enrolment.status, 200, enrolment.bytes.toString());
    authenticators.set(person.email, enrolment.json.totpUri);
    done = await apiCall("POST", "/api/e1/second-factor/confirm", {
      cookie: pending,
      body: { code: totp(enrolment.json.totpUri) },
    });
  }
  assert.equal(done.status, 200, done.bytes.toString());
  assert.equal(done.json.user.id, person.id);
  const cookie = sessionCookie(done) || pending;
  sessions.set(person.id, cookie);
  return cookie;
}

const witnessHelpers = { check: assert.ok, request, login };

async function prepareFixture() {
  const config = {
    databaseUrl: dbUrl,
    authSecret,
    apiOrigin,
    webOrigin,
    webTransport: "tls-proxy",
  };
  mkdirSync(join(lab, "fixture"), { mode: 0o700 });
  fixture = await createFixture(config, join(lab, "fixture/fixture.json"));
  const appDb = createDatabase(dbUrl);
  // The witness's rule manager c and the access administrator, as the staging bench seeds them.
  const bootstrap = createFixtureBootstrap(appDb.db, config);
  for (const key of ["c", "accessOnly", "spare"]) {
    const email = `${key}-${randomUUID()}@example.invalid`;
    const password = randomBytes(32).toString("base64url");
    const { user } = await bootstrap.api.signUpEmail({
      body: { name: `Identity ${key}`, email, password },
    });
    fixture.identities[key] = { id: user.id, email: user.email, password };
    await appDb.pool.query(
      "INSERT INTO organization_memberships (organization_id,user_id) VALUES ($1,$2)",
      [fixture.organizationId, user.id],
    );
    await appDb.pool.query("INSERT INTO project_memberships (project_id,user_id) VALUES ($1,$2)", [
      fixture.projects.a,
      user.id,
    ]);
  }
  // The fixture makes b a member of project B only; the witness's reviewer needs project A.
  await appDb.pool.query("INSERT INTO project_memberships (project_id,user_id) VALUES ($1,$2)", [
    fixture.projects.a,
    fixture.identities.b.id,
  ]);
  await appDb.pool.query(
    `INSERT INTO project_capabilities (project_id,user_id,capability) VALUES
     ($1,$2,'project.submit_requests'),($1,$2,'project.manage_workflow'),
     ($1,$2,'project.admit_recipe'),($1,$3,'project.read'),($1,$3,'project.review_plans'),
     ($1,$4,'project.read'),
     ($1,$5,'project.read'),($1,$5,'project.manage_access')`,
    [
      fixture.projects.a,
      fixture.identities.a.id,
      fixture.identities.b.id,
      fixture.identities.c.id,
      fixture.identities.accessOnly.id,
    ],
  );
  // A shared budget (D14, D25) on a project of its own organization, so that the witnesses' runs
  // stay unbudgeted; provisioned drained, as the operator does.
  await appDb.pool.query("INSERT INTO organizations (id,name) VALUES ($1,'P5 budget')", [
    budget.organizationId,
  ]);
  await appDb.pool.query(
    "INSERT INTO projects (id,organization_id,name) VALUES ($1,$2,'P5 budget')",
    [budget.projectId, budget.organizationId],
  );
  await setExecutionDrain(appDb.pool, true);
  await appDb.pool.query(
    `INSERT INTO workflow_budget_caps(id,scope,scope_id,limit_micros)
     VALUES ($1,'organization',$2,9000000),($3,'project',$4,8000000),($5,'account',$6,6000000)`,
    [
      budget.organization,
      budget.organizationId,
      budget.project,
      budget.projectId,
      budget.account,
      randomUUID(),
    ],
  );
  await appDb.pool.query(
    `INSERT INTO workflow_budget_bindings(id,project_id,organization_cap_id,project_cap_id,account_cap_id)
     VALUES ($1,$2,$3,$4,$5)`,
    [budget.binding, budget.projectId, budget.organization, budget.project, budget.account],
  );
  await setExecutionDrain(appDb.pool, false);
  await appDb.pool.end();
}

const budget = {
  organizationId: randomUUID(),
  projectId: randomUUID(),
  organization: randomUUID(),
  project: randomUUID(),
  account: randomUUID(),
  binding: randomUUID(),
};

// An Iris reply billed to the budget's caps, recorded as the Chat route records one (M2 lot 2).
async function billIrisReply(cents) {
  const [conversation, message, call] = [randomUUID(), randomUUID(), randomUUID()];
  await query(
    appDatabase,
    `INSERT INTO chat_conversations (id,project_id,owner_id,title,is_default,created_at,updated_at)
     VALUES ($1,$2,$3,'P5 ledger',true,now(),now())`,
    [conversation, budget.projectId, fixture.identities.b.id],
  );
  await query(
    appDatabase,
    `INSERT INTO chat_messages (id,conversation_id,sequence,role,text,request_key,request_payload_hash,created_at)
     VALUES ($1,$2,1,'user','P5 ledger',$3,$4,now())`,
    [message, conversation, randomUUID(), "0".repeat(64)],
  );
  await query(
    appDatabase,
    `INSERT INTO chat_iris_calls (id,conversation_id,user_message_id,budget_binding_id,model,reserved_cents,state,deadline_at,created_at)
     VALUES ($1,$2,$3,$4,'p5-ledger',$5,'reserved',now()+interval '1 hour',now())`,
    [call, conversation, message, budget.binding, cents],
  );
  await query(
    appDatabase,
    "UPDATE chat_iris_calls SET state='settled', spent_cents=$2, settled_at=now() WHERE id=$1",
    [call, cents],
  );
  return call;
}

// D32 personal memory, written as the Chat routes write it (M2 lot 4): b's learning call over one
// typed message in the budget project, and the three notes it left, before the backup.
async function seedMemory() {
  const ids = {
    conversation: randomUUID(),
    message: randomUUID(),
    call: randomUUID(),
    notes: [randomUUID(), randomUUID(), randomUUID()],
  };
  const owner = fixture.identities.b.id;
  const statements = [
    // Not b's Main: billIrisReply makes that one after the update.
    [
      `INSERT INTO chat_conversations (id,project_id,owner_id,title,is_default,create_request_key,
         create_payload_hash,created_at,updated_at)
       VALUES ($1,$2,$3,'P5 memory',false,$4,$5,now(),now())`,
      [ids.conversation, budget.projectId, owner, randomUUID(), "0".repeat(64)],
    ],
    [
      `INSERT INTO chat_messages (id,conversation_id,sequence,role,text,request_key,request_payload_hash,created_at)
       VALUES ($1,$2,1,'user','P5 memory',$3,$4,clock_timestamp())`,
      [ids.message, ids.conversation, randomUUID(), "0".repeat(64)],
    ],
    [
      `INSERT INTO chat_memory_state (project_id,owner_id,learning,read_to,updated_at)
       VALUES ($1,$2,true,clock_timestamp(),clock_timestamp())`,
      [budget.projectId, owner],
    ],
    [
      `INSERT INTO chat_iris_calls (id,conversation_id,purpose,budget_binding_id,model,reserved_cents,state,deadline_at,created_at)
       VALUES ($1,$2,'memory',$3,'p5-memory',25,'reserved',now()+interval '1 hour',now())`,
      [ids.call, ids.conversation, budget.binding],
    ],
    [
      "UPDATE chat_iris_calls SET state='settled', spent_cents=0, settled_at=now() WHERE id=$1",
      [ids.call],
    ],
    ...ids.notes.map((id, n) => [
      `INSERT INTO chat_memory_notes (id,project_id,owner_id,source_message_id,iris_call_id,text,created_at,updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,clock_timestamp(),clock_timestamp())`,
      [id, budget.projectId, owner, ids.message, ids.call, `P5 note ${n}`],
    ]),
  ];
  // One statement at a time, with the database guards on.
  for (const [sql, values] of statements) await query(appDatabase, sql, values);
  return ids;
}

// After the backup, b forgets one note, edits another and switches learning off, as the memory
// routes do; c's memory row appears. A rollback must bring none of that back (D32).
async function changeMemory(ids) {
  const owner = fixture.identities.b.id;
  const barrier = `UPDATE chat_memory_state SET forgot_at=greatest(clock_timestamp(),forgot_at),
    updated_at=clock_timestamp() WHERE project_id=$1 AND owner_id=$2`;
  await query(appDatabase, barrier, [budget.projectId, owner]);
  await query(appDatabase, "DELETE FROM chat_memory_notes WHERE id=$1", [ids.notes[0]]);
  await query(
    appDatabase,
    "UPDATE chat_memory_notes SET text='P5 note edited', updated_at=clock_timestamp() WHERE id=$1",
    [ids.notes[1]],
  );
  await query(
    appDatabase,
    `UPDATE chat_memory_state SET learning=false, forgot_at=greatest(clock_timestamp(),forgot_at),
       updated_at=clock_timestamp() WHERE project_id=$1 AND owner_id=$2`,
    [budget.projectId, owner],
  );
  await query(
    appDatabase,
    `INSERT INTO chat_memory_state (project_id,owner_id,learning,read_to,forgot_at,updated_at)
     VALUES ($1,$2,false,clock_timestamp(),clock_timestamp(),clock_timestamp())`,
    [budget.projectId, fixture.identities.c.id],
  );
  return query(
    appDatabase,
    `SELECT owner_id, learning, read_to::text, forgot_at::text, updated_at::text
     FROM chat_memory_state WHERE project_id=$1 ORDER BY owner_id`,
    [budget.projectId],
  );
}

// The access administrator changes a member's right (c's by default) through the capability
// command (D2).
const lentRight = "project.submit_requests";
async function changeRight(action, capability = lentRight, member = fixture.identities.c) {
  const admin = await login(fixture.identities.accessOnly);
  const access = `/api/e1/projects/${fixture.projects.a}`;
  const {
    json: { members },
  } = await request("GET", `${access}/capability-grants`, { cookie: admin });
  const { version } = members.find(({ userId }) => userId === member.id);
  await request("POST", `${access}/members/${member.id}/capabilities`, {
    cookie: admin,
    body: { commandId: randomUUID(), action, capability, expectedVersion: version },
  });
}

async function receipt(runPath, cookie) {
  const { json } = await request("GET", runPath, { cookie });
  assert.equal(json.run.state, "simulated");
  return digest(JSON.stringify(json.run.receipt));
}

async function servedRelease() {
  const index = await call(webPort, "GET", "/");
  assert.equal(index.status, 200);
  return (
    /<meta name="crewmunk-p5" content="([a-z0-9-]+)">/.exec(index.bytes.toString())?.[1] ?? "n"
  );
}

async function drainState() {
  const [{ draining }] = await query(
    appDatabase,
    "SELECT draining FROM execution_maintenance WHERE singleton",
  );
  return draining ? "closed" : "open";
}

// ---- COLLAB20: three clients, pinned attempts, one authority -----------------------------------

const collab20 = {};
// What the recipe observes of an open item, outside the checks: closing it must not turn one red.
const collab20Observed = {};
// Each check is evaluated even when another fails; the failure line names every red one.
async function verify(id, expectation, run) {
  try {
    collab20[id] = { ok: true, observed: (await run()) ?? null };
  } catch (error) {
    const observed = String(error?.message ?? error)
      .replace(/\s+/g, " ")
      .slice(0, 400);
    collab20[id] = { ok: false, expectation, observed };
  }
}

// Side by side: the current web client (representation 3), the N-1 web client of 9e2a131 (no
// representation header, as E8-LAB-CLIENT-01) and an API session (representation 2).
const clientsOf = () => [
  { name: "current", person: fixture.identities.a, representation: "3" },
  { name: "legacy", person: fixture.identities.b },
  { name: "api", person: fixture.identities.c, representation: "2" },
];

// What each client reads of an attempt's request: one business state, each in its own shape
// (only representation 3 carries the run's executor flag and the request's decision fields).
async function clientReads(attempt, expect = 200) {
  const reads = {};
  for (const { name, person, representation } of clientsOf()) {
    const cookie = sessions.get(person.id) ?? (await login(person));
    const { status, json } = await apiCall("GET", attempt.path, { cookie, representation });
    if (status !== expect) assert.fail(`${name} read ${status} (expected ${expect})`);
    if (status !== 200) {
      reads[name] = status;
      continue;
    }
    const run = json.request.runs.find(({ id }) => id === attempt.runId);
    reads[name] = {
      version: json.request.version,
      runs: json.request.runs.length,
      state: run?.state ?? null,
      receipt: run?.receipt ? digest(JSON.stringify(run.receipt)) : null,
      shape: "executorCalled" in (run ?? {}) && "decision" in json.request ? 3 : "legacy",
    };
  }
  return reads;
}

// One attempt's durable record. One claim then one terminal write move the lease generation to 2
// and the dispatch pin names that claim: a second dispatch would need a second claim.
async function attemptRecord(database, runId) {
  const [row] = await query(
    database,
    `SELECT r.state, r.plan_revision AS "planRevision", r.basis_hash AS "basisHash",
       r.lease_generation::text AS generation, r.local_dispatch_generation::text AS dispatched,
       r.local_executor_called AS called, r.receipt->>'planHash' AS "receiptPlanHash",
       p.sha256 AS "pinnedPlanHash",
       (SELECT count(*)::int FROM workflow_runs o WHERE o.request_id=r.request_id) AS "requestRuns"
     FROM workflow_runs r JOIN workflow_plans p ON p.request_id=r.request_id AND p.revision=r.plan_revision
     WHERE r.id=$1`,
    [runId],
  );
  return row ?? null;
}

function assertOneDispatch(record, pinned, label) {
  assert.ok(record, `${label}: no run`);
  assert.deepEqual(
    {
      state: record.state,
      generation: record.generation,
      dispatched: record.dispatched,
      called: record.called,
      requestRuns: record.requestRuns,
      planRevision: record.planRevision,
      basisHash: record.basisHash,
      receiptPlanHash: record.receiptPlanHash,
    },
    {
      state: "simulated",
      generation: "2",
      dispatched: "1",
      called: true,
      requestRuns: 1,
      planRevision: pinned.planRevision,
      basisHash: pinned.basisHash,
      receiptPlanHash: pinned.pinnedPlanHash,
    },
    `${label}: not one dispatch under its pins`,
  );
}

// Holds the next workflow job before the release's worker fetches it (pg-boss skips a locked
// row), so an admitted attempt stays queued, slot reserved, until release(). Armed before the
// admission: the worker polls every 2 s and the lock follows the commit within milliseconds.
async function holdNextJob() {
  const pool = pg(appDatabase);
  const client = await pool.connect();
  let stop = false;
  const held = (async () => {
    while (!stop) {
      await client.query("BEGIN");
      const { rows } = await client.query(
        `SELECT id::text FROM ${WORKFLOW_QUEUE_SCHEMA}.job WHERE name=$1 AND state='created'
         FOR UPDATE SKIP LOCKED LIMIT 1`,
        [WORKFLOW_QUEUE],
      );
      if (rows[0]) return rows[0].id;
      await client.query("ROLLBACK");
      await delay(2);
    }
  })();
  return {
    held,
    async release() {
      stop = true;
      await held.catch(() => {});
      await client.query("COMMIT").catch(() => {});
      client.release();
      await pool.end();
    },
  };
}

// The current client admits the first witness held before its delivery. A worker that won the
// race lets that attempt finish, and the next (spare) witness is used instead.
async function admitHeld(witnesses) {
  for (const witness of witnesses) {
    const hold = await holdNextJob();
    const {
      json: { run },
    } = await request("POST", witness.admissionPath, {
      cookie: witness.authorCookie,
      expect: 202,
      body: witness.admissionBody,
      representation: "3",
    });
    const job = await Promise.race([hold.held, delay(5_000)]);
    const attempt = { ...witness, runId: run.id, runPath: `${witness.path}/runs/${run.id}` };
    const [{ generation }] = await query(
      appDatabase,
      "SELECT lease_generation::text AS generation FROM workflow_runs WHERE id=$1",
      [run.id],
    );
    if (job === run.id && generation === "0") {
      Object.assign(attempt, await attemptRecord(appDatabase, run.id));
      return { ...attempt, release: hold.release };
    }
    await hold.release();
    await observeWorkflowReceipt(attempt.runPath, witness.authorCookie, witnessHelpers);
  }
  assert.fail("the worker fetched every attempt before its hold");
}

// Every right in the lab's database, one comparable line each.
async function rightsOf(database) {
  return (
    await query(
      database,
      `SELECT 'capability' AS kind, project_id::text AS scope, user_id::text AS member, capability::text AS value FROM project_capabilities
       UNION ALL SELECT 'project', project_id::text, user_id::text, '' FROM project_memberships
       UNION ALL SELECT 'organization', organization_id::text, user_id::text, '' FROM organization_memberships
       UNION ALL SELECT 'role', project_id::text, user_id::text, role::text FROM workflow_role_assignments
       ORDER BY 1, 2, 3, 4`,
    )
  ).map(({ kind, scope, member, value }) => `${kind} ${scope} ${member} ${value}`);
}

// A capability N+1's probe migration allows and N's check refuses (COLLAB20-RIGHTS-01).
const probeRight = "project.p5_probe";
// What votes, designations, mandates and capability commands bind on project A (COLLAB20-RIGHTS-01):
// each member's authority counters, c's sensitive grant id, the formal roles switch and its
// revision, and the count of c's quality role changes.
const roleOfC = (role = "quality") =>
  `/api/e3/projects/${fixture.projects.a}/roles/${fixture.identities.c.id}/${role}`;
// A change of c's design role N+1's schema allows and N's refuses (COLLAB20-RIGHTS-01).
const probeChange = randomUUID();
async function authorityOf(database) {
  const counters = Object.fromEntries(
    (
      await query(
        database,
        `SELECT user_id, generation::text, capability_version::text AS capability,
           plan_author_generation::text AS author, reviewer_generation::text AS reviewer
         FROM workflow_authority_versions WHERE project_id=$1 ORDER BY user_id`,
        [fixture.projects.a],
      )
    ).map(({ user_id, ...values }) => [user_id, values]),
  );
  const [state] = await query(
    database,
    `SELECT (SELECT grant_id::text FROM project_capabilities WHERE project_id=$1 AND user_id=$2
               AND capability='project.accept_candidate') AS "acceptGrant",
       p.formal_approval_roles AS formal, p.formal_approval_roles_revision AS "formalRevision",
       (SELECT count(*)::int FROM workflow_role_history WHERE project_id=$1 AND target_id=$2
          AND role='quality') AS "roleChanges"
     FROM projects p WHERE p.id=$1`,
    [fixture.projects.a, fixture.identities.c.id],
  );
  return { counters, ...state };
}

// A release served on `database` (the copy a rollback kept aside), as a stale unit or a
// misdirected operator would start it; `cookie`, a session still valid there, then tries a
// business write (a capability grant).
let asideApi;
async function asideWrite(release, database, cookie) {
  const port = await freePort();
  const child = spawn(process.execPath, [join(release, "apps/api/dist/main.js")], {
    cwd: release,
    env: {
      ...baseEnv,
      NODE_ENV: "production",
      PORT: String(port),
      CREWMUNK_DATABASE_URL: dbUrl.replace(/\/crewmunk_test$/, `/${database}`),
      CREWMUNK_AUTH_SECRET: authSecret,
      CREWMUNK_API_ORIGIN: `http://127.0.0.1:${port}`,
      CREWMUNK_WEB_ORIGIN: webOrigin,
      CREWMUNK_WEB_TRANSPORT: "tls-proxy",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  asideApi = child;
  const exited = once(child, "exit");
  const ready = new Promise((done) =>
    createInterface({ input: child.stdout }).on("line", (line) => {
      if (line.includes('"e1-api-ready"')) done("ready");
    }),
  );
  const observed = {
    start: await Promise.race([
      ready,
      exited.then(([code]) => `exit ${code}`),
      delay(30_000, "timeout"),
    ]),
  };
  try {
    if (observed.start === "ready") {
      const access = `/api/e1/projects/${fixture.projects.a}`;
      const grants = await call(port, "GET", `${access}/capability-grants`, { cookie });
      observed.read = grants.status;
      const version =
        grants.json?.members?.find(({ userId }) => userId === fixture.identities.c.id)?.version ??
        "1";
      const write = await call(
        port,
        "POST",
        `${access}/members/${fixture.identities.c.id}/capabilities`,
        {
          cookie,
          body: {
            commandId: randomUUID(),
            action: "grant",
            capability: "project.manage_roles",
            expectedVersion: version,
          },
        },
      );
      observed.write = `${write.status} ${write.json?.error?.code ?? ""}`.trim();
    }
  } finally {
    if (child.exitCode === null) {
      child.kill("SIGKILL");
      await exited;
    }
    asideApi = undefined;
  }
  // The release's own database-name guard, probed directly: the API's start error is generic.
  const { createDatabase: open } = await import(
    pathToFileURL(join(release, "packages/db/dist/index.js")).href
  );
  try {
    await open(dbUrl.replace(/\/crewmunk_test$/, `/${database}`)).pool.end();
    observed.guard = false;
  } catch (error) {
    observed.guard = error.message === "Configuration PostgreSQL locale invalide.";
  }
  return observed;
}

// The COLLAB20 receipt; a red check fails the run with one line naming every red check.
function collab20Verdict() {
  const red = Object.entries(collab20).filter(([, check]) => !check.ok);
  report.collab20 = {
    status: red.length ? "FAIL" : "PARTIAL",
    checks: collab20,
    observedOpen: collab20Observed,
    open: [
      "an attempt mid-execution during apply or rollback: the release's deterministic executor ends at once inside the API process, so A1 and A2 are held admitted and queued, before delivery",
      "a person admitting the dropped attempt's task again after the operator's acknowledgement (observed in collab20.observedOpen.reAdmissionAfterReopen, outside the checks: a new run, run once): its run and idempotency record are only in the aside database, and the acknowledgement is the only fence (documented loss window; owner decision: carry it as an uncertain run, or accept the window)",
      "real browsers: the three clients are HTTP sessions speaking each client's representation; the N-1 browser UI is E8-LAB-CLIENT-01, outside an update",
      "imported Nod state: CrewMunk holds no Nod code or store (ADR-015, baseline C); the untrusted writes exercised are client replays and the copy the rollback keeps aside",
      "a vote or designation read back through the API after the rollback: the recipe's one voter holds the approvals A2 needs, so COLLAB20-RIGHTS-01 checks the counters and the grant id those reads compare",
      "a member, or a role change's author, created after the backup, or a role change N's schema refuses: the copy cannot hold it, so the right is not carried and the role the change counts is removed (fail closed)",
      "a rollback rerun after the reconciliation committed but before the journal recorded it lowers the caps by the dropped spend a second time (pre-existing)",
    ],
  };
  if (red.length)
    throw new Error(
      `COLLAB20 red: ${red.map(([id, { observed }]) => `${id} ${observed}`).join(" | ")}`,
    );
}

// Runs an updater command while `attempt` is held: once the command has closed admissions, what it
// has done by then is observed, then the attempt is released and the command's outcome awaited.
async function underHold(args, planId, attempt) {
  const step = `${args[0]}:drain`;
  const journal = () =>
    existsSync(join(state, "plans", planId, "journal"))
      ? readFileSync(join(state, "plans", planId, "journal"), "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
  const drainDone = () =>
    journal().some((e) => `${e.command}:${e.step}` === step && e.phase === "done");
  let settled = false;
  const running = updater(args).finally(() => {
    settled = true;
  });
  for (const until = Date.now() + 30_000; !settled && Date.now() < until; await delay(50))
    if ((await drainState()) === "closed") break;
  // A drain that does not wait for the attempt records its end within a few polls.
  for (const until = Date.now() + 3_000; !settled && !drainDone() && Date.now() < until; )
    await delay(100);
  const before = {
    settled,
    drainDone: drainDone(),
    admissions: await drainState(),
    attempt: (await attemptRecord(appDatabase, attempt.runId))?.state,
    active: activeCommit(),
    databases: (await databases()).filter((name) => name.startsWith(appDatabase)),
  };
  await attempt.release();
  const result = await running;
  // What the attempt is when the command stops for the operator (the old API still serving).
  const after = await attemptRecord(appDatabase, attempt.runId);
  return { before, result, after };
}

// ---- Invariants at every stop ------------------------------------------------------------------

const sameHistory = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const activeCommit = () => readlinkSync(join(state, "release")).replace(/^releases\//, "");

// The active path names a complete, verified release; the database holds exactly N's or N+1's
// history (or is absent between the two renames of a rollback); and a start of the active
// release serves only when its schema matches, otherwise exits before listening.
async function consistent(label, releases, { probe = !api } = {}) {
  const commit = activeCommit();
  const active = releases.find((release) => release.commit === commit);
  assert.ok(active, `${label}: the active path names ${commit}`);
  const verified = execFileSync(
    process.execPath,
    [
      join(ROOT, "infra/install-host-release.mjs"),
      join(state, "packages", commit),
      join(state, "trust.pem"),
      commit,
      join(state, "releases", commit),
      "--verify-only",
      "--staging",
    ],
    { encoding: "utf8", env: baseEnv },
  );
  assert.equal(JSON.parse(verified).status, "unchanged");
  const observed = await history();
  // N+1 and N+1b share one schema: name it after the active release when they match.
  const schema = [active, ...releases].find((release) => sameHistory(release.history, observed));
  assert.ok(observed === null || schema, `${label}: the database history is a mix`);
  let start = "running";
  if (probe) {
    start = await startApi({ refused: schema !== active });
    if (start === "ready") await stopApi();
  }
  const seen = {
    label,
    active: active.label,
    schema: schema?.label ?? "renamed",
    start,
    probeTable: observed
      ? (await query(appDatabase, "SELECT to_regclass('p5_update_probe') AS t"))[0].t !== null
      : null,
  };
  assert.equal(seen.probeTable === true, schema?.label?.startsWith("n1") === true, label);
  report.interruptions.push(seen);
  return seen;
}

// ---- The proof -------------------------------------------------------------------------------

async function main() {
  phase = "lab";
  mkdirSync(state, { mode: 0o700 });
  mkdirSync(packagesRoot, { mode: 0o700 });
  mkdirSync(workflowRoot, { mode: 0o700 });
  writeFileSync(trustKey, keys.trusted.publicKey.export({ type: "spki", format: "pem" }), {
    mode: 0o600,
  });
  await startPostgres();
  apiPort = await freePort();
  apiOrigin = `http://127.0.0.1:${apiPort}`;
  await startWeb();

  phase = "signed packages";
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim();
  const base = buildBase();
  const n = { ...signPackage(base, head), label: "n" };
  const n1 = {
    ...signPackage(derive(base, "n1", nextRelease("n1", "0.0.1")), derivedCommit("n1", head)),
    label: "n1",
  };
  const n1b = {
    ...signPackage(derive(base, "n1b", nextRelease("n1b", "0.0.2")), derivedCommit("n1b", head)),
    label: "n1b",
  };
  // A code-only update: same schema, so only the release commit tells N and N+1c apart.
  const n1c = {
    ...signPackage(
      derive(base, "n1c", nextRelease("n1c", "0.0.3", { migration: false })),
      derivedCommit("n1c", head),
    ),
    label: "n1c",
  };
  assert.equal(n.desktopProtocol, "1");
  assert.equal(Number(n1.schema), Number(n.schema) + 1);
  report.releases = Object.fromEntries(
    [n, n1, n1b, n1c].map(({ label, commit, hostSha256, schema }) => [
      label,
      { commit, hostSha256, schema },
    ]),
  );

  phase = "install N and its first migration";
  await expectOutcome(["init", state, n.dir, trustKey, n.commit], 0, "installed");
  assert.equal(activeCommit(), n.commit);
  execFileSync(process.execPath, [join(state, "release/packages/db/dist/migrate-release.js")], {
    env: { ...baseEnv, CREWMUNK_DATABASE_URL: dbUrl },
    stdio: "pipe",
  });
  assert.ok(sameHistory(await history(), n.history));
  await prepareFixture();
  execFileSync(process.execPath, [join(state, "release/apps/api/dist/init-workflow-staging.js")], {
    env: { ...baseEnv, CREWMUNK_DATABASE_URL: dbUrl, CREWMUNK_WORKFLOW_STATE_ROOT: workflowRoot },
    stdio: "pipe",
  });
  await startApi();
  const desktop = await apiCall("GET", "/api/desktop");
  assert.equal(desktop.headers["x-crewmunk-desktop-protocol"], "1");
  assert.equal(await servedRelease(), "n");

  phase = "witness on N";
  const w1 = await executeWorkflowWitness(fixture, witnessHelpers);
  const prepared = await prepareWorkflowWitness(fixture, witnessHelpers);
  passed("witnessRunOnN", w1.receiptSha256);
  await login(fixture.identities.spare);
  // A right c holds when the backup is taken; N+1 revokes it below.
  await changeRight("grant");
  // Rights c holds when the backup is taken that N+1 revokes and grants again (COLLAB20-RIGHTS-01):
  // a sensitive one, whose grant id designations bind, and a reviewer one, whose generation votes
  // bind. a manages roles and gives c the quality role, whose change count mandates bind.
  await changeRight("grant", "project.accept_candidate");
  await changeRight("grant", "project.review_plans");
  await changeRight("grant", "project.manage_roles", fixture.identities.a);
  await request("PUT", roleOfC(), { cookie: await login(fixture.identities.a) });
  // b's personal memory when the backup is taken; under N+1, b forgets, edits and switches off.
  const memory = await seedMemory();
  // A pull tracked on w1's request when the backup is taken; N+1 merges it in place.
  const [pull] = await query(
    appDatabase,
    `INSERT INTO github_request_pulls(project_id,request_id,repository_id,pr_number,association_id,full_name,visibility)
     SELECT q.project_id, q.id, 'p5-repository', 1, gen_random_uuid(), 'p5/repository', 'private'
     FROM workflow_runs r JOIN workflow_requests q ON q.id = r.request_id WHERE r.id=$1
     RETURNING request_id::text`,
    [w1.runPath.split("/").at(-1)],
  );
  assert.ok(pull, "w1's run has no request");

  phase = "COLLAB20: an attempt pinned before the update";
  // Four requests approved under N: A1 is admitted before the update, A2 before the rollback,
  // each with a spare should N's worker win the race to its job.
  const approved = [];
  for (let n = 0; n < 4; n++) approved.push(await prepareWorkflowWitness(fixture, witnessHelpers));
  // A1 stays admitted and queued (plan revision, basis, slot and session pinned) through the
  // refusals below and until the update has closed admissions.
  const a1 = await admitHeld(approved.slice(0, 2));
  const a1Queued = await clientReads(a1);

  phase = "refusals before any change";
  const untouched = async () => ({
    active: activeCommit(),
    releases: readdirSync(join(state, "releases")).sort(),
    packages: readdirSync(join(state, "packages")).sort(),
    plans: existsSync(join(state, "plans")) ? readdirSync(join(state, "plans")).sort() : [],
    history: digest(JSON.stringify(await history())),
    admissions: await drainState(),
    ready: (await apiCall("GET", "/readyz")).status,
  });
  let before = await untouched();
  const refusals = {};
  const refuse = async (name, dir, commit, reason) => {
    refusals[name] = await expectRefusal(["plan", state, dir, commit], reason);
    assert.deepEqual(await untouched(), before, `${name} changed the host`);
  };
  // Incompatible candidates, each validly signed.
  const protocol = signPackage(
    derive(base, "protocol", (payload) => {
      nextRelease("protocol", "0.0.1")(payload);
      const file = join(payload, "packages/contracts/dist/e1.js");
      const text = readFileSync(file, "utf8");
      assert.ok(text.includes('DESKTOP_PROTOCOL = "1"'));
      writeFileSync(file, text.replace('DESKTOP_PROTOCOL = "1"', 'DESKTOP_PROTOCOL = "2"'));
    }),
    derivedCommit("protocol", head),
  );
  await refuse("desktopProtocol", protocol.dir, protocol.commit, "desktop-protocol");
  // A manifest that signs protocol 1 over a payload whose API announces 2.
  const lie = signPackage(
    derive(base, "lie", (payload) => {
      nextRelease("lie", "0.0.1")(payload);
      const file = join(payload, "packages/contracts/dist/e1.js");
      writeFileSync(
        file,
        readFileSync(file, "utf8").replace('DESKTOP_PROTOCOL = "1"', 'DESKTOP_PROTOCOL = "2"'),
      );
    }),
    derivedCommit("lie", head),
    { declaredProtocol: "1" },
  );
  await refuse("declaredProtocolDiffers", lie.dir, lie.commit, "desktop-protocol-mismatch");
  const edited = signPackage(
    derive(base, "edited", (payload) => {
      nextRelease("edited", "0.0.1")(payload);
      const applied = readJson(join(payload, journalPath)).entries.at(-2).tag;
      writeFileSync(join(payload, migrationsPath, `${applied}.sql`), "\n-- p5 edit\n", {
        flag: "a",
      });
    }),
    derivedCommit("edited", head),
  );
  await refuse("editedAppliedMigration", edited.dir, edited.commit, "migration-history");
  const reordered = signPackage(
    derive(base, "reordered", (payload) => {
      nextRelease("reordered", "0.0.1")(payload);
      const journal = readJson(join(payload, journalPath));
      journal.entries.at(-2).when += 1;
      writeFileSync(join(payload, journalPath), `${JSON.stringify(journal, null, 2)}\n`);
    }),
    derivedCommit("reordered", head),
  );
  await refuse("rewrittenMigrationTimestamp", reordered.dir, reordered.commit, "migration-order");
  await refuse("sameRelease", n.dir, n.commit, "same-release");
  // Tampered copies of the valid N+1 package.
  const tampered = (name, change) => {
    const dir = join(packagesRoot, name);
    cpSync(n1.dir, dir, { recursive: true });
    chmodSync(dir, 0o700);
    change(dir);
    return dir;
  };
  await refuse(
    "payloadByteChanged",
    tampered("t-payload", (dir) => {
      const file = join(dir, "payload/apps/web/dist/index.html");
      const bytes = readFileSync(file);
      bytes[bytes.length - 2] ^= 1;
      writeFileSync(file, bytes);
    }),
    n1.commit,
    "payload-digest",
  );
  await refuse(
    "releaseManifestEdited",
    tampered("t-release", (dir) => {
      const release = readJson(join(dir, "release.json"));
      release.versions.schema = n.schema;
      writeFileSync(join(dir, "release.json"), JSON.stringify(release));
    }),
    n1.commit,
    "manifest-mismatch",
  );
  await refuse(
    "hostInventoryEdited",
    tampered("t-host", (dir) => {
      const host = readJson(join(dir, "host.json"));
      host.files[0].sha256 = "0".repeat(64);
      writeFileSync(join(dir, "host.json"), JSON.stringify(host));
    }),
    n1.commit,
    "host-signature",
  );
  await refuse(
    "signedByAnotherKey",
    tampered("t-key", (dir) => {
      signPackage(dir, n1.commit, { releaseKey: keys.other, hostKey: keys.other });
    }),
    n1.commit,
    "host-signature",
  );
  await refuse(
    "releaseSignedByAnotherKey",
    tampered("t-release-key", (dir) => {
      signPackage(dir, n1.commit, { releaseKey: keys.other });
    }),
    n1.commit,
    "release-signature",
  );
  await refuse("expectedCommitDiffers", n1.dir, n1b.commit, "host-mismatch");
  report.refusals = refusals;
  await verify(
    "COLLAB20-VERSION-01",
    "incompatible and tampered packages are refused without change while the three clients and the admitted attempt A1 are present (contract 2.11)",
    async () => {
      const record = await attemptRecord(appDatabase, a1.runId);
      assert.equal(record.state, "queued", "A1 moved during the refusals");
      assert.equal(record.generation, "0", "A1 was claimed during the refusals");
      for (const [name, read] of Object.entries(a1Queued))
        assert.equal(read.state, "queued", `${name} did not read A1 queued`);
      return { refusals: Object.keys(refusals).length, a1: record.state, clients: a1Queued };
    },
  );

  phase = "controlled update N → N+1";
  const plan = await expectOutcome(["plan", state, n1.dir, n1.commit], 0, "planned");
  assert.equal(plan.from.commit, n.commit);
  assert.equal(plan.to.commit, n1.commit);
  assert.deepEqual(
    plan.added.map(({ file }) => file),
    [`${String(Number(n1.schema)).padStart(4, "0")}_p5_update_probe.sql`],
  );
  // The plan names its database: apply and rollback refuse another (review finding 4).
  assert.equal(
    JSON.parse(readFileSync(join(state, "plans", plan.plan, "plan.json"), "utf8")).database,
    appDatabase,
  );
  const authorityAtBackup = await authorityOf(appDatabase);
  // A1 is released only once apply has closed admissions; apply waits for it before the stop.
  const applied = await underHold(["apply", state, plan.plan], plan.plan, a1);
  assert.equal(applied.result.killed, false);
  assert.equal(applied.result.code, 3, applied.result.stderr);
  assert.equal(applied.result.json?.state, "awaiting-stop", JSON.stringify(applied.result.json));
  assert.equal(await drainState(), "closed");
  const drained = await apiCall("POST", prepared.admissionPath, {
    cookie: prepared.authorCookie,
    body: prepared.admissionBody,
  });
  assert.equal(drained.status, 503);
  assert.equal(drained.json.error.code, "MAINTENANCE_DRAINING");
  await stopApi();
  const switched = await expectOutcome(["apply", state, plan.plan], 3, "awaiting-start");
  assert.match(switched.backupSha256, /^[0-9a-f]{64}$/);
  assert.equal(activeCommit(), n1.commit);
  assert.ok(sameHistory(await history(), n1.history));
  // N can no longer start on the migrated database: the exact-history guard stops it.
  await startApi({ release: join(state, "releases", n.commit), refused: true });
  await startApi();
  await expectOutcome(["apply", state, plan.plan], 0, "done");
  assert.equal(await drainState(), "open");
  assert.equal(await servedRelease(), "n1");
  assert.equal((await apiCall("GET", "/api/desktop")).headers["x-crewmunk-desktop-protocol"], "1");
  assert.equal(await receipt(w1.runPath, w1.authorCookie), w1.receiptSha256);
  await verify(
    "COLLAB20-PIN-01",
    "A1, admitted and queued before the update, holds apply at its drain (no stop, backup or switch), then runs once under N with its pinned plan revision, basis and plan hash before the stop; N+1 neither dispatches it again nor changes it",
    async () => {
      assert.deepEqual(applied.before, {
        settled: false,
        drainDone: false,
        admissions: "closed",
        attempt: "queued",
        active: n.commit,
        databases: [appDatabase],
      });
      assertOneDispatch(applied.after, a1, "A1 when apply stopped for the operator, N serving");
      const record = await attemptRecord(appDatabase, a1.runId);
      assertOneDispatch(record, a1, "A1 under N+1");
      return { before: applied.before, record };
    },
  );
  await verify(
    "COLLAB20-CLIENTS-01",
    "the three clients' sessions cross the update; each reads A1 in its own representation, all with one request version, run state and receipt",
    async () => {
      const reads = await clientReads(a1);
      const business = ({ version, runs, state, receipt }) => ({ version, runs, state, receipt });
      for (const name of ["legacy", "api"])
        assert.deepEqual(business(reads[name]), business(reads.current), `${name} diverges`);
      assert.equal(reads.current.state, "simulated");
      assert.deepEqual(
        [reads.current.shape, reads.legacy.shape, reads.api.shape],
        [3, "legacy", "legacy"],
      );
      return reads;
    },
  );
  await verify(
    "COLLAB20-UNTRUSTED-01",
    "under N+1, A1's command captured before the update and replayed by a's N-1 tab (same cookie, no representation header) returns the same run, and a new command built on that stale state is refused: one business write",
    async () => {
      const replay = await apiCall("POST", a1.admissionPath, {
        cookie: a1.authorCookie,
        body: a1.admissionBody,
      });
      const fresh = await apiCall("POST", a1.admissionPath, {
        cookie: a1.authorCookie,
        body: { ...a1.admissionBody, requestKey: randomUUID() },
      });
      const observed = {
        replay: `${replay.status} ${replay.json?.run?.id === a1.runId ? "same run" : replay.json?.error?.code}`,
        fresh: `${fresh.status} ${fresh.json?.error?.code ?? fresh.json?.run?.id}`,
      };
      assert.deepEqual(observed, { replay: "200 same run", fresh: "409 REVISION_CONFLICT" });
      assertOneDispatch(await attemptRecord(appDatabase, a1.runId), a1, "A1 after the replays");
      return observed;
    },
  );
  // The request approved under N is admitted under N+1: business state crossed the update.
  const {
    json: { run },
  } = await request("POST", prepared.admissionPath, {
    cookie: prepared.authorCookie,
    expect: 202,
    body: prepared.admissionBody,
  });
  const w2 = { runPath: `${prepared.path}/runs/${run.id}`, runId: run.id };
  w2.receiptSha256 = await observeWorkflowReceipt(
    w2.runPath,
    prepared.authorCookie,
    witnessHelpers,
  );
  // A right revoked under N+1, after the backup: the rollback must not bring it back (COLLAB20).
  await changeRight("revoke");
  // A right granted under N+1, after the backup: current when the rollback runs (COLLAB20).
  await changeRight("grant", "project.admit_recipe");
  // Revoked and granted again under N+1: the generations and the grant id move past the backup's,
  // the role's change count too, and formal roles go on (COLLAB20-RIGHTS-01).
  for (const capability of ["project.review_plans", "project.accept_candidate"]) {
    await changeRight("revoke", capability);
    await changeRight("grant", capability);
  }
  const manager = await login(fixture.identities.a);
  await request("DELETE", roleOfC(), { cookie: manager });
  await request("PUT", roleOfC(), { cookie: manager });
  await request("PUT", roleOfC("design"), { cookie: manager });
  await request("PUT", `/api/e1/projects/${fixture.projects.a}/formal-approval-roles`, {
    cookie: await login(fixture.identities.accessOnly),
    body: { enabled: true },
  });
  // An account revoked under N+1 (staging:accounts revoke): it must not sign in after the rollback.
  execFileSync(
    process.execPath,
    [
      join(state, "release/apps/api/dist/staging-accounts.js"),
      "revoke",
      fixture.identities.spare.email,
    ],
    { env: apiEnv(), stdio: "pipe" },
  );
  // Spend under N+1, after the backup: 250 cents against each of the budget's three caps.
  const irisCall = await billIrisReply(250);
  const memoryAfter = await changeMemory(memory);
  // A merge under N+1, after the backup, on a pull the backup holds as tracked.
  await query(
    appDatabase,
    `UPDATE github_request_pulls SET status='merged', approval=$2::jsonb, digest=$3, approved_at=now(),
       operation_id=gen_random_uuid(), merge_sha=$4 WHERE request_id=$1`,
    [
      pull.request_id,
      JSON.stringify({ actor: fixture.identities.a.id }),
      "a".repeat(64),
      "b".repeat(40),
    ],
  );
  // D41 point 2: the organisation's default cap changed under N+1, after the backup.
  await query(appDatabase, "UPDATE organizations SET default_cap_cents=12345 WHERE id=$1", [
    budget.organizationId,
  ]);
  report.update = {
    plan: plan.plan,
    backupSha256: switched.backupSha256,
    served: "n1",
    witnessReceiptKept: true,
    admittedUnderN1: w2.runId,
  };
  passed("controlledUpdate");
  before = await untouched();
  await refuse("downgrade", n.dir, n.commit, "schema-downgrade,release-downgrade");
  // An older signed release with the same schema as N+1.
  const older = signPackage(
    derive(base, "older", nextRelease("older", "0.0.0")),
    derivedCommit("older", head),
  );
  await refuse("olderSameSchema", older.dir, older.commit, "release-downgrade");
  passed("refusedWithoutChange", Object.keys(refusals).length);

  phase = "rollback N+1 → N by restore";
  // A2, approved under N, is admitted under N+1 and held queued until the rollback has closed
  // admissions; the rights and the sessions each client holds then are the current ones.
  const a2 = await admitHeld(approved.slice(2, 4));
  // A right N+1's schema allows and N's refuses (the probe migration widened the check): the
  // rollback cannot carry it into N's copy, so it skips and reports it (COLLAB20-RIGHTS-01). Last,
  // through SQL: N+1's API does not know it.
  await query(
    appDatabase,
    "INSERT INTO project_capabilities (project_id,user_id,capability) VALUES ($1,$2,$3)",
    [fixture.projects.a, fixture.identities.c.id, probeRight],
  );
  // The same for a change of c's design role: N's copy cannot hold it, so the role it counts goes.
  await query(
    appDatabase,
    `INSERT INTO workflow_role_history (id,project_id,actor_id,target_id,role,action)
     VALUES ($1,$2,$3,$4,'design','p5_probe')`,
    [probeChange, fixture.projects.a, fixture.identities.a.id, fixture.identities.c.id],
  );
  const rightsAtRollback = await rightsOf(appDatabase);
  const authorityAtRollback = await authorityOf(appDatabase);
  const oldCookies = Object.fromEntries(
    [...clientsOf(), { name: "access", person: fixture.identities.accessOnly }].map(
      ({ name, person }) => [name, sessions.get(person.id)],
    ),
  );
  const rolling = await underHold(["rollback", state, plan.plan], plan.plan, a2);
  assert.equal(rolling.result.killed, false);
  assert.equal(rolling.result.code, 3, rolling.result.stderr);
  assert.equal(rolling.result.json?.state, "awaiting-stop", JSON.stringify(rolling.result.json));
  assert.equal(await drainState(), "closed", "a rollback drains before the stop");
  await stopApi();
  const restored = await expectOutcome(["rollback", state, plan.plan], 3, "awaiting-start");
  assert.equal(activeCommit(), n.commit);
  assert.ok(sameHistory(await history(), n.history));
  await startApi();
  const rolledBack = await expectOutcome(["rollback", state, plan.plan], 0, "rolled-back");
  assert.equal(await drainState(), "closed", "a rollback reopens nothing by itself");
  // The work after the backup is listed by id, and reopening waits for its acknowledgement.
  const { postBackup } = rolledBack;
  assert.match(postBackup.backupAt, /^\d{4}-\d\d-\d\dT/);
  assert.ok(postBackup.rows.workflow_runs.some(([id]) => id === w2.runId));
  assert.ok(postBackup.requests.includes(prepared.path.split("/").at(-1)));
  assert.ok(postBackup.rows.chat_iris_calls.some(([id]) => id === irisCall));
  // A row changed in place after the backup (the merge) is listed too, not only new rows.
  assert.deepEqual(
    postBackup.changed.github_request_pulls.filter(([id]) => id === pull.request_id),
    [[pull.request_id, "p5-repository", "1"]],
  );
  assert.equal(postBackup.rows.github_request_pulls.length, 0);
  await expectRefusal(["reopen", state, plan.plan], "post-backup-unacknowledged");
  // D67: the restored copy is quarantined; acknowledging the list does not reopen it.
  await expectRefusal(
    ["reopen", state, plan.plan, postBackup.acknowledgement],
    "restore-quarantined",
  );
  const quarantine = reconcileRestore();
  assert.ok(quarantine, "the rollback by restore left no quarantine");
  assert.equal(quarantine.resumed.status, "resumed");
  assert.equal(await drainState(), "closed", "resume reopened admissions by itself");
  await expectOutcome(["reopen", state, plan.plan, postBackup.acknowledgement], 0, "reopened");
  assert.equal(await drainState(), "open");
  assert.equal(await servedRelease(), "n");
  // A fresh epoch: every session issued before the restore is gone.
  assert.equal((await apiCall("GET", "/api/e1/session", { cookie: w1.authorCookie })).status, 401);
  sessions.clear();
  const author = await login(fixture.identities.a);
  assert.equal(await receipt(w1.runPath, author), w1.receiptSha256);
  await request("GET", w2.runPath, { cookie: author, expect: 404 });
  const aside = restored.aside;
  assert.match(aside, /^crewmunk_test_after_[0-9a-f]{8}$/);
  const [{ kept }] = await query(
    aside,
    "SELECT count(*)::int AS kept FROM workflow_runs WHERE id=$1",
    [w2.runId],
  );
  assert.equal(kept, 1, "the writes after the backup are kept for reconciliation");
  const readRight =
    "SELECT count(*)::int AS n FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability=$3";
  const rightArgs = [fixture.projects.a, fixture.identities.c.id, lentRight];
  assert.equal(
    (await query(appDatabase, readRight, rightArgs))[0].n,
    0,
    "revoked right resurrected",
  );
  // At least the revoked right; COLLAB20-RIGHTS-01 below checks the rest.
  assert.ok(
    restored.reconciled.some(({ table, rows }) => table === "project_capabilities" && rows >= 1),
  );
  assert.ok(restored.window.some(({ table }) => table === "workflow_runs"));
  const spare = await apiCall("POST", "/api/e1/login", {
    body: { email: fixture.identities.spare.email, password: fixture.identities.spare.password },
  });
  assert.equal(spare.status, 401, "an account revoked after the backup signs in again");
  // The restore drops the Iris reply's spend, so each cap is lowered by it (floor 0).
  const limits = await query(
    appDatabase,
    "SELECT id::text AS id, limit_micros::text AS micros FROM workflow_budget_caps WHERE id = ANY($1::uuid[])",
    [[budget.organization, budget.project, budget.account]],
  );
  assert.deepEqual(
    Object.fromEntries(limits.map(({ id, micros }) => [id, micros])),
    {
      [budget.organization]: "6500000",
      [budget.project]: "5500000",
      [budget.account]: "3500000",
    },
    "the spend the restore dropped no longer counts against the caps",
  );
  // N has 0061 too, so the setting made after the backup is carried, not taken back.
  assert.deepEqual(
    await query(appDatabase, "SELECT default_cap_cents FROM organizations WHERE id=$1", [
      budget.organizationId,
    ]),
    [{ default_cap_cents: 12345 }],
    "the restore took the organisation's default cap back",
  );
  assert.ok(restored.reconciled.some(({ table, rows }) => table === "organizations" && rows === 1));
  // D32: a note forgotten after the backup stays forgotten, an edit stays, and the memory rows
  // keep their switch and barrier as the update left them, c's new one included.
  const notes = await query(
    appDatabase,
    "SELECT id::text, text FROM chat_memory_notes WHERE project_id=$1 ORDER BY text",
    [budget.projectId],
  );
  assert.deepEqual(
    notes,
    [
      { id: memory.notes[2], text: "P5 note 2" },
      { id: memory.notes[1], text: "P5 note edited" },
    ],
    "a forgotten or edited note came back with the restore",
  );
  assert.deepEqual(
    await query(
      appDatabase,
      `SELECT owner_id, learning, read_to::text, forgot_at::text, updated_at::text
       FROM chat_memory_state WHERE project_id=$1 ORDER BY owner_id`,
      [budget.projectId],
    ),
    memoryAfter,
    "the restore took the memory switch or barrier back",
  );
  assert.ok(
    restored.reconciled.some(({ table, rows }) => table === "chat_memory_notes" && rows === 1),
  );
  report.rollback = {
    aside,
    window: restored.window,
    reconciled: restored.reconciled,
    sessionsRevoked: true,
    witnessReceiptKept: true,
    postBackupRunAbsentAndKeptAside: true,
    revokedAccountStaysRevoked: true,
    capsLoweredByDroppedSpend: { droppedCents: 250, caps: 3 },
    forgottenMemoryStaysForgotten: true,
    quarantine: {
      members: quarantine.status.members.pending.length,
      blockers: quarantine.status.blockers,
      resumed: quarantine.resumed,
    },
    postBackup,
    state: rolledBack.state,
  };
  passed("rollbackByRestore");

  phase = "COLLAB20: after the rollback";
  const a2Request = a2.path.split("/").at(-1);
  const restoredRuns = async () =>
    (
      await query(appDatabase, "SELECT count(*)::int AS n FROM workflow_runs WHERE request_id=$1", [
        a2Request,
      ])
    )[0].n;
  await verify(
    "COLLAB20-PIN-02",
    "A2, admitted under N+1 and queued before the rollback, holds the rollback at its drain (no stop or restore), then runs once under N+1 with its pins before the stop; the restore lists it and its request as dropped and keeps it aside with that one dispatch",
    async () => {
      assert.deepEqual(rolling.before, {
        settled: false,
        drainDone: false,
        admissions: "closed",
        attempt: "queued",
        active: n1.commit,
        databases: [appDatabase],
      });
      assertOneDispatch(rolling.after, a2, "A2 when the rollback stopped for the operator");
      assert.ok(
        postBackup.rows.workflow_runs.some(([id]) => id === a2.runId),
        "A2 not listed",
      );
      assert.ok(postBackup.requests.includes(a2Request), "A2's request not listed");
      const kept = await attemptRecord(aside, a2.runId);
      assertOneDispatch(kept, a2, "A2 kept aside");
      return { before: rolling.before, kept };
    },
  );
  await verify(
    "COLLAB20-DUP-01",
    "no attempt is dispatched twice: A1, finished before the backup, is restored with its one dispatch and not listed as dropped; N runs nothing on A2's request after its start, the reconciliation and the reopening",
    async () => {
      assertOneDispatch(await attemptRecord(appDatabase, a1.runId), a1, "A1 restored");
      assert.ok(
        !postBackup.rows.workflow_runs.some(([id]) => id === a1.runId),
        "A1 listed as dropped",
      );
      // Two of N's worker sweeps after the reopening.
      await delay(4_500);
      assert.equal(await restoredRuns(), 0, "N ran A2's task again");
      return { a1: "one dispatch", a2RestoredRuns: 0 };
    },
  );
  await verify(
    "COLLAB20-CLIENTS-02",
    "after the rollback every session the three clients (and the access manager) held is refused; after a fresh sign-in each reads A1 in its own representation with one business state",
    async () => {
      const old = {};
      for (const [name, cookie] of Object.entries(oldCookies))
        old[name] = (await apiCall("GET", "/api/e1/session", { cookie })).status;
      assert.deepEqual(old, { current: 401, legacy: 401, api: 401, access: 401 });
      const reads = await clientReads(a1);
      const business = ({ version, runs, state, receipt }) => ({ version, runs, state, receipt });
      for (const name of ["legacy", "api"])
        assert.deepEqual(business(reads[name]), business(reads.current), `${name} diverges`);
      assert.equal(reads.current.state, "simulated");
      assert.deepEqual(
        [reads.current.shape, reads.legacy.shape, reads.api.shape],
        [3, "legacy", "legacy"],
      );
      return { old, reads };
    },
  );
  await verify(
    "COLLAB20-UNTRUSTED-02",
    "after the rollback, state from the dropped timeline writes nothing: A2's command replayed with a's pre-rollback cookie is refused (401) and A2's run id is unknown to a fresh session on the restored copy (404)",
    async () => {
      const replay = await apiCall("POST", a2.admissionPath, {
        cookie: oldCookies.current,
        body: a2.admissionBody,
        representation: "3",
      });
      const dropped = await apiCall("GET", a2.runPath, {
        cookie: await login(fixture.identities.a),
        representation: "3",
      });
      const observed = { replay: replay.status, dropped: dropped.status };
      assert.deepEqual(observed, { replay: 401, dropped: 404 });
      return observed;
    },
  );
  // Observed, open (the documented loss window, owner decision): the copy holds neither A2's run
  // nor its idempotency record, so only the operator's acknowledgement of the listed request stands
  // between A2's exact command (same requestKey), replayed by a fresh session, and a second run.
  collab20Observed.reAdmissionAfterReopen = await (async () => {
    const author = await login(fixture.identities.a);
    const again = await apiCall("POST", a2.admissionPath, {
      cookie: author,
      body: a2.admissionBody,
      representation: "3",
    });
    const rerun = again.json?.run?.id;
    const seen = { status: again.status, newRun: !!rerun && rerun !== a2.runId };
    if (rerun) {
      await observeWorkflowReceipt(`${a2.path}/runs/${rerun}`, author, witnessHelpers);
      const record = await attemptRecord(appDatabase, rerun);
      seen.dispatch = [record.generation, record.dispatched, record.called].join("/");
    }
    seen.runsOnA2Request = await restoredRuns();
    return seen;
  })().catch((error) => ({ error: error.message }));
  await verify(
    "COLLAB20-RIGHTS-01",
    "after the rollback and the reconciliation, the rights are those current when the rollback ran: the right revoked after the backup stays revoked, the one granted after it is kept, the one N's schema refuses is skipped and reported, and so is a role change N's schema refuses, the role it counts removed (fail closed); a sensitive right revoked and granted again comes back under a new grant id, no authority counter goes back (generations, capability version, formal roles revision) and the role change count is kept",
    async () => {
      const skipped = restored.reconciled.flatMap(({ skipped = [] }) => skipped);
      const key = { project_id: fixture.projects.a, user_id: fixture.identities.c.id };
      assert.deepEqual(skipped, [
        { table: "project_capabilities", key: { ...key, capability: probeRight }, code: "23514" },
        {
          table: "workflow_role_history",
          key: {
            id: probeChange,
            project_id: key.project_id,
            target_id: key.user_id,
            role: "design",
          },
          code: "23514",
        },
      ]);
      const removedRoles = restored.reconciled.find(
        ({ table }) => table === "workflow_role_history",
      )?.removedRoles;
      assert.deepEqual(removedRoles, [{ ...key, role: "design" }], "the uncarried change's role");
      const gone = [
        `capability ${key.project_id} ${key.user_id} ${probeRight}`,
        `role ${key.project_id} ${key.user_id} design`,
      ];
      const expected = rightsAtRollback.filter((right) => !gone.includes(right));
      const now = await rightsOf(appDatabase);
      const missing = expected.filter((right) => !now.includes(right));
      const extra = now.filter((right) => !expected.includes(right));
      assert.deepEqual({ missing, extra }, { missing: [], extra: [] });
      const after = await authorityOf(appDatabase);
      const grants = [authorityAtBackup, authorityAtRollback, after].map((a) => a.acceptGrant);
      assert.ok(grants[0] && grants[1] && grants[0] !== grants[1], JSON.stringify(grants));
      assert.ok(grants[2] && grants[2] !== grants[0], `old grant id kept: ${grants}`);
      const back = Object.entries(authorityAtRollback.counters).flatMap(([user, values]) =>
        Object.entries(values)
          .filter(([name, value]) => BigInt(after.counters[user]?.[name] ?? 0) < BigInt(value))
          .map(([name, value]) => `${user} ${name} ${value}→${after.counters[user]?.[name]}`),
      );
      if (after.formalRevision < authorityAtRollback.formalRevision)
        back.push(`formal revision ${authorityAtRollback.formalRevision}→${after.formalRevision}`);
      assert.deepEqual(back, [], "an authority counter went back");
      assert.deepEqual(
        [after.formal, after.roleChanges],
        [authorityAtRollback.formal, authorityAtRollback.roleChanges],
      );
      const c = fixture.identities.c.id;
      return {
        rights: now.length,
        skipped,
        removedRoles,
        acceptGrant: grants,
        c: [authorityAtBackup, authorityAtRollback, after].map((a) => a.counters[c]),
        formal: [authorityAtBackup, authorityAtRollback, after].map(
          (a) => `${a.formal}/${a.formalRevision}`,
        ),
        roleChanges: [authorityAtBackup, authorityAtRollback, after].map((a) => a.roleChanges),
      };
    },
  );
  await verify(
    "COLLAB20-AUTHORITY-01",
    "one business authority: the copy the rollback kept aside holds no session and opens read-only, and N+1 started on it does not serve it (the release's database-name guard), so the access manager's pre-rollback session writes nothing and the copy is unchanged",
    async () => {
      const [fence] = await query(
        aside,
        `SELECT (SELECT count(*)::int FROM session) AS sessions,
           current_setting('default_transaction_read_only') AS "readOnly"`,
      );
      assert.deepEqual(fence, { sessions: 0, readOnly: "on" }, "the aside copy is not fenced");
      const before = await rightsOf(aside);
      const attempt = await asideWrite(
        join(state, "releases", n1.commit),
        aside,
        oldCookies.access,
      );
      assert.deepEqual(
        await rightsOf(aside),
        before,
        `the aside copy took a write: ${JSON.stringify(attempt)}`,
      );
      assert.ok(!/^2/.test(attempt.write ?? ""), JSON.stringify(attempt));
      assert.deepEqual([attempt.start, attempt.guard], ["exit 1", true], JSON.stringify(attempt));
      return { fence, ...attempt };
    },
  );
  if (focused) {
    collab20Verdict();
    report.status = "PASS";
    return;
  }

  phase = "interrupted update N → N+1";
  report.interruptions = [];
  const releases = [n, n1b];
  const plan2 = (await expectOutcome(["plan", state, n1b.dir, n1b.commit], 0, "planned")).plan;
  const apply2 = ["apply", state, plan2];
  // Another operator holds the lock: apply refuses before it reads or writes the journal.
  const holder = pg("postgres");
  const held = await holder.connect();
  try {
    await held.query("SELECT pg_advisory_lock(7202611)");
    const idle = await untouched();
    await expectRefusal(apply2, "operator-busy");
    assert.deepEqual(await untouched(), idle, "a refused apply changed the host");
    assert.equal(existsSync(join(state, "plans", plan2, "journal")), false);
  } finally {
    held.release();
    await holder.end();
  }
  passed("operatorLockRefusesWithoutChange");
  // Killed inside the installer: the half-copied slot is never active and is redone.
  const slot = join(state, "releases", n1b.commit);
  const midInstall = await updater(apply2, {
    killWhen: async () =>
      existsSync(join(slot, "package.json")) &&
      !existsSync(join(slot, ".crewmunk-host-install.json")),
  });
  assert.equal(midInstall.killed, true);
  await consistent("stage (inside the installer)", releases);
  await killAt(apply2, "apply:stage");
  await consistent("stage (installed)", releases);
  await killAt(apply2, "apply:drain:before-wait");
  await consistent("drain (flag set)", releases);
  await killAt(apply2, "apply:drain");
  await consistent("drain (drained)", releases);
  await expectOutcome(apply2, 3, "awaiting-stop");
  await stopApi();
  await killAt(apply2, "apply:backup:before-rename");
  await consistent("backup (partial files)", releases);
  await killAt(apply2, "apply:backup");
  await consistent("backup (renamed)", releases);
  // A byte of the staged release changes on disk: apply refuses before migrating from it.
  const staged = join(state, "releases", n1b.commit, "apps/api/dist/main.js");
  const original = readFileSync(staged);
  writeFileSync(staged, Buffer.concat([Buffer.from([original[0] ^ 1]), original.subarray(1)]));
  await expectRefusal(apply2, "installed-release");
  assert.ok(sameHistory(await history(), n.history), "the database moved past N");
  writeFileSync(staged, original);
  passed("changedStageRefusedBeforeMigration");
  // Killed inside the migration transaction: PostgreSQL rolls the whole of it back.
  const midMigration = await updater(apply2, {
    killWhen: async () =>
      (
        await query(
          "postgres",
          "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=$1 AND query LIKE '%pg_sleep%' AND pid<>pg_backend_pid()",
          [appDatabase],
        )
      )[0].n > 0,
  });
  assert.equal(midMigration.killed, true);
  for (let wait = 0; wait < 100; wait++) {
    const [{ n: left }] = await query(
      "postgres",
      "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=$1 AND pid<>pg_backend_pid()",
      [appDatabase],
    );
    if (!left) break;
    await delay(100);
  }
  await consistent("migrate (inside the transaction)", releases);
  await killAt(apply2, "apply:migrate");
  await consistent("migrate (after commit)", releases);
  await killAt(apply2, "apply:switch:before-rename");
  assert.equal(lstatSync(join(state, "release.next")).isSymbolicLink(), true);
  await consistent("switch (next link written)", releases);
  await killAt(apply2, "apply:switch");
  await consistent("switch (renamed)", releases);
  await expectOutcome(apply2, 3, "awaiting-start");
  await consistent("switched", releases);
  await startApi();
  await killAt(apply2, "apply:reopen");
  await consistent("reopen", releases);
  await expectOutcome(apply2, 0, "done");
  assert.equal(await servedRelease(), "n1b");
  sessions.clear();
  assert.equal(await receipt(w1.runPath, await login(fixture.identities.a)), w1.receiptSha256);
  passed("interruptedUpdateResumed");

  phase = "interrupted rollback N+1 → N";
  const rollback2 = ["rollback", state, plan2];
  await killAt(rollback2, "rollback:drain");
  await consistent("rollback drain", releases);
  await expectOutcome(rollback2, 3, "awaiting-stop");
  await stopApi();
  for (const step of [
    "restore",
    "reconcile",
    "swap:between-renames",
    "swap",
    "files:after-aside",
    "files",
    "switch:before-rename",
    "switch",
  ]) {
    await killAt(rollback2, `rollback:${step}`);
    await consistent(`rollback ${step}`, releases);
  }
  await expectOutcome(rollback2, 3, "awaiting-start");
  await startApi();
  const rolledBack2 = await expectOutcome(rollback2, 0, "rolled-back");
  await reopenAfter(plan2, rolledBack2, true);
  assert.equal(await servedRelease(), "n");
  assert.ok(sameHistory(await history(), n.history));
  sessions.clear();
  assert.equal(await receipt(w1.runPath, await login(fixture.identities.a)), w1.receiptSha256);
  passed("interruptedRollbackResumed");

  phase = "code-only update N → N+1c";
  const pending = await prepareWorkflowWitness(fixture, witnessHelpers);
  const planC = await expectOutcome(["plan", state, n1c.dir, n1c.commit], 0, "planned");
  assert.deepEqual(planC.added, []);
  await expectOutcome(["apply", state, planC.plan], 3, "awaiting-stop");
  await stopApi();
  await expectOutcome(["apply", state, planC.plan], 3, "awaiting-start");
  // The operator starts N by mistake: same schema, so only the release commit tells.
  await startApi({ release: join(state, "releases", n.commit) });
  await expectRefusal(["apply", state, planC.plan], "health-release");
  await stopApi();
  await startApi();
  await expectOutcome(["apply", state, planC.plan], 0, "done");
  assert.equal(await servedRelease(), "n1c");
  // A write under N+1c: the rollback of a code-only update keeps it.
  const {
    json: { run: codeOnlyRun },
  } = await request("POST", pending.admissionPath, {
    cookie: pending.authorCookie,
    expect: 202,
    body: pending.admissionBody,
  });
  const w3 = { runPath: `${pending.path}/runs/${codeOnlyRun.id}` };
  w3.receiptSha256 = await observeWorkflowReceipt(w3.runPath, pending.authorCookie, witnessHelpers);
  await expectOutcome(["rollback", state, planC.plan], 3, "awaiting-stop");
  assert.equal(await drainState(), "closed");
  await stopApi();
  const binary = await expectOutcome(["rollback", state, planC.plan], 3, "awaiting-start");
  assert.equal(binary.aside, undefined, "a code-only rollback restores nothing");
  assert.equal(activeCommit(), n.commit);
  await startApi();
  await reopenAfter(
    planC.plan,
    await expectOutcome(["rollback", state, planC.plan], 0, "rolled-back"),
    false,
  );
  assert.equal(await servedRelease(), "n");
  assert.equal(await receipt(w3.runPath, pending.authorCookie), w3.receiptSha256);
  passed("codeOnlyRollbackKeepsWrites");

  phase = "a plan abandoned after its stage";
  // Nothing changed for the service before the drain: rolling back needs no stop.
  const plan3 = (await expectOutcome(["plan", state, n1.dir, n1.commit], 0, "planned")).plan;
  await killAt(["apply", state, plan3], "apply:stage");
  await expectOutcome(["rollback", state, plan3], 0, "rolled-back");
  assert.equal(await drainState(), "open");
  assert.equal(activeCommit(), n.commit);
  await expectOutcome(["reopen", state, plan3], 0, "reopened");
  passed("abandonedPlanRolledBackWithoutStop");

  phase = "a plan on the instance database (Q3)";
  // `crewmunk`, opened only on the explicit opt-in: N's own migrator migrates it from blank, and a
  // plan made there records it, so apply refuses it on crewmunk_test (review finding 4).
  await query("postgres", "CREATE DATABASE crewmunk");
  const instanceUrl = dbUrl.replace(/\/crewmunk_test$/, "/crewmunk");
  const migrator = join(state, "release/packages/db/dist/migrate-release.js");
  const migrated = JSON.parse(
    execFileSync(process.execPath, [migrator, "--instance-database"], {
      env: { ...baseEnv, CREWMUNK_DATABASE_URL: instanceUrl },
      encoding: "utf8",
    }),
  );
  assert.deepEqual(migrated, { applied: n.history.length, total: n.history.length });
  const instanceHistory = await query(
    "crewmunk",
    "SELECT hash, created_at FROM drizzle.__drizzle_migrations ORDER BY created_at, id",
  );
  assert.ok(
    sameHistory(
      instanceHistory.map(({ hash, created_at }) => [hash, Number(created_at)]),
      n.history,
    ),
  );
  const instance = {
    env: { CREWMUNK_DATABASE_URL: instanceUrl, CREWMUNK_ALLOW_INSTANCE_DATABASE: "1" },
  };
  const planI = (await expectOutcome(["plan", state, n1.dir, n1.commit], 0, "planned", instance))
    .plan;
  assert.equal(
    JSON.parse(readFileSync(join(state, "plans", planI, "plan.json"), "utf8")).database,
    "crewmunk",
  );
  await expectRefusal(["apply", state, planI], "plan-database");
  passed("instanceDatabasePlanBound");
  passed(
    "neverAMix",
    report.interruptions.every(
      ({ active, schema, start }) =>
        start === "running" || (start === "ready") === (active === schema),
    ),
  );
  const status = await expectOutcome(["status", state], 0);
  report.finalStatus = status;
  collab20Verdict();
  report.status = "PASS";
}

function cleanup() {
  for (const group of updaterGroups)
    try {
      process.kill(-group, "SIGKILL");
    } catch {}
  api?.child.kill("SIGKILL");
  api = undefined;
  asideApi?.kill("SIGKILL");
  webServer?.close();
  try {
    stopPostgres();
  } catch {
    report.cleanupFailed = true;
  }
  // Only this run's own lab under the temporary directory is ever removed.
  const owned =
    dirname(lab) === realpathSync(tmpdir()) && /^crewmunk-p5-[A-Za-z0-9]+$/.test(basename(lab));
  if (process.env.CREWMUNK_P5_KEEP_LAB || !owned) report.lab = lab;
  else rmSync(lab, { recursive: true, force: true });
}
// A run that hangs still stops its processes and removes its lab.
setTimeout(() => {
  report.failure = { phase, message: "deadline of 12 minutes reached" };
  cleanup();
  console.log(JSON.stringify(report, null, 2));
  process.exit(1);
}, 12 * 60_000).unref();
for (const signal of ["SIGINT", "SIGTERM"])
  process.once(signal, () => {
    cleanup();
    process.exit(1);
  });

try {
  await main();
} catch (error) {
  report.failure = { phase, message: String(error?.message ?? error).slice(0, 2000) };
  // One line a fault control can match (COLLAB24): the report below is pretty-printed.
  console.error(`FAIL ${report.failure.message.replace(/\s+/g, " ")}`);
  process.exitCode = 1;
} finally {
  await stopApi().catch(() => {});
  cleanup();
  console.log(JSON.stringify(report, null, 2));
}
