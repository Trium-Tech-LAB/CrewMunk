import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import {
  constants,
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ROOT, availablePort, environmentFor } from "../e2/run.mjs";
import { containerRuntime } from "./container-runtime.mjs";
import { switchInstalledSlots, writeSwitchIntent } from "./host-switch-local.mjs";
import { executeWorkflowWitness, observeWorkflowReceipt } from "./workflow-witness.mjs";

const postgresImage = "sha256:41fc5342eefba6cc2ccda736aaf034bbbb7c3df0fdb81516eba1ba33f360162c";
let webPort = 4175;
let web = "http://127.0.0.1:4175";
const api = "http://127.0.0.1:3203";
const apiEntry = "apps/api/dist/main-e3.js";
const webEntry = "apps/web/dist/index.html";
const transitionCommits = [
  ["initial", "b4c4eeb8eb7f00336d0cb179c1e2f5bac6a9ebf3"],
  ["update", "abc10f29f2b8f6ab2b1ba18c5032dfc4ac636275"],
  ["incompatible", "9e2a131aa7fc78403127601ca14abbe1e3e12168"],
];
const stagingInitial = ["initial", "6bd510b75d49e1ef49ef787f59e447b037dc689d"];
const stagingMigrationInitial = ["initial", "7d7baf396fe05a7cf798b8b24f3bbe56a7cc416e"];
const stagingUpdate = ["update", "0efb4157e9bb3485c7260adec393e704c48169b2"];
const stagingApiEntry = "apps/api/dist/main.js";
const stagingInitializer = "apps/api/dist/init-workflow-staging.js";
const stagingMigration = "0033_workflow_runtime_identity.sql";
const transitionPaths = [];
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
class ControlFailure extends Error {}
const check = (value, reason) => {
  if (!value) throw new ControlFailure(reason);
};
const report = { control: "E8-LAB-13", status: "FAIL", simulated: true, checks: {} };
const env = environmentFor("base", {});
let phase = "preflight";
let lab;
let labInode;
let tlsDir;
let tls;
let installed;
let packageDir;
let publicKeyPath;
let refusedDestination;
let expectedState;
let stateTools;
let active;
let stopStagingChild;
let retainSwitchState = false;
let interrupted = false;
const stop = () => {
  interrupted = true;
  active?.child.kill("SIGINT");
  stopStagingChild?.();
};
process.once("SIGINT", stop);
process.once("SIGTERM", stop);

function command(binary, args, cwd = ROOT, environment = env) {
  return execFileSync(binary, args, {
    cwd,
    env: environment,
    timeout: 60_000,
    encoding: "utf8",
    stdio: "pipe",
  });
}

function buildRelease(sourceRoot = ROOT, vpsBuild = false) {
  command("pnpm", ["build"], sourceRoot, {
    ...env,
    NODE_ENV: "production",
    ...(vpsBuild && { VITE_CREWMUNK_DEPLOYMENT: "vps" }),
  });
  report.buildNodeEnv = "production";
}

async function prepareTls() {
  webPort = await availablePort();
  web = `https://127.0.0.1:${webPort}`;
  tlsDir = join(lab, "tls");
  mkdirSync(tlsDir, { mode: 0o700 });
  const ca = join(tlsDir, "ca.pem");
  const caKey = join(tlsDir, "issuer.key");
  const key = join(tlsDir, "web.key");
  const cert = join(tlsDir, "web.pem");
  const csr = join(tlsDir, "web.csr");
  const extensions = join(tlsDir, "web.conf");
  const openssl = (args) => command("/usr/bin/openssl", args, tlsDir);
  openssl([
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "1",
    "-batch",
    "-subj",
    "/CN=Crewmunk E8 CA de recette",
    "-addext",
    "basicConstraints=critical,CA:TRUE",
    "-keyout",
    caKey,
    "-out",
    ca,
  ]);
  openssl([
    "req",
    "-new",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-batch",
    "-subj",
    "/CN=127.0.0.1",
    "-keyout",
    key,
    "-out",
    csr,
  ]);
  writeFileSync(
    extensions,
    "basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:127.0.0.1\n",
    { mode: 0o600 },
  );
  openssl([
    "x509",
    "-req",
    "-in",
    csr,
    "-CA",
    ca,
    "-CAkey",
    caKey,
    "-CAcreateserial",
    "-days",
    "1",
    "-extfile",
    extensions,
    "-out",
    cert,
  ]);
  rmSync(caKey);
  chmodSync(cert, 0o600);
  chmodSync(key, 0o600);
  return { ca: readFileSync(ca), args: ["--tls", String(webPort), cert, key] };
}

function fileEntry(path, bytes) {
  return { path, bytes: bytes.length, sha256: digest(bytes) };
}

function createSigningKey() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  writeFileSync(publicKeyPath, publicKey.export({ type: "spki", format: "pem" }), { mode: 0o600 });
  return privateKey;
}

function createPackage(
  commit,
  {
    sourceRoot = ROOT,
    directory = packageDir,
    privateKey = createSigningKey(),
    historical = false,
    omitStagingInitializer = false,
  } = {},
) {
  const payload = join(directory, "payload");
  const files = [];
  function collect(path) {
    if (omitStagingInitializer && path === stagingInitializer) return;
    const source = join(sourceRoot, path);
    const stat = lstatSync(source);
    check(realpathSync(source) === source && !stat.isSymbolicLink(), "payload-non-canonique");
    if (stat.isDirectory()) {
      for (const name of readdirSync(source)) collect(`${path}/${name}`);
      return;
    }
    check(
      stat.isFile() &&
        /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/.test(path) &&
        !/(^|\/)(?:\.git|\.env[^/]*|node_modules|\.DS_Store)(?:\/|$)|\.(?:pem|key|log)$/i.test(
          path,
        ),
      "payload-fichier-refuse",
    );
    const destination = join(payload, path);
    mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
    copyFileSync(source, destination, constants.COPYFILE_EXCL);
    chmodSync(destination, 0o600);
    const bytes = readFileSync(destination);
    if (path.startsWith("apps/web/dist/") && /\.(?:html|m?js|css|map)$/i.test(path))
      check(!bytes.includes(sourceRoot), "racine-source-dans-la-release-web");
    files.push(fileEntry(path, bytes));
  }
  const workspaceManifests = ["apps", "packages"].flatMap((scope) =>
    readdirSync(join(sourceRoot, scope), { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isDirectory() && existsSync(join(sourceRoot, scope, entry.name, "package.json")),
      )
      .map((entry) => `${scope}/${entry.name}/package.json`),
  );
  const migrations = "packages/db/migrations";
  const journalPath = `${migrations}/meta/_journal.json`;
  const journal = readJson(join(sourceRoot, journalPath));
  const sql = readdirSync(join(sourceRoot, migrations))
    .filter((path) => path.endsWith(".sql"))
    .sort();
  for (const path of [
    ".npmrc",
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    ...workspaceManifests,
    "apps/api/dist",
    "apps/web/dist",
    "apps/web/vite.config.ts",
    "packages/contracts/dist",
    "packages/db/dist",
    "packages/domain/dist",
    ...(readJson(join(sourceRoot, "apps/api/package.json")).dependencies[
      "@crewmunk/git-integration"
    ]
      ? ["packages/git-integration/dist"]
      : []),
    ...sql.map((path) => `${migrations}/${path}`),
    journalPath,
    "quality/e1/run.mjs",
    "quality/e2/run.mjs",
    "quality/e2/lifecycle-control.mjs",
    "quality/e3/run.mjs",
    "quality/e3/context.mjs",
    "quality/e3/recipe-state.mjs",
    "quality/e5/gallery",
    "quality/e6/gallery",
    "quality/e6/run.mjs",
    ...(!historical ? ["quality/e6/tls-loopback.mjs"] : []),
    ...(sourceRoot !== ROOT ? ["quality/e8/execution-maintenance.mjs"] : []),
  ])
    collect(path);
  files.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  const index = new Map(files.map((file) => [file.path, file]));
  const releaseBytes = Buffer.from(
    JSON.stringify({
      format: "crewmunk-release/v2",
      commit,
      images: { postgres: postgresImage },
      versions: {
        platform: readJson(join(payload, "package.json")).version,
        schema: String(journal.entries.at(-1).idx),
        api: readJson(join(payload, "apps/api/package.json")).version,
        runner: readJson(join(payload, "apps/worker/package.json")).version,
      },
      migrations: sql.map((file) => ({ file, sha256: index.get(`${migrations}/${file}`).sha256 })),
      migrationJournalSha256: index.get(journalPath).sha256,
    }),
  );
  const hostBytes = Buffer.from(
    JSON.stringify({
      format: "crewmunk-host-release/v1",
      commit,
      releaseSha256: digest(releaseBytes),
      node: process.versions.node,
      platform: process.platform,
      arch: process.arch,
      files,
    }),
  );
  for (const [name, bytes] of [
    ["release", releaseBytes],
    ["host", hostBytes],
  ]) {
    writeFileSync(join(directory, `${name}.json`), bytes, { mode: 0o600 });
    writeFileSync(join(directory, `${name}.sig`), sign(null, bytes, privateKey), { mode: 0o600 });
  }
  report.checks.sourceRootAbsentFromWebAssets = true;
  return {
    commit,
    directory,
    index,
    hostSha256: digest(hostBytes),
    releaseSha256: digest(releaseBytes),
  };
}

function install(commit, target, directory = packageDir, verifyOnly = false, staging = false) {
  return spawnSync(
    process.execPath,
    [
      join(ROOT, "infra/install-host-release.mjs"),
      directory,
      publicKeyPath,
      commit,
      target,
      ...(staging ? ["--staging"] : []),
      ...(verifyOnly ? ["--verify-only"] : []),
    ],
    { cwd: ROOT, env, encoding: "utf8", timeout: 60_000, stdio: "pipe" },
  );
}

function verifyInstalledRelease(release, target, status, verifyOnly = status === "unchanged") {
  const { commit, directory, index, hostSha256 } = release;
  const result = install(commit, target, directory, verifyOnly, release.staging);
  check(result.status === 0 && !result.error, "installation-refusee");
  const issued = JSON.parse(result.stdout);
  check(
    issued.status === status &&
      issued.commit === commit &&
      issued.hostSha256 === hostSha256 &&
      issued.signedFiles === index.size &&
      issued.postgresImage === postgresImage &&
      (!release.staging || issued.profile === "staging"),
    "recu-installation-invalide",
  );
}

async function deadline(operation, milliseconds, reason) {
  let timer;
  try {
    return await Promise.race([
      operation,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new ControlFailure(reason)), milliseconds);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function launch(args) {
  check(!interrupted && !active, "lancement-interrompu");
  check(lstatSync(installed, { throwIfNoEntry: false })?.isDirectory(), "installation-e6-absente");
  const child = spawn(process.execPath, ["quality/e6/run.mjs", ...args], {
    cwd: installed,
    env,
    stdio: ["ignore", "pipe", "ignore"],
  });
  const closed = new Promise((resolve) => {
    child.once("error", () => resolve({ code: 1, signal: null }));
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  const ready = Promise.withResolvers();
  const runner = { child, closed, ready: ready.promise };
  active = runner;
  const prefix = `Preuves E6 : ${installed}/implementation/evidence/e6-local/lifecycle/runs/`;
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    if (line.startsWith(prefix)) runner.runId = line.slice(prefix.length);
    if (!line.startsWith("{")) return;
    try {
      const event = JSON.parse(line);
      if (event.event === "e6-local-ready") ready.resolve(event);
    } catch {}
  });
  return runner;
}

async function start() {
  const runner = launch(tls?.args ?? []);
  const event = await deadline(
    Promise.race([
      runner.ready,
      runner.closed.then(() => {
        throw new ControlFailure("e6-sortie-avant-ready");
      }),
    ]),
    120_000,
    "e6-ready-hors-delai",
  );
  check(
    event.webOrigin === web &&
      event.stateRoot === expectedState &&
      event.fixturePath === join(expectedState, "fixture.json"),
    "e6-identite-inattendue",
  );
  return runner;
}

async function stopOwned(resume) {
  if (!active) return;
  const { child, closed } = active;
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGINT");
  const outcome = await deadline(closed, 60_000, "e6-arret-hors-delai");
  const id = active.runId;
  active = undefined;
  if (resume === undefined) return;
  check(outcome.code === 0 && outcome.signal === null && uuid.test(id), "e6-arret-incomplet");
  const directory = join(installed, "implementation/evidence/e6-local/lifecycle/runs", id);
  const result = stateTools.privateJson(join(directory, "RESULT.json"));
  const resources = stateTools.privateJson(join(directory, "RESOURCE_REGISTER.json"));
  check(
    result.runId === id &&
      result.code === 0 &&
      result.cleanupSucceeded &&
      result.recipeReady &&
      result.persistentDataPreserved &&
      result.e3ExecutorSimulated &&
      result.stateRoot === expectedState &&
      resources.resume === resume &&
      resources.persistent === true &&
      result.ownedProcesses.length === 2 &&
      result.ownedProcesses.some(
        (item) => item.name === "api-worker" && item.exitCode === 0 && item.signal === null,
      ) &&
      result.ownedProcesses.some(
        (item) =>
          item.name === "web-preview" && [0, 143].includes(item.exitCode) && item.signal === null,
      ),
    "e6-recu-persistant-invalide",
  );
  return id;
}

function httpsRead(path, options, read) {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      web + path,
      { ca: tls.ca, ...options, rejectUnauthorized: true, signal: AbortSignal.timeout(5000) },
      (res) =>
        Promise.resolve()
          .then(() => read(res))
          .then(resolve, reject),
    );
    req.once("error", reject);
    req.end(options.body);
  });
}

function http(origin, path, options = {}) {
  if (tls && origin === web) {
    return httpsRead(path, options, async (res) => {
      const chunks = [];
      let size = 0;
      for await (const chunk of res) {
        size += chunk.length;
        check(size <= 8 * 1024 * 1024, "reponse-https-excessive");
        chunks.push(chunk);
      }
      const headers = new Headers();
      for (let i = 0; i < res.rawHeaders.length; i += 2)
        headers.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
      check(res.statusCode < 300 || res.statusCode >= 400, "redirection-https-inattendue");
      return new Response(Buffer.concat(chunks), { status: res.statusCode, headers });
    });
  }
  return fetch(origin + path, { ...options, redirect: "error", signal: AbortSignal.timeout(5000) });
}

async function observeRuntime(runner, index) {
  const assertSigned = (path, bytes) => {
    const expected = index.get(path);
    check(
      expected && expected.bytes === bytes.length && expected.sha256 === digest(bytes),
      "octets-non-signes",
    );
    return expected.sha256;
  };
  const page = await http(web, "/");
  check(
    page.status === 200 && page.headers.get("content-type")?.startsWith("text/html"),
    "html-non-servi",
  );
  const html = Buffer.from(await page.arrayBuffer());
  const htmlHash = assertSigned(webEntry, html);
  const scripts = [
    ...html.toString("utf8").matchAll(/<script\b[^>]*\bsrc="(\/assets\/[A-Za-z0-9._-]+\.js)"/g),
  ];
  check(scripts.length > 0, "aucun-javascript-servi");
  const jsHashes = {};
  for (const [, asset] of scripts) {
    const response = await http(web, asset);
    check(response.status === 200, "javascript-non-servi");
    jsHashes[asset] = assertSigned(
      `apps/web/dist${asset}`,
      Buffer.from(await response.arrayBuffer()),
    );
  }

  const entryPath = join(installed, apiEntry);
  const children = command("/usr/bin/pgrep", ["-P", String(runner.child.pid)], installed)
    .trim()
    .split(/\s+/);
  check(children.length && children.every((pid) => /^\d+$/.test(pid)), "processus-e6-absents");
  const ps = command(
    "/bin/ps",
    ["-ww", "-p", children.join(","), "-o", "pid=,ppid=,command="],
    installed,
  );
  const matches = ps
    .trim()
    .split("\n")
    .map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/))
    .filter(
      (match) =>
        match?.[2] === String(runner.child.pid) && match[3] === `${process.execPath} ${entryPath}`,
    );
  check(matches.length === 1, "entree-api-processus-inattendue");
  const listener = command(
    "/usr/sbin/lsof",
    ["-nP", "-a", "-p", matches[0][1], "-iTCP:3203", "-sTCP:LISTEN", "-Fpn"],
    installed,
  );
  check(listener.split("\n").includes("n127.0.0.1:3203"), "entree-api-sans-port-attendu");
  const health = await http(api, "/healthz");
  check(health.status === 200 && (await health.json()).status === "ok", "entree-api-non-prete");
  if (tls) {
    const receipt = command(
      "/usr/sbin/lsof",
      ["-nP", `-iTCP:${webPort}`, "-sTCP:LISTEN", "-Fpn"],
      installed,
    )
      .trim()
      .split("\n")
      .filter((line) => line.startsWith("p") || line.startsWith("n"));
    check(
      receipt.length === 2 &&
        children.includes(receipt[0].slice(1)) &&
        receipt[1] === `n127.0.0.1:${webPort}`,
      "entree-web-https-hors-loopback",
    );
  }
  return {
    htmlSha256: htmlHash,
    javascriptSha256: jsHashes,
    apiEntrySha256: assertSigned(apiEntry, readFileSync(entryPath)),
  };
}

async function request(
  method,
  path,
  { cookie = "", body, expect = 200, origin = web, csrf = "1" } = {},
) {
  check(!interrupted && path.startsWith("/api/") && !path.startsWith("//"), "requete-interrompue");
  const payload = body ? JSON.stringify(body) : undefined;
  const response = await http(web, path, {
    method,
    headers: {
      origin,
      cookie,
      ...(csrf ? { "x-crewmunk-csrf": csrf } : {}),
      ...(payload
        ? {
            "content-type": "application/json",
            "content-length": String(Buffer.byteLength(payload)),
          }
        : {}),
    },
    body: payload,
  });
  check(response.status === expect, `recette-http-${method}-${response.status}-attendu-${expect}`);
  return { json: await response.json(), cookies: response.headers.getSetCookie() };
}

async function login(account) {
  const { cookies } = await request("POST", "/api/e1/login", {
    body: { email: account.email, password: account.password },
  });
  const cookie = cookies.map((value) => value.split(";", 1)[0]).join("; ");
  check(cookie.length > 0, "session-non-emise");
  if (tls) {
    check(
      cookies.some(
        (value) =>
          value.startsWith("__Secure-crewmunk-e1.session_token=") &&
          /;\s*Secure(?:;|$)/i.test(value) &&
          /;\s*HttpOnly(?:;|$)/i.test(value) &&
          /;\s*SameSite=Lax(?:;|$)/i.test(value) &&
          !/;\s*Domain=/i.test(value),
      ),
      "session-https-sans-attributs-attendus",
    );
  }
  const { json } = await request("GET", "/api/e1/session", { cookie });
  check(json.user?.id === account.id, "identite-session-inattendue");
  return cookie;
}

async function exerciseTls(fixture, cookie, databaseUrl) {
  const trustFailure = await httpsRead("/", { ca: undefined }, (res) => res.resume()).then(
    () => undefined,
    (error) => error.code,
  );
  check(
    ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY"].includes(trustFailure),
    "autorite-non-fournie-acceptee",
  );
  const plaintextFailure = await http(`http://127.0.0.1:${webPort}`, "/").then(
    () => undefined,
    (error) => error.cause?.code,
  );
  check(["UND_ERR_SOCKET", "ECONNRESET"].includes(plaintextFailure), "http-clair-non-rejete");
  const wrongHost = await http(web, "/", {
    headers: { Host: `localhost:${webPort}` },
    servername: "",
  });
  check(wrongHost.status === 421, "autorite-http-non-canonique-acceptee");
  report.checks.tlsPinnedCaLoopbackOnly = true;

  for (const options of [
    { origin: `http://127.0.0.1:${webPort}` },
    { origin: `https://localhost:${webPort}` },
    { csrf: "" },
  ]) {
    const { json } = await request("POST", "/api/e1/logout", {
      cookie,
      body: {},
      expect: 403,
      ...options,
    });
    check(json.error?.code === "ORIGIN_NOT_ALLOWED", "origine-ou-csrf-non-rejete");
  }
  await request("GET", "/api/e1/session", { cookie });
  report.checks.secureCookieAndExactOriginCsrf = true;

  await httpsRead(
    `/api/e6/projects/${fixture.projects.a}/stream`,
    { headers: { cookie, accept: "text/event-stream" } },
    async (res) => {
      check(
        res.statusCode === 200 && res.headers["content-type"]?.startsWith("text/event-stream"),
        "flux-e6-non-servi",
      );
      let events = "";
      for await (const chunk of res) {
        events += chunk;
        check(events.length <= 4096, "flux-e6-sans-evenement");
        if (/id: \d+\nevent: revision\ndata: \{"revision":"\d+"\}\n\n/.test(events)) return;
      }
      throw new ControlFailure("flux-e6-interrompu");
    },
  );
  report.checks.authenticatedE6StreamOverTls = true;

  await observePostgres(databaseUrl);
}

async function observePostgres(databaseUrl) {
  const { createDatabase } = await import(
    pathToFileURL(join(installed, "packages/db/dist/index.js")).href
  );
  const { pool } = createDatabase(databaseUrl);
  try {
    const result = await pool.query("SHOW server_version_num");
    const version = Number(result.rows[0].server_version_num);
    check(Math.floor(version / 10_000) === 18, "version-postgres-inattendue");
    report.postgresVersion = version;
  } finally {
    await pool.end();
  }
}

const witnessHelpers = { check, login, request };
const executeWitness = (fixture) => executeWorkflowWitness(fixture, witnessHelpers);
const observeSimulatedRun = (path, cookie) => observeWorkflowReceipt(path, cookie, witnessHelpers);

function fingerprintState() {
  return digest(
    Buffer.concat(
      ["resource.json", "recipe-e3.json"].map((file) => readFileSync(join(expectedState, file))),
    ),
  );
}

function installedFile(directory = installed) {
  const path = join(directory, apiEntry);
  const { ino, dev, mtimeMs } = lstatSync(path);
  return JSON.stringify({ ino, dev, mtimeMs, sha256: digest(readFileSync(path)) });
}

function retainRuntimeEvidence(directory, label) {
  const evidence = directory && join(directory, "implementation/evidence");
  if (evidence && existsSync(evidence)) {
    check(realpathSync(evidence) === evidence, "recu-non-canonique");
    renameSync(evidence, join(lab, label));
  }
}

async function cleanup() {
  if (active) await stopOwned();
  if (!lab) return;
  const stat = lstatSync(lab);
  check(
    stat.isDirectory() &&
      !stat.isSymbolicLink() &&
      stat.ino === labInode &&
      stat.uid === process.getuid() &&
      (stat.mode & 0o777) === 0o700 &&
      realpathSync(lab) === lab,
    "banc-non-possede",
  );
  if (retainSwitchState) {
    report.recoveryDirectory = lab;
    return;
  }
  if (expectedState) {
    check(!lstatSync(`${expectedState}.lock`, { throwIfNoEntry: false }), "verrou-e6-encore-actif");
  }
  if (expectedState && lstatSync(expectedState, { throwIfNoEntry: false })) {
    const { resetRecipe } = await import(pathToFileURL(join(installed, "quality/e2/run.mjs")).href);
    stateTools.validateE3ResetFiles(expectedState);
    const reset = await resetRecipe(expectedState, join(lab, "reset"), {
      validateFiles: stateTools.validateE3ResetFiles,
      ports: [3203, webPort, 4176],
    });
    check(
      reset.code === 0 &&
        reset.preserved &&
        reset.nativeResourcesAbsent &&
        !existsSync(expectedState),
      "nettoyage-e6-incomplet",
    );
    report.checks.ownedStateRemoved = true;
  }
  if (expectedState) {
    const parent = dirname(expectedState);
    const owner = lstatSync(parent, { throwIfNoEntry: false });
    if (owner) {
      check(
        owner.isDirectory() &&
          !owner.isSymbolicLink() &&
          owner.uid === process.getuid() &&
          (owner.mode & 0o777) === 0o700 &&
          realpathSync(parent) === parent,
        "dossier-etat-non-possede",
      );
      rmdirSync(parent);
    }
  }
  retainRuntimeEvidence(installed, "raw-e6");
  for (const entry of transitionPaths.filter((path) => basename(path).startsWith("slot-")))
    retainRuntimeEvidence(entry, `raw-e6-${basename(entry)}`);
  for (const entry of [
    packageDir,
    installed,
    refusedDestination,
    publicKeyPath,
    tlsDir,
    ...transitionPaths,
  ]) {
    if (!entry || !existsSync(entry)) continue;
    const item = lstatSync(entry);
    check(
      dirname(entry) === lab &&
        item.uid === process.getuid() &&
        !item.isSymbolicLink() &&
        realpathSync(entry) === entry,
      "copie-non-possedee",
    );
    rmSync(entry, { recursive: item.isDirectory() });
  }
  report.checks.ownedPackageAndInstallRemoved = true;
}

async function prepareOwnedState() {
  stateTools = await import(pathToFileURL(join(installed, "quality/e3/recipe-state.mjs")).href);
  const candidateState = stateTools.e3LocalStateRoot(false, true);
  check(!lstatSync(dirname(candidateState), { throwIfNoEntry: false }), "etat-e6-preexistant");
  expectedState = candidateState;
}

async function verifyWitness(witness) {
  const cookie = witness.authorCookie;
  const {
    json: { user },
  } = await request("GET", "/api/e1/session", { cookie });
  check(user.id === witness.authorId, "identite-non-reprise");
  const {
    json: { request: resumed },
  } = await request("GET", witness.path, { cookie });
  const {
    json: { run },
  } = await request("GET", witness.runPath, { cookie });
  check(
    witness.path.endsWith(`/${resumed.id}`) &&
      witness.runPath.endsWith(`/${run.id}`) &&
      run.state === "simulated" &&
      witness.receiptSha256 === digest(JSON.stringify(run.receipt)),
    "demande-ou-recu-non-repris",
  );
  return resumed;
}

async function verifyDrainedAdmission(witness) {
  const existing = await verifyWitness(witness);
  const body = {
    requestKey: randomUUID(),
    expectedVersion: existing.version,
    basisHash: existing.approvalBasisHash,
    planRevision: existing.plan.revision,
  };
  const refused = await request("POST", `${witness.path}/tasks/local/runs`, {
    cookie: witness.authorCookie,
    expect: 503,
    body,
  });
  check(refused.json.error?.code === "MAINTENANCE_DRAINING", "nouvelle-admission-non-refusee");
  return body;
}

async function exerciseRuntime(index, verifyInstallation) {
  await prepareOwnedState();

  phase = "demarrage-initial";
  const first = await start();
  report.runtime = await observeRuntime(first, index);
  const before = stateTools.readE3RecipeState(expectedState);
  check(
    before.resource.image === `docker.io/library/postgres@${postgresImage}`,
    "image-non-attendue",
  );
  const fixture = stateTools.privateJson(before.context.fixturePath);
  const witness = await executeWitness(fixture);
  if (tls) await exerciseTls(fixture, witness.authorCookie, before.context.databaseUrl);
  report.checks.simulatedReceiptFromInstalledApi = true;
  report.firstRun = await stopOwned(false);
  const stateHash = fingerprintState();
  const installedIdentity = installedFile();

  phase = "reinstallation";
  verifyInstallation("unchanged");
  check(
    installedFile() === installedIdentity && fingerprintState() === stateHash,
    "reinstallation-a-mute",
  );
  report.checks.reinstallUnchanged = true;

  phase = "reprise";
  const second = await start();
  check(
    JSON.stringify(await observeRuntime(second, index)) === JSON.stringify(report.runtime),
    "reprise-runtime-different",
  );
  const after = stateTools.readE3RecipeState(expectedState);
  check(
    after.resource.resourceId === before.resource.resourceId &&
      after.resource.volumeName === before.resource.volumeName &&
      after.recipe.instanceId === before.recipe.instanceId &&
      fingerprintState() === stateHash,
    "reprise-etat-different",
  );
  await verifyWitness(witness);
  report.checks.sameIdentityVolumeRequestAndReceipt = true;
  report.secondRun = await stopOwned(true);
  check(report.firstRun !== report.secondRun, "recu-de-reprise-duplique");
}

function buildTransitionRelease(
  [name, commit],
  privateKey,
  { staging = false, vpsBuild = staging } = {},
) {
  const sourceRoot = join(lab, `source-${name}`);
  const directory = join(lab, `package-${name}`);
  const slot = join(lab, `slot-${name}`);
  const archive = join(lab, `source-${name}.tar`);
  transitionPaths.push(sourceRoot, directory, slot, archive);
  mkdirSync(sourceRoot, { mode: 0o700 });
  command("git", [
    "archive",
    `--output=${archive}`,
    commit,
    ".npmrc",
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "tsconfig.base.json",
    "apps",
    "packages",
    "quality/e1",
    "quality/e2",
    "quality/e3",
    "quality/e5/gallery",
    "quality/e6",
    "quality/e8/execution-maintenance.mjs",
  ]);
  command("/usr/bin/tar", ["-xf", archive], sourceRoot);
  rmSync(archive);
  command(
    "pnpm",
    [
      "install",
      "--offline",
      "--frozen-lockfile",
      "--ignore-scripts",
      ...(vpsBuild ? ["--ignore-pnpmfile"] : []),
    ],
    sourceRoot,
  );
  buildRelease(sourceRoot, vpsBuild);
  const release = {
    ...createPackage(commit, {
      sourceRoot,
      directory,
      privateKey,
      historical: name === "incompatible",
    }),
    staging,
  };
  const manifest = readJson(join(directory, "release.json"));
  verifyInstalledRelease(release, slot, "installed");
  report.releases[name] = {
    commit,
    schema: manifest.versions.schema,
    migrationJournalSha256: manifest.migrationJournalSha256,
    migrationSetSha256: digest(
      JSON.stringify([manifest.migrationJournalSha256, manifest.migrations]),
    ),
    hostSha256: release.hostSha256,
    releaseSha256: release.releaseSha256,
  };
  return { ...release, slot, sourceRoot, manifest };
}

function stagingReleaseIdentity(release) {
  const index = readFileSync(join(release.directory, "payload", webEntry), "utf8");
  const script = /<script\b[^>]*\bsrc="(\/assets\/[A-Za-z0-9_.-]+\.js)"/.exec(index)?.[1];
  check(script && release.index.has(`apps/web/dist${script}`), "script-staging-non-atteste");
  return {
    commit: release.commit,
    hostSha256: release.hostSha256,
    apiSha256: release.index.get(stagingApiEntry).sha256,
    webIndexSha256: release.index.get(webEntry).sha256,
    webScriptSha256: release.index.get(`apps/web/dist${script}`).sha256,
  };
}

async function runSignedStagingChild(mode) {
  check(!interrupted, "staging-interrompu");
  const child = spawn(process.execPath, ["quality/e8/https-proxy-origin-local.mjs", mode, lab], {
    cwd: ROOT,
    env: {
      ...env,
      CREWMUNK_CONTAINER_RUNTIME: containerRuntime.name,
      PLAYWRIGHT_BROWSERS_PATH: resolve(
        ROOT,
        process.env.PLAYWRIGHT_BROWSERS_PATH || ".cache/ms-playwright",
      ),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let forced;
  let timedOut = false;
  let oversized = false;
  let output = "";
  let diagnostics = "";
  stopStagingChild = () => {
    if (forced || child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGTERM");
    forced = setTimeout(() => child.kill("SIGKILL"), 60_000);
  };
  const timer = setTimeout(() => {
    timedOut = true;
    stopStagingChild();
  }, 8 * 60_000);
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    if (oversized) return;
    if (output.length + chunk.length <= 64 * 1024) {
      output += chunk;
    } else {
      oversized = true;
      stopStagingChild();
    }
  });
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    if (diagnostics.length < 8192) diagnostics += chunk.slice(0, 8192 - diagnostics.length);
  });
  let spawnFailed = false;
  child.once("error", () => {
    spawnFailed = true;
  });
  try {
    const { code, signal } = await new Promise((done) =>
      child.once("close", (code, signal) => done({ code, signal })),
    );
    if (code !== 0 || signal || timedOut || oversized || interrupted || spawnFailed) {
      retainSwitchState = true;
      const location = diagnostics.match(
        /"location":"((?:https-proxy-origin-local|host-switch-local|staging-workflow-(?:browser|job)|workflow-witness)\.mjs:\d+:\d+)"/,
      )?.[1];
      report.stagingChildFailure = { code, signal, timedOut, oversized, spawnFailed, location };
      throw new ControlFailure("conducteur-staging-refuse");
    }
    try {
      return JSON.parse(output);
    } catch {
      throw new ControlFailure("recu-staging-invalide");
    }
  } finally {
    clearTimeout(timer);
    clearTimeout(forced);
    stopStagingChild = undefined;
  }
}

function signedChildMatches(child, switched, { intentSha256, initial, update, finalCommit }) {
  const sameRelease = (actual, expected) =>
    actual &&
    Object.keys(actual).length === Object.keys(expected).length &&
    Object.entries(expected).every(([key, value]) => actual[key] === value);
  return (
    child?.control === "E8-HTTPS-PROXY-ORIGIN-01" &&
    child.status === "PASS" &&
    child.checks?.cleanup === true &&
    switched?.intentSha256 === intentSha256 &&
    sameRelease(switched.initial, initial) &&
    sameRelease(switched.updated, update) &&
    sameRelease(switched.rollback, initial) &&
    switched.finalCommit === finalCommit
  );
}

async function exerciseSignedStaging() {
  report.releases = {};
  phase = "préparation des releases de staging";
  const privateKey = createSigningKey();
  const [first, updated] = [stagingInitial, stagingUpdate].map((entry) =>
    buildTransitionRelease(entry, privateKey, { staging: true }),
  );
  check(
    [first, updated].every(
      ({ manifest }) =>
        manifest.versions.schema === "33" && manifest.migrations.at(-1).file === stagingMigration,
    ) &&
      report.releases.initial.migrationSetSha256 === report.releases.update.migrationSetSha256 &&
      first.index.get("pnpm-lock.yaml").sha256 === updated.index.get("pnpm-lock.yaml").sha256,
    "compatibilite-staging-inattendue",
  );
  const initial = stagingReleaseIdentity(first);
  const update = stagingReleaseIdentity(updated);
  check(initial.apiSha256 !== update.apiSha256, "entree-staging-identique");
  verifyInstalledRelease(first, first.slot, "unchanged", false);
  verifyInstalledRelease(updated, updated.slot, "unchanged", false);
  report.checks.reinstallStagingSlotsUnchanged = true;

  phase = "refus du paquet staging incomplet";
  const incompleteDirectory = join(lab, "package-staging-incomplet");
  transitionPaths.push(incompleteDirectory);
  const incomplete = createPackage(updated.commit, {
    sourceRoot: updated.sourceRoot,
    directory: incompleteDirectory,
    privateKey,
    omitStagingInitializer: true,
  });
  check(
    incomplete.index.size === updated.index.size - 1 && !incomplete.index.has(stagingInitializer),
    "paquet-temoin-staging-invalide",
  );
  const refused = install(incomplete.commit, refusedDestination, incomplete.directory, false, true);
  check(
    refused.status === 1 &&
      !refused.error &&
      refused.stderr.trim() === "L’inventaire signé du profil staging est incomplet." &&
      !existsSync(refusedDestination),
    "paquet-staging-incomplet-accepte",
  );
  report.checks.signedStagingPackageWithoutInitializerRefused = true;

  phase = "bascule signée du vrai staging HTTPS";
  transitionPaths.push(join(lab, "switch-intent.json"), join(lab, "switch-intent.sig"));
  const intentSha256 = writeSwitchIntent(lab, first, updated, privateKey);
  const child = await runSignedStagingChild("--signed-staging");
  const switched = child?.signedStaging;
  check(
    signedChildMatches(child, switched, {
      intentSha256,
      initial,
      update,
      finalCommit: updated.commit,
    }) &&
      child.stagingWorkflow?.reactSameOrigin === true &&
      child.stagingJob?.completedJobAndReceiptUnchangedAfterRestart === true &&
      switched.updatePreservedDrainAndReceipt === true &&
      switched.rollbackKeptAdmissionsClosed === true,
    "preuve-de-bascule-staging-incomplete",
  );
  verifyInstalledRelease(updated, installed, "unchanged");
  verifyInstalledRelease(first, first.slot, "unchanged");
  report.signedStaging = {
    intentSha256,
    initial,
    updated: update,
    rollback: initial,
    updatePreservedDrainAndReceipt: true,
    rollbackKeptAdmissionsClosed: true,
    finalCommit: updated.commit,
    httpsCleanup: true,
  };
}

async function exerciseSignedStagingMigration() {
  report.releases = {};
  phase = "préparation des releases pour la migration de staging";
  const privateKey = createSigningKey();
  const first = buildTransitionRelease(stagingMigrationInitial, privateKey, { vpsBuild: true });
  const updated = buildTransitionRelease(stagingUpdate, privateKey, { staging: true });
  const journalPath = "packages/db/migrations/meta/_journal.json";
  const firstJournal = readJson(join(first.directory, "payload", journalPath));
  const updatedJournal = readJson(join(updated.directory, "payload", journalPath));
  const initialSql = first.manifest.migrations;
  const updatedSql = updated.manifest.migrations;
  const previousLastMigration = initialSql.at(-1);
  const addedMigration = updatedSql.at(-1);
  const prefixLength = initialSql.length;
  const { version, dialect, entries } = firstJournal;
  const migrationPrefixSha256 = digest(JSON.stringify([version, dialect, entries, initialSql]));
  check(
    first.manifest.versions.schema === "32" &&
      updated.manifest.versions.schema === "33" &&
      prefixLength === 33 &&
      updatedSql.length === prefixLength + 1 &&
      entries.length === prefixLength &&
      updatedJournal.entries.length === prefixLength + 1 &&
      previousLastMigration.file === "0032_project_live_revisions.sql" &&
      addedMigration.file === stagingMigration &&
      updatedJournal.entries.at(-1).idx === 33 &&
      `${updatedJournal.entries.at(-1).tag}.sql` === addedMigration.file &&
      migrationPrefixSha256 ===
        digest(
          JSON.stringify([
            updatedJournal.version,
            updatedJournal.dialect,
            updatedJournal.entries.slice(0, prefixLength),
            updatedSql.slice(0, prefixLength),
          ]),
        ) &&
      first.index.get("pnpm-lock.yaml").sha256 === updated.index.get("pnpm-lock.yaml").sha256,
    "prefixe-de-migrations-staging-inattendu",
  );
  const initial = stagingReleaseIdentity(first);
  const update = stagingReleaseIdentity(updated);
  check(initial.apiSha256 !== update.apiSha256, "entree-staging-identique");
  verifyInstalledRelease(first, first.slot, "unchanged", false);
  verifyInstalledRelease(updated, updated.slot, "unchanged", false);
  report.checks.reinstallStagingSlotsUnchanged = true;
  report.migration = { prefixLength, migrationPrefixSha256, added: addedMigration };

  phase = "migration signée et retour au schéma 0032";
  transitionPaths.push(join(lab, "switch-intent.json"), join(lab, "switch-intent.sig"));
  const intentSha256 = writeSwitchIntent(lab, first, updated, privateKey);
  const child = await runSignedStagingChild("--signed-staging-migration");
  const switched = child?.signedMigration;
  const witnessChecks = [
    "migratedOnceAndReplayNoop",
    "oldReleaseRefusedMigratedDatabase",
    "oldSchemaRestoredOnFreshCluster",
    "postMigrationJobOnlyOnSource",
    "recoveredProjectRevisionWithoutOldSession",
  ];
  check(
    signedChildMatches(child, switched, {
      intentSha256,
      initial,
      update,
      finalCommit: first.commit,
    }) &&
      witnessChecks.every((key) => switched[key] === true) &&
      /^[a-f0-9]{64}$/.test(switched.backupSha256),
    "preuve-de-migration-staging-incomplete",
  );
  verifyInstalledRelease(first, installed, "unchanged");
  verifyInstalledRelease(updated, updated.slot, "unchanged");
  report.signedMigration = {
    intentSha256,
    backupSha256: switched.backupSha256,
    initial,
    updated: update,
    rollback: initial,
    ...Object.fromEntries(witnessChecks.map((key) => [key, true])),
    finalCommit: first.commit,
    httpsCleanup: true,
  };
}

function maintenance(action) {
  return JSON.parse(
    command(process.execPath, ["quality/e8/execution-maintenance.mjs", action], installed),
  );
}

async function drain() {
  const first = maintenance("drain");
  check(first.state === "draining" || first.state === "drained", "drain-refuse");
  const deadline = Date.now() + 8000;
  do {
    const status = maintenance("status");
    if (status.state === "drained" && !status.orphanedWorkflow) return;
    await delay(100);
  } while (Date.now() < deadline);
  throw new ControlFailure("drain-incomplet");
}

async function checkIncompatibleRelease() {
  const runner = launch([]);
  const failure = await deadline(
    Promise.race([
      runner.closed,
      runner.ready.then(() => {
        throw new ControlFailure("schema-incompatible-accepte");
      }),
    ]),
    120_000,
    "schema-incompatible-hors-delai",
  );
  check(
    failure.code === 1 && failure.signal === null && uuid.test(runner.runId),
    "schema-incompatible-sans-refus",
  );
  active = undefined;
  const directory = join(
    installed,
    "implementation/evidence/e6-local/lifecycle/runs",
    runner.runId,
  );
  const result = stateTools.privateJson(join(directory, "RESULT.json"));
  const incident = stateTools.privateJson(join(directory, "FAILURE.json"));
  check(
    incident.phase === "validate-resume" &&
      result.runId === runner.runId &&
      result.code === 1 &&
      result.recipeReady === false &&
      result.cleanupSucceeded === true &&
      result.persistentDataPreserved === true &&
      result.stateRoot === expectedState &&
      result.ownedProcesses.length === 0,
    "schema-incompatible-recu-inattendu",
  );
  for (const port of [3203, 4175, 4176, webPort]) await availablePort(port);
  return runner.runId;
}

async function observeTransitionRuntime(release) {
  const runtime = await observeRuntime(await start(), release.index);
  for (const [path, expected] of [
    ["/readyz", "ready"],
    ["/storagez", "ready"],
  ]) {
    const response = await http(api, path);
    check(
      response.status === 200 && (await response.json()).status === expected,
      "release-non-prete",
    );
  }
  return runtime;
}

function observeSignedDatabase(directory, databaseUrl, witnesses) {
  const probe = `
    import { createHash } from "node:crypto";
    import { readFileSync } from "node:fs";
    import { createDatabase, assertDatabaseMigrationsCurrent } from "./packages/db/dist/index.js";
    const { databaseUrl, runIds } = JSON.parse(readFileSync(0, "utf8"));
    const { pool } = createDatabase(databaseUrl);
    const client = await pool.connect();
    try {
      await client.query("BEGIN READ ONLY");
      const { rows: [{ state }] } = await client.query(
        "SELECT jsonb_build_object(" +
        "'journal', (SELECT jsonb_agg(jsonb_build_array(hash, created_at) ORDER BY created_at,id) FROM drizzle.__drizzle_migrations), " +
        "'instance', (SELECT instance_id FROM workflow_fixture_identity WHERE fixture_version=3), " +
        "'draining', (SELECT draining FROM execution_maintenance WHERE singleton), " +
        "'totalRuns', (SELECT count(*) FROM workflow_runs), " +
        "'runs', (SELECT jsonb_agg(to_jsonb(r) ORDER BY id) FROM workflow_runs r WHERE id=ANY($1::uuid[]))) AS state",
        [runIds],
      );
      if (!state.instance || state.draining !== true ||
          state.totalRuns !== runIds.length || state.runs?.length !== runIds.length)
        throw new Error("Projection de transition incomplète.");
      let compatible = true;
      try {
        await assertDatabaseMigrationsCurrent(client);
      } catch (error) {
        if (error.message !== "Schéma PostgreSQL E2 absent, ancien ou divergent ; migration explicite requise.")
          throw error;
        compatible = false;
      }
      console.log(JSON.stringify({
        compatible,
        sha256: createHash("sha256").update(JSON.stringify(state)).digest("hex"),
      }));
    } finally {
      await client.query("ROLLBACK");
      client.release();
      await pool.end();
    }
  `;
  const readback = spawnSync(process.execPath, ["--input-type=module", "-e", probe], {
    cwd: directory,
    env,
    encoding: "utf8",
    input: JSON.stringify({
      databaseUrl,
      runIds: witnesses.map(({ runPath }) => basename(runPath)),
    }),
    timeout: 15_000,
    maxBuffer: 4096,
  });
  check(readback.status === 0 && !readback.error, "lecture-du-schema-refusee");
  return JSON.parse(readback.stdout);
}

async function cutAfterFirstRename() {
  const child = spawn(process.execPath, ["quality/e8/host-switch-local.mjs", "--interrupt", lab], {
    cwd: ROOT,
    env,
    stdio: ["pipe", "pipe", "ignore"],
  });
  const stopped = Promise.withResolvers();
  child.once("error", () => stopped.resolve({ code: 1, signal: null }));
  child.once("close", (code, signal) => stopped.resolve({ code, signal }));
  const detached = Promise.withResolvers();
  const lines = createInterface({ input: child.stdout });
  lines.once("line", detached.resolve);
  try {
    const boundary = await deadline(
      Promise.race([detached.promise, stopped.promise]),
      30_000,
      "coupure-frontiere-hors-delai",
    );
    check(
      boundary === "release-initiale-deplacee" && !existsSync(installed),
      "premier-renommage-non-demontre",
    );
    check(child.kill("SIGKILL"), "coupure-non-envoyee");
    const exit = await deadline(stopped.promise, 10_000, "coupure-non-observee");
    check(exit.code === null && exit.signal === "SIGKILL" && !interrupted, "coupure-non-confirmee");
    return child.pid;
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    child.stdin.destroy();
    lines.close();
    await deadline(stopped.promise, 10_000, "fils-coupure-encore-actif");
  }
}

async function exerciseInterruptedSwitch(first, updated, key, observeGap) {
  const initialIdentity = installedFile();
  const intentSha256 = writeSwitchIntent(lab, first, updated, key);
  transitionPaths.push(join(lab, "switch-intent.json"), join(lab, "switch-intent.sig"));
  retainSwitchState = true;
  phase = "coupure-apres-premier-renommage";
  const interruptedPid = await cutAfterFirstRename();
  check(
    !existsSync(installed) && installedFile(first.slot) === initialIdentity,
    "slot-initial-non-conserve",
  );
  const missing = install(first.commit, installed, first.directory, true);
  check(
    missing.status === 1 &&
      !missing.error &&
      !missing.stdout &&
      missing.stderr.trim() === "La copie à vérifier est absente." &&
      !lstatSync(installed, { throwIfNoEntry: false }),
    "verification-a-recree-le-chemin-absent",
  );
  report.checks.verificationCannotCreateMissingDestination = true;
  const refusedLaunch = await start().then(
    () => false,
    (error) => error instanceof ControlFailure && error.message === "installation-e6-absente",
  );
  check(refusedLaunch && !active, "runtime-autorise-sans-slot-actif");
  report.checks.runtimeLaunchRefusedWithoutActiveSlot = true;
  await observeGap?.();
  verifyInstalledRelease(first, first.slot, "unchanged");
  verifyInstalledRelease(updated, updated.slot, "unchanged");
  report.checks.firstRenameObservedThenSigkill = true;
  report.checks.bothSignedSlotsSurvivedInterruption = true;

  const recover = () =>
    spawnSync(process.execPath, ["quality/e8/host-switch-local.mjs", "--recover", lab], {
      cwd: ROOT,
      env,
      encoding: "utf8",
      timeout: 30_000,
      maxBuffer: 4096,
      stdio: "pipe",
    });

  phase = "refus-etat-ambigu";
  mkdirSync(installed, { mode: 0o700 });
  const marker = join(installed, "temoin-ambiguite");
  writeFileSync(marker, "Dossier témoin de recette", { mode: 0o600, flag: "wx" });
  const markerInode = lstatSync(marker).ino;
  const ambiguous = recover();
  check(
    ambiguous.status === 1 &&
      !ambiguous.error &&
      !ambiguous.stdout &&
      lstatSync(marker).ino === markerInode &&
      readFileSync(marker, "utf8") === "Dossier témoin de recette" &&
      installedFile(first.slot) === initialIdentity,
    "recuperation-ambigue-destructive",
  );
  verifyInstalledRelease(first, first.slot, "unchanged");
  verifyInstalledRelease(updated, updated.slot, "unchanged");
  const ambiguityFixture = join(lab, "ambiguity-fixture");
  transitionPaths.push(ambiguityFixture);
  renameSync(installed, ambiguityFixture);
  report.checks.ambiguousTargetRefusedWithoutMutation = true;

  phase = "reprise-dans-un-processus-neuf";
  const restored = recover();
  const repeated = recover();
  const expected = {
    commit: first.commit,
    hostSha256: first.hostSha256,
    intentSha256,
  };
  for (const [result, status] of [
    [restored, "restored"],
    [repeated, "unchanged"],
  ]) {
    check(result.status === 0 && !result.error, "reprise-interrompue-refusee");
    check(
      JSON.stringify(JSON.parse(result.stdout)) === JSON.stringify({ status, ...expected }),
      "recu-reprise-invalide",
    );
  }
  check(
    new Set([interruptedPid, restored.pid, repeated.pid]).size === 3,
    "reprise-non-independante",
  );
  check(
    !existsSync(first.slot) && installedFile() === initialIdentity,
    "release-initiale-non-retablie",
  );
  verifyInstalledRelease(first, installed, "unchanged");
  verifyInstalledRelease(updated, updated.slot, "unchanged");
  report.switchIntentSha256 = intentSha256;
  report.switchProcesses = { interruptedPid, recoveryPid: restored.pid, replayPid: repeated.pid };
  report.checks.initialReleaseRecoveredWithoutReinstallation = true;
  report.checks.recoveryUsesDurableSignedIntent = true;
  report.checks.secondRecoveryUnchanged = true;
  retainSwitchState = false;
}

async function exercisePersistentInterruptedSwitch(first, updated, key) {
  await prepareOwnedState();
  phase = "demarrage-initial-avant-coupure";
  const initialRuntime = await observeTransitionRuntime(first);
  const before = stateTools.readE3RecipeState(expectedState);
  const { databaseUrl, fixturePath } = before.context;
  await observePostgres(databaseUrl);
  const fixture = stateTools.privateJson(fixturePath);
  const witness = await executeWitness(fixture);
  await drain();
  const baseline = observeSignedDatabase(installed, databaseUrl, [witness]);
  check(baseline.compatible === true, "schema-initial-inattendu");
  const initialRun = await stopOwned(false);
  const stateHash = fingerprintState();

  await exerciseInterruptedSwitch(first, updated, key, async () => {
    check(fingerprintState() === stateHash, "coupure-a-modifie-etat-possede");
    for (const port of [3203, webPort, 4176, Number(new URL(databaseUrl).port)])
      await availablePort(port);
    report.checks.apiWebGalleryAndPostgresStoppedDuringGap = true;
  });
  retainSwitchState = true;

  phase = "redemarrage-release-restauree";
  const restoredRuntime = await observeTransitionRuntime(first);
  const after = stateTools.readE3RecipeState(expectedState);
  check(
    JSON.stringify(restoredRuntime) === JSON.stringify(initialRuntime) &&
      after.resource.resourceId === before.resource.resourceId &&
      after.resource.volumeName === before.resource.volumeName &&
      after.recipe.instanceId === before.recipe.instanceId &&
      fingerprintState() === stateHash &&
      maintenance("status").state === "drained",
    "redemarrage-post-coupure-different",
  );
  const refusedBody = await verifyDrainedAdmission(witness);
  const afterRefusal = await verifyWitness(witness);
  const drained = maintenance("status");
  check(
    afterRefusal.version === refusedBody.expectedVersion &&
      afterRefusal.approvalBasisHash === refusedBody.basisHash &&
      afterRefusal.plan.revision === refusedBody.planRevision &&
      drained.state === "drained" &&
      !drained.orphanedWorkflow,
    "temoin-ou-drain-modifie-apres-refus",
  );
  const restored = observeSignedDatabase(installed, databaseUrl, [witness]);
  check(
    restored.compatible === true && restored.sha256 === baseline.sha256,
    "projection-sql-post-coupure-differente",
  );
  check(
    maintenance("resume").state === "open" && maintenance("status").state === "open",
    "reouverture-explicite-refusee",
  );
  const {
    json: { run: reopened },
  } = await request("POST", `${witness.path}/tasks/local/runs`, {
    cookie: witness.authorCookie,
    expect: 202,
    body: refusedBody,
  });
  check(
    uuid.test(reopened.id) && reopened.id !== basename(witness.runPath),
    "reprise-sans-nouveau-run",
  );
  await observeSimulatedRun(`${witness.path}/runs/${reopened.id}`, witness.authorCookie);
  const restoredRun = await stopOwned(true);
  check(restoredRun !== initialRun, "recu-de-reprise-duplique");
  report.runs = {
    initial: { id: initialRun, ...initialRuntime },
    restored: { id: restoredRun, ...restoredRuntime },
  };
  report.databaseProjectionSha256 = baseline.sha256;
  Object.assign(report.checks, {
    restoredReleaseServedSameSignedBytes: true,
    samePostgresInstanceAndVolume: true,
    sessionAndWitnessRecoveredBeforeExplicitResume: true,
    admissionBlockedUntilExplicitResume: true,
    witnessAndDrainUnchangedAfterRefusal: true,
    databaseProjectionUnchangedBeforeReopening: true,
    sameAdmissionSimulatedAfterExplicitReopening: true,
  });
  retainSwitchState = false;
}

async function exerciseSignedTransition(installOnly, interruptSwitch, persistentInterrupt) {
  phase = "preparation-releases";
  report.releases = {};
  const privateKey = createSigningKey();
  const [first, updated, incompatible] = transitionCommits.map((entry) =>
    buildTransitionRelease(entry, privateKey),
  );
  check(
    report.releases.initial.schema === "16" &&
      report.releases.update.schema === "16" &&
      report.releases.incompatible.schema === "15" &&
      report.releases.initial.migrationSetSha256 === report.releases.update.migrationSetSha256 &&
      report.releases.initial.migrationJournalSha256 !==
        report.releases.incompatible.migrationJournalSha256 &&
      [updated, incompatible].every(
        ({ index }) =>
          index.get("pnpm-lock.yaml").sha256 === first.index.get("pnpm-lock.yaml").sha256,
      ),
    "base-transition-inattendue",
  );
  const mismatched = install(first.commit, refusedDestination, updated.directory);
  const overwrite = install(updated.commit, first.slot, updated.directory);
  check(
    [mismatched, overwrite].every(({ status, error }) => status === 1 && !error) &&
      !existsSync(refusedDestination),
    "substitution-de-release-acceptee",
  );
  verifyInstalledRelease(first, first.slot, "unchanged");
  report.checks.releaseSubstitutionAndOverwriteRefused = true;

  let selected;
  function select(release) {
    check(
      !active && (!expectedState || !lstatSync(`${expectedState}.lock`, { throwIfNoEntry: false })),
      "bascule-runtime-actif",
    );
    switchInstalledSlots(installed, selected?.slot, release.slot);
    selected = release;
    verifyInstalledRelease(release, installed, "unchanged");
  }
  select(first);
  if (persistentInterrupt) {
    await exercisePersistentInterruptedSwitch(first, updated, privateKey);
    return;
  }
  if (interruptSwitch) {
    await exerciseInterruptedSwitch(first, updated, privateKey);
    return;
  }
  if (installOnly) {
    select(updated);
    select(incompatible);
    select(first);
    report.checks.allCopiesReverifiedAfterMove = true;
    return;
  }
  await prepareOwnedState();
  phase = "release-initiale";
  const initialRuntime = await observeTransitionRuntime(first);
  const { context } = stateTools.readE3RecipeState(expectedState);
  await observePostgres(context.databaseUrl);
  const fixture = stateTools.privateJson(context.fixturePath);
  const originalWitness = await executeWitness(fixture);
  await drain();
  const firstRun = await stopOwned(false);
  const stateHash = fingerprintState();

  phase = "mise-a-jour-signee";
  select(updated);
  const updateRuntime = await observeTransitionRuntime(updated);
  check(
    JSON.stringify(initialRuntime.javascriptSha256) !==
      JSON.stringify(updateRuntime.javascriptSha256) &&
      fingerprintState() === stateHash &&
      maintenance("status").state === "drained",
    "bascule-ou-drain-non-confirme",
  );
  await verifyDrainedAdmission(originalWitness);
  check(maintenance("resume").state === "open", "reprise-des-admissions-refusee");
  const updateWitness = await executeWitness(fixture);
  await drain();
  const witnesses = [originalWitness, updateWitness];
  const baseline = observeSignedDatabase(installed, context.databaseUrl, witnesses);
  const older = observeSignedDatabase(incompatible.slot, context.databaseUrl, witnesses);
  check(
    baseline.compatible === true && older.compatible === false && older.sha256 === baseline.sha256,
    "schema-incompatible-non-demontre",
  );
  const updateRun = await stopOwned(true);

  phase = "refus-schema-incompatible";
  select(incompatible);
  const refusedRun = await checkIncompatibleRelease();
  check(fingerprintState() === stateHash, "refus-a-modifie-etat");

  phase = "retour-release-initiale";
  select(first);
  const rollbackRuntime = await observeTransitionRuntime(first);
  check(
    JSON.stringify(rollbackRuntime) === JSON.stringify(initialRuntime) &&
      fingerprintState() === stateHash &&
      maintenance("status").state === "drained",
    "retour-ou-etat-different",
  );
  await verifyWitness(originalWitness);
  await verifyWitness(updateWitness);
  const returned = observeSignedDatabase(installed, context.databaseUrl, witnesses);
  check(
    returned.compatible === true && returned.sha256 === baseline.sha256,
    "projection-sql-apres-retour-differente",
  );
  const rollbackRun = await stopOwned(true);
  check(new Set([firstRun, updateRun, refusedRun, rollbackRun]).size === 4, "recu-duplique");
  report.runs = {
    initial: { id: firstRun, ...initialRuntime },
    update: { id: updateRun, ...updateRuntime },
    incompatible: { id: refusedRun, phase: "validate-resume" },
    rollback: { id: rollbackRun, ...rollbackRuntime },
  };
  Object.assign(report.checks, {
    allCopiesReverifiedAfterMove: true,
    signedBytesServedAtSamePath: true,
    readinessAndStorageVerified: true,
    drainPreservedAcrossUpdateAndRollback: true,
    newAdmissionDeniedUntilExplicitResume: true,
    incompatibleReleaseRefusedWithoutStartingApiOrWeb: true,
    signedMigrationGateContrastedAgainstSameDatabase: true,
    readOnlyDatabaseProjectionPreservedAcrossRefusalAndRollback: true,
    bothWitnessesAndSessionsPreservedAfterRollback: true,
    sameStateOwnerThroughout: true,
  });
  report.databaseProjectionSha256 = baseline.sha256;
}

async function exerciseSingleRelease(commit, installOnly) {
  phase = "build";
  buildRelease();
  phase = "signature";
  const release = createPackage(commit);
  const { index, hostSha256, releaseSha256 } = release;
  Object.assign(report, { hostSha256, releaseSha256, signedFiles: index.size, postgresImage });
  phase = "refus-du-payload-altere";
  const tampered = join(packageDir, "payload", apiEntry);
  const original = readFileSync(tampered);
  const modified = Buffer.from(original);
  modified[0] ^= 1;
  writeFileSync(tampered, modified);
  try {
    const refusal = install(commit, refusedDestination);
    check(
      refusal.status === 1 && !refusal.error && !existsSync(refusedDestination),
      "payload-altere-publie",
    );
    report.checks.tamperedFileRefusedBeforeActivation = true;
  } finally {
    writeFileSync(tampered, original);
  }
  phase = "installation";
  const verifyInstallation = (status) => verifyInstalledRelease(release, installed, status);
  verifyInstallation("installed");
  report.checks.deliveryInstalled = true;
  phase = "refus-des-dependances-manquantes";
  const dependencies = join(installed, "node_modules");
  const heldDependencies = join(lab, "held-node-modules");
  renameSync(dependencies, heldDependencies);
  try {
    const refusal = install(commit, installed);
    check(refusal.status === 1 && !refusal.error, "reinstallation-acceptee-sans-dependances");
    report.checks.missingDependenciesRefused = true;
  } finally {
    renameSync(heldDependencies, dependencies);
  }
  phase = "refus-du-point-d-entree-manquant";
  const fastifyEntry = realpathSync(join(installed, "apps/api/node_modules/fastify/fastify.js"));
  const heldEntry = join(lab, "held-fastify-entry");
  renameSync(fastifyEntry, heldEntry);
  try {
    const refusal = install(commit, installed);
    check(refusal.status === 1 && !refusal.error, "reinstallation-acceptee-sans-fastify");
    report.checks.missingDependencyEntryRefused = true;
  } finally {
    renameSync(heldEntry, fastifyEntry);
  }
  phase = "refus-d-une-copie-alteree";
  const installedApi = join(installed, apiEntry);
  writeFileSync(installedApi, modified);
  try {
    const refusal = install(commit, installed);
    check(refusal.status === 1 && !refusal.error, "copie-alteree-acceptee");
    report.checks.tamperedInstallationRefused = true;
  } finally {
    writeFileSync(installedApi, original);
  }
  if (installOnly) {
    phase = "reinstallation-hors-moteur";
    verifyInstallation("unchanged");
    report.checks.reinstallUnchanged = true;
  } else await exerciseRuntime(index, verifyInstallation);
}

try {
  const args = process.argv.slice(2);
  const persistentInterrupt =
    args.length === 2 &&
    args[0] === "--signed-transition" &&
    args[1] === "--interrupt-persistent-switch";
  const interruptSwitch =
    args.length === 2 && args[0] === "--signed-transition" && args[1] === "--interrupt-switch";
  const transition =
    persistentInterrupt ||
    interruptSwitch ||
    (args[0] === "--signed-transition" &&
      (args.length === 1 || (args.length === 2 && args[1] === "--install-only")));
  const installOnly =
    interruptSwitch || (args.at(-1) === "--install-only" && (args.length === 1 || transition));
  const httpsProfile = args.length === 1 && args[0] === "--tls";
  const signedStaging = args.length === 1 && args[0] === "--signed-staging";
  const signedStagingMigration = args.length === 1 && args[0] === "--signed-staging-migration";
  // The transition and staging benches rebuild commits pinned from before the switch to Node 26
  // (D69), whose engines require Node 24; the other modes build this checkout, on Node 26.
  const pinnedBeforeNode26 = transition || signedStaging || signedStagingMigration;
  check(
    (!args.length ||
      installOnly ||
      httpsProfile ||
      transition ||
      signedStaging ||
      signedStagingMigration) &&
      (pinnedBeforeNode26 ? /^24\./ : /^26\./).test(process.versions.node),
    "arguments-ou-node-invalides",
  );
  if (installOnly) report.control = "E8-LAB-13-install-seulement";
  if (transition) {
    report.control = persistentInterrupt
      ? "E8-LAB-19"
      : interruptSwitch
        ? "E8-LAB-18"
        : installOnly
          ? "E8-LAB-16-install-seulement"
          : "E8-LAB-16";
    report.scope = persistentInterrupt
      ? "coupure-apres-drain-et-reprise-de-la-meme-instance-e6"
      : interruptSwitch
        ? "coupure-et-reprise-de-releases-signees-sans-service"
        : "bascule-hors-service-des-releases-signees-sur-hote-local";
    report.postgresImage = postgresImage;
    report.harnessSha256 = digest(readFileSync(fileURLToPath(import.meta.url)));
  } else if (signedStaging || signedStagingMigration) {
    report.control = signedStagingMigration
      ? "E8-SIGNED-STAGING-MIGRATION-01"
      : "E8-SIGNED-STAGING-01";
    report.scope = signedStagingMigration
      ? "migration-0033-et-restauration-0032-de-deux-releases-signees-sur-hote-local"
      : "bascule-deux-releases-signees-staging-deterministe-sur-hote-local";
    report.postgresImage = postgresImage;
    report.harnessSha256 = digest(readFileSync(fileURLToPath(import.meta.url)));
  } else if (httpsProfile) {
    report.control = "E8-LAB-14";
    report.webTransport = "tls-loopback";
    report.apiTransport = "http-loopback";
    report.galleryPreviewTransport = "http-loopback";
    report.scope = "release-signee-hote-local";
  }
  check(process.platform === "darwin", "banc-macos-requis");
  const commit = command("git", ["rev-parse", "HEAD"]).trim();
  check(/^[a-f0-9]{40}$/.test(commit), "commit-invalide");
  check(
    !command("git", [
      "status",
      "--porcelain",
      "--",
      "apps",
      "packages",
      "quality/e1",
      "quality/e2",
      "quality/e3",
      "quality/e5/gallery",
      "quality/e6",
      "package.json",
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
      ".npmrc",
      "tsconfig.base.json",
    ]).trim(),
    "entrees-de-build-hors-commit",
  );
  report[transition || signedStaging || signedStagingMigration ? "harnessCommit" : "commit"] =
    commit;
  lab = realpathSync(mkdtempSync(join(tmpdir(), "crewmunk-e8-host-")));
  labInode = lstatSync(lab).ino;
  packageDir = join(lab, "package");
  installed = join(lab, "installed");
  publicKeyPath = join(lab, "recipe-public.pem");
  refusedDestination = join(lab, "refused");
  if (httpsProfile || (transition && !installOnly)) {
    phase = "tls-prive";
    tls = await prepareTls();
  }
  if (signedStagingMigration) await exerciseSignedStagingMigration();
  else if (signedStaging) await exerciseSignedStaging();
  else if (transition)
    await exerciseSignedTransition(installOnly, interruptSwitch, persistentInterrupt);
  else await exerciseSingleRelease(commit, installOnly);
  phase = "termine";
  report.status = "PASS";
} catch (error) {
  report.failurePhase = phase;
  report.failureLine = String(error.stack).match(/host-release-local\.mjs:(\d+):/)?.[1];
  if (error instanceof ControlFailure) report.failureReason = error.message;
} finally {
  try {
    await cleanup();
  } catch (error) {
    report.status = "FAIL";
    report.cleanupIncomplete = true;
    if (error instanceof ControlFailure) report.cleanupReason = error.message;
  }
  process.removeListener("SIGINT", stop);
  process.removeListener("SIGTERM", stop);
  if (interrupted) report.status = "FAIL";
  if (lab) {
    report.privateReceipt = basename(lab);
    writeFileSync(join(lab, "summary.json"), JSON.stringify(report, null, 2), { mode: 0o600 });
  }
  console.log(JSON.stringify(report));
  if (report.status !== "PASS") process.exitCode = 1;
}
