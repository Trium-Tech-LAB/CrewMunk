// VPS-DEPLOY-LOCAL: the deploy of implementation/VPS_DEPLOY_RUNBOOK.md on a host dedicated to
// CrewMunk (D51), on this Mac. LOCAL/SYNTHETIC: PostgreSQL 18 runs in the repo's container engine
// (Apple `container`, as the E2/E8 suites); CrewMunk's edge Caddy, its origin Caddy and the API run
// as native processes with the repo's own files (infra/vps), on loopback ports, with a self-signed
// CA standing in for Cloudflare's origin CA and for the origin-pull client certificate. The Apple
// CLI has no Compose and no shared network namespace, so the compose file and `vps.mjs preflight`
// are not run here; the edge runs the rendered site file inside a loopback-only wrapper.
// Prerequisite: `pnpm build`. Run alone, under the container lock:
//   node quality/vps/deploy-local.mjs              the receipt (container engine, about 2-4 min)
//   node quality/vps/deploy-local.mjs --edge-only  the edge only, with a stub origin, no container
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { main as backupMain, signRequest } from "../../infra/backup-r2.mjs";
import { initInstance, renderEnv, renderSite, writeEnvFiles } from "../../infra/vps/vps.mjs";
import { createDatabase } from "../../packages/db/dist/index.js";
import { terminateChild } from "../e1/run.mjs";
import { totp } from "../e1/totp.mjs";
import { ROOT, availablePort, createPostgresResource, environmentFor } from "../e2/run.mjs";
import { containerRuntime } from "../e8/container-runtime.mjs";

const control = "VPS-DEPLOY-LOCAL";
const crewmunkHost = "crewmunk.test";
const interrupted = new AbortController();
const stopOnSignal = () => interrupted.abort();
process.on("SIGINT", stopOnSignal);
process.on("SIGTERM", stopOnSignal);
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const mode = (path) => statSync(path).mode & 0o777;
const caddyBinary = [process.env.CREWMUNK_CADDY, "/opt/homebrew/bin/caddy", "/usr/local/bin/caddy"]
  .filter(Boolean)
  .find((path) => existsSync(path));

const receipt = {
  control,
  status: "FAIL",
  scope:
    "VPS deploy on a host dedicated to CrewMunk (D51) on loopback: CrewMunk's edge Caddy on the HTTP and HTTPS ports with D23 TLS and origin pulls, origin Caddy, API, first owner with TOTP, PostgreSQL 18 in the container engine, R2-format backup and restore",
  limits: [
    "Compose, vps.mjs preflight and the shared network namespace are not run: the Apple container CLI lacks them; loopback ports and the admin address come from a lab wrapper that imports the rendered site file",
    "Caddy is the native binary of this Mac, not the pinned image",
    "The self-signed CA stands in for Cloudflare's origin CA and its origin-pull client certificate; no Cloudflare, DNS or R2 is contacted",
    "PostgreSQL is published on a loopback port here; on the VPS it publishes nothing",
  ],
  containerRuntime: containerRuntime.name,
  checks: {},
};
let phase = "preconditions";
const checks = receipt.checks;

function openssl(directory, ...args) {
  execFileSync("/usr/bin/openssl", args, { cwd: directory, stdio: "ignore", timeout: 15_000 });
}

/** Test CA for the server certificates, and a separate CA for the origin-pull client certificate. */
function prepareTls(directory) {
  mkdirSync(directory, { mode: 0o700 });
  const ca = (name, subject) =>
    openssl(
      directory,
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-batch",
      "-days",
      "1",
      "-subj",
      `/CN=${subject}`,
      "-addext",
      "basicConstraints=critical,CA:TRUE",
      "-keyout",
      `${name}.key`,
      "-out",
      `${name}.pem`,
    );
  const leaf = (name, issuer, extensions) => {
    openssl(
      directory,
      "req",
      "-new",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-batch",
      "-subj",
      `/CN=${name}`,
      "-keyout",
      `${name}.key`,
      "-out",
      `${name}.csr`,
    );
    writeFileSync(join(directory, `${name}.ext`), extensions);
    openssl(
      directory,
      "x509",
      "-req",
      "-in",
      `${name}.csr`,
      "-CA",
      `${issuer}.pem`,
      "-CAkey",
      `${issuer}.key`,
      "-CAcreateserial",
      "-days",
      "1",
      "-extfile",
      `${name}.ext`,
      "-out",
      `${name}.pem`,
    );
  };
  const server = (host) =>
    `basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:${host}\n`;
  const client =
    "basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=clientAuth\n";
  ca("edge-ca", "Stand-in for Cloudflare origin CA");
  ca("pull-ca", "Stand-in origin-pull CA");
  ca("rogue-ca", "Another CA");
  leaf(crewmunkHost, "edge-ca", server(crewmunkHost));
  leaf("pull-client", "pull-ca", client);
  leaf("rogue-client", "rogue-ca", client);
  for (const name of ["edge-ca", "pull-ca", "rogue-ca"]) rmSync(join(directory, `${name}.key`));
  const read = (name) => readFileSync(join(directory, name));
  return {
    directory,
    ca: read("edge-ca.pem"),
    pull: { cert: read("pull-client.pem"), key: read("pull-client.key") },
    rogue: { cert: read("rogue-client.pem"), key: read("rogue-client.key") },
  };
}

function request({
  port,
  servername,
  host = servername,
  path = "/",
  ca,
  client,
  method = "GET",
  headers = {},
  json,
}) {
  const body = json === undefined ? undefined : Buffer.from(JSON.stringify(json));
  return new Promise((resolve, reject) => {
    const call = httpsRequest(
      {
        host: "127.0.0.1",
        port,
        servername,
        path,
        method,
        ca,
        ...client,
        rejectUnauthorized: true,
        agent: false,
        signal: AbortSignal.any([interrupted.signal, AbortSignal.timeout(15_000)]),
        headers: {
          host: `${host}:${port}`,
          ...headers,
          ...(body && { "content-type": "application/json", "content-length": body.length }),
        },
      },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.once("error", reject);
        response.once("end", () =>
          resolve({
            status: response.statusCode,
            headers: response.headers,
            body: Buffer.concat(chunks),
          }),
        );
      },
    );
    call.once("error", reject);
    call.end(body);
  });
}

function httpGet(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const call = httpRequest(
      { host: "127.0.0.1", port, path, headers, agent: false, signal: AbortSignal.timeout(5_000) },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.once("end", () =>
          resolve({
            status: response.statusCode,
            headers: response.headers,
            body: Buffer.concat(chunks),
          }),
        );
      },
    );
    call.once("error", reject);
    call.end();
  });
}

async function waitFor(label, probe, child) {
  for (let attempt = 0; attempt < 150; attempt++) {
    interrupted.signal.throwIfAborted();
    if (child && child.exitCode !== null) assert.fail(`${label} exited with ${child.exitCode}`);
    if (await probe().catch(() => false)) return;
    await delay(200, undefined, { signal: interrupted.signal });
  }
  assert.fail(`${label} is not ready`);
}

/** A minimal S3 endpoint for infra/backup-r2.mjs: checks each SigV4 signature, keeps objects in memory. */
async function fakeR2(access) {
  const objects = new Map();
  const server = createHttpServer((incoming, response) => {
    const chunks = [];
    incoming.on("data", (chunk) => chunks.push(chunk));
    incoming.on("end", () => {
      const body = Buffer.concat(chunks);
      const url = new URL(incoming.url, `http://${incoming.headers.host}`);
      const expected = signRequest({
        method: incoming.method,
        url: url.href,
        accessKeyId: access.id,
        secretAccessKey: access.secret,
        region: "auto",
        date: new Date(
          incoming.headers["x-amz-date"].replace(
            /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/,
            "$1-$2-$3T$4:$5:$6Z",
          ),
        ),
        payloadHash: digest(body),
      });
      if (
        incoming.headers.authorization !== expected.authorization ||
        incoming.headers["x-amz-content-sha256"] !== digest(body)
      )
        return response.writeHead(403).end("<Code>SignatureDoesNotMatch</Code>");
      const [, bucket, ...rest] = url.pathname.split("/");
      const key = rest.join("/");
      if (bucket !== "crewmunk-vps-test")
        return response.writeHead(404).end("<Code>NoSuchBucket</Code>");
      if (incoming.method === "PUT") {
        objects.set(key, body);
        return response
          .writeHead(200, { etag: `"${createHash("md5").update(body).digest("hex")}"` })
          .end();
      }
      if (incoming.method === "GET" && key)
        return objects.has(key)
          ? response.writeHead(200).end(objects.get(key))
          : response.writeHead(404).end("<Code>NoSuchKey</Code>");
      if (incoming.method === "GET") {
        const prefix = url.searchParams.get("prefix") ?? "";
        const keys = [...objects.keys()].filter((name) => name.startsWith(prefix)).sort();
        return response
          .writeHead(200)
          .end(
            `<ListBucketResult><IsTruncated>false</IsTruncated>${keys.map((name) => `<Contents><Key>${name}</Key></Contents>`).join("")}</ListBucketResult>`,
          );
      }
      if (incoming.method === "DELETE") {
        objects.delete(key);
        return response.writeHead(204).end();
      }
      response.writeHead(405).end();
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { server, objects, endpoint: `http://127.0.0.1:${server.address().port}` };
}

const cleanup = new AsyncDisposableStack();
let lab;
let keepLab = false;
try {
  const args = process.argv.slice(2);
  assert.ok(
    args.length === 0 || (args.length === 1 && args[0] === "--edge-only"),
    "usage: deploy-local.mjs [--edge-only]",
  );
  // --edge-only: CrewMunk's edge Caddy only, with a stub origin; no container, database or API.
  // The full run is the receipt.
  const edgeOnly = args[0] === "--edge-only";
  receipt.mode = edgeOnly ? "edge-only" : "full";
  assert.ok(
    caddyBinary,
    "Caddy is required: set CREWMUNK_CADDY or install it at /opt/homebrew/bin/caddy",
  );
  if (!edgeOnly)
    for (const built of [
      "apps/api/dist/main.js",
      "apps/api/dist/main-solo.js",
      "apps/api/dist/solo-to-team.js",
      "apps/api/dist/staging-accounts.js",
      "apps/web/dist/index.html",
      "packages/db/dist/index.js",
    ])
      assert.ok(existsSync(join(ROOT, built)), `${built} is missing: run pnpm build first`);
  receipt.caddyVersion = execFileSync(caddyBinary, ["version"], { encoding: "utf8" }).trim();
  process.umask(0o077);
  lab = realpathSync(mkdtempSync(join(tmpdir(), "crewmunk-vps-deploy-")));
  cleanup.defer(() => {
    if (!keepLab) rmSync(lab, { recursive: true, force: true });
  });
  const logs = join(lab, "logs");
  mkdirSync(logs, { mode: 0o700 });
  const caddyEnv = {
    ...environmentFor("base", {}),
    HOME: join(lab, "home"),
    XDG_DATA_HOME: join(lab, "home/data"),
    XDG_CONFIG_HOME: join(lab, "home/config"),
  };
  function startCaddy(name, config, env = caddyEnv) {
    const log = openSync(join(logs, `${name}.log`), "a", 0o600);
    const child = spawn(caddyBinary, ["run", "--config", config, "--adapter", "caddyfile"], {
      cwd: lab,
      env,
      detached: true,
      stdio: ["ignore", log, log],
    });
    cleanup.defer(() => terminateChild(child));
    return child;
  }

  phase = "TLS material";
  const tls = prepareTls(join(lab, "tls"));

  phase = "CrewMunk's edge directory";
  const [adminPort, httpPort, httpsPort, originPort] = [
    await availablePort(),
    await availablePort(),
    await availablePort(),
    await availablePort(),
  ];
  const edge = join(lab, "opt-crewmunk-edge");
  mkdirSync(edge, { mode: 0o755 });
  const copy = (from, to, fileMode) => {
    writeFileSync(join(edge, to), readFileSync(join(tls.directory, from)), { mode: fileMode });
    chmodSync(join(edge, to), fileMode);
  };
  copy(`${crewmunkHost}.pem`, "origin.pem", 0o644);
  copy(`${crewmunkHost}.key`, "origin.key", 0o600);
  copy("pull-ca.pem", "origin-pull-ca.pem", 0o644);
  checks.originKeyPrivate = mode(join(edge, "origin.key")) === 0o600;
  assert.ok(checks.originKeyPrivate);
  const site = join(edge, "crewmunk.caddy");
  const writeSite = (edgeDir) =>
    writeFileSync(
      site,
      renderSite({ host: crewmunkHost, edgeDir, origin: `127.0.0.1:${originPort}` }),
    );
  writeSite(edge);
  // On the VPS the rendered file is the edge's whole configuration; here a wrapper only keeps it
  // on loopback ports, with an admin address the lab can reach.
  const wrapper = join(lab, "edge-lab.Caddyfile");
  writeFileSync(
    wrapper,
    `{\n\tadmin 127.0.0.1:${adminPort}\n\thttp_port ${httpPort}\n\thttps_port ${httpsPort}\n\tdefault_bind 127.0.0.1\n}\nimport ${site}\n`,
  );

  phase = "CrewMunk's edge";
  const edgeCaddy = startCaddy("edge-caddy", wrapper);
  const liveConfig = async () => digest((await httpGet(adminPort, "/config/")).body);
  await waitFor(
    "edge Caddy",
    async () => (await httpGet(adminPort, "/config/")).status === 200,
    edgeCaddy,
  );

  phase = "plain HTTP only redirects";
  const plain = await httpGet(httpPort, "/api/desktop?x=1", { host: crewmunkHost });
  assert.equal(plain.status, 308);
  // To the default HTTPS port, as on the VPS, whatever the lab's https_port.
  assert.equal(plain.headers.location, `https://${crewmunkHost}/api/desktop?x=1`);
  assert.equal(plain.headers["x-crewmunk-desktop-protocol"], undefined);
  checks.plainHttpOnlyRedirects = true;

  phase = "a later edge change: a refused reload keeps the running configuration";
  // Runbook step 9: back up the edge files, change one, reload; on refusal put the backup back in
  // place (the mounted directory itself is never replaced) and reload again.
  const reload = () =>
    execFileSync(
      caddyBinary,
      [
        "reload",
        "--address",
        `127.0.0.1:${adminPort}`,
        "--config",
        wrapper,
        "--adapter",
        "caddyfile",
      ],
      { env: caddyEnv, stdio: "ignore", timeout: 30_000 },
    );
  const configBefore = await liveConfig();
  const edgeBackup = readdirSync(edge).map((name) => [name, readFileSync(join(edge, name))]);
  writeSite(join(lab, "absent"));
  assert.throws(reload);
  assert.equal(await liveConfig(), configBefore);
  for (const [name, bytes] of edgeBackup) writeFileSync(join(edge, name), bytes);
  reload();
  assert.equal(await liveConfig(), configBefore);
  checks.refusedEdgeChangeKeepsRunningConfig = true;

  phase = "HTTPS, origin pulls and host routing";
  const crewmunk = (options) =>
    request({
      port: httpsPort,
      servername: crewmunkHost,
      ca: tls.ca,
      client: tls.pull,
      ...options,
    });
  await assert.rejects(crewmunk({ path: "/api/desktop", client: {} }));
  await assert.rejects(crewmunk({ path: "/api/desktop", client: tls.rogue }));
  checks.originPullsRequired = true;
  // A TLS session for CrewMunk's name cannot be pointed at another Host.
  const misdirected = await crewmunk({ host: "other.test", path: "/api/desktop" });
  assert.equal(misdirected.status, 421);
  assert.equal(misdirected.headers["x-crewmunk-desktop-protocol"], undefined);
  checks.hostMismatchRefused = true;
  // Even with the origin-pull certificate, another TLS name gets no certificate.
  await assert.rejects(
    request({ port: httpsPort, servername: "unknown.test", ca: tls.ca, client: tls.pull }),
  );
  checks.unknownHostRefused = true;

  let index;
  if (edgeOnly) {
    phase = "stub origin";
    index = Buffer.from("<!doctype html><title>stub origin</title>\n");
    const stub = createHttpServer((incoming, response) =>
      incoming.url === "/api/desktop"
        ? response.writeHead(204, { "x-crewmunk-desktop-protocol": "1" }).end()
        : response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(index),
    );
    stub.listen(originPort, "127.0.0.1");
    await once(stub, "listening");
    cleanup.defer(() => new Promise((resolve) => stub.close(resolve)));
  } else {
    phase = "PostgreSQL and secret files";
    const source = join(lab, "pg-source");
    mkdirSync(source, { mode: 0o700 });
    const resource = await createPostgresResource({
      stateRoot: source,
      evidenceDir: join(logs, "pg-source"),
    });
    cleanup.defer(async () => {
      try {
        await resource.destroy();
      } catch (error) {
        keepLab = true;
        throw error;
      }
    });
    const published = new URL(resource.handoff.databaseUrl);
    const apiPort = await availablePort();
    const dataDir = join(lab, "var-lib-crewmunk");
    mkdirSync(dataDir, { mode: 0o700 });
    const etc = join(lab, "etc-crewmunk");
    writeEnvFiles(
      etc,
      renderEnv({
        host: crewmunkHost,
        postgresPassword: decodeURIComponent(published.password),
        apiPort,
        postgresPort: Number(published.port),
        stateRoot: join(dataDir, "workflow"),
      }),
    );
    const apiEnv = Object.fromEntries(
      readFileSync(join(etc, "api.env"), "utf8")
        .split("\n")
        .filter((line) => line && !line.startsWith("#"))
        .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
    );
    checks.secretFilesPrivate =
      mode(etc) === 0o700 &&
      mode(join(etc, "api.env")) === 0o600 &&
      mode(join(etc, "postgres.env")) === 0o600;
    assert.ok(checks.secretFilesPrivate);

    phase = "first owner and organisation (solo, then team)";
    const processEnv = { ...environmentFor("base", {}), ...apiEnv };
    assert.deepEqual(await initInstance({ releaseRoot: ROOT, env: processEnv }), {
      status: "team",
      dataDir,
    });
    checks.dataDirPrivate = mode(dataDir) === 0o700 && mode(join(dataDir, "workflow")) === 0o700;
    assert.ok(checks.dataDirPrivate);
    const ownerPassword = randomBytes(24).toString("base64url");
    const claimed = execFileSync(
      process.execPath,
      [join(ROOT, "apps/api/dist/staging-accounts.js"), "claim-owner", "--password-stdin"],
      {
        cwd: ROOT,
        env: processEnv,
        input: `${ownerPassword}\n`,
        encoding: "utf8",
        timeout: 60_000,
      },
    );
    const enrolment =
      /^Enrolment code for owner@solo\.invalid \(single use, expires [^)]+\): (\S+)$/m.exec(
        claimed,
      );
    assert.ok(enrolment, "claim-owner handed over no enrolment code");
    const { pool } = createDatabase(apiEnv.CREWMUNK_DATABASE_URL, true);
    cleanup.defer(() => pool.end());
    const migrations = readdirSync(join(ROOT, "packages/db/migrations")).filter((name) =>
      name.endsWith(".sql"),
    );
    const one = async (sql) => (await pool.query(sql)).rows;
    checks.migrationsApplied =
      (await one("SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations"))[0].n ===
      migrations.length;
    assert.ok(checks.migrationsApplied, "the instance database lacks migrations");
    assert.deepEqual(await one("SELECT mode FROM instance_mode"), [{ mode: "team" }]);
    assert.deepEqual(await one("SELECT default_cap_cents FROM organizations"), [
      { default_cap_cents: 20000 },
    ]);
    checks.organisationDefaultCapEur200 = true;

    phase = "API and origin";
    const apiLog = openSync(join(logs, "api.log"), "a", 0o600);
    const api = spawn(process.execPath, [join(ROOT, "apps/api/dist/main.js")], {
      cwd: ROOT,
      env: processEnv,
      detached: true,
      stdio: ["ignore", apiLog, apiLog],
    });
    cleanup.defer(() => terminateChild(api));
    await waitFor("API", async () => (await httpGet(apiPort, "/readyz")).status === 200, api);
    checks.apiReady = true;
    const origin = startCaddy("origin-caddy", join(ROOT, "infra/vps/origin.Caddyfile"), {
      ...caddyEnv,
      CREWMUNK_ORIGIN_BIND: "127.0.0.1",
      CREWMUNK_ORIGIN_PORT: String(originPort),
      CREWMUNK_API_PORT: String(apiPort),
      CREWMUNK_WEB_DIST: join(ROOT, "apps/web/dist"),
    });
    await waitFor(
      "origin Caddy",
      async () => (await httpGet(originPort, "/api/desktop")).status === 204,
      origin,
    );
    index = readFileSync(join(ROOT, "apps/web/dist/index.html"));

    phase = "first sign-in with mandatory TOTP";
    const browser = {
      origin: `https://${crewmunkHost}`,
      "x-crewmunk-csrf": "1",
      "cf-connecting-ip": "203.0.113.50",
    };
    const post = (path, json, cookie) =>
      crewmunk({ path, method: "POST", json, headers: { ...browser, ...(cookie && { cookie }) } });
    const login = await post("/api/e1/login", {
      email: "owner@solo.invalid",
      password: ownerPassword,
    });
    assert.equal(login.status, 200);
    assert.equal(JSON.parse(login.body).secondFactor, "enrolment_required");
    const cookie = (login.headers["set-cookie"] ?? [])
      .map((line) => line.split(";", 1)[0])
      .join("; ");
    assert.notEqual(
      (await crewmunk({ path: "/api/e1/session", headers: { ...browser, cookie } })).status,
      200,
    );
    const enrolled = await post(
      "/api/e1/second-factor/enrol",
      { password: ownerPassword, token: enrolment[1] },
      cookie,
    );
    assert.equal(enrolled.status, 200);
    const confirmed = await post(
      "/api/e1/second-factor/confirm",
      { code: totp(JSON.parse(enrolled.body).totpUri) },
      cookie,
    );
    assert.equal(confirmed.status, 200);
    // The confirmation may set the session cookie again: the newest value of each name wins.
    const jar = new Map(
      [cookie, ...(confirmed.headers["set-cookie"] ?? []).map((line) => line.split(";", 1)[0])]
        .flatMap((pairs) => pairs.split("; "))
        .filter(Boolean)
        .map((pair) => [pair.slice(0, pair.indexOf("=")), pair]),
    );
    const session = await crewmunk({
      path: "/api/e1/session",
      headers: { ...browser, cookie: [...jar.values()].join("; ") },
    });
    assert.equal(session.status, 200);
    checks.firstOwnerNeedsTotp = true;

    phase = "backup to the R2 format";
    const access = { id: "synthetic-access-key-id", secret: randomBytes(24).toString("hex") };
    const r2 = await fakeR2(access);
    cleanup.defer(() => new Promise((resolve) => r2.server.close(resolve)));
    const owner = generateKeyPairSync("rsa", { modulusLength: 3072 });
    const recipient = join(lab, "backup-recipient.pem");
    writeFileSync(recipient, owner.publicKey.export({ type: "spki", format: "pem" }));
    const offHost = join(lab, "owner");
    mkdirSync(offHost, { mode: 0o700 });
    const privateKey = join(offHost, "crewmunk-backup-private.pem");
    writeFileSync(privateKey, owner.privateKey.export({ type: "pkcs8", format: "pem" }), {
      mode: 0o600,
    });
    const r2Env = {
      CREWMUNK_R2_ENDPOINT: r2.endpoint,
      CREWMUNK_R2_BUCKET: "crewmunk-vps-test",
      CREWMUNK_R2_ACCESS_KEY_ID: access.id,
      CREWMUNK_R2_SECRET_ACCESS_KEY: access.secret,
    };
    const reports = [];
    const tree = (root, prefix = "") =>
      existsSync(join(root, prefix))
        ? readdirSync(join(root, prefix), { withFileTypes: true }).flatMap((entry) =>
            entry.isDirectory()
              ? tree(root, join(prefix, entry.name))
              : [[join(prefix, entry.name), digest(readFileSync(join(root, prefix, entry.name)))]],
          )
        : [];
    const stateFiles = tree(apiEnv.CREWMUNK_WORKFLOW_STATE_ROOT).sort();
    const backupCode = await backupMain(
      ["backup"],
      {
        ...r2Env,
        CREWMUNK_BACKUP_KEEP: "3",
        CREWMUNK_BACKUP_RECIPIENT: recipient,
        CREWMUNK_DATABASE_URL: apiEnv.CREWMUNK_DATABASE_URL,
        CREWMUNK_WORKFLOW_STATE_ROOT: apiEnv.CREWMUNK_WORKFLOW_STATE_ROOT,
      },
      {
        // The host's `docker exec crewmunk-postgres pg_dump ...`, sent to this run's container.
        exec: (binary, execArgs, options) => {
          assert.equal(binary, "/usr/bin/docker");
          assert.equal(execArgs[0], "exec");
          return execFileSync(
            containerRuntime.binary,
            execArgs.map((arg) =>
              arg === "crewmunk-postgres" ? resource.names.containerName : arg,
            ),
            {
              ...options,
              env: { ...environmentFor("base", {}), ...options.env },
              timeout: 120_000,
            },
          );
        },
        // Its backup marker session (D67), `docker exec --interactive ... psql`, likewise.
        session: (binary, execArgs, options) => {
          assert.equal(binary, "/usr/bin/docker");
          return spawn(
            containerRuntime.binary,
            execArgs.map((arg) =>
              arg === "crewmunk-postgres" ? resource.names.containerName : arg,
            ),
            {
              ...options,
              env: { ...environmentFor("base", {}), ...options.env },
              stdio: ["pipe", "pipe", "inherit"],
            },
          );
        },
        stdout: (line) => reports.push(JSON.parse(line)),
        stderr: (line) => reports.push({ error: line }),
      },
    );
    assert.equal(backupCode, 0, JSON.stringify(reports));
    assert.deepEqual(tree(apiEnv.CREWMUNK_WORKFLOW_STATE_ROOT).sort(), stateFiles);
    const uploaded = reports.at(-1);
    assert.equal(uploaded.status, "uploaded");
    const sealed = r2.objects.get(uploaded.object);
    assert.ok(
      sealed && !sealed.includes(Buffer.from("owner@solo.invalid")),
      "the archive must be sealed",
    );
    checks.backupSealedAndUploaded = true;
    // D67: once the backup ends, the live database's marker is cleared and its lock released.
    assert.deepEqual(
      (
        await pool.query(
          "SELECT backup_in_progress, restore_backup_held() AS held FROM restore_continuity",
        )
      ).rows,
      [{ backup_in_progress: null, held: false }],
    );
    checks.liveMarkerClearedAfterBackup = true;

    phase = "restore into a fresh PostgreSQL";
    const target = join(lab, "pg-target");
    mkdirSync(target, { mode: 0o700 });
    const restoreResource = await createPostgresResource({
      stateRoot: target,
      evidenceDir: join(logs, "pg-target"),
    });
    cleanup.defer(async () => {
      try {
        await restoreResource.destroy();
      } catch (error) {
        keepLab = true;
        throw error;
      }
    });
    const out = join(offHost, "restore");
    const restoreCode = await backupMain(
      [
        "restore",
        "--private-key",
        privateKey,
        "--out",
        out,
        "--container",
        restoreResource.names.containerName,
      ],
      r2Env,
      {
        stagingMarker: join(lab, "not-the-host-etc-crewmunk"),
        stdout: (line) => reports.push(JSON.parse(line)),
        stderr: (line) => reports.push({ error: line }),
      },
    );
    assert.equal(restoreCode, 0, JSON.stringify(reports.at(-1)));
    const restored = reports.at(-1);
    assert.equal(restored.status, "restored");
    assert.equal(restored.withinRto, true);
    const restoredPool = createDatabase(restoreResource.handoff.databaseUrl).pool;
    cleanup.defer(() => restoredPool.end());
    const again = async (sql) => (await restoredPool.query(sql)).rows;
    assert.equal(
      (await again("SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations"))[0].n,
      migrations.length,
    );
    assert.deepEqual(await again("SELECT default_cap_cents FROM organizations"), [
      { default_cap_cents: 20000 },
    ]);
    assert.deepEqual(await again(`SELECT email, two_factor_enabled FROM "user"`), [
      { email: "owner@solo.invalid", two_factor_enabled: true },
    ]);
    // D67: the archive carries the backup's marker, so the restored copy quarantines itself.
    assert.match(uploaded.backupId, /^[0-9a-f-]{36}$/);
    assert.deepEqual(await again("SELECT backup_in_progress::text AS id FROM restore_continuity"), [
      { id: uploaded.backupId },
    ]);
    assert.deepEqual(tree(join(out, "workflow")).sort(), stateFiles);
    assert.equal(restored.files, stateFiles.length);
    checks.restoreRoundTrip = { seconds: restored.elapsedSeconds, workflowFiles: restored.files };
  }

  phase = "CrewMunk's host reaches CrewMunk";
  const desktop = await crewmunk({ path: "/api/desktop" });
  assert.equal(desktop.status, 204);
  assert.equal(desktop.headers["x-crewmunk-desktop-protocol"], "1");
  const page = await crewmunk({ path: "/" });
  assert.equal(page.status, 200);
  assert.match(page.headers["content-type"], /^text\/html/);
  assert.deepEqual(page.body, index);
  checks.crewmunkHostServedByCrewMunk = true;

  phase = "complete";
  receipt.status = "PASS";
} catch (error) {
  receipt.error =
    error instanceof assert.AssertionError
      ? error.message
      : String(error?.code ?? error?.name ?? "error");
  // The full error can quote a synthetic secret: it stays in the private lab, kept for inspection.
  if (lab) {
    mkdirSync(join(lab, "logs"), { recursive: true, mode: 0o700 });
    writeFileSync(join(lab, "logs", "error.txt"), String(error?.stack ?? error), { mode: 0o600 });
    keepLab = true;
  }
  process.exitCode = 1;
} finally {
  try {
    await cleanup.disposeAsync();
  } catch {
    receipt.status = "FAIL";
    receipt.cleanup = "incomplete";
    keepLab = true;
    process.exitCode = 1;
  }
  process.off("SIGINT", stopOnSignal);
  process.off("SIGTERM", stopOnSignal);
  console.log(
    JSON.stringify({
      ...receipt,
      phase,
      ...(keepLab && lab ? { privateReceiptDirectory: lab } : {}),
    }),
  );
}
