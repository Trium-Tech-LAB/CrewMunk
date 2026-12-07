import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { createServer, request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { createFixture, createFixtureBootstrap } from "../../apps/api/dist/fixture.js";
import { issueEnrolmentCode } from "../../apps/api/dist/second-factor.js";
import {
  assertDatabaseMigrationsCurrent,
  createDatabase,
  migrateDatabase,
} from "../../packages/db/dist/index.js";
import { terminateChild } from "../e1/run.mjs";
import { totp } from "../e1/totp.mjs";
import { ROOT, availablePort, createPostgresResource, environmentFor } from "../e2/run.mjs";
import { containerRuntime } from "./container-runtime.mjs";

const address = "127.0.0.1";
const name = "crewmunk.test";
const control = "E8-HTTPS-PROXY-ORIGIN-01";
const interrupted = new AbortController();
const interrupt = () => interrupted.abort();
let phase = "préparation";

async function prepareTls(directory) {
  const openssl = (...args) =>
    execFileSync("/usr/bin/openssl", args, { cwd: directory, stdio: "ignore", timeout: 8_000 });
  openssl(
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-batch",
    "-days",
    "1",
    "-subj",
    "/CN=Crewmunk CA de recette",
    "-addext",
    "basicConstraints=critical,CA:TRUE",
    "-keyout",
    "ca.key",
    "-out",
    "ca.pem",
  );
  openssl(
    "req",
    "-new",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-batch",
    "-subj",
    `/CN=${name}`,
    "-keyout",
    "web.key",
    "-out",
    "web.csr",
  );
  await writeFile(
    join(directory, "web.ext"),
    `basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:${name}\n`,
    { mode: 0o600, flag: "wx" },
  );
  openssl(
    "x509",
    "-req",
    "-in",
    "web.csr",
    "-CA",
    "ca.pem",
    "-CAkey",
    "ca.key",
    "-CAcreateserial",
    "-days",
    "1",
    "-extfile",
    "web.ext",
    "-out",
    "web.pem",
  );
  await rm(join(directory, "ca.key"));
  const [ca, cert, key] = await Promise.all(
    ["ca.pem", "web.pem", "web.key"].map((file) => readFile(join(directory, file))),
  );
  return { ca, cert, key };
}

function forward(request, response, port) {
  // Pass the fixture's forwarding headers so they exercise the API's own authority checks.
  const timeout = request.url?.endsWith("/stream") ? 25_000 : 4_000;
  const upstream = httpRequest(
    {
      hostname: address,
      port,
      method: request.method,
      path: request.url,
      headers: request.headers,
      agent: false,
      signal: AbortSignal.any([interrupted.signal, AbortSignal.timeout(timeout)]),
    },
    (result) => {
      response.writeHead(result.statusCode, result.headers);
      result.pipe(response);
    },
  );
  upstream.once("error", () => {
    if (response.headersSent) response.destroy();
    else response.writeHead(502).end();
  });
  request.once("error", () => upstream.destroy());
  response.once("close", () => upstream.destroy());
  request.pipe(upstream);
}

async function connectStream(port, path, ca, headers) {
  const response = await new Promise((resolve, reject) => {
    const request = httpsRequest(
      {
        hostname: address,
        port,
        servername: name,
        ca,
        rejectUnauthorized: true,
        agent: false,
        signal: AbortSignal.any([interrupted.signal, AbortSignal.timeout(20_000)]),
        path,
        headers: { host: `${name}:${port}`, accept: "text/event-stream", ...headers },
      },
      (response) => {
        response.once("error", reject);
        resolve(response);
      },
    );
    request.once("error", reject);
    request.end();
  });
  try {
    assert.equal(response.statusCode, 200);
    assert.match(response.headers["content-type"], /^text\/event-stream/);
    assert.equal(response.headers["cache-control"], "no-store, no-transform");
  } catch (error) {
    response.destroy();
    throw error;
  }
  const frames = readFrames(response);
  return {
    async waitFor(event, matches = () => true) {
      for (let next = await frames.next(); !next.done; next = await frames.next()) {
        const frame = next.value;
        if (frame.event === event && matches(frame)) return frame;
      }
      assert.fail(`Flux terminé avant ${event}.`);
    },
    async expectEnd() {
      assert.equal((await frames.next()).done, true);
    },
    close: () => response.destroy(),
  };
}

async function* readFrames(response) {
  response.setEncoding("utf8");
  let buffer = "";
  for await (const chunk of response) {
    buffer += chunk;
    assert.ok(buffer.length <= 8192, "Trames SSE de recette trop grandes.");
    for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
      const frame = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      if (frame.startsWith(":")) continue;
      const parsed = /^(?:id: (\d+)\n)?event: (\w+)\ndata: (.+)$/.exec(frame);
      assert.ok(parsed, "Trame SSE inattendue.");
      const [, id, event, payload] = parsed;
      const data = JSON.parse(payload);
      if (event === "revision") {
        assert.ok(id);
        assert.equal(data.revision, id);
      }
      yield { id, event, data };
    }
  }
  assert.equal(buffer, "");
}

async function restrictedDatabaseUrl(pool, databaseUrl) {
  const role = "crewmunk_e1_runtime";
  const password = randomBytes(32).toString("hex");
  await pool.query(`
    CREATE ROLE ${role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '${password}';
    REVOKE TEMPORARY ON DATABASE crewmunk_test FROM PUBLIC;
    GRANT USAGE ON SCHEMA public, drizzle TO ${role};
    GRANT SELECT ON drizzle.__drizzle_migrations TO ${role};
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role};
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${role};
  `);
  const runtime = new URL(databaseUrl);
  runtime.username = role;
  runtime.password = password;
  const { pool: runtimePool } = createDatabase(runtime.href);
  try {
    const { rows } = await runtimePool.query(`
      SELECT current_user AS actor, rolsuper, rolcreatedb, rolcreaterole, rolbypassrls,
             has_schema_privilege(current_user,'public','CREATE') AS public_create,
             has_schema_privilege(current_user,'drizzle','CREATE') AS drizzle_create,
             has_database_privilege(current_user,current_database(),'CREATE') AS database_create,
             has_database_privilege(current_user,current_database(),'TEMP') AS database_temp,
             (SELECT tableowner=current_user FROM pg_tables WHERE schemaname='public' AND tablename='projects') AS project_owner
      FROM pg_roles WHERE rolname=current_user
    `);
    assert.deepEqual(rows, [
      {
        actor: role,
        rolsuper: false,
        rolcreatedb: false,
        rolcreaterole: false,
        rolbypassrls: false,
        public_create: false,
        drizzle_create: false,
        database_create: false,
        database_temp: false,
        project_owner: false,
      },
    ]);
    await runtimePool.query("SELECT count(*) FROM drizzle.__drizzle_migrations");
  } finally {
    await runtimePool.end();
  }
  return runtime.href;
}

async function grantStagingQueue(pool) {
  await pool.query(`
    GRANT USAGE ON SCHEMA crewmunk_e3_jobs TO crewmunk_e1_runtime;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA crewmunk_e3_jobs TO crewmunk_e1_runtime;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA crewmunk_e3_jobs TO crewmunk_e1_runtime;
    GRANT SELECT ON public.workflow_runtime_identity TO crewmunk_e1_runtime;
    REVOKE INSERT, UPDATE, DELETE ON public.workflow_runtime_identity FROM crewmunk_e1_runtime;
  `);
  const { rows } = await pool.query(`
    SELECT has_schema_privilege('crewmunk_e1_runtime','crewmunk_e3_jobs','CREATE') AS queue_ddl,
           has_table_privilege('crewmunk_e1_runtime','public.workflow_runtime_identity','SELECT') AS binding_readable,
           has_table_privilege('crewmunk_e1_runtime','public.workflow_runtime_identity','INSERT,UPDATE,DELETE') AS binding_writable
  `);
  assert.deepEqual(rows, [{ queue_ddl: false, binding_readable: true, binding_writable: false }]);
}

function exchange(port, path, { ca, servername = name, method = "GET", headers, data } = {}) {
  return new Promise((resolve, reject) => {
    const body = data === undefined ? undefined : JSON.stringify(data);
    const request = httpsRequest(
      {
        // Dial only loopback. SNI and certificate verification use the separate DNS name.
        hostname: address,
        port,
        servername,
        ca,
        rejectUnauthorized: true,
        agent: false,
        signal: AbortSignal.any([interrupted.signal, AbortSignal.timeout(5_000)]),
        method,
        path,
        headers: {
          host: `${name}:${port}`,
          ...headers,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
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
    request.once("error", reject);
    request.end(body);
  });
}

async function loadWebFiles(releaseRoot, withWorkflow) {
  const webDist = join(releaseRoot, "apps/web/dist");
  const index = await readFile(join(webDist, "index.html"));
  const script = /<script\b[^>]*\bsrc="(\/assets\/[a-zA-Z0-9_-]+\.js)"/.exec(index.toString())?.[1];
  const cssPath = /<link\b[^>]*\bhref="(\/assets\/[a-zA-Z0-9_-]+\.css)"/.exec(
    index.toString(),
  )?.[1];
  assert.ok(script);
  if (withWorkflow) assert.ok(cssPath);
  const assets = new Map();
  for (const file of await readdir(join(webDist, "assets"), { withFileTypes: true })) {
    if (file.isFile() && /^[a-zA-Z0-9_-]+\.(?:js|css)$/.test(file.name))
      assets.set(`/assets/${file.name}`, await readFile(join(webDist, "assets", file.name)));
  }
  const asset = assets.get(script);
  assert.ok(asset?.length);
  if (withWorkflow) assert.ok(assets.get(cssPath)?.length);
  return { index, script, cssPath, assets, asset };
}

async function backupFrom(lab, source, storage, release) {
  const { captureStagingWorkflowBackup, restoreStagingWorkflowBackup } = await import(
    "./staging-workflow-backup.mjs"
  );
  const { readPrivateFile, writePrivateFile } = await import("./backup-handoff.mjs");
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const anchor = {
    commit: release.commit,
    captureId: randomUUID(),
    buildSha256: release.apiSha256,
    archiveKey: randomBytes(32),
    ...storage,
  };
  const capture = await captureStagingWorkflowBackup({
    ...anchor,
    ...source,
    signingKey: privateKey,
  });
  const handoff = join(lab, "transfert");
  const trust = join(lab, "confiance");
  await mkdir(handoff, { mode: 0o700 });
  await mkdir(trust, { mode: 0o700 });
  const signedLimits = { archive: 16 * 1024 * 1024, manifest: 2048, signature: 64 };
  const sealed = {};
  for (const [name, bytes] of Object.entries(signedLimits)) {
    const path = join(handoff, name);
    writePrivateFile(path, capture[name], bytes);
    sealed[name] = readPrivateFile(path, bytes);
  }
  const trustPath = join(trust, "capture.pub");
  writePrivateFile(trustPath, Buffer.from(publicKey.export({ type: "spki", format: "pem" })), 1024);
  return {
    projection: capture.projection,
    restore(target, alterArchive = false) {
      const archive = alterArchive ? Buffer.from(sealed.archive) : sealed.archive;
      if (alterArchive) archive[archive.length - 1] ^= 1;
      return restoreStagingWorkflowBackup({
        ...anchor,
        ...target,
        trustedSigningKey: readPrivateFile(trustPath, 1024),
        sealed: { ...sealed, archive },
      });
    },
  };
}

async function exercise({
  withWorkflow,
  withRecovery,
  signedRoot,
  withMigration,
  withActiveDrain,
}) {
  const cleanup = new AsyncDisposableStack();
  process.umask(0o077);
  const switchTools = signedRoot && (await import("./host-switch-local.mjs"));
  const intent = switchTools?.loadSwitch(signedRoot);
  const lab = await realpath(
    await mkdtemp(join(signedRoot ?? tmpdir(), "crewmunk-e8-https-proxy-")),
  );
  const evidenceDir = join(lab, "logs");
  let preserveLab = false;
  cleanup.defer(async () => {
    const cleanupRequired = await access(join(evidenceDir, "CLEANUP_REQUIRED.json")).then(
      () => true,
      () => false,
    );
    if (!preserveLab && !cleanupRequired) await rm(lab, { recursive: true, force: true });
  });
  try {
    interrupted.signal.throwIfAborted();
    const tls = await prepareTls(lab);
    let releaseRoot = ROOT;
    let selected;
    let webFiles;
    let signedStaging;
    let signedMigration;
    function verifyRelease(release, slot) {
      return switchTools.assertInstalled(release, slot, intent.trust, {
        staging: !withMigration || release.commit === intent.to.commit,
      });
    }
    async function selectRelease(release) {
      interrupted.signal.throwIfAborted();
      assert.equal(switchTools.loadSwitch(signedRoot).intentSha256, intent.intentSha256);
      if (selected) verifyRelease(selected, intent.active);
      verifyRelease(release, release.slot);
      webFiles = undefined;
      switchTools.switchInstalledSlots(intent.active, selected?.slot, release.slot);
      verifyRelease(release, intent.active);
      releaseRoot = intent.active;
      selected = release;
      webFiles = await loadWebFiles(releaseRoot, true);
    }
    if (intent) {
      phase = "installation et relecture du premier slot signé";
      await selectRelease(intent.from);
    } else webFiles = await loadWebFiles(releaseRoot, withWorkflow);

    let apiPort = 0;
    let webPort;
    let httpRequests = 0;
    const facade = createServer(
      { key: tls.key, cert: tls.cert, minVersion: "TLSv1.2" },
      (req, res) => {
        httpRequests++;
        if (req.headers.host !== `${name}:${webPort}` || req.socket.servername !== name)
          return res.writeHead(421).end();
        if (!webFiles) return res.writeHead(503).end();
        if (req.method === "GET" && req.url === "/")
          return res
            .writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
            .end(webFiles.index);
        if (req.method === "GET" && webFiles.assets.has(req.url))
          return res
            .writeHead(200, {
              "Content-Type": req.url.endsWith(".css")
                ? "text/css; charset=utf-8"
                : "text/javascript; charset=utf-8",
            })
            .end(webFiles.assets.get(req.url));
        if (apiPort && (req.url?.startsWith("/api/") || req.url === "/readyz"))
          return forward(req, res, apiPort);
        return res.writeHead(404).end();
      },
    );
    facade.listen(0, address);
    await once(facade, "listening");
    cleanup.defer(
      () =>
        new Promise((resolve, reject) =>
          facade.close((error) => (error ? reject(error) : resolve())),
        ),
    );
    webPort = facade.address().port;
    const webOrigin = `https://${name}:${webPort}`;
    const get = (path, headers) => exchange(webPort, path, { ca: tls.ca, headers });
    async function observeWeb() {
      const { index, script, asset } = webFiles;
      const html = await get("/");
      assert.equal(html.status, 200);
      assert.match(html.headers["content-type"], /^text\/html/);
      assert.ok(html.body.equals(index));
      const js = await get(script);
      assert.equal(js.status, 200);
      assert.match(js.headers["content-type"], /^text\/javascript/);
      assert.ok(js.body.equals(asset));
      return { html: html.body, script: js.body };
    }
    const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
    async function observeSignedRelease() {
      const observed = await observeWeb();
      return {
        commit: selected.commit,
        hostSha256: selected.hostSha256,
        apiSha256: digest(await readFile(join(releaseRoot, "apps/api/dist/main.js"))),
        webIndexSha256: digest(observed.html),
        webScriptSha256: digest(observed.script),
      };
    }

    async function startPostgres(stateRoot, logs) {
      await mkdir(stateRoot, { mode: 0o700 });
      interrupted.signal.throwIfAborted();
      let resource;
      try {
        resource = await createPostgresResource({ stateRoot, evidenceDir: logs });
      } catch (error) {
        if (
          await access(join(logs, "CLEANUP_REQUIRED.json")).then(
            () => true,
            () => false,
          )
        )
          preserveLab = true;
        throw error;
      }
      cleanup.defer(async () => {
        try {
          await resource.destroy();
        } catch (error) {
          preserveLab = true;
          throw error;
        }
      });
      return resource;
    }
    phase = "appartenance et écoute PostgreSQL";
    const resource = await startPostgres(join(lab, "postgres"), evidenceDir);
    interrupted.signal.throwIfAborted();
    const { databaseUrl, authSecret } = resource.handoff;
    const { pool, db } = createDatabase(databaseUrl);
    cleanup.defer(() => pool.end());
    const {
      rows: [{ server_version_num: observedVersion }],
    } = await pool.query("SHOW server_version_num");
    const version = Number(observedVersion);
    assert.equal(Math.floor(version / 10_000), 18);
    await migrateDatabase(db, join(releaseRoot, "packages/db/migrations"));
    const runtimeDatabaseUrl = await restrictedDatabaseUrl(pool, databaseUrl);

    phase = "démarrage de l’API E1";
    interrupted.signal.throwIfAborted();
    apiPort = await availablePort();
    const apiOrigin = `http://${address}:${apiPort}`;
    const fixtureConfig = {
      databaseUrl,
      authSecret,
      apiOrigin,
      webOrigin,
      webTransport: "tls-proxy",
    };
    const fixture = await createFixture(fixtureConfig, join(lab, "fixture.json"));
    async function startApi(
      workflowRoot,
      { dbUrl = runtimeDatabaseUrl, secret = authSecret, refuseSchema = false } = {},
    ) {
      interrupted.signal.throwIfAborted();
      const child = spawn(process.execPath, [join(releaseRoot, "apps/api/dist/main.js")], {
        cwd: releaseRoot,
        detached: true,
        stdio: "ignore",
        env: {
          ...environmentFor("base", {}),
          NODE_ENV: "production",
          PORT: String(apiPort),
          CREWMUNK_DATABASE_URL: dbUrl,
          CREWMUNK_AUTH_SECRET: secret,
          CREWMUNK_API_ORIGIN: apiOrigin,
          CREWMUNK_WEB_ORIGIN: webOrigin,
          CREWMUNK_WEB_TRANSPORT: "tls-proxy",
          ...(workflowRoot && {
            CREWMUNK_WORKFLOW_MODE: "staging-deterministic",
            CREWMUNK_WORKFLOW_STATE_ROOT: workflowRoot,
            CREWMUNK_SIMULATION_ADMISSIONS_PER_PROJECT: "1",
          }),
        },
      });
      const stop = async () => {
        await terminateChild(child);
        assert.equal(child.exitCode, refuseSchema ? 1 : 0);
      };
      cleanup.defer(stop);
      const exited = refuseSchema
        ? once(child, "exit", {
            signal: AbortSignal.any([interrupted.signal, AbortSignal.timeout(10_000)]),
          })
        : undefined;
      await once(child, "spawn");
      interrupted.signal.throwIfAborted();
      if (exited) {
        assert.deepEqual(await exited, [1, null]);
        assert.equal((await get("/readyz")).status, 502);
        return;
      }
      for (let attempt = 0; attempt < 100 && child.exitCode === null; attempt++) {
        if ((await get("/api/e1/session")).status === 401 && (await get("/readyz")).status === 200)
          return stop;
        await delay(100, undefined, { signal: interrupted.signal });
      }
      assert.fail("API E1 indisponible.");
    }
    const stopInitialApi = await startApi();

    phase = "certificat et fichiers Web";
    const count = httpRequests;
    await assert.rejects(exchange(webPort, "/"), { code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE" });
    await assert.rejects(exchange(webPort, "/", { ca: tls.ca, servername: "autre.test" }), {
      code: "ERR_TLS_CERT_ALTNAME_INVALID",
    });
    assert.equal(httpRequests, count);
    const misdirected = await get("/", { host: `autre.test:${webPort}` });
    assert.equal(misdirected.status, 421);
    assert.equal(misdirected.body.length, 0);
    const desktop = await get("/api/desktop");
    assert.equal(desktop.status, 204);
    assert.equal(desktop.headers["x-crewmunk-desktop-protocol"], "1");
    assert.equal(desktop.headers["cache-control"], "no-store");
    assert.equal(desktop.body.length, 0);
    await observeWeb();

    phase = "origine, CSRF et cookie";
    const { email, password, id } = fixture.identities.a;
    const forwarding = {
      "x-forwarded-host": "autre.test",
      "x-forwarded-proto": "http",
      "x-forwarded-port": "80",
      "x-forwarded-for": "198.51.100.9",
    };
    const post = (path, data, headers) =>
      exchange(webPort, path, { ca: tls.ca, method: "POST", data, headers });
    // H1: this facade stands in for Caddy behind Cloudflare, so it relays the edge's single
    // Cf-Connecting-Ip value, which keys the sign-in limiter; X-Forwarded-For stays ignored.
    const edgeClient = "203.0.113.50";
    const trusted = {
      origin: webOrigin,
      "x-crewmunk-csrf": "1",
      ...forwarding,
      "cf-connecting-ip": edgeClient,
    };
    const loginPath = "/api/e1/login";
    // D10: the facade requires TOTP. An identity's first sign-in enrols it (the authenticator URI
    // stays on the identity for the browser phase); later sign-ins answer the TOTP challenge.
    const authenticators = new Map();
    // Enrolment codes the operator handed over (staging:accounts reset-2fa), by email.
    const handedCodes = new Map();
    async function signIn(person, headers) {
      const login = await post(
        loginPath,
        { email: person.email, password: person.password },
        headers,
      );
      assert.equal(login.status, 200);
      const pending = {
        ...headers,
        cookie: (login.headers["set-cookie"] ?? []).map((line) => line.split(";", 1)[0]).join("; "),
      };
      const { secondFactor } = JSON.parse(login.body);
      if (secondFactor === "required") {
        const done = await post(
          "/api/e1/login/second-factor",
          { kind: "totp", code: totp(authenticators.get(person.email)) },
          pending,
        );
        assert.equal(done.status, 200);
        return done;
      }
      assert.equal(secondFactor, "enrolment_required");
      // M2: the operator's enrolment code, as staging:accounts hands it over.
      let token = handedCodes.get(person.email);
      handedCodes.delete(person.email);
      if (!token) {
        const { rows } = await pool.query('SELECT id FROM "user" WHERE email=$1', [person.email]);
        ({ code: token } = await issueEnrolmentCode(pool, rows[0].id));
      }
      const enrolment = await post(
        "/api/e1/second-factor/enrol",
        { password: person.password, token },
        pending,
      );
      assert.equal(enrolment.status, 200);
      const { totpUri } = JSON.parse(enrolment.body);
      authenticators.set(person.email, totpUri);
      person.totpUri = totpUri;
      const done = await post("/api/e1/second-factor/confirm", { code: totp(totpUri) }, pending);
      assert.equal(done.status, 200);
      return done;
    }
    for (const headers of [
      {
        ...trusted,
        origin: "https://autre.test",
        "x-forwarded-host": `${name}:${webPort}`,
        "x-forwarded-proto": "https",
        "x-forwarded-port": String(webPort),
      },
      { origin: webOrigin, ...forwarding },
    ]) {
      const blocked = await post(loginPath, { email, password }, headers);
      assert.equal(blocked.status, 403);
      assert.equal(JSON.parse(blocked.body).error.code, "ORIGIN_NOT_ALLOWED");
      assert.equal(blocked.headers["set-cookie"], undefined);
    }
    const loginWindowStarted = performance.now();
    const login = await signIn(fixture.identities.a, trusted);
    assert.equal(JSON.parse(login.body).user.id === id, true);
    const readSessions = async () =>
      (
        await pool.query(
          "SELECT id, NULLIF(ip_address,'') AS ip_address FROM session WHERE user_id=$1 ORDER BY id",
          [id],
        )
      ).rows;
    const storedSessions = await readSessions();
    assert.equal(storedSessions.length, 1);
    assert.equal(storedSessions[0].ip_address, edgeClient);
    const sessionCookie = login.headers["set-cookie"]?.find((line) =>
      line.startsWith("__Secure-crewmunk-e1.session_token="),
    );
    assert.ok(sessionCookie);
    const [cookie, ...attributes] = sessionCookie.split(";").map((part) => part.trim());
    const cookieAttributes = attributes.map((attribute) => attribute.toLowerCase());
    for (const attribute of ["secure", "httponly", "samesite=lax", "path=/"])
      assert.ok(cookieAttributes.includes(attribute));
    assert.ok(!cookieAttributes.some((attribute) => attribute.split("=", 1)[0] === "domain"));

    phase = "débit de connexion sous en-têtes relayés";
    // D22: 10 sign-ins per minute per Cloudflare client. After the sign-in above, nine wrong
    // passwords pass the limiter; the eleventh sign-in of the window, with the right password,
    // meets it. X-Forwarded-For changes nothing.
    for (const [attemptPassword, forwardedIp, status, code] of [
      ...Array.from({ length: 9 }, (_, index) => [
        `mot-de-passe-de-recette-inexact-${index + 1}`,
        `198.51.100.${10 + index}`,
        401,
        "INVALID_CREDENTIALS",
      ]),
      [password, "198.51.100.19", 429, "RATE_LIMITED"],
    ]) {
      const denied = await post(
        loginPath,
        { email, password: attemptPassword },
        { ...trusted, "x-forwarded-for": forwardedIp },
      );
      assert.equal(denied.status, status);
      assert.equal(JSON.parse(denied.body).error.code, code);
      assert.equal(denied.headers["set-cookie"], undefined);
    }
    assert.ok(performance.now() - loginWindowStarted < 60_000);
    assert.deepEqual(await readSessions(), storedSessions);

    phase = "lecture E1 et déconnexion";
    const session = await get("/api/e1/session", { cookie, ...forwarding });
    assert.equal(session.status, 200);
    assert.equal(JSON.parse(session.body).user.id === id, true);
    const projects = await get("/api/e1/projects", { cookie, ...forwarding });
    assert.equal(projects.status, 200);
    const visible = JSON.parse(projects.body).projects;
    assert.equal(visible.length === 1 && visible[0].id === fixture.projects.a, true);
    const privateProject = await get(`/api/e1/projects/${fixture.projects.b}`, {
      cookie,
      ...forwarding,
    });
    assert.equal(privateProject.status, 404);
    const logout = await post("/api/e1/logout", {}, { ...trusted, cookie });
    assert.equal(logout.status, 200);
    assert.equal(JSON.parse(logout.body).signedOut, true);
    assert.equal((await get("/api/e1/session", { cookie, ...forwarding })).status, 401);

    phase = "sessions et flux de projet HTTPS";
    await stopInitialApi();
    // Use a fresh API process for two ordinary logins after the historical rate-limit test.
    const stopStreamApi = await startApi();
    // The witness signs in four members within one limiter window (D22: 10 per minute per
    // client IP), each from its own address.
    const memberIps = new Map();
    async function loginCookie(person) {
      if (!memberIps.has(person.id)) memberIps.set(person.id, `203.0.113.${60 + memberIps.size}`);
      const result = await signIn(person, {
        ...trusted,
        "cf-connecting-ip": memberIps.get(person.id),
      });
      assert.equal(JSON.parse(result.body).user.id === person.id, true);
      const value = result.headers["set-cookie"]?.find((line) =>
        line.startsWith("__Secure-crewmunk-e1.session_token="),
      );
      assert.ok(value);
      return value.split(";", 1)[0];
    }
    const owner = await loginCookie(fixture.identities.a);
    const member = await loginCookie(fixture.identities.b);
    const projectA = `/api/e6/projects/${fixture.projects.a}`;
    const projectB = `/api/e6/projects/${fixture.projects.b}`;
    async function openStream(project, cookie, lastEventId) {
      const stream = await connectStream(webPort, `${project}/stream`, tls.ca, {
        ...forwarding,
        cookie,
        ...(lastEventId && { "last-event-id": lastEventId }),
      });
      cleanup.defer(stream.close);
      return stream;
    }
    const expectPresence = (stream, count) =>
      stream.waitFor("presence", (frame) => frame.data.count === count);
    async function inviteMember() {
      const invited = await post(
        `/api/e1/projects/${fixture.projects.a}/invitations`,
        { targetEmail: fixture.identities.b.email },
        { ...trusted, cookie: owner },
      );
      assert.equal(invited.status, 201);
      const token = JSON.parse(invited.body).localDelivery.token;
      const joined = await post(
        "/api/e1/invitations/accept",
        { token },
        { ...trusted, cookie: member },
      );
      assert.equal(joined.status, 200);
      assert.equal(JSON.parse(joined.body).joined, true);
    }

    const config = await get(`${projectA}/config`, { cookie: owner });
    assert.equal(config.status, 200);
    assert.deepEqual(JSON.parse(config.body), { enabled: true });
    assert.equal((await get(`${projectA}/stream`, { cookie: member })).status, 404);
    assert.equal((await get(`${projectB}/config`, { cookie: owner })).status, 404);
    const ownerStream = await openStream(projectA, owner);
    const beforeJoining = await ownerStream.waitFor("revision");
    await expectPresence(ownerStream, 1);
    const otherProjectInitial = await openStream(projectB, member);
    const otherProjectRevision = await otherProjectInitial.waitFor("revision");
    assert.equal((await otherProjectInitial.waitFor("presence")).data.count, 1);
    otherProjectInitial.close();

    await inviteMember();
    const memberStream = await openStream(projectA, member);
    const joinedRevision = await memberStream.waitFor("revision");
    assert.ok(BigInt(joinedRevision.id) > BigInt(beforeJoining.id));
    await ownerStream.waitFor("revision", (frame) => frame.id === joinedRevision.id);
    await expectPresence(ownerStream, 2);
    assert.equal((await memberStream.waitFor("presence")).data.count, 2);
    const otherProjectStream = await openStream(projectB, member);
    assert.equal((await otherProjectStream.waitFor("revision")).id, otherProjectRevision.id);
    assert.equal((await otherProjectStream.waitFor("presence")).data.count, 1);

    const removed = await exchange(
      webPort,
      `/api/e1/projects/${fixture.projects.a}/members/${fixture.identities.b.id}`,
      { ca: tls.ca, method: "DELETE", headers: { ...trusted, cookie: owner } },
    );
    assert.equal(removed.status, 200);
    assert.equal(JSON.parse(removed.body).removed, true);
    assert.deepEqual((await memberStream.waitFor("revoked")).data, {});
    await memberStream.expectEnd();
    const revokedRevision = await ownerStream.waitFor(
      "revision",
      (frame) => BigInt(frame.id) > BigInt(joinedRevision.id),
    );
    await expectPresence(ownerStream, 1);
    for (const suffix of ["config", "stream"])
      assert.equal((await get(`${projectA}/${suffix}`, { cookie: member })).status, 404);
    assert.equal((await get(`${projectB}/config`, { cookie: member })).status, 200);

    phase = "reconnexion SSE avec une ancienne révision";
    ownerStream.close();
    await inviteMember();
    const {
      rows: [persisted],
    } = await pool.query("SELECT revision::text FROM project_live_revisions WHERE project_id=$1", [
      fixture.projects.a,
    ]);
    assert.ok(BigInt(persisted.revision) > BigInt(revokedRevision.id));
    await stopStreamApi();
    await otherProjectStream.expectEnd();
    const stopResumedApi = await startApi();
    const resumed = await openStream(projectA, owner, revokedRevision.id);
    assert.equal((await resumed.waitFor("revision")).id, persisted.revision);
    assert.equal((await resumed.waitFor("presence")).data.count, 1);

    phase = "révocation de session sous flux HTTPS";
    const streamLogout = await post("/api/e1/logout", {}, { ...trusted, cookie: owner });
    assert.equal(streamLogout.status, 200);
    assert.deepEqual((await resumed.waitFor("revoked")).data, {});
    await resumed.expectEnd();
    for (const suffix of ["config", "stream"])
      assert.equal((await get(`${projectA}/${suffix}`, { cookie: owner })).status, 401);

    let stagingWorkflow;
    let stagingJob;
    let stagingRecovery;
    if (withWorkflow) {
      // Use the signed release's own maintenance projection for the pinned schema.
      const maintenance = () => {
        const module = pathToFileURL(join(releaseRoot, "apps/api/dist/execution-maintenance.js"));
        if (selected) module.searchParams.set("revision", selected.commit);
        return import(module.href);
      };
      let migration;
      const history = async (connection) =>
        (
          await connection.query(
            "SELECT hash, created_at::text FROM drizzle.__drizzle_migrations ORDER BY created_at,id",
          )
        ).rows;
      if (withMigration) {
        phase = "observation du point de retour signé au schéma 0032";
        const originalCookie = await loginCookie(fixture.identities.a);
        const projectsBefore = await get("/api/e1/projects", { cookie: originalCookie });
        assert.equal(projectsBefore.status, 200);
        const baselineStream = await openStream(projectA, originalCookie);
        const baselineRevision = (await baselineStream.waitFor("revision")).id;
        baselineStream.close();
        const originalHistory = await history(pool);
        assert.equal(originalHistory.length, 33);
        migration = {
          originalCookie,
          projectsBefore: JSON.parse(projectsBefore.body),
          baselineRevision,
          originalHistory,
          initial: await observeSignedRelease(),
        };
        const { setExecutionDrain } = await maintenance();
        await setExecutionDrain(pool, true);
      }
      phase = "provisionnement du workflow de staging local";
      await stopResumedApi();
      interrupted.signal.throwIfAborted();
      if (migration) {
        assert.equal((await get("/readyz")).status, 502);
        phase = "capture scellée de la version 0032 arrêtée";
        migration.capture = await backupFrom(
          lab,
          { pool, pgResource: resource },
          { identityMigrations: join(releaseRoot, "packages/db/migrations") },
          migration.initial,
        );
        assert.equal(migration.capture.projection.fileCount, 0);

        phase = "migration 0033 depuis le slot signé B";
        await selectRelease(intent.to);
        const releaseDb = await import(
          pathToFileURL(join(releaseRoot, "packages/db/dist/index.js")).href
        );
        const upgrade = releaseDb.createDatabase(databaseUrl);
        try {
          await assert.rejects(
            releaseDb.assertDatabaseMigrationsCurrent(upgrade.pool),
            /migration explicite requise/,
          );
          assert.equal(await releaseDb.migrateKnownLocalDatabase(upgrade, interrupted.signal), 1);
          assert.equal(await releaseDb.migrateKnownLocalDatabase(upgrade, interrupted.signal), 0);
        } finally {
          await upgrade.pool.end();
        }
        migration.newHistory = await history(pool);
        assert.equal(migration.newHistory.length, 34);
        assert.deepEqual(migration.newHistory.slice(0, -1), migration.originalHistory);
      }
      const { readExecutionDrain, setExecutionDrain } = await maintenance();
      const workflowRoot = join(lab, "workflow");
      await mkdir(workflowRoot, { mode: 0o700 });
      // The witness's rule manager c and the access administrator who lends it the right (D16,
      // D2), seeded as the E3 fixture seeds them.
      const bootstrap = createFixtureBootstrap(db, fixtureConfig);
      for (const key of ["c", "accessOnly"]) {
        const email = `${key}-${randomUUID()}@example.invalid`;
        const password = randomBytes(32).toString("base64url");
        const { user } = await bootstrap.api.signUpEmail({
          body: { name: `Identité ${key}`, email, password },
        });
        // better-auth stores the email in lower case (accessOnly).
        fixture.identities[key] = { id: user.id, email: user.email, password };
        await pool.query(
          "INSERT INTO organization_memberships (organization_id,user_id) VALUES ($1,$2)",
          [fixture.organizationId, user.id],
        );
        await pool.query("INSERT INTO project_memberships (project_id,user_id) VALUES ($1,$2)", [
          fixture.projects.a,
          user.id,
        ]);
      }
      const capabilities = await pool.query(
        `INSERT INTO project_capabilities (project_id,user_id,capability) VALUES
        ($1,$2,'project.submit_requests'),($1,$2,'project.manage_workflow'),
        ($1,$2,'project.admit_recipe'),($1,$3,'project.review_plans'),($1,$4,'project.read'),
        ($1,$5,'project.read'),($1,$5,'project.manage_access')`,
        [
          fixture.projects.a,
          fixture.identities.a.id,
          fixture.identities.b.id,
          fixture.identities.c.id,
          fixture.identities.accessOnly.id,
        ],
      );
      assert.equal(capabilities.rowCount, 7);
      const provision = (root) =>
        spawnSync(process.execPath, [join(releaseRoot, "apps/api/dist/init-workflow-staging.js")], {
          cwd: releaseRoot,
          timeout: 15_000,
          stdio: "ignore",
          env: {
            ...environmentFor("base", {}),
            CREWMUNK_DATABASE_URL: databaseUrl,
            CREWMUNK_WORKFLOW_STATE_ROOT: root,
          },
        }).status;
      assert.equal(provision(workflowRoot), 0);
      const markerPath = join(workflowRoot, "artifacts", ".workflow-runtime.json");
      const marker = await readFile(markerPath, "utf8");
      assert.equal(provision(workflowRoot), 0);
      assert.equal(await readFile(markerPath, "utf8"), marker);
      const otherRoot = join(lab, "autre-volume");
      await mkdir(otherRoot, { mode: 0o700 });
      assert.equal(provision(otherRoot), 1);
      assert.deepEqual(await readdir(otherRoot), []);
      await grantStagingQueue(pool);
      let stopWorkflowApi = await startApi(workflowRoot);
      async function requestWorkflow(method, path, { cookie, expect = 200, body } = {}) {
        const response = await exchange(webPort, path, {
          ca: tls.ca,
          method,
          data: body,
          headers: { ...trusted, cookie },
        });
        assert.equal(response.status, expect);
        return { json: JSON.parse(response.body), headers: response.headers };
      }
      if (withActiveDrain) {
        phase = "maintenance avec exécution et acquittement en cours";
        const { verifyStagingActiveDrain } = await import("./staging-active-drain.mjs");
        const activeDrain = await verifyStagingActiveDrain({
          pool,
          fixture,
          login: loginCookie,
          request: requestWorkflow,
          async restart() {
            await stopWorkflowApi();
            assert.equal((await get("/readyz")).status, 502);
            stopWorkflowApi = await startApi(workflowRoot);
          },
        });
        interrupted.signal.throwIfAborted();
        phase = "nettoyage";
        return { postgres: version, activeDrain };
      }
      phase = "admission, exécution et rejeu du job E3 sous HTTPS";
      const { executeWorkflowWitness, observeWorkflowReceipt } = await import(
        "./workflow-witness.mjs"
      );
      const { readStagingJob } = await import("./staging-workflow-job.mjs");
      const {
        E2ErrorResponseSchema,
        E3AdmitBodySchema,
        E3AdmitResponseSchema,
        E3RequestResponseSchema,
      } = await import("@crewmunk/contracts");
      let originalAdmission;
      const witnessHelpers = {
        check: assert.ok,
        checkAdmissionReplay: true,
        async beforeAdmission(admission) {
          phase = "refus de la première admission pendant le drain";
          originalAdmission = admission;
          assert.equal((await readExecutionDrain(pool)).state, migration ? "drained" : "open");
          if (!migration) await setExecutionDrain(pool, true);
          assert.equal((await readExecutionDrain(pool)).state, "drained");
          await expectAdmissionRefusal(admission, 503, "MAINTENANCE_DRAINING");
          assert.equal((await readExecutionDrain(pool)).state, "drained");
          await setExecutionDrain(pool, false);
          assert.equal((await readExecutionDrain(pool)).state, "open");
          phase = "admission, exécution et rejeu du job E3 sous HTTPS";
        },
        login: loginCookie,
        request: requestWorkflow,
      };
      async function expectAdmissionRefusal({ path, cookie, body }, status, code) {
        const { json, headers } = await witnessHelpers.request("POST", path, {
          cookie,
          expect: status,
          body: E3AdmitBodySchema.parse(body),
        });
        assert.equal(headers["cache-control"], "no-store");
        assert.equal(E2ErrorResponseSchema.parse(json).error.code, code);
      }
      const witness = await executeWorkflowWitness(fixture, witnessHelpers);
      for (const closed of [
        `/api/e2/projects/${fixture.projects.a}/conversations`,
        `${witness.path}/git-correction`,
      ]) {
        const response = await get(closed, { cookie: witness.authorCookie });
        assert.equal(response.status, 404);
        assert.equal(response.headers["cache-control"], "no-store");
        assert.equal(JSON.parse(response.body).error.code, "NOT_FOUND");
      }
      const jobActors = {
        authorId: fixture.identities.a.id,
        reviewerId: fixture.identities.b.id,
        ruleManagerId: fixture.identities.c.id,
      };
      const completed = await readStagingJob(pool, witness.runPath, jobActors);
      let initial;
      let updated;
      let updatePreservedDrainAndReceipt;
      if (intent && !migration) {
        phase = "arrêt de la release initiale après vidange";
        initial = await observeSignedRelease();
        await setExecutionDrain(pool, true);
        assert.equal((await readExecutionDrain(pool)).state, "drained");
      } else phase = "relecture du job après redémarrage du staging";
      await stopWorkflowApi();
      if (intent && !migration) {
        phase = "sélection et démarrage de la mise à jour signée";
        assert.equal((await get("/readyz")).status, 502);
        await selectRelease(intent.to);
      }
      stopWorkflowApi = await startApi(workflowRoot);
      assert.ok(originalAdmission);
      if (intent && !migration) {
        updated = await observeSignedRelease();
        assert.notEqual(updated.apiSha256, initial.apiSha256);
        assert.equal((await readExecutionDrain(pool)).state, "drained");
        assert.equal(
          await observeWorkflowReceipt(witness.runPath, witness.authorCookie, witnessHelpers),
          witness.receiptSha256,
        );
        assert.deepEqual(await readStagingJob(pool, witness.runPath, jobActors), completed);
        assert.equal(await readFile(markerPath, "utf8"), marker);
        updatePreservedDrainAndReceipt = true;
        await setExecutionDrain(pool, false);
      }
      assert.equal((await readExecutionDrain(pool)).state, "open");
      const { json: latest } = await witnessHelpers.request("GET", witness.path, {
        cookie: witness.authorCookie,
      });
      const { request: current } = E3RequestResponseSchema.parse(latest);
      assert.equal(current.id, witness.path.split("/").at(-1));
      assert.ok(current.plan && current.approvalBasisHash);

      phase = "rejeu du même run et refus de la nouvelle admission sous quota";
      const { path: admissionPath, cookie, body: originalBody } = originalAdmission;
      const { json: replay } = await witnessHelpers.request("POST", admissionPath, {
        cookie,
        body: originalBody,
      });
      const { run: replayedRun, requestVersion } = E3AdmitResponseSchema.parse(replay);
      assert.equal(replayedRun.id, witness.runPath.split("/").at(-1));
      assert.equal(replayedRun.state, "simulated");
      assert.equal(requestVersion, current.version);
      assert.ok(
        current.taskEligibility.some(
          (task) =>
            task.taskKey === replayedRun.taskKey &&
            task.planRevision === current.plan.revision &&
            task.canAdmit,
        ),
      );
      const newAdmission = {
        path: admissionPath,
        cookie,
        body: {
          requestKey: randomUUID(),
          expectedVersion: current.version,
          basisHash: current.approvalBasisHash,
          planRevision: current.plan.revision,
        },
      };
      await expectAdmissionRefusal(newAdmission, 409, "SIMULATION_ADMISSION_LIMIT");
      assert.equal(
        await observeWorkflowReceipt(witness.runPath, witness.authorCookie, witnessHelpers),
        witness.receiptSha256,
      );
      assert.deepEqual(await readStagingJob(pool, witness.runPath, jobActors), completed);
      stagingJob = {
        simulationAdmissionLimit: 1,
        maintenanceRefusalBeforeFirstAdmission: true,
        reviewerAdmissionForbidden: true,
        admittedOnceAndReplayed: true,
        quotaRefusalAfterRestart: true,
        admissionReplayWithExhaustedQuotaAfterRestart: true,
        completedJobAndReceiptUnchangedAfterRestart: true,
        receiptSha256: witness.receiptSha256,
      };

      if (intent && !migration) {
        phase = "retour à la version initiale sous drain";
        await setExecutionDrain(pool, true);
        assert.equal((await readExecutionDrain(pool)).state, "drained");
        await stopWorkflowApi();
        assert.equal((await get("/readyz")).status, 502);
        await selectRelease(intent.from);
        stopWorkflowApi = await startApi(workflowRoot);
        const rollback = await observeSignedRelease();
        assert.deepEqual(rollback, initial);
        assert.equal((await readExecutionDrain(pool)).state, "drained");
        await expectAdmissionRefusal(newAdmission, 503, "MAINTENANCE_DRAINING");
        assert.equal(
          await observeWorkflowReceipt(witness.runPath, witness.authorCookie, witnessHelpers),
          witness.receiptSha256,
        );
        assert.deepEqual(await readStagingJob(pool, witness.runPath, jobActors), completed);
        assert.equal(await readFile(markerPath, "utf8"), marker);

        phase = "réactivation signée de la mise à jour";
        await stopWorkflowApi();
        assert.equal((await get("/readyz")).status, 502);
        await selectRelease(intent.to);
        stopWorkflowApi = await startApi(workflowRoot);
        assert.deepEqual(await observeSignedRelease(), updated);
        assert.equal((await readExecutionDrain(pool)).state, "drained");
        await setExecutionDrain(pool, false);
        assert.equal((await readExecutionDrain(pool)).state, "open");
        signedStaging = {
          intentSha256: intent.intentSha256,
          initial,
          updated,
          rollback,
          updatePreservedDrainAndReceipt,
          rollbackKeptAdmissionsClosed: true,
          finalCommit: selected.commit,
        };
      }

      let recoveredConnection;
      if (migration) {
        phase = "refus de la base migrée par l’ancienne release";
        const migratedRelease = await observeSignedRelease();
        await setExecutionDrain(pool, true);
        assert.equal((await readExecutionDrain(pool)).state, "drained");
        await stopWorkflowApi();
        assert.equal((await get("/readyz")).status, 502);
        await selectRelease(intent.from);
        const { pool: incompatibleRuntime } = createDatabase(runtimeDatabaseUrl);
        try {
          await assert.rejects(
            assertDatabaseMigrationsCurrent(
              incompatibleRuntime,
              join(releaseRoot, "packages/db/migrations"),
            ),
            /migration explicite requise/,
          );
        } finally {
          await incompatibleRuntime.end();
        }
        await startApi(undefined, { refuseSchema: true });
        assert.deepEqual(await history(pool), migration.newHistory);
        assert.deepEqual(await readStagingJob(pool, witness.runPath, jobActors), completed);
        assert.equal(await readFile(markerPath, "utf8"), marker);

        phase = "restauration du schéma 0032 dans un PostgreSQL neuf";
        const target = await startPostgres(join(lab, "postgres-retour"), join(lab, "logs-retour"));
        const { pool: rollbackPool } = createDatabase(target.handoff.databaseUrl);
        cleanup.defer(() => rollbackPool.end());
        const targetOptions = { pool: rollbackPool, pgResource: target };
        await assert.rejects(migration.capture.restore(targetOptions, true), {
          code: "STAGING_BACKUP_INVALID",
        });
        assert.deepEqual(
          (await rollbackPool.query("SELECT to_regclass('public.projects') AS projects")).rows,
          [{ projects: null }],
        );
        assert.deepEqual(
          await migration.capture.restore(targetOptions),
          migration.capture.projection,
        );
        assert.deepEqual(await history(rollbackPool), migration.originalHistory);
        const { rows: restoredRows } = await rollbackPool.query(
          `SELECT NOT EXISTS (SELECT FROM public.session) AS sessions_empty,
                  NOT EXISTS (SELECT FROM public.workflow_runs WHERE id=$1) AS later_job_absent,
                  to_regclass('public.workflow_runtime_identity') IS NULL AS binding_absent,
                  (SELECT draining FROM public.execution_maintenance WHERE singleton) AS draining`,
          [witness.runPath.split("/").at(-1)],
        );
        assert.deepEqual(restoredRows, [
          {
            sessions_empty: true,
            later_job_absent: true,
            binding_absent: true,
            draining: true,
          },
        ]);

        phase = "reprise HTTPS d’A sur sa copie restaurée";
        const rollbackConnection = {
          dbUrl: await restrictedDatabaseUrl(rollbackPool, target.handoff.databaseUrl),
          secret: target.handoff.authSecret,
        };
        assert.notEqual(rollbackConnection.secret, authSecret);
        await startApi(undefined, rollbackConnection);
        assert.equal(
          (await get("/api/e1/session", { cookie: migration.originalCookie })).status,
          401,
        );
        const newCookie = await loginCookie(fixture.identities.a);
        const restoredProjects = await get("/api/e1/projects", { cookie: newCookie });
        assert.equal(restoredProjects.status, 200);
        assert.deepEqual(JSON.parse(restoredProjects.body), migration.projectsBefore);
        const stream = await openStream(projectA, newCookie);
        assert.equal((await stream.waitFor("revision")).id, migration.baselineRevision);
        stream.close();
        assert.equal((await get(witness.runPath, { cookie: newCookie })).status, 404);
        const rollback = await observeSignedRelease();
        assert.deepEqual(rollback, migration.initial);
        await setExecutionDrain(rollbackPool, false);
        assert.deepEqual(
          (
            await rollbackPool.query(
              "SELECT draining FROM public.execution_maintenance WHERE singleton",
            )
          ).rows,
          [{ draining: false }],
        );
        assert.deepEqual(await readStagingJob(pool, witness.runPath, jobActors), completed);
        signedMigration = {
          intentSha256: intent.intentSha256,
          backupSha256: migration.capture.projection.archiveSha256,
          initial: migration.initial,
          updated: migratedRelease,
          rollback,
          migratedOnceAndReplayNoop: true,
          oldReleaseRefusedMigratedDatabase: true,
          oldSchemaRestoredOnFreshCluster: true,
          postMigrationJobOnlyOnSource: true,
          recoveredProjectRevisionWithoutOldSession: true,
          finalCommit: selected.commit,
        };
      }
      if (withRecovery) {
        phase = "capture scellée du staging à l’arrêt";
        const { validateStagingWorkflowStorage } = await import(
          "../../apps/api/dist/workflow/staging-storage.js"
        );
        const { SnapshotStore, verifyReferencedSnapshots } = await import(
          "../../apps/api/dist/workflow/storage.js"
        );
        await setExecutionDrain(pool, true);
        assert.equal((await readExecutionDrain(pool)).state, "drained");
        await stopWorkflowApi();
        const unreferenced = join(workflowRoot, "artifacts", "blobs", randomUUID());
        const retainedText = "Fichier privé de recette hors références SQL";
        await writeFile(unreferenced, retainedText, { mode: 0o600, flag: "wx" });
        const captured = await backupFrom(
          lab,
          { pool, pgResource: resource },
          { stateRoot: workflowRoot },
          {
            commit: execFileSync("git", ["rev-parse", "HEAD"], {
              cwd: ROOT,
              encoding: "utf8",
            }).trim(),
            apiSha256: digest(await readFile(join(releaseRoot, "apps/api/dist/main.js"))),
          },
        );

        phase = "écriture témoin sur la source après capture";
        stopWorkflowApi = await startApi(workflowRoot);
        const {
          json: { preview: laterPreview },
        } = await witnessHelpers.request(
          "POST",
          `/api/e3/projects/${fixture.projects.a}/submission-previews`,
          {
            cookie: witness.authorCookie,
            expect: 201,
            body: {
              requestKey: randomUUID(),
              source: {
                kind: "direct",
                title: "Brouillon écrit après la capture",
                objective: "Vérifier le point de restauration",
                result: "Un brouillon absent de la copie",
                criteria: ["Seule la source contient le brouillon"],
                impacts: "",
                target: { kind: "unqualified" },
              },
            },
          },
        );
        const previewQuery =
          "SELECT 1 FROM workflow_submission_previews WHERE id=$1 AND project_id=$2";
        const previewParams = [laterPreview.id, fixture.projects.a];
        assert.equal((await pool.query(previewQuery, previewParams)).rowCount, 1);
        await stopWorkflowApi();

        phase = "restauration sur une base et un volume vierges";
        assert.equal(await realpath(workflowRoot), workflowRoot);
        const inactiveSourceVolume = join(lab, "volume-source-isole");
        const sourceVolume = await stat(workflowRoot);
        await rename(workflowRoot, inactiveSourceVolume);
        await mkdir(workflowRoot, { mode: 0o700 });
        assert.notEqual((await stat(workflowRoot)).ino, sourceVolume.ino);
        const target = await startPostgres(
          join(lab, "postgres-restaure"),
          join(lab, "logs-restauration"),
        );
        const { pool: recoveredPool } = createDatabase(target.handoff.databaseUrl);
        cleanup.defer(() => recoveredPool.end());
        const recovery = { pool: recoveredPool, pgResource: target };
        await assert.rejects(captured.restore(recovery, true), { code: "STAGING_BACKUP_INVALID" });
        assert.deepEqual(await readdir(workflowRoot), []);
        const { rows: blank } = await recoveredPool.query(
          "SELECT to_regclass('public.projects') AS projects",
        );
        assert.deepEqual(blank, [{ projects: null }]);
        assert.deepEqual(await captured.restore(recovery), captured.projection);
        assert.equal(await readFile(unreferenced, "utf8"), retainedText);
        const binding = await validateStagingWorkflowStorage(recoveredPool, workflowRoot);
        await verifyReferencedSnapshots(recoveredPool, new SnapshotStore(binding.artifactRoot));
        const { rows: sessions } = await recoveredPool.query(
          "SELECT NOT EXISTS (SELECT 1 FROM public.session) AS empty",
        );
        assert.deepEqual(sessions, [{ empty: true }]);
        assert.equal((await recoveredPool.query(previewQuery, previewParams)).rowCount, 0);
        assert.deepEqual(
          await readStagingJob(recoveredPool, witness.runPath, jobActors),
          completed,
        );
        assert.equal((await readExecutionDrain(recoveredPool)).state, "drained");

        phase = "lecture HTTPS de la copie en quarantaine";
        recoveredConnection = {
          dbUrl: await restrictedDatabaseUrl(recoveredPool, target.handoff.databaseUrl),
          secret: target.handoff.authSecret,
        };
        assert.notEqual(recoveredConnection.secret, authSecret);
        await grantStagingQueue(recoveredPool);
        const releaseQuarantine = await startApi(undefined, recoveredConnection);
        assert.equal((await get("/api/e1/session", { cookie: witness.authorCookie })).status, 401);
        // The factors were encrypted under the source's auth secret: sign-in is refused, without a
        // challenge, until the operator resets every member's factor on the copy and hands over
        // the new enrolment codes.
        const refused = await post(loginPath, { email, password }, trusted);
        assert.equal(refused.status, 409);
        assert.equal(JSON.parse(refused.body).error.code, "SECOND_FACTOR_RESET_REQUIRED");
        assert.equal(refused.headers["set-cookie"], undefined);
        const enrolled = new Map();
        for (const person of Object.values(fixture.identities)) {
          const reset = spawnSync(
            process.execPath,
            [join(releaseRoot, "apps/api/dist/staging-accounts.js"), "reset-2fa", person.email],
            {
              cwd: releaseRoot,
              timeout: 15_000,
              encoding: "utf8",
              env: {
                ...environmentFor("base", {}),
                CREWMUNK_DATABASE_URL: target.handoff.databaseUrl,
                CREWMUNK_AUTH_SECRET: recoveredConnection.secret,
                CREWMUNK_API_ORIGIN: apiOrigin,
                CREWMUNK_WEB_ORIGIN: webOrigin,
                CREWMUNK_WEB_TRANSPORT: "tls-proxy",
              },
            },
          );
          assert.equal(reset.status, 0);
          const code = /^Enrolment code for \S+ \(single use, expires [^)]+\): (\S+)$/m.exec(
            reset.stdout,
          )?.[1];
          assert.ok(code);
          handedCodes.set(person.email, code);
          // Each member enrols again from the code handed over.
          enrolled.set(person.id, await loginCookie(person));
        }
        const freshCookie = enrolled.get(fixture.identities.a.id);
        const projects = await get("/api/e1/projects", { cookie: freshCookie });
        assert.equal(projects.status, 200);
        assert.deepEqual(
          JSON.parse(projects.body).projects.map((project) => project.id),
          [fixture.projects.a],
        );
        assert.equal((await get(witness.runPath, { cookie: freshCookie })).status, 404);
        assert.equal((await readExecutionDrain(recoveredPool)).state, "drained");
        await releaseQuarantine();

        phase = "reprise explicite et reçu restauré sur le staging";
        stopWorkflowApi = await startApi(workflowRoot, recoveredConnection);
        assert.equal((await readExecutionDrain(recoveredPool)).state, "drained");
        assert.equal(
          await observeWorkflowReceipt(witness.runPath, freshCookie, witnessHelpers),
          witness.receiptSha256,
        );
        assert.deepEqual(
          await readStagingJob(recoveredPool, witness.runPath, jobActors),
          completed,
        );
        await setExecutionDrain(recoveredPool, false);
        assert.equal((await readExecutionDrain(recoveredPool)).state, "open");
        assert.equal((await pool.query(previewQuery, previewParams)).rowCount, 1);
        stagingRecovery = {
          capture: captured.projection,
          alteredArchiveRefusedBeforeRestore: true,
          originalVolumeIsolatedAndCanonicalPathRecreated: true,
          unreferencedFilePreserved: true,
          postCaptureDraftOnlyOnSource: true,
          sessionsExcludedAndOldCookieRejected: true,
          factorsRefusedUntilOperatorResetAndReEnrolment: true,
          restrictedRuntimeRoleRecreated: true,
          workflowUnavailableDuringQuarantine: true,
          explicitStagingReopenWithSameJobAndReceipt: true,
        };
      }

      if (!migration) {
        phase = "demandes E3 dans les deux sessions Chromium";
        const { verifyStagingWorkflow } = await import("./staging-workflow-browser.mjs");
        stagingWorkflow = await verifyStagingWorkflow({
          webOrigin,
          certificate: tls.cert,
          fixture,
          signal: interrupted.signal,
          cssPath: webFiles.cssPath,
          async restartWorkflow() {
            await stopWorkflowApi();
            const extra = join(workflowRoot, "artifacts", "blobs", randomUUID());
            const text = "Témoin synthétique écrit hors du point de capture SQL";
            await writeFile(extra, text, { mode: 0o600, flag: "wx" });
            stopWorkflowApi = await startApi(workflowRoot, recoveredConnection);
            assert.equal(await readFile(extra, "utf8"), text);
          },
        });
      }
    }

    interrupted.signal.throwIfAborted();
    phase = "nettoyage";
    return {
      postgres: version,
      ...(withWorkflow && { stagingWorkflow, stagingJob }),
      ...(withRecovery && { stagingRecovery }),
      ...(signedStaging && { signedStaging }),
      ...(signedMigration && { signedMigration }),
    };
  } finally {
    await cleanup.disposeAsync();
  }
}

process.on("SIGINT", interrupt);
process.on("SIGTERM", interrupt);
try {
  const options = process.argv.slice(2);
  const withMigration = options[0] === "--signed-staging-migration";
  const withActiveDrain = options[0] === "--drain-workflow";
  const signedRoot =
    options.length === 2 && (options[0] === "--signed-staging" || withMigration)
      ? options[1]
      : undefined;
  assert.ok(
    signedRoot ||
      options.length === 0 ||
      (options.length === 1 &&
        ["--workflow", "--restore-workflow", "--drain-workflow"].includes(options[0])),
  );
  const withWorkflow = options.length > 0;
  const result = await exercise({
    withWorkflow,
    withRecovery: options[0] === "--restore-workflow",
    signedRoot,
    withMigration,
    withActiveDrain,
  });
  interrupted.signal.throwIfAborted();
  console.log(
    JSON.stringify({
      control,
      status: "PASS",
      containerRuntime: containerRuntime.name,
      ...result,
      checks: {
        builtWebAndAsset: true,
        tlsTrustAndName: true,
        unrecognizedHostRefusedOverValidTls: true,
        hostOnlySecureHttpOnlySameSiteLax: true,
        allowedOriginAndCsrfWithForwardingIgnored: true,
        forgedForwardedIpAbsentFromProductionSession: true,
        loginRateLimitSharedAcrossForwardedIps: true,
        sessionProjectsIsolationAndLogout: true,
        runtimeDatabaseRoleWithoutDdl: true,
        projectSseLiveRevisionAndIsolatedPresence: true,
        projectSseRevocationAndReadmissionDenied: true,
        projectSseDurableRevisionAfterRestartAndStaleCursor: true,
        projectSseServerShutdownClosedActiveStream: true,
        projectSseLogoutRevocationAndReadmissionDenied: true,
        ...(withWorkflow && {
          stagingWorkflowInitializationReplayAndWrongVolumeRefusal: true,
        }),
        ...(withWorkflow && !withActiveDrain && { stagingWorkflowExternalRoutesClosed: true }),
        cleanup: true,
      },
    }),
  );
} catch (error) {
  const code =
    typeof error?.code === "string" && /^[A-Z0-9_]{1,50}$/.test(error.code)
      ? error.code
      : undefined;
  const location = error?.stack?.match(
    /(?:https-proxy-origin-local|staging-(?:active-drain|drain-gates|workflow-(?:backup|browser|job))|workflow-witness)\.mjs:\d+:\d+/,
  )?.[0];
  const assertion =
    Number.isInteger(error?.actual) && Number.isInteger(error?.expected)
      ? { actual: error.actual, expected: error.expected }
      : undefined;
  console.error(
    JSON.stringify({
      control,
      status: "FAIL",
      containerRuntime: containerRuntime.name,
      phase,
      ...(code && { code }),
      ...(location && { location }),
      ...(assertion && { assertion }),
    }),
  );
  process.exitCode = 1;
} finally {
  process.off("SIGINT", interrupt);
  process.off("SIGTERM", interrupt);
}
