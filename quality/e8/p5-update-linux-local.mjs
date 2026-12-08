// P5 on Linux (M2 lots 10–11): the VPS form of the host updater (infra/update-host-release.mjs,
// CREWMUNK_SERVICES=compose) in a real Linux Docker Engine, on the instance database `crewmunk`:
// the compose project of infra/vps/compose.yaml with PostgreSQL 18 in its pod, release A installed
// by `init` and started as VPS_DEPLOY_RUNBOOK.md steps 4–8 do, then B (one migration) planned,
// applied and rolled back, refusals without change, and one apply and one rollback killed at each
// step and resumed. Synthetic data; Ed25519 test keys made in memory (only the public half is
// written, in the lab).
//
// On the Mac, under .cache/CONTAINER_LOCK, with the colima profile crewmunk-p5 running:
//   node quality/e8/p5-update-linux-local.mjs
// provisions the VM (the Node API image's own node binary, this Mac's pnpm 10.33.0, a pnpm store
// fed from the lockfile, the three images), runs the lab there as root and writes the receipt
// implementation/evidence/p5-local/P5_UPDATE_LINUX_RESULT.json. Run `pnpm build` first.
// In the VM it refuses any host but colima-crewmunk-p5: it replaces /opt/crewmunk, /etc/crewmunk,
// /var/lib/crewmunk and the compose project `crewmunk`.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import {
  constants,
  chmodSync,
  chownSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { request as httpRequest } from "node:http";
import { createRequire } from "node:module";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const self = fileURLToPath(import.meta.url);
const profile = "crewmunk-p5";
const vmTools = "/usr/local/lib/crewmunk-lab";
const nodeVersion = "26.14.0";
const images = {
  node: `node:${nodeVersion}-bookworm-slim`,
  caddy: "caddy:2.11-alpine",
  postgres:
    "docker.io/library/postgres@sha256:41fc5342eefba6cc2ccda736aaf034bbbb7c3df0fdb81516eba1ba33f360162c",
};
const receiptPath = join(ROOT, "implementation/evidence/p5-local/P5_UPDATE_LINUX_RESULT.json");

// ---- On the Mac: provision the colima VM, run the lab there, keep its receipt -------------------

function launch() {
  const ssh = (args, options = {}) =>
    execFileSync("colima", ["ssh", "-p", profile, "--", "sudo", ...args], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      ...options,
    });
  const lab = join(ROOT, ".cache/p5-linux-lab");
  const pnpmCli = realpathSync(execFileSync("which", ["pnpm"], { encoding: "utf8" }).trim());
  const pnpmPackage = dirname(dirname(pnpmCli));
  assert.equal(JSON.parse(readFileSync(join(pnpmPackage, "package.json"))).version, "10.33.0");
  rmSync(join(lab, "pnpm"), { recursive: true, force: true });
  cpSync(pnpmPackage, join(lab, "pnpm"), { recursive: true });
  const workspace = ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", ".npmrc"]
    .map((name) => `'${join(ROOT, name)}'`)
    .join(" ");
  ssh(
    [
      "sh",
      "-ec",
      `mkdir -p ${vmTools}/bin
for image in ${Object.values(images).join(" ")}; do
  docker image inspect "$image" >/dev/null 2>&1 || docker pull -q "$image" >/dev/null
done
[ "$(${vmTools}/node --version 2>/dev/null)" = v${nodeVersion} ] || docker run --rm -v ${vmTools}:/out ${images.node} cp /usr/local/bin/node /out/node
rm -rf ${vmTools}/pnpm && cp -R '${join(lab, "pnpm")}' ${vmTools}/pnpm
printf '#!/bin/sh\\nexec ${vmTools}/node ${vmTools}/pnpm/bin/pnpm.cjs "$@"\\n' > ${vmTools}/bin/pnpm
chmod 755 ${vmTools}/bin/pnpm && ln -sf ../node ${vmTools}/bin/node
D=$(mktemp -d) && cp ${workspace} "$D" && cd "$D"
PATH=${vmTools}/bin:$PATH pnpm fetch --frozen-lockfile --reporter=silent
cd / && rm -r "$D"`,
    ],
    { stdio: ["ignore", "ignore", "inherit"] },
  );
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim();
  const started = Date.now();
  let stdout = "";
  let code = 0;
  try {
    stdout = ssh(
      [
        "env",
        `PATH=${vmTools}/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
        "HOME=/root",
        `CREWMUNK_P5_HEAD=${head}`,
        ...["CREWMUNK_UPDATE_DEBUG", "CREWMUNK_P5_KEEP_LAB"].flatMap((key) =>
          process.env[key] === "1" ? [`${key}=1`] : [],
        ),
        `${vmTools}/node`,
        self,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
  } catch (error) {
    stdout = error.stdout ?? "";
    code = error.status ?? 1;
  }
  const start = stdout.indexOf("{\n");
  const report = start < 0 ? undefined : JSON.parse(stdout.slice(start));
  if (report) {
    // The lab itself, from packages to cleanup; the VM's provisioning above is not counted.
    report.durationSeconds = Math.round((Date.now() - started) / 1000);
    report.date = new Date().toISOString().slice(0, 10);
    writeFileSync(receiptPath, `${JSON.stringify(report, null, 2)}\n`);
  }
  console.log(JSON.stringify(report ?? { status: "FAIL", stdout: stdout.slice(-2000) }, null, 2));
  process.exitCode = code || (report?.status === "PASS" ? 0 : 1);
}

// ---- In the VM: the VPS layout -----------------------------------------------------------------

// Runbook step 4: the updater's root is /opt/crewmunk/p5, and the path compose.yaml mounts,
// /opt/crewmunk/release, is a fixed link to its `release` link.
const opt = "/opt/crewmunk";
const state = `${opt}/p5`;
const etc = "/etc/crewmunk";
const dataDir = "/var/lib/crewmunk";
const workflowRoot = `${dataDir}/workflow`;
const lab = "/var/tmp/crewmunk-p5-linux";
const composeFile = `${opt}/release/infra/vps/compose.yaml`;
const updaterScript = join(ROOT, "infra/update-host-release.mjs");
const migrationsPath = "packages/db/migrations";
const journalPath = `${migrationsPath}/meta/_journal.json`;
const apiOrigin = "http://127.0.0.1:3001";
const operatorLock = 7202611;
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const sameHistory = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const report = {
  control: "P5-UPDATE-LINUX-LOCAL",
  scope: "LOCAL",
  verdict: "LOCAL",
  status: "FAIL",
  database: "crewmunk",
  checks: {},
};
const passed = (name, value = true) => {
  report.checks[name] = value;
};
let phase = "preflight";
const run = (file, args, options = {}) =>
  execFileSync(file, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...options });
const compose = (...args) => run("docker", ["compose", "-f", composeFile, ...args]);

// ---- Signed test packages (stage 1) ------------------------------------------------------------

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

// A: this checkout's build, with infra/vps (the compose project, the origin Caddyfile, vps.mjs),
// its two unpinned images replaced by the lab's (runbook step 3 pins them in the repository).
function buildBase() {
  const payload = join(lab, "packages/base/payload");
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
    "infra/vps",
  ])
    copyInto(payload, path);
  const pinned = (image) =>
    run("docker", ["image", "inspect", "--format", "{{index .RepoDigests 0}}", image]).trim();
  const file = join(payload, "infra/vps/compose.yaml");
  writeFileSync(
    file,
    readFileSync(file, "utf8")
      .replace(/"<TECH LEAD: node[^"]*>"/, pinned(images.node))
      .replace(/"<TECH LEAD: caddy[^"]*>"/, pinned(images.caddy)),
  );
  return join(lab, "packages/base");
}

function derive(name, change) {
  const dir = join(lab, "packages", name);
  mkdirSync(dir, { mode: 0o700 });
  cpSync(join(lab, "packages/base/payload"), join(dir, "payload"), { recursive: true });
  change(join(dir, "payload"));
  return dir;
}

// A marked web bundle and a signed platform version; B and B2 add one expansion migration.
function release(label, version, { migration = false } = {}) {
  return (payload) => {
    const manifest = readJson(join(payload, "package.json"));
    writeFileSync(join(payload, "package.json"), `${JSON.stringify({ ...manifest, version })}\n`);
    const index = join(payload, "apps/web/dist/index.html");
    const html = readFileSync(index, "utf8");
    writeFileSync(
      index,
      html.replace("<head>", `<head><meta name="crewmunk-p5" content="${label}">`),
    );
    if (!migration) return;
    const journal = readJson(join(payload, journalPath));
    const last = journal.entries.at(-1);
    const tag = `${String(last.idx + 1).padStart(4, "0")}_p5_update_probe`;
    writeFileSync(
      join(payload, migrationsPath, `${tag}.sql`),
      'CREATE TABLE "p5_update_probe" ("id" integer PRIMARY KEY, "note" text NOT NULL);\n',
      { mode: 0o600 },
    );
    journal.entries.push({ ...last, idx: last.idx + 1, when: last.when + 1000, tag });
    writeFileSync(join(payload, journalPath), `${JSON.stringify(journal, null, 2)}\n`);
  };
}

function signPackage(dir, commit, key, platform = process.platform) {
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
  const version = (path) => readJson(join(payload, path)).version;
  const manifest = Buffer.from(
    JSON.stringify({
      format: "crewmunk-release/v3",
      commit,
      images: { postgres: images.postgres.split("@")[1] },
      versions: {
        platform: version("package.json"),
        schema: String(journal.entries.at(-1).idx),
        api: version("apps/api/package.json"),
        runner: version("apps/worker/package.json"),
        desktopProtocol,
      },
      migrations,
      migrationJournalSha256: index.get(journalPath).sha256,
    }),
  );
  const host = Buffer.from(
    JSON.stringify({
      format: "crewmunk-host-release/v1",
      commit,
      releaseSha256: digest(manifest),
      node: process.versions.node,
      platform,
      arch: process.arch,
      files,
    }),
  );
  for (const [name, bytes] of [
    ["release", manifest],
    ["host", host],
  ]) {
    writeFileSync(join(dir, `${name}.json`), bytes, { mode: 0o600 });
    writeFileSync(join(dir, `${name}.sig`), sign(null, bytes, key), { mode: 0o600 });
  }
  return {
    dir,
    commit,
    hostSha256: digest(host),
    schema: String(journal.entries.at(-1).idx),
    history: migrations.map(({ sha256 }, position) => [sha256, journal.entries[position].when]),
  };
}

// ---- Stage 1, in the VM's own namespace: lab, packages, init, pod and PostgreSQL ---------------

async function stage1() {
  phase = "preflight";
  assert.equal(process.platform, "linux");
  assert.equal(process.getuid(), 0, "the VPS form runs as root");
  assert.equal(hostname(), `colima-${profile}`, "this lab runs only in its own colima VM");
  const head = process.env.CREWMUNK_P5_HEAD ?? "";
  assert.match(head, /^[0-9a-f]{40}$/);
  report.commit = head;
  report.host = {
    platform: process.platform,
    arch: process.arch,
    kernel: run("uname", ["-r"]).trim(),
    node: process.versions.node,
    docker: run("docker", ["version", "--format", "{{.Server.Version}}"]).trim(),
    compose: run("docker", ["compose", "version", "--short"]).trim(),
  };

  phase = "lab";
  // This VM's previous lab, removed whole (the host name check above keeps it to the lab VM).
  if (existsSync(composeFile))
    run("docker", ["compose", "-f", composeFile, "down", "-v", "--remove-orphans"], {
      stdio: "ignore",
    });
  try {
    run("docker", ["network", "rm", "crewmunk_edge"], { stdio: "ignore" });
  } catch {}
  for (const path of [opt, etc, dataDir, lab]) rmSync(path, { recursive: true, force: true });
  mkdirSync(opt, { mode: 0o755 });
  mkdirSync(state, { mode: 0o700 });
  mkdirSync(lab, { mode: 0o700 });
  // Runbook step 5: the API's data directory, owned by its uid.
  mkdirSync(dataDir, { mode: 0o700 });
  chownSync(dataDir, 10001, 10001);
  const { renderEnv, writeEnvFiles } = await import(join(ROOT, "infra/vps/vps.mjs"));
  writeEnvFiles(etc, renderEnv({ host: "p5.crewmunk.test" }));

  phase = "signed packages";
  const keys = { trusted: generateKeyPairSync("ed25519"), other: generateKeyPairSync("ed25519") };
  writeFileSync(
    join(lab, "trust.pem"),
    keys.trusted.publicKey.export({ type: "spki", format: "pem" }),
    {
      mode: 0o600,
    },
  );
  buildBase();
  const commitOf = (label) =>
    createHash("sha1").update(`crewmunk-p5-linux:${label}:${head}`).digest("hex");
  const signed = (label, version, options) => ({
    ...signPackage(
      derive(label, release(label, version, options)),
      label === "a" ? head : commitOf(label),
      keys.trusted.privateKey,
    ),
    label,
  });
  const releases = {
    a: signed("a", "0.0.0"),
    b: signed("b", "0.0.1", { migration: true }),
    b2: signed("b2", "0.0.2", { migration: true }),
  };
  // Candidates refused by `plan`: A signed for darwin, B with one changed byte, a valid
  // signature over a compose file docker compose cannot load, and B signed by another key.
  const candidates = {
    darwin: signPackage(
      derive("darwin", release("darwin", "0.0.3")),
      commitOf("darwin"),
      keys.trusted.privateKey,
      "darwin",
    ),
    tampered: (() => {
      const dir = join(lab, "packages/tampered");
      cpSync(releases.b.dir, dir, { recursive: true });
      const file = join(dir, "payload/apps/web/dist/index.html");
      const bytes = readFileSync(file);
      bytes[bytes.length - 2] ^= 1;
      writeFileSync(file, bytes);
      return { dir, commit: releases.b.commit };
    })(),
    brokenCompose: signPackage(
      derive("broken", (payload) => {
        release("broken", "0.0.4", { migration: true })(payload);
        const file = join(payload, "infra/vps/compose.yaml");
        writeFileSync(file, `${readFileSync(file, "utf8")}\nservices: [\n`);
      }),
      commitOf("broken"),
      keys.trusted.privateKey,
    ),
    otherKey: signPackage(
      derive("other", release("other", "0.0.5", { migration: true })),
      commitOf("other"),
      keys.other.privateKey,
    ),
    // A valid compose file whose postgres service differs: the updater recreates api and web only.
    postgresChanged: signPackage(
      derive("pgchanged", (payload) => {
        release("pgchanged", "0.0.6", { migration: true })(payload);
        const file = join(payload, "infra/vps/compose.yaml");
        const text = readFileSync(file, "utf8");
        assert.ok(text.includes("shm_size: 128m"));
        writeFileSync(file, text.replace("shm_size: 128m", "shm_size: 256m"));
      }),
      commitOf("pgchanged"),
      keys.trusted.privateKey,
    ),
  };
  report.releases = Object.fromEntries(
    Object.values(releases).map(({ label, commit, hostSha256, schema }) => [
      label,
      { commit, hostSha256, schema },
    ]),
  );

  phase = "runbook step 4: init A";
  // A strict operator shell: the installed copy's modes must not depend on it (nor pnpm's).
  process.umask(0o077);
  const init = JSON.parse(
    run(process.execPath, [
      updaterScript,
      "init",
      state,
      releases.a.dir,
      join(lab, "trust.pem"),
      releases.a.commit,
    ]),
  );
  assert.equal(init.state, "installed");
  assert.equal(readlinkSync(`${state}/release`), `releases/${releases.a.commit}`);
  // The services read the copy as uids 10001 and 10002; only root writes it.
  const slot = `${state}/releases/${releases.a.commit}`;
  const modes = [
    slot,
    `${slot}/apps/api/dist/main.js`,
    `${slot}/.crewmunk-host-install.json`,
    `${slot}/node_modules/.pnpm`,
  ].map((path) => (lstatSync(path).mode & 0o7777).toString(8));
  assert.deepEqual(modes, ["755", "644", "644", "755"]);
  symlinkSync("p5/release", `${opt}/release`);
  passed("linuxPackageInstalled", { modes, root: (lstatSync(state).mode & 0o7777).toString(8) });

  phase = "runbook steps 6–7: pod, PostgreSQL 18, first owner";
  run("docker", ["network", "create", "crewmunk_edge"], { stdio: "ignore" });
  compose("up", "-d", "--wait", "pod", "postgres");
  // vps.mjs init-instance: solo creates `crewmunk`, migrates it and switches the instance to team.
  compose("run", "--rm", "--no-deps", "api", "node", "infra/vps/vps.mjs", "init-instance");
  writeFileSync(
    join(lab, "stage1.json"),
    JSON.stringify({ report, releases, candidates }, null, 2),
    { mode: 0o600 },
  );

  phase = "stage 2 in the pod's network namespace";
  const pod = compose("ps", "-q", "pod").trim();
  const pid = run("docker", ["inspect", "--format", "{{.State.Pid}}", pod]).trim();
  // As the operator runs the updater: sudo nsenter --net=/proc/<pod pid>/ns/net node ...
  const child = spawn(
    "nsenter",
    [`--net=/proc/${pid}/ns/net`, process.execPath, self, "--in-pod"],
    {
      stdio: ["ignore", "inherit", "inherit"],
      env: process.env,
    },
  );
  const [code] = await new Promise((done) => child.once("close", (...result) => done(result)));
  return code;
}

// ---- Stage 2, in the pod's namespace: 127.0.0.1 is PostgreSQL's, the API's and web's ----------

const env = Object.fromEntries(
  (existsSync(`${etc}/api.env`) ? readFileSync(`${etc}/api.env`, "utf8") : "")
    .split("\n")
    .filter((line) => /^[A-Z_]+=/.test(line))
    .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
);
const dbUrl = env.CREWMUNK_DATABASE_URL;
const { Pool } = createRequire(join(ROOT, "packages/db/package.json"))("pg");

function pg(database) {
  const url = new URL(dbUrl);
  return new Pool({
    host: "127.0.0.1",
    port: Number(url.port),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database,
    max: 1,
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

async function history() {
  const names = (await query("postgres", "SELECT datname FROM pg_database")).map((r) => r.datname);
  if (!names.includes("crewmunk")) return null;
  return (
    await query(
      "crewmunk",
      "SELECT hash, created_at FROM drizzle.__drizzle_migrations ORDER BY created_at, id",
    )
  ).map(({ hash, created_at }) => [hash, Number(created_at)]);
}

async function drainState() {
  if ((await history()) === null) return "renamed";
  const [{ draining }] = await query(
    "crewmunk",
    "SELECT draining FROM execution_maintenance WHERE singleton",
  );
  return draining ? "closed" : "open";
}

function get(port, path) {
  return new Promise((done) => {
    const request = httpRequest(
      { host: "127.0.0.1", port, path, agent: false, timeout: 3000 },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.once("end", () =>
          done({
            status: response.statusCode,
            headers: response.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    request.once("timeout", () => request.destroy());
    request.once("error", () => done(null));
    request.end();
  });
}

// What serves now: the API's release (its /readyz names its install marker) and web's bundle.
async function served(releases) {
  const ready = await get(3001, "/readyz");
  const index = await get(8080, "/");
  const label = (commit) =>
    Object.values(releases).find((r) => r.commit === commit)?.label ?? `unknown:${commit}`;
  return {
    api: ready?.status === 200 ? label(ready.headers["x-crewmunk-release"]) : null,
    web:
      index?.status === 200
        ? (/<meta name="crewmunk-p5" content="([a-z0-9]+)">/.exec(index.body)?.[1] ?? "unmarked")
        : null,
  };
}

async function waitServed(releases, label) {
  for (let attempt = 0; attempt < 240; attempt++) {
    const now = await served(releases);
    if (now.api === label && now.web === label) return now;
    await delay(500);
  }
  assert.fail(`${label} is not served: ${JSON.stringify(await served(releases))}`);
}

const updaterGroups = new Set();

function updater(args, { pauseAt, env: extra = {}, prefix = [] } = {}) {
  const [file, ...rest] = [...prefix, process.execPath, updaterScript, ...args];
  const child = spawn(file, rest, {
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      CREWMUNK_DATABASE_URL: dbUrl,
      CREWMUNK_ALLOW_INSTANCE_DATABASE: "1",
      CREWMUNK_SERVICES: "compose",
      CREWMUNK_WORKFLOW_STATE_ROOT: workflowRoot,
      CREWMUNK_API_HEALTH: apiOrigin,
      ...(pauseAt && { CREWMUNK_UPDATE_PAUSE_AT: pauseAt }),
      ...(process.env.CREWMUNK_UPDATE_DEBUG === "1" && { CREWMUNK_UPDATE_DEBUG: "1" }),
      ...extra,
    },
  });
  updaterGroups.add(child.pid);
  let stdout = "";
  let stderr = "";
  let killed = false;
  const timer = setTimeout(() => {
    killed = "timeout";
    process.kill(-child.pid, "SIGKILL");
  }, 600_000);
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    stdout += chunk;
    if (pauseAt && !killed && stdout.includes(`{"paused":"${pauseAt}"}`)) {
      killed = true;
      // The updater and any child it runs die together, as on a power cut.
      process.kill(-child.pid, "SIGKILL");
    }
  });
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    stderr += chunk;
  });
  return new Promise((done) =>
    child.once("close", (code) => {
      clearTimeout(timer);
      updaterGroups.delete(child.pid);
      let json;
      try {
        json = JSON.parse(stdout.trim().split("\n").at(-1));
      } catch {}
      done({ code, killed, json, stderr: stderr.trim() });
    }),
  );
}

async function expectOutcome(args, code, outcome, options) {
  const result = await updater(args, options);
  assert.equal(result.killed, false, `${args[0]} was killed`);
  assert.equal(
    result.code,
    code,
    `${args.join(" ")} → ${result.code}: ${result.stderr} ${JSON.stringify(result.json)}`,
  );
  if (outcome) assert.equal(result.json?.state, outcome, JSON.stringify(result.json));
  return result.json;
}

async function expectRefusal(args, reason, options) {
  const result = await updater(args, options);
  assert.equal(result.code, 1, `${args.join(" ")} was not refused: ${JSON.stringify(result.json)}`);
  assert.equal(result.stderr.split("\n")[0], `update refused: ${reason}`);
  return reason;
}

// D67: the operator's reconciliation of a restored copy, in the API container as the runbook runs
// it (VPS_DEPLOY_RUNBOOK.md 16): every member kept, no effect left to settle, no spend beyond what
// the rollback lowered the caps by, then resume. Null when the database is not quarantined.
function reconcileRestore(owner) {
  const cli = (...args) =>
    JSON.parse(compose("exec", "-T", "api", "node", "apps/api/dist/restore-reconcile.js", ...args));
  const status = cli("status");
  if (!status.quarantined) return null;
  for (const email of status.members.pending) cli("member", email, "keep", owner);
  assert.deepEqual(status.effects.intents, [], "an effect intent left sending or unknown");
  cli("spend", "0", "--evidence", "P5 Linux rollback: the updater lowered the caps", owner);
  return { status, resumed: cli("resume", owner) };
}

async function killAt(args, pauseAt) {
  const result = await updater(args, { pauseAt });
  assert.equal(result.killed, true, `${pauseAt} was never reached: ${result.stderr}`);
}

async function stage2() {
  const started = Date.now();
  const saved = readJson(join(lab, "stage1.json"));
  Object.assign(report, saved.report);
  const { releases, candidates } = saved;
  const { a, b, b2 } = releases;
  // The interrupted plan's two releases (B and B2 share one schema: name it after B2).
  const all = [a, b2];
  const activeCommit = () => readlinkSync(`${state}/release`).replace(/^releases\//, "");

  // Never a mix: the active link names a verified release; the database holds exactly one
  // release's history (or none between a rollback's two renames); whatever serves is the active
  // release, the API only on that release's own schema, and web the same bundle.
  async function consistent(label) {
    const commit = activeCommit();
    const active = all.find((release) => release.commit === commit);
    assert.ok(active, `${label}: the active path names ${commit}`);
    const verified = run(process.execPath, [
      join(ROOT, "infra/install-host-release.mjs"),
      join(state, "packages", commit),
      join(state, "trust.pem"),
      commit,
      join(state, "releases", commit),
      "--verify-only",
      "--staging",
    ]);
    assert.equal(JSON.parse(verified).status, "unchanged");
    const observed = await history();
    const schema = [active, ...all].find((release) => sameHistory(release.history, observed));
    assert.ok(observed === null || schema, `${label}: the database history is a mix`);
    const now = await served(releases);
    if (now.api)
      assert.ok(
        now.api === active.label && sameHistory(active.history, observed),
        `${label}: the API serves ${now.api} on ${schema?.label}, ${active.label} active`,
      );
    if (now.web) assert.equal(now.web, active.label, `${label}: web serves ${now.web}`);
    const seen = { label, active: active.label, schema: schema?.label ?? "renamed", ...now };
    report.interruptions.push(seen);
    return seen;
  }

  phase = "runbook step 8: A serves";
  const instance = await history();
  assert.ok(sameHistory(instance, a.history), "init-instance left another history");
  const [{ mode }] = await query("crewmunk", "SELECT mode FROM instance_mode");
  assert.equal(mode, "team");
  compose("up", "-d", "api", "web");
  await waitServed(releases, "a");
  passed("instanceDatabaseServedByA", { mode, migrations: instance.length });

  phase = "synthetic data on A";
  const { createDatabase } = await import(join(ROOT, "packages/db/dist/index.js"));
  const { setExecutionDrain } = await import(join(ROOT, "apps/api/dist/execution-maintenance.js"));
  const ids = {
    user: randomUUID(),
    organization: randomUUID(),
    project: randomUUID(),
    caps: [randomUUID(), randomUUID(), randomUUID()],
    binding: randomUUID(),
  };
  const owner = `p5-${ids.user}@example.invalid`;
  await query("crewmunk", `INSERT INTO "user" (id,name,email) VALUES ($1,'P5 Linux',$2)`, [
    ids.user,
    owner,
  ]);
  const session = (id) =>
    query(
      "crewmunk",
      `INSERT INTO session (id,expires_at,token,updated_at,user_id)
       VALUES ($1, now() + interval '1 day', $2, now(), $3)`,
      [id, randomUUID(), ids.user],
    );
  await session(randomUUID());
  await query("crewmunk", "INSERT INTO organizations (id,name) VALUES ($1,'P5 Linux')", [
    ids.organization,
  ]);
  // D67: the user is a member of every organisation, init-instance's included, so it can be the
  // audited actor of a restored copy's reconciliation.
  await query(
    "crewmunk",
    "INSERT INTO organization_memberships (organization_id,user_id) SELECT id, $1 FROM organizations",
    [ids.user],
  );
  await query(
    "crewmunk",
    "INSERT INTO projects (id,organization_id,name) VALUES ($1,$2,'P5 Linux')",
    [ids.project, ids.organization],
  );
  // Caps are provisioned drained, as the operator does (D14, D25).
  const database = createDatabase(dbUrl, true);
  try {
    await setExecutionDrain(database.pool, true);
    await database.pool.query(
      `INSERT INTO workflow_budget_caps(id,scope,scope_id,limit_micros)
       VALUES ($1,'organization',$2,9000000),($3,'project',$4,8000000),($5,'account',$6,6000000)`,
      [ids.caps[0], ids.organization, ids.caps[1], ids.project, ids.caps[2], randomUUID()],
    );
    await database.pool.query(
      `INSERT INTO workflow_budget_bindings(id,project_id,organization_cap_id,project_cap_id,account_cap_id)
       VALUES ($1,$2,$3,$4,$5)`,
      [ids.binding, ids.project, ...ids.caps],
    );
    await setExecutionDrain(database.pool, false);
  } finally {
    await database.pool.end();
  }

  phase = "refusals without change";
  const untouched = async () => ({
    active: readlinkSync(`${state}/release`),
    releases: readdirSync(`${state}/releases`).sort(),
    packages: readdirSync(`${state}/packages`).sort(),
    plans: readdirSync(`${state}/plans`).sort(),
    history: digest(JSON.stringify(await history())),
    admissions: await drainState(),
    ...(await served(releases)),
  });
  let before = await untouched();
  const refusals = {};
  const refuse = async (name, args, reason, options) => {
    refusals[name] = await expectRefusal(args, reason, options);
    assert.deepEqual(await untouched(), before, `${name} changed the host`);
  };
  const planOf = (candidate) => ["plan", state, candidate.dir, candidate.commit];
  await refuse("darwinPackageOnLinux", planOf(candidates.darwin), "host-mismatch");
  await refuse("payloadByteChanged", planOf(candidates.tampered), "payload-digest");
  await refuse("signedByAnotherKey", planOf(candidates.otherKey), "host-signature");
  await refuse("sameRelease", planOf(a), "same-release");
  await refuse("composeFileUnloadable", planOf(candidates.brokenCompose), "compose-file");
  await refuse("postgresServiceChanged", planOf(candidates.postgresChanged), "compose-services");
  // From the host's own namespace, 127.0.0.1 is not the pod's.
  await refuse("outsideThePodNamespace", planOf(b), "pod-namespace", {
    prefix: ["nsenter", "--net=/proc/1/ns/net"],
  });
  await refuse("instanceDatabaseWithoutOptIn", planOf(b), "database-url", {
    env: { CREWMUNK_ALLOW_INSTANCE_DATABASE: "" },
  });
  const holder = pg("postgres");
  const held = await holder.connect();
  try {
    await held.query("SELECT pg_advisory_lock($1)", [operatorLock]);
    await refuse("operatorLockHeld", planOf(b), "operator-busy");
  } finally {
    held.release();
    await holder.end();
  }

  phase = "update A → B on crewmunk";
  const plan = await expectOutcome(planOf(b), 0, "planned");
  assert.equal(readJson(join(state, "plans", plan.plan, "plan.json")).database, "crewmunk");
  before = await untouched();
  const testUrl = dbUrl.replace(/\/crewmunk$/, "/crewmunk_test");
  await refuse("planBoundToItsDatabase", ["apply", state, plan.plan], "plan-database", {
    env: { CREWMUNK_DATABASE_URL: testUrl },
  });
  report.refusals = refusals;
  passed("refusedWithoutChange", Object.keys(refusals).length);
  // One run: the updater drains, stops api and web, dumps, migrates, switches, recreates both.
  const applied = await expectOutcome(["apply", state, plan.plan], 0, "done");
  const journal = readFileSync(join(state, "plans", plan.plan, "journal"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const services = journal.filter(({ step }) => step === "services").map(({ phase }) => phase);
  assert.deepEqual(services, ["stopped", "started"]);
  assert.equal(activeCommit(), b.commit);
  assert.ok(sameHistory(await history(), b.history));
  assert.deepEqual(await served(releases), { api: "b", web: "b" });
  assert.equal(await drainState(), "open");
  report.update = { plan: plan.plan, backupSha256: applied.backupSha256, services };
  passed("updateWithMigrationOnCrewmunk");

  phase = "writes under B, after the switch";
  const afterSwitchSession = randomUUID();
  await session(afterSwitchSession);
  const [conversation, message, call] = [randomUUID(), randomUUID(), randomUUID()];
  await query(
    "crewmunk",
    `INSERT INTO chat_conversations (id,project_id,owner_id,title,is_default,created_at,updated_at)
     VALUES ($1,$2,$3,'P5 ledger',true,now(),now())`,
    [conversation, ids.project, ids.user],
  );
  await query(
    "crewmunk",
    `INSERT INTO chat_messages (id,conversation_id,sequence,role,text,request_key,request_payload_hash,created_at)
     VALUES ($1,$2,1,'user','P5 ledger',$3,$4,now())`,
    [message, conversation, randomUUID(), "0".repeat(64)],
  );
  await query(
    "crewmunk",
    `INSERT INTO chat_iris_calls (id,conversation_id,user_message_id,budget_binding_id,model,reserved_cents,state,deadline_at,created_at)
     VALUES ($1,$2,$3,$4,'p5-ledger',250,'reserved',now()+interval '1 hour',now())`,
    [call, conversation, message, ids.binding],
  );
  await query(
    "crewmunk",
    "UPDATE chat_iris_calls SET state='settled', spent_cents=250, settled_at=now() WHERE id=$1",
    [call],
  );
  writeFileSync(join(workflowRoot, "p5-after-switch"), "written under B\n", { mode: 0o600 });
  chownSync(join(workflowRoot, "p5-after-switch"), 10001, 10001);

  phase = "rollback B → A by restore";
  const rolledBack = await expectOutcome(["rollback", state, plan.plan], 0, "rolled-back");
  const aside = `crewmunk_after_${plan.plan.slice(0, 8)}`;
  assert.equal(rolledBack.aside, aside);
  assert.equal(activeCommit(), a.commit);
  assert.ok(sameHistory(await history(), a.history));
  assert.deepEqual(await served(releases), { api: "a", web: "a" });
  assert.equal(await drainState(), "closed", "a rollback reopens nothing by itself");
  const [{ sessions }] = await query("crewmunk", "SELECT count(*)::int AS sessions FROM session");
  assert.equal(sessions, 0, "a session survived the restore");
  // The business writes after the switch are kept aside; its sessions are not, and the copy opens
  // read-only (COLLAB20 fence), so nothing signed in under B can act on it.
  const [fence] = await query(
    aside,
    `SELECT (SELECT count(*) FROM chat_iris_calls WHERE id=$1)::int AS calls,
            (SELECT count(*) FROM session WHERE id=$2)::int AS "afterSwitch",
            (SELECT count(*) FROM session)::int AS sessions,
            current_setting('default_transaction_read_only') AS "readOnly"`,
    [call, afterSwitchSession],
  );
  assert.deepEqual(
    fence,
    { calls: 1, afterSwitch: 0, sessions: 0, readOnly: "on" },
    "the writes after the switch are kept in the aside database, fenced",
  );
  assert.ok(rolledBack.postBackup.rows.chat_iris_calls.some(([id]) => id === call));
  const limits = await query(
    "crewmunk",
    "SELECT id::text AS id, limit_micros::text AS micros FROM workflow_budget_caps WHERE id = ANY($1::uuid[])",
    [ids.caps],
  );
  assert.deepEqual(
    Object.fromEntries(limits.map(({ id, micros }) => [id, micros])),
    { [ids.caps[0]]: "6500000", [ids.caps[1]]: "5500000", [ids.caps[2]]: "3500000" },
    "the spend the restore dropped still counts against the caps",
  );
  const after = join(state, "plans", plan.plan, "workflow-after");
  assert.ok(existsSync(join(after, "p5-after-switch")));
  assert.ok(!existsSync(join(workflowRoot, "p5-after-switch")));
  await expectRefusal(["reopen", state, plan.plan], "post-backup-unacknowledged");
  // D67: the restored copy is quarantined until the operator reconciles and resumes it.
  await expectRefusal(
    ["reopen", state, plan.plan, rolledBack.postBackup.acknowledgement],
    "restore-quarantined",
  );
  const quarantine = reconcileRestore(owner);
  assert.equal(quarantine?.resumed.status, "resumed", "the rollback by restore left no quarantine");
  assert.equal(await drainState(), "closed", "resume reopened admissions by itself");
  await expectOutcome(
    ["reopen", state, plan.plan, rolledBack.postBackup.acknowledgement],
    0,
    "reopened",
  );
  assert.equal(await drainState(), "open");
  report.rollback = {
    aside,
    sessionsRevoked: sessions === 0,
    capsLoweredByDroppedSpend: { droppedCents: 250, caps: 3 },
    afterSwitchWritesKept: { database: aside, workflow: after },
    reconciled: rolledBack.reconciled,
    quarantine: { blockers: quarantine.status.blockers, resumed: quarantine.resumed },
    postBackup: rolledBack.postBackup,
  };
  passed("rollbackByRestoreOnCrewmunk");

  phase = "interrupted update A → B2";
  report.interruptions = [];
  const plan2 = (await expectOutcome(planOf(b2), 0, "planned")).plan;
  const apply2 = ["apply", state, plan2];
  for (const step of [
    "stage",
    "drain",
    "services:stopped",
    "backup:before-rename",
    "backup",
    "migrate",
    "switch:before-rename",
    "switch",
    "services:started",
  ]) {
    await killAt(apply2, `apply:${step}`);
    await consistent(`apply ${step}`);
  }
  // A cut between the API's start and web's: the rerun must bring web up, not report done.
  compose("stop", "web");
  await consistent("apply web down after the API started");
  await expectOutcome(apply2, 0, "done");
  assert.deepEqual(await consistent("applied"), {
    label: "applied",
    active: "b2",
    schema: "b2",
    api: "b2",
    web: "b2",
  });
  passed("interruptedUpdateResumed");

  phase = "interrupted rollback B2 → A";
  const rollback2 = ["rollback", state, plan2];
  for (const step of [
    "drain",
    "services:stopped",
    "restore",
    "reconcile",
    "swap:between-renames",
    "swap",
    "files:after-aside",
    "files",
    "switch:before-rename",
    "switch",
    "services:started",
  ]) {
    await killAt(rollback2, `rollback:${step}`);
    await consistent(`rollback ${step}`);
  }
  compose("stop", "web");
  await consistent("rollback web down after the API started");
  const rolledBack2 = await expectOutcome(rollback2, 0, "rolled-back");
  const listed = [rolledBack2.postBackup?.rows, rolledBack2.postBackup?.changed].some((group) =>
    Object.values(group ?? {}).some((rows) => rows.length),
  );
  assert.equal(reconcileRestore(owner)?.resumed.status, "resumed", "rollback2 left no quarantine");
  await expectOutcome(
    ["reopen", state, plan2, ...(listed ? [rolledBack2.postBackup.acknowledgement] : [])],
    0,
    "reopened",
  );
  assert.deepEqual(await consistent("rolled back"), {
    label: "rolled back",
    active: "a",
    schema: "a",
    api: "a",
    web: "a",
  });
  passed("interruptedRollbackResumed");
  passed("neverAMix", report.interruptions.length);
  report.finalStatus = (await updater(["status", state])).json;
  report.stage2Seconds = Math.round((Date.now() - started) / 1000);
  report.notCovered = [
    "the owner's real signing key and a release built by the release process for linux",
    "the VPS itself: its architecture, Cloudflare and the R2 backup",
    "a kill inside the installer or inside the migration transaction (P5-UPDATE-LOCAL, on the Mac)",
    "the workflow witness through the API (P5-UPDATE-LOCAL)",
  ];
  report.status = "PASS";
}

// ---- Entry -------------------------------------------------------------------------------------

function cleanup() {
  for (const group of updaterGroups)
    try {
      process.kill(-group, "SIGKILL");
    } catch {}
}

if (process.platform === "darwin") launch();
else if (process.argv[2] === "--in-pod") {
  setTimeout(() => {
    report.failure = { phase, message: "deadline of 25 minutes reached" };
    cleanup();
    console.log(JSON.stringify(report, null, 2));
    process.exit(1);
  }, 25 * 60_000).unref();
  try {
    await stage2();
  } catch (error) {
    report.failure = { phase, message: String(error?.message ?? error).slice(0, 2000) };
    process.exitCode = 1;
  } finally {
    cleanup();
    console.log(JSON.stringify(report, null, 2));
  }
} else {
  const started = Date.now();
  let code = 1;
  try {
    code = await stage1();
  } catch (error) {
    report.failure = { phase, message: String(error?.message ?? error).slice(0, 2000) };
    console.log(JSON.stringify(report, null, 2));
  } finally {
    // The lab's compose project, network and directories go; KEEP leaves them for inspection.
    if (!process.env.CREWMUNK_P5_KEEP_LAB) {
      try {
        if (existsSync(composeFile)) compose("down", "-v", "--remove-orphans");
        run("docker", ["network", "rm", "crewmunk_edge"], { stdio: "ignore" });
      } catch {}
      for (const path of [opt, etc, dataDir, lab]) rmSync(path, { recursive: true, force: true });
    }
    console.error(`p5-update-linux-local: ${Math.round((Date.now() - started) / 1000)} s`);
  }
  process.exitCode = code;
}
