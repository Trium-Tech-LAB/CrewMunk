import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  chownSync,
  closeSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { canonicalJson } from "@crewmunk/contracts";
import { assertDatabaseMigrationsCurrent, createDatabase, migrateDatabase } from "@crewmunk/db";
import { WORKFLOW_QUEUE_SCHEMA, initializeWorkflowQueue } from "@crewmunk/domain";

const { api, contents, operation, anchor, rollback } = JSON.parse(process.argv[1]);
const transfer = operation
  ? await import(`data:text/javascript;base64,${process.argv[3]}`)
  : undefined;
const crypto = operation
  ? await import(`data:text/javascript;base64,${process.argv[4]}`)
  : undefined;
const githubPublicationFixture = operation
  ? await import(`data:text/javascript;base64,${process.argv[5]}`)
  : undefined;
const pilotOperationFixture = operation
  ? await import(`data:text/javascript;base64,${process.argv[6]}`)
  : undefined;
const { executeWorkflowWitness } = await import(`data:text/javascript;base64,${process.argv[2]}`);
const pgBin = "/usr/lib/postgresql/18/bin";
const gosu = "/usr/local/bin/gosu";
const hash = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const fingerprint = (value) => createHash("sha256").update(value).digest("hex");
const apiId = { uid: 65534, gid: 65534 };

function sync(executable, args, options = {}) {
  const result = spawnSync(executable, args, {
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    timeout: 15_000,
    killSignal: "SIGKILL",
    maxBuffer: 512 * 1024,
    ...options,
  });
  if (result.status !== 0) {
    const text = result.stderr ?? "";
    const reasons = [
      ["Operation not permitted", "permission"],
      ["No such file", "chemin-absent"],
      ["could not create", "creation-refusee"],
      ["could not execute", "executable-refuse"],
      ["could not start", "demarrage-refuse"],
      ["invalid locale", "locale-invalide"],
      ["No space left", "espace-epuise"],
      ["Read-only", "lecture-seule"],
    ];
    const detail = reasons.find(([line]) => text.includes(line))?.[1];
    throw new Error(detail ?? result.error?.code ?? "processus-refuse");
  }
  return result.stdout.trim();
}

function sealedRuntime(runtime = api, expected = contents) {
  const files = [
    [runtime.executable, runtime.nodeSha256],
    [runtime.entrypoint, expected.entrypointSha256],
    [join(runtime.workingDir, "dist/workflow/worker.js"), expected.workflowWorkerSha256],
    [
      join(runtime.workingDir, "node_modules/@crewmunk/db/migrations/meta/_journal.json"),
      expected.migrationsJournalSha256,
    ],
  ];
  for (const [path, sha] of files) {
    const stat = lstatSync(path);
    assert.ok(stat.isFile() && stat.uid === 0 && (stat.mode & 0o022) === 0);
    assert.equal(hash(path), sha);
  }
}

async function childShutdown(child, signal) {
  if (!child) return;
  if (child.exitCode === null && child.signalCode === null) {
    const exited = once(child, "exit");
    child.kill(signal);
    const [code] = await Promise.race([exited, delay(4000, [undefined], { ref: false })]);
    if (code === undefined) child.kill("SIGKILL");
    assert.equal(code, 0);
  } else {
    assert.equal(child.exitCode, 0);
  }
}

// pg-pool's end() resolves before its clients' sockets close. Stopping PostgreSQL in between
// sends a still-open backend 57P01, which the pool re-emits: wait for every client's removal.
// The clients themselves are tracked: one already leaving on an idle timeout still emits its
// own remove later, which a counter would take for a still-open client's.
// shortcut: reads pg-pool's internal _clients (3.14.0); revisit on a pg-pool upgrade.
async function endPool(pool) {
  const pending = new Set(pool._clients);
  const closed =
    pending.size &&
    new Promise((resolve) =>
      pool.on("remove", (client) => pending.delete(client) && !pending.size && resolve()),
    );
  await pool.end();
  await closed;
}

const report = {};
let phase = "isolement";
let postgresHome;
let postgres;
let server;
let dbPool;
let backupInput;
let restored;
const dumpPathFor = (root) => join(root, "crewmunk.dump");

try {
  assert.equal(process.platform, "linux");
  assert.equal(process.arch, "arm64");
  assert.equal(process.getuid(), 0);
  assert.deepEqual(readdirSync("/sys/class/net"), ["lo"]);
  assert.equal(process.env.NODE_ENV, "test");
  assert.equal(process.env.CREWMUNK_E3_MODE, "simulated");
  assert.equal(process.env.CREWMUNK_E3_CONTEXT_PATH, api.contextPath);
  assert.equal(process.execPath, api.executable);
  sealedRuntime();

  if (operation) {
    phase = "transfert";
    backupInput = transfer.readOciInput();
    assert.match(backupInput.key, /^[a-f0-9]{64}$/);
    if (operation === "restore") {
      const archive = Buffer.from(backupInput.archive, "base64");
      transfer.verifyOciArchive(anchor, archive, {
        publicKey: Buffer.from(backupInput.publicKey, "base64"),
        manifest: Buffer.from(backupInput.manifest, "base64"),
        signature: Buffer.from(backupInput.signature, "base64"),
      });
      restored = crypto.unsealArchive(archive, Buffer.from(backupInput.key, "hex"));
      assert.equal(restored.version, 1);
      assert.equal(restored.captureId, anchor.captureId);
      assert.equal(restored.imageDigest, anchor.imageDigest);
      if (rollback) assert.equal(restored.recoveryImageDigest, rollback.recoveryImageDigest);
    }
  }

  phase = "initialisation-pg";
  process.umask(0o077);
  const password = randomBytes(32).toString("hex");
  postgresHome = mkdtempSync("/tmp/crewmunk-pg-");
  phase = "identite-pg";
  const postgresUid = Number(sync("/usr/bin/id", ["-u", "postgres"]));
  const postgresGid = Number(sync("/usr/bin/id", ["-g", "postgres"]));
  assert.ok(postgresUid > 0 && postgresGid > 0);
  chownSync(postgresHome, postgresUid, postgresGid);
  const passwdFile = join(postgresHome, "password");
  const pgData = join(postgresHome, "data");
  writeFileSync(passwdFile, `${password}\n`, { flag: "wx", mode: 0o600 });
  chownSync(passwdFile, postgresUid, postgresGid);
  phase = "initdb";
  try {
    sync(gosu, [
      "postgres",
      `${pgBin}/initdb`,
      "--pgdata",
      pgData,
      "--username",
      "crewmunk",
      "--auth=scram-sha-256",
      "--pwfile",
      passwdFile,
    ]);
  } finally {
    unlinkSync(passwdFile);
  }
  phase = "postgres";
  const log = openSync(join(postgresHome, "postgres.log"), "wx", 0o600);
  try {
    postgres = spawn(
      gosu,
      ["postgres", `${pgBin}/postgres`, "-D", pgData, "-h", "127.0.0.1", "-p", "5432", "-k", ""],
      { stdio: ["ignore", log, log] },
    );
    await once(postgres, "spawn");
  } finally {
    closeSync(log);
  }
  let postgresReady = false;
  let connectionFailure = "pas-de-reponse";
  for (let attempt = 0; attempt < 36 && !postgresReady; attempt++) {
    assert.equal(postgres.exitCode, null);
    const probe = spawnSync(
      `${pgBin}/psql`,
      [
        "-h",
        "127.0.0.1",
        "-p",
        "5432",
        "-U",
        "crewmunk",
        "-d",
        "postgres",
        "-X",
        "-w",
        "-v",
        "ON_ERROR_STOP=1",
        "-c",
        "CREATE DATABASE crewmunk_test",
      ],
      {
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 1500,
        killSignal: "SIGKILL",
        encoding: "utf8",
        env: { ...process.env, PGPASSWORD: password, PGCONNECT_TIMEOUT: "1" },
      },
    );
    postgresReady = probe.status === 0;
    if (!postgresReady) {
      const output = probe.stderr ?? "";
      connectionFailure =
        [
          ["Connection refused", "refusee"],
          ["authentication failed", "auth"],
          ["does not exist", "objet-absent"],
          ["Scram", "scram"],
          ["Operation not permitted", "permission"],
          ["timeout expired", "delai"],
        ].find(([needle]) => output.includes(needle))?.[1] ??
        probe.error?.code ??
        "psql-refuse";
      await delay(200);
    }
  }
  assert.ok(postgresReady, connectionFailure);
  const databaseUrl = `postgresql://crewmunk:${password}@127.0.0.1:5432/crewmunk_test`;
  const { db, pool } = createDatabase(databaseUrl);
  dbPool = pool;
  // An idle client's error refuses the run under its phase and code, never as an unhandled event.
  pool.on("error", (error) => {
    console.error(`CREWMUNK_LAB_PHASE:${phase}-pool-${error.code}`);
    process.exitCode = 1;
  });

  phase = "migrations";
  const {
    rows: [database],
  } = await pool.query(
    "SELECT current_setting('server_version_num') AS version, current_setting('listen_addresses') AS listen, host(inet_server_addr()) AS address",
  );
  assert.deepEqual(database, { version: "180000", listen: "127.0.0.1", address: "127.0.0.1" });
  const migrations = join(api.workingDir, "node_modules/@crewmunk/db/migrations");
  const {
    rows: [cluster],
  } = await pool.query("SELECT system_identifier::text AS id FROM pg_control_system()");
  const storage = {
    clusterSha256: createHash("sha256").update(cluster.id).digest("hex"),
    guestBootSha256: hash("/proc/sys/kernel/random/boot_id"),
  };
  const pgClient = { env: { ...process.env, PGPASSWORD: password, PGCONNECT_TIMEOUT: "1" } };
  const pgTarget = [
    "--host=127.0.0.1",
    "--port=5432",
    "--username=crewmunk",
    "--dbname=crewmunk_test",
    "--no-password",
  ];
  if (restored) {
    phase = "restauration-pg";
    assert.notEqual(storage.clusterSha256, restored.storage.clusterSha256);
    assert.notEqual(storage.guestBootSha256, restored.storage.guestBootSha256);
    const {
      rows: [empty],
    } = await pool.query("SELECT to_regclass('public.projects') IS NULL AS empty");
    assert.equal(empty.empty, true);
    const dump = Buffer.from(restored.dump, "base64");
    assert.equal(dump.subarray(0, 5).toString("ascii"), "PGDMP");
    assert.equal(createHash("sha256").update(dump).digest("hex"), restored.dumpSha256);
    const input = dumpPathFor(postgresHome);
    writeFileSync(input, dump, { flag: "wx", mode: 0o600 });
    try {
      sync(
        `${pgBin}/pg_restore`,
        [
          ...pgTarget,
          "--no-owner",
          "--no-privileges",
          "--exit-on-error",
          "--single-transaction",
          input,
        ],
        pgClient,
      );
    } finally {
      unlinkSync(input);
    }
    const {
      rows: [sessions],
    } = await pool.query("SELECT count(*)::int AS total FROM session");
    assert.equal(sessions.total, 0);
  } else {
    await migrateDatabase(db, migrations);
    await initializeWorkflowQueue(pool);
  }
  await assertDatabaseMigrationsCurrent(pool, migrations);
  const {
    rows: [journal],
  } = await pool.query("SELECT COUNT(*)::int AS total FROM drizzle.__drizzle_migrations");
  const migrationsJournal = JSON.parse(
    readFileSync(join(migrations, "meta/_journal.json"), "utf8"),
  );
  assert.equal(journal.total, migrationsJournal.entries.length);
  report.postgres = {
    version: Number(database.version),
    listeningOnGuestLoopback: true,
    migrations: journal.total,
  };

  phase = "fixture";
  const stateRoot = dirname(api.contextPath);
  const config = {
    databaseUrl,
    authSecret: randomBytes(32).toString("base64url"),
    apiOrigin: "http://127.0.0.1:3203",
    webOrigin: "http://127.0.0.1:4175",
    stateRoot,
    artifactRoot: join(stateRoot, "artifacts"),
    fixturePath: join(stateRoot, "fixture.json"),
  };
  if (restored) assert.notEqual(fingerprint(config.authSecret), restored.logical.authSecretSha256);
  mkdirSync(stateRoot, { mode: 0o700 });
  chownSync(stateRoot, apiId.uid, apiId.gid);
  if (restored) {
    phase = "restauration-artefacts";
    transfer.restoreStateFiles(stateRoot, restored.files, apiId);
    assert.deepEqual(transfer.captureStateFiles(stateRoot, apiId.uid), restored.files);
  } else {
    mkdirSync(config.artifactRoot, { mode: 0o700 });
    chownSync(config.artifactRoot, apiId.uid, apiId.gid);
  }
  writeFileSync(api.contextPath, JSON.stringify(config), { mode: 0o600, flag: "wx" });
  chownSync(api.contextPath, apiId.uid, apiId.gid);
  if (!restored) {
    const fixtureProgram = `
import { readFileSync } from "node:fs";
import { createFixtureE3 } from "${api.workingDir}/dist/fixture-e3.js";
const config=JSON.parse(readFileSync(process.env.CREWMUNK_E3_CONTEXT_PATH,"utf8"));
await createFixtureE3({ ...config, simulationOnly: true });`;
    sync(api.executable, ["--input-type=module", "-e", fixtureProgram], apiId);
  }
  const fixture = JSON.parse(readFileSync(config.fixturePath, "utf8"));

  const verifyProjectGit = operation && !rollback;
  const migrationTags = new Set(migrationsJournal.entries.map(({ tag }) => tag));
  const verifyPrAdvice = verifyProjectGit && migrationTags.has("0025_github_pr_advice");
  const verifyDetachedPrAdvice =
    verifyPrAdvice && migrationTags.has("0030_github_pr_advice_detached");
  const verifyGithubPublications =
    verifyProjectGit && migrationTags.has("0027_github_publications");
  const verifyPilotOperations =
    verifyProjectGit && migrationTags.has("0028_project_pilot_operations");
  const verifyProjectLiveRevision =
    verifyProjectGit && migrationTags.has("0032_project_live_revisions");
  const verifyRestoredEffectsDrain = restored && verifyGithubPublications && verifyPilotOperations;
  const projectId = fixture.projects.a;
  const origin = {
    repository: "recette-oci/depot-prive",
    repositoryId: "874021",
    visibility: "private",
    branch: "main",
    sha: fingerprint("commit Git synthétique OCI").slice(0, 40),
    rootEntries: ["README.md"],
    scripts: [],
    manifest: "absent",
    truncated: false,
  };
  const binding = {
    repositoryId: origin.repositoryId,
    fullName: origin.repository,
    visibility: origin.visibility,
    branch: "recette/sauvegardee",
    usage: "Recette synthétique de restauration",
  };
  const laterBranch = "recette/apres-capture";
  const reviewStates = ["draft", "confirmed", "sending", "published"];
  let gitState;
  let prAdvice;
  let detachedPrAdvice;
  let githubPublications;
  let pilotOperations;
  let projectLiveRevision;
  const effectContext = (requestId) => ({
    projectId,
    requestId,
    fixture,
    binding,
    origin,
    canonicalJson,
  });

  async function readProjectGit(branch = binding.branch) {
    const { rows } = await pool.query(
      `SELECT g.origin, jsonb_build_object(
        'repositoryId', b.repository_id, 'fullName', b.full_name, 'visibility', b.visibility,
        'branch', b.branch, 'usage', b.usage
      ) AS binding FROM project_git_origins g JOIN project_github_repositories b USING (project_id)
      WHERE g.project_id=$1 AND b.repository_id=$2`,
      [projectId, binding.repositoryId],
    );
    assert.deepEqual(rows, [{ origin, binding: { ...binding, branch } }]);
    return {
      originSha256: fingerprint(canonicalJson(rows[0].origin)),
      bindingSha256: fingerprint(canonicalJson(rows[0].binding)),
    };
  }

  async function readProjectLiveRevision(client) {
    const { rows } = await client.query(
      "SELECT revision::text FROM project_live_revisions WHERE project_id=$1",
      [projectId],
    );
    assert.equal(rows.length, 1);
    assert.match(rows[0].revision, /^[1-9][0-9]*$/);
    return rows[0].revision;
  }

  async function readPrAdvice(client, requestId, afterCapture = false) {
    const { rows } = await client.query(
      `SELECT b.review_scope, b.access_mode,
        (SELECT jsonb_agg(to_jsonb(a) ORDER BY a.id) FROM github_pr_advice a
          WHERE a.project_id=b.project_id AND a.repository_id=b.repository_id) AS advice
        FROM project_github_repositories b WHERE b.project_id=$1 AND b.repository_id=$2`,
      [projectId, binding.repositoryId],
    );
    assert.equal(rows.length, 1);
    const { review_scope: scope, access_mode: accessMode, advice } = rows[0];
    assert.equal(accessMode, afterCapture ? "read_only" : "read_write");
    assert.deepEqual(
      advice.map(({ status }) => status).sort(),
      afterCapture ? ["confirmed", "draft", "published", "published"] : [...reviewStates].sort(),
    );
    assert.ok(
      advice.every(
        (row) =>
          row.request_id === requestId &&
          row.actor_id === fixture.identities.a.id &&
          (row.scope === scope) === !afterCapture,
      ),
    );
    return {
      scopeSha256: fingerprint(scope),
      ledgerSha256: fingerprint(canonicalJson(advice)),
      states: Object.fromEntries(
        reviewStates.map((status) => [
          status,
          advice.filter((row) => row.status === status).length,
        ]),
      ),
    };
  }

  async function readDetachedPrAdvice(client) {
    const { rows } = await client.query(
      `SELECT to_jsonb(d) AS detached,
         NOT EXISTS (SELECT 1 FROM github_pr_advice a WHERE a.id=d.id) AS original_absent
       FROM github_pr_advice_detached d`,
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].original_absent, true);
    const { detached } = rows[0];
    assert.deepEqual(Object.keys(detached).sort(), [
      "body_sha256",
      "detached_at",
      "head_sha",
      "id",
      "operator_id",
      "pull_id",
      "pull_number",
      "receipt_sha256",
      "reconciled_at",
      "repository_id",
      "review_id",
      "sending_author_id",
    ]);
    for (const field of ["operator_id", "receipt_sha256", "reconciled_at", "review_id"]) {
      assert.equal(detached[field], null);
    }
    assert.ok(detached.detached_at);
    return detached;
  }

  async function capturePrAdvice(requestId) {
    const actorId = fixture.identities.a.id;
    const { rows: sessions } = await pool.query("SELECT id FROM session WHERE user_id=$1", [
      actorId,
    ]);
    assert.equal(sessions.length, 1);
    const {
      rows: [{ review_scope: scope }],
    } = await pool.query(
      `UPDATE project_github_repositories SET access_mode='read_write'
        WHERE project_id=$1 AND repository_id=$2 RETURNING review_scope`,
      [projectId, binding.repositoryId],
    );
    const policy = fingerprint("Politique d’avis synthétique");
    const audience = fingerprint("Lecteurs de recette");
    const version = {
      pullId: "874022",
      number: 7,
      baseSha: origin.sha,
      headSha: fingerprint("Tête de PR synthétique").slice(0, 40),
      baseRef: origin.branch,
      headRef: "recette/pr",
      headRepoId: binding.repositoryId,
      headFullName: binding.fullName,
      headVisibility: binding.visibility,
    };
    async function insertAdvice(status, version, detached = false) {
      const id = randomUUID();
      const body = detached
        ? `Avis synthétique détaché de recette\n<!-- crewmunk-review:${id} -->`
        : `Avis synthétique de recette ${status}`;
      const reviewed = [
        id,
        projectId,
        requestId,
        binding.repositoryId,
        actorId,
        binding.fullName,
        binding.visibility,
        scope,
        policy,
        audience,
        version,
        body,
      ];
      const digest = fingerprint(canonicalJson(reviewed));
      await pool.query(
        `INSERT INTO github_pr_advice(
          id,project_id,request_id,repository_id,actor_id,full_name,visibility,scope,
          policy,audience,version,body,digest,status,confirmed_session,confirmed_at,comment_id
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,
          CASE WHEN $15::text IS NOT NULL THEN now() END,$16)`,
        [
          ...reviewed,
          digest,
          status,
          status === "draft" ? null : sessions[0].id,
          status === "published" ? "874023" : null,
        ],
      );
      return { id, body };
    }
    for (const status of reviewStates) await insertAdvice(status, version);
    if (verifyDetachedPrAdvice) {
      const detachedVersion = {
        ...version,
        pullId: "874027",
        number: 9,
        headSha: fingerprint("Tête d’avis détaché synthétique").slice(0, 40),
      };
      const authorId = "874028";
      const { id, body } = await insertAdvice("sending", detachedVersion, true);
      const author = await pool.query(
        "UPDATE github_pr_advice SET sending_author_id=$2 WHERE id=$1 AND status='sending'",
        [id, authorId],
      );
      assert.equal(author.rowCount, 1);
      // Delete only the synthetic test row to exercise the trigger before taking the dump.
      const deleted = await pool.query(
        "DELETE FROM github_pr_advice WHERE id=$1 AND project_id=$2 AND status='sending'",
        [id, projectId],
      );
      assert.equal(deleted.rowCount, 1);
      detachedPrAdvice = await readDetachedPrAdvice(pool);
      assert.equal(detachedPrAdvice.id, id);
      assert.equal(detachedPrAdvice.repository_id, binding.repositoryId);
      assert.equal(detachedPrAdvice.pull_id, detachedVersion.pullId);
      assert.equal(detachedPrAdvice.pull_number, String(detachedVersion.number));
      assert.equal(detachedPrAdvice.head_sha, detachedVersion.headSha);
      assert.equal(detachedPrAdvice.body_sha256, fingerprint(body));
      assert.equal(detachedPrAdvice.sending_author_id, authorId);
    }
    return readPrAdvice(pool, requestId);
  }

  async function readRestoredJournals(requestId) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const {
        rows: [sessions],
      } = await client.query("SELECT count(*)::int AS total FROM session");
      assert.equal(sessions.total, 0);
      if (verifyProjectLiveRevision) {
        projectLiveRevision = await readProjectLiveRevision(client);
        assert.equal(projectLiveRevision, restored.logical.projectLiveRevision);
      }
      if (verifyPrAdvice) {
        prAdvice = await readPrAdvice(client, requestId);
        assert.deepEqual(prAdvice, restored.logical.prAdvice);
      }
      if (verifyDetachedPrAdvice) {
        detachedPrAdvice = await readDetachedPrAdvice(client);
        assert.deepEqual(detachedPrAdvice, restored.logical.detachedPrAdvice);
      }
      const context = effectContext(requestId);
      if (verifyGithubPublications) {
        githubPublications = await githubPublicationFixture.readGithubPublications(client, context);
        assert.deepEqual(githubPublications, restored.logical.githubPublications);
      }
      if (verifyPilotOperations) {
        pilotOperations = await pilotOperationFixture.readPilotOperations(client, context);
        assert.deepEqual(pilotOperations, restored.logical.pilotOperations);
      }
    } finally {
      try {
        await client.query("ROLLBACK");
      } finally {
        client.release();
      }
    }
  }

  async function mutatePrAdviceAfterCapture(requestId) {
    const revoked = await pool.query(
      `UPDATE project_github_repositories SET access_mode='read_only'
        WHERE project_id=$1 AND repository_id=$2`,
      [projectId, binding.repositoryId],
    );
    assert.equal(revoked.rowCount, 1);
    // A fixture-only change represents a publication recorded after the snapshot.
    const published = await pool.query(
      `UPDATE github_pr_advice SET status='published',comment_id='874024'
        WHERE project_id=$1 AND repository_id=$2 AND request_id=$3 AND status='sending'`,
      [projectId, binding.repositoryId, requestId],
    );
    assert.equal(published.rowCount, 1);
    return readPrAdvice(pool, requestId, true);
  }

  if (verifyProjectGit && restored) {
    phase = "relecture-sql-depot-restaure";
    gitState = await readProjectGit();
    assert.deepEqual(gitState, restored.logical.projectGit);
  }

  if (
    restored &&
    (verifyPrAdvice ||
      verifyGithubPublications ||
      verifyPilotOperations ||
      verifyProjectLiveRevision)
  ) {
    phase = "relecture-sql-journaux-restaures";
    checkNoApi();
    await readRestoredJournals(restored.logical.runPath.split("/").at(-3));
    checkNoApi();
  }

  async function startApi(runtime) {
    server = spawn(runtime.executable, [runtime.entrypoint], {
      cwd: runtime.workingDir,
      stdio: "ignore",
      ...apiId,
    });
    await once(server, "spawn");
    let ready;
    for (let attempt = 0; attempt < 36 && !ready; attempt++) {
      assert.equal(server.exitCode, null);
      ready = await fetch(`${config.apiOrigin}/readyz`, { signal: AbortSignal.timeout(1500) })
        .then(async (response) => response.ok && (await response.json()).status === "ready")
        .catch(() => false);
      if (!ready) await delay(200);
    }
    assert.ok(ready);
    const status = readFileSync(`/proc/${server.pid}/status`, "utf8");
    assert.match(status, /^Uid:\s+65534\s+65534\s+65534\s+65534$/m);
    assert.match(status, /^Gid:\s+65534\s+65534\s+65534\s+65534$/m);
    assert.deepEqual(readFileSync(`/proc/${server.pid}/cmdline`, "utf8").split("\0"), [
      runtime.executable,
      runtime.entrypoint,
      "",
    ]);
    assert.equal(hash(`/proc/${server.pid}/exe`), runtime.nodeSha256);
    assert.deepEqual(apiListeners(), ["0100007F:0C83"]);
    const healthChecks = {};
    for (const [path, expected] of [
      ["/healthz", "ok"],
      ["/readyz", "ready"],
      ["/storagez", "ready"],
    ]) {
      const response = await fetch(config.apiOrigin + path, { signal: AbortSignal.timeout(1500) });
      assert.equal(response.status, 200);
      assert.equal((await response.json()).status, expected);
      healthChecks[path] = expected;
    }
    return {
      launchedSignedEntrypoint: true,
      uid: apiId.uid,
      gid: apiId.gid,
      listeningOnGuestLoopback: true,
      healthChecks,
    };
  }

  const maintenance =
    rollback || verifyRestoredEffectsDrain
      ? await import(pathToFileURL(join(api.workingDir, "dist/execution-maintenance.js")).href)
      : undefined;
  function apiListeners() {
    return ["/proc/net/tcp", "/proc/net/tcp6"].flatMap((table) =>
      readFileSync(table, "utf8")
        .trim()
        .split("\n")
        .slice(1)
        .map((row) => row.trim().split(/\s+/))
        .filter((row) => row[1].endsWith(":0C83") && row[3] === "0A")
        .map((row) => row[1]),
    );
  }
  function checkNoApi() {
    assert.deepEqual(apiListeners(), []);
  }
  async function requireDrained() {
    const drain = await maintenance.readExecutionDrain(pool);
    assert.equal(drain.state, "drained");
    assert.equal(drain.orphanedWorkflow, false);
    assert.ok(Object.values(drain.pending).every((value) => value === false));
  }
  async function verifyEffectsDrain(requestId) {
    const originalDrain = await maintenance.readExecutionDrain(pool);
    assert.equal(originalDrain.state, "open");
    const pullOperationId = migrationTags.has("0029_github_request_pulls") ? randomUUID() : null;
    const client = await pool.connect();
    async function expectPending(publications, operations) {
      const { state, pending, orphanedWorkflow } = await maintenance.readExecutionDrain(client);
      const { githubPublications, pilotOperations, ...otherPending } = pending;
      assert.equal(githubPublications, publications);
      assert.equal(pilotOperations, operations);
      assert.ok(Object.values(otherPending).every((value) => value === false));
      assert.equal(orphanedWorkflow, false);
      assert.equal(state, publications || operations ? "draining" : "drained");
      return { state, githubPublications, pilotOperations };
    }
    async function settlePublications() {
      const { rowCount } = await client.query(
        `UPDATE github_publications SET status='published',
           pr_number=CASE status WHEN 'pushing' THEN 41 ELSE 42 END
         WHERE project_id=$1 AND request_id=$2 AND status IN ('pushing','opening')`,
        [projectId, requestId],
      );
      assert.equal(rowCount, githubPublications.total);
    }
    async function settlePrAdvice() {
      const { rowCount } = await client.query(
        `UPDATE github_pr_advice SET status='published',comment_id='874025'
         WHERE project_id=$1 AND request_id=$2 AND repository_id=$3 AND status='sending'`,
        [projectId, requestId, binding.repositoryId],
      );
      assert.equal(rowCount, 1);
    }
    async function settleDetachedPrAdvice() {
      const { rowCount } = await client.query(
        `UPDATE github_pr_advice_detached SET reconciled_at=clock_timestamp(),review_id=$2,
           receipt_sha256=$3,operator_id=$4 WHERE id=$1 AND reconciled_at IS NULL`,
        [
          detachedPrAdvice.id,
          "874032",
          fingerprint("Reçu hors ligne synthétique de l’avis détaché"),
          fixture.identities.b.id,
        ],
      );
      assert.equal(rowCount, 1);
    }
    let observed;
    let trackedPull;
    try {
      await client.query("BEGIN");
      const { rowCount } = await client.query(
        "UPDATE execution_maintenance SET draining=true WHERE singleton",
      );
      assert.equal(rowCount, 1);
      const bothPending = await expectPending(true, true);
      await client.query("SAVEPOINT settle_publications");
      if (verifyPrAdvice) {
        await settlePrAdvice();
        await expectPending(true, true);
      }
      await settlePublications();
      if (verifyDetachedPrAdvice) await settleDetachedPrAdvice();
      const publicationsSettled = await expectPending(false, true);
      await client.query("ROLLBACK TO SAVEPOINT settle_publications");
      const settledPilot = await client.query(
        `UPDATE project_pilot_operations op SET status='applied',applied_at=clock_timestamp()
         FROM project_git_build_recipes recipe
         WHERE op.project_id=$1 AND recipe.project_id=op.project_id AND recipe.build_id=op.build_id
           AND recipe.request_id=$2 AND op.status IN ('authorized','unknown')`,
        [projectId, requestId],
      );
      assert.equal(settledPilot.rowCount, pilotOperations.total);
      const pilotSettled = await expectPending(true, false);
      await settlePublications();
      let detachedAdvice;
      if (verifyDetachedPrAdvice) {
        await client.query("SAVEPOINT settle_detached_advice");
        await settlePrAdvice();
        const pending = await expectPending(true, false);
        await settleDetachedPrAdvice();
        const reconciled = await expectPending(false, false);
        detachedAdvice = { pending, reconciled };
        await client.query("ROLLBACK TO SAVEPOINT settle_detached_advice");
        await settleDetachedPrAdvice();
      }
      let prAdviceSending;
      if (verifyPrAdvice) {
        prAdviceSending = await expectPending(true, false);
        await settlePrAdvice();
      }
      const bothSettled = await expectPending(false, false);
      observed = {
        bothPending,
        publicationsSettled,
        pilotSettled,
        bothSettled,
        ...(prAdviceSending && { prAdvice: { sending: prAdviceSending, published: bothSettled } }),
        ...(detachedAdvice && { detachedPrAdvice: detachedAdvice }),
      };
      if (pullOperationId) {
        // Observe SQL state without a mandate or a call to a forge.
        const approval = canonicalJson({ fixture: "FORGE05 drain" });
        const inserted = await client.query(
          `INSERT INTO github_request_pulls(
             project_id,request_id,repository_id,pr_number,association_id,full_name,visibility,
             pull_id,status,approval,digest,operation_id,approved_at
           )
           SELECT project_id,$2,repository_id,43,association_id,full_name,visibility,
             '874043','authorized',$4,$5,$6,clock_timestamp()
           FROM project_github_repositories WHERE project_id=$1 AND repository_id=$3`,
          [
            projectId,
            requestId,
            binding.repositoryId,
            approval,
            fingerprint(approval),
            pullOperationId,
          ],
        );
        assert.equal(inserted.rowCount, 1);
        const authorized = await expectPending(false, false);
        const started = await client.query(
          "UPDATE github_request_pulls SET status='sending' WHERE operation_id=$1 AND status='authorized'",
          [pullOperationId],
        );
        assert.equal(started.rowCount, 1);
        const sending = await expectPending(true, false);
        const completed = await client.query(
          "UPDATE github_request_pulls SET status='merged',merge_sha=$2 WHERE operation_id=$1 AND status='sending'",
          [pullOperationId, fingerprint("Fusion synthétique FORGE05").slice(0, 40)],
        );
        assert.equal(completed.rowCount, 1);
        const merged = await expectPending(false, false);
        trackedPull = { authorized, sending, merged };
      }
    } finally {
      try {
        await client.query("ROLLBACK");
      } finally {
        client.release();
      }
    }
    assert.deepEqual(await maintenance.readExecutionDrain(pool), originalDrain);
    await readRestoredJournals(requestId);
    if (pullOperationId) {
      const { rowCount } = await pool.query(
        "SELECT 1 FROM github_request_pulls WHERE operation_id=$1",
        [pullOperationId],
      );
      assert.equal(rowCount, 0);
    }
    return {
      ...observed,
      journalsPreservedAfterRollback: true,
      ...(trackedPull && { trackedPull: { ...trackedPull, removedAfterRollback: true } }),
    };
  }
  async function confirmNoPostBackupJob() {
    const runId = backupInput.postCaptureRunPath.split("/").at(-1);
    const {
      rows: [actual],
    } = await pool.query(
      `SELECT
        NOT EXISTS (SELECT 1 FROM workflow_runs WHERE id=$1) AS "missingRun",
        NOT EXISTS (SELECT 1 FROM ${WORKFLOW_QUEUE_SCHEMA}.job WHERE id=$1) AS "missingJob"`,
      [runId],
    );
    assert.deepEqual(actual, { missingRun: true, missingJob: true });
  }
  if (rollback) {
    assert.equal(journal.total, rollback.sourceMigrations);
    if (restored) {
      phase = "quarantaine-rollback";
      checkNoApi();
      await requireDrained();
      const {
        rows: [schema],
      } = await pool.query("SELECT to_regclass('public.project_idea_briefs') IS NULL AS old");
      assert.equal(schema.old, true);
      await confirmNoPostBackupJob();
      // The rollback recipe explicitly reopens this disposable copy only after read-only checks.
      await maintenance.setExecutionDrain(pool, false);
      assert.equal((await maintenance.readExecutionDrain(pool)).state, "open");
    }
  }

  let effectsDrain;
  if (verifyRestoredEffectsDrain) {
    phase = "drain-journaux-restaures";
    checkNoApi();
    effectsDrain = await verifyEffectsDrain(restored.logical.runPath.split("/").at(-3));
    checkNoApi();
  }

  phase = "http-api";
  report.apiRuntime = await startApi(api);

  phase = "file-pg-boss";
  async function request(method, path, { cookie, body, expect = 200 } = {}) {
    const response = await fetch(config.apiOrigin + path, {
      method,
      signal: AbortSignal.timeout(5000),
      redirect: "error",
      headers: {
        origin: config.webOrigin,
        "x-crewmunk-csrf": "1",
        ...(cookie && { cookie }),
        ...(body && { "content-type": "application/json" }),
      },
      ...(body && { body: JSON.stringify(body) }),
    });
    assert.equal(response.status, expect);
    return { json: await response.json(), headers: response.headers };
  }
  async function login({ id, email, password }) {
    const { json, headers } = await request("POST", "/api/e1/login", { body: { email, password } });
    assert.equal(json.user.id, id);
    const cookie = headers
      .getSetCookie()
      .map((value) => value.split(";", 1)[0])
      .join("; ");
    assert.ok(cookie);
    return cookie;
  }
  let witness;
  if (restored) {
    phase = "relecture-run";
    assert.equal(fixture.instanceId, restored.logical.instanceId);
    assert.equal(fixture.projects.a, restored.logical.projectId);
    const cookie = await login(fixture.identities.a);
    const project = await request("GET", `/api/e1/projects/${fixture.projects.a}`, { cookie });
    assert.equal(project.json.project.id, restored.logical.projectId);
    const runPath = restored.logical.runPath;
    const {
      json: { run },
    } = await request("GET", runPath, { cookie });
    assert.equal(run.state, "simulated");
    assert.equal(run.receipt.externalCalls, 0);
    witness = {
      runPath,
      receiptSha256: createHash("sha256").update(JSON.stringify(run.receipt)).digest("hex"),
    };
    assert.equal(witness.receiptSha256, restored.logical.receiptSha256);
    if (rollback) {
      await request("GET", backupInput.postCaptureRunPath, { cookie, expect: 404 });
      await confirmNoPostBackupJob();
    }
    await request("POST", "/api/e1/logout", { cookie, body: {} });
  } else {
    witness = await executeWorkflowWitness(fixture, { login, request, check: assert.ok });
  }
  async function verifyCompletedJob(runPath) {
    const runId = runPath.split("/").at(-1);
    let persisted;
    for (let attempt = 0; attempt < 50; attempt++) {
      ({
        rows: [persisted],
      } = await pool.query(
        `SELECT run.state, job.state AS job_state, job.data
           FROM workflow_runs run
           JOIN ${WORKFLOW_QUEUE_SCHEMA}.job job ON run.id=job.id WHERE run.id=$1`,
        [runId],
      ));
      if (persisted?.job_state === "completed") break;
      await delay(100);
    }
    assert.deepEqual(persisted, { state: "simulated", job_state: "completed", data: { runId } });
  }
  await verifyCompletedJob(witness.runPath);
  if (restored && (verifyGithubPublications || verifyPilotOperations)) {
    phase = "relecture-journaux-apres-api";
    await readRestoredJournals(witness.runPath.split("/").at(-3));
  }
  sealedRuntime();
  report.queue = {
    sameAdmissionAndCompletedJob: true,
    state: "completed",
    runState: "simulated",
    receiptSha256: witness.receiptSha256,
    externalCalls: 0,
  };
  if (operation === "capture") {
    phase = "capture-archive";
    if (rollback) {
      await maintenance.setExecutionDrain(pool, true);
      await requireDrained();
    }
    await childShutdown(server, "SIGTERM");
    server = undefined;
    if (verifyProjectGit) {
      phase = "capture-depot-synthetique";
      const content = canonicalJson({
        audience: "Équipe de recette",
        objective: "Rétablir le dépôt à son état sauvegardé",
        result: "Origine et association vérifiées",
        criteria: ["La branche enregistrée est conservée"],
      });
      await pool.query(
        `INSERT INTO project_idea_briefs(project_id,created_by,creation_key,creation_fingerprint,content)
         VALUES($1,$2,$3,$4,$5)`,
        [projectId, fixture.identities.a.id, randomUUID(), fingerprint(content), content],
      );
      await pool.query("INSERT INTO project_git_origins(project_id,origin) VALUES($1,$2)", [
        projectId,
        canonicalJson(origin),
      ]);
      await pool.query(
        `INSERT INTO project_github_repositories(project_id,repository_id,full_name,visibility,branch,usage)
         VALUES($1,$2,$3,$4,$5,$6)`,
        [
          projectId,
          binding.repositoryId,
          binding.fullName,
          binding.visibility,
          binding.branch,
          binding.usage,
        ],
      );
      gitState = await readProjectGit();
      const requestId = witness.path.split("/").at(-1);
      if (verifyPrAdvice) {
        phase = "capture-avis-synthetiques";
        checkNoApi();
        prAdvice = await capturePrAdvice(requestId);
      }
      if (verifyGithubPublications) {
        phase = "capture-publications-synthetiques";
        checkNoApi();
        githubPublications = await githubPublicationFixture.seedGithubPublications(
          pool,
          effectContext(requestId),
        );
      }
      if (verifyPilotOperations) {
        phase = "capture-operations-pilote-synthetiques";
        checkNoApi();
        pilotOperations = await pilotOperationFixture.seedPilotOperations(
          pool,
          effectContext(requestId),
        );
      }
      phase = "capture-archive";
    }
    if (verifyProjectLiveRevision) {
      phase = "capture-revision-projet";
      checkNoApi();
      projectLiveRevision = await readProjectLiveRevision(pool);
      phase = "capture-archive";
    }
    const dumpPath = dumpPathFor(postgresHome);
    sync(
      `${pgBin}/pg_dump`,
      [
        ...pgTarget,
        "--format=custom",
        "--no-owner",
        "--no-privileges",
        "--exclude-table-data=public.session",
        `--file=${dumpPath}`,
      ],
      pgClient,
    );
    const stat = lstatSync(dumpPath);
    assert.ok(stat.isFile() && stat.size <= transfer.maxArchive / 2);
    const dump = readFileSync(dumpPath);
    unlinkSync(dumpPath);
    assert.equal(dump.subarray(0, 5).toString("ascii"), "PGDMP");
    const files = transfer.captureStateFiles(stateRoot, apiId.uid);
    const archive = crypto.sealArchive(
      {
        version: 1,
        captureId: anchor.captureId,
        imageDigest: anchor.imageDigest,
        ...(rollback && { recoveryImageDigest: rollback.recoveryImageDigest }),
        storage,
        logical: {
          instanceId: fixture.instanceId,
          projectId: fixture.projects.a,
          runPath: witness.runPath,
          receiptSha256: witness.receiptSha256,
          authSecretSha256: fingerprint(config.authSecret),
          ...(verifyProjectGit && { projectGit: gitState }),
          ...(verifyPrAdvice && { prAdvice }),
          ...(verifyDetachedPrAdvice && { detachedPrAdvice }),
          ...(verifyGithubPublications && { githubPublications }),
          ...(verifyPilotOperations && { pilotOperations }),
          ...(verifyProjectLiveRevision && { projectLiveRevision }),
        },
        dump: dump.toString("base64"),
        dumpSha256: createHash("sha256").update(dump).digest("hex"),
        files,
      },
      Buffer.from(backupInput.key, "hex"),
    );
    assert.ok(archive.length <= transfer.maxArchive);
    report.capture = {
      archive: archive.toString("base64"),
      storage,
      files: files.length,
      sourceApiStoppedBeforeDump: true,
      sessionRowsExcluded: true,
      ...(rollback && { capturedDrained: true }),
    };
    if (verifyProjectLiveRevision) {
      phase = "ecriture-revision-projet-apres-capture";
      const authority = await pool.query(
        `UPDATE workflow_authority_versions SET generation=generation+1
         WHERE project_id=$1 AND user_id=$2`,
        [projectId, fixture.identities.a.id],
      );
      assert.equal(authority.rowCount, 1);
      const changed = await readProjectLiveRevision(pool);
      assert.equal(BigInt(changed), BigInt(projectLiveRevision) + 1n);
      report.capture.postCaptureProjectLiveRevision = changed;
    }
    if (verifyProjectGit) {
      phase = "ecriture-depot-apres-capture";
      const updated = await pool.query(
        "UPDATE project_github_repositories SET branch=$3 WHERE project_id=$1 AND repository_id=$2",
        [projectId, binding.repositoryId, laterBranch],
      );
      assert.equal(updated.rowCount, 1);
      const changed = await readProjectGit(laterBranch);
      assert.equal(changed.originSha256, gitState.originSha256);
      assert.notEqual(changed.bindingSha256, gitState.bindingSha256);
      report.capture.postCaptureBindingSha256 = changed.bindingSha256;
    }
    if (verifyPrAdvice) {
      phase = "ecriture-avis-apres-capture";
      const changed = await mutatePrAdviceAfterCapture(witness.path.split("/").at(-1));
      assert.notEqual(changed.scopeSha256, prAdvice.scopeSha256);
      assert.notEqual(changed.ledgerSha256, prAdvice.ledgerSha256);
      report.capture.postCapturePrAdvice = changed;
    }
    if (verifyGithubPublications || verifyPilotOperations) {
      const captureContext = effectContext(witness.path.split("/").at(-1));
      if (verifyGithubPublications) {
        phase = "ecriture-publications-apres-capture";
        report.capture.postCaptureGithubPublications =
          await githubPublicationFixture.advanceGithubPublications(pool, captureContext);
      }
      if (verifyPilotOperations) {
        phase = "ecriture-operations-pilote-apres-capture";
        report.capture.postCapturePilotOperations =
          await pilotOperationFixture.advancePilotOperations(pool, captureContext);
      }
    }
    if (rollback) {
      phase = "migration-0018";
      checkNoApi();
      sealedRuntime(rollback.update, rollback.contents);
      const updatedDb = await import(
        pathToFileURL(join(rollback.update.workingDir, "node_modules/@crewmunk/db/dist/index.js"))
          .href
      );
      const next = updatedDb.createDatabase(databaseUrl);
      let migrationAttempts;
      try {
        migrationAttempts = [
          await updatedDb.migrateKnownLocalDatabase(next, AbortSignal.timeout(15_000)),
          await updatedDb.migrateKnownLocalDatabase(next, AbortSignal.timeout(15_000)),
        ];
        assert.deepEqual(migrationAttempts, [1, 0]);
        await updatedDb.assertDatabaseMigrationsCurrent(next.pool);
      } finally {
        await next.pool.end();
      }
      const {
        rows: [upgraded],
      } = await pool.query(
        `SELECT count(*)::int AS total,
          to_regclass('public.project_idea_briefs') IS NOT NULL AS updated
          FROM drizzle.__drizzle_migrations`,
      );
      assert.deepEqual(upgraded, { total: rollback.updatedMigrations, updated: true });
      await requireDrained();

      phase = "ecriture-apres-capture";
      const versionB = await startApi(rollback.update);
      await maintenance.setExecutionDrain(pool, false);
      const written = await executeWorkflowWitness(fixture, { login, request, check: assert.ok });
      assert.notEqual(written.runPath, witness.runPath);
      await verifyCompletedJob(written.runPath);
      await maintenance.setExecutionDrain(pool, true);
      await requireDrained();
      await childShutdown(server, "SIGTERM");
      server = undefined;

      phase = "refus-version-a";
      checkNoApi();
      await assert.rejects(
        assertDatabaseMigrationsCurrent(pool, migrations),
        /Schéma PostgreSQL E2/,
      );
      const rejected = spawnSync(api.executable, [api.entrypoint], {
        cwd: api.workingDir,
        ...apiId,
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 8000,
        killSignal: "SIGKILL",
        encoding: "utf8",
        maxBuffer: 512 * 1024,
      });
      assert.equal(rejected.error, undefined);
      assert.equal(rejected.status, 1);
      assert.match(rejected.stderr, /^Configuration ou démarrage E3 local simulé invalide\.\s*$/);
      assert.doesNotMatch(rejected.stdout, /e3-api-ready/);
      checkNoApi();
      await verifyCompletedJob(written.runPath);
      sealedRuntime(rollback.update, rollback.contents);
      report.transition = {
        versionB,
        migrationAttempts,
        migrationsAfterUpdate: upgraded.total,
        sameClusterVerified:
          storage.clusterSha256 ===
          fingerprint(
            (await pool.query("SELECT system_identifier::text AS id FROM pg_control_system()"))
              .rows[0].id,
          ),
        versionARefusedAfterMigration: true,
        postCaptureRunRetainedOnUpgradedCluster: true,
        postCaptureRunSha256: fingerprint(written.runPath),
        postCaptureRunPath: written.runPath,
      };
      assert.equal(report.transition.sameClusterVerified, true);
    }
  } else if (operation === "restore") {
    report.restoration = {
      storage,
      cloneStorageDistinct: true,
      logicalInstanceRetained: true,
      projectAndRunReadAfterReauthentication: true,
      originalReceiptMatched: true,
      restoredQueueJobCompleted: true,
      filesVerified: restored.files.length,
      sessionsExcluded: true,
      authenticationSecretRotated: true,
      ...(verifyProjectGit && { projectGitCheckedBeforeApi: true }),
      ...(verifyPrAdvice && { prAdviceCheckedBeforeApiReadOnly: true }),
      ...(verifyDetachedPrAdvice && { detachedPrAdviceCheckedBeforeApiReadOnly: true }),
      ...(verifyGithubPublications && { githubPublicationsCheckedBeforeAndAfterApi: true }),
      ...(verifyPilotOperations && { pilotOperationsCheckedBeforeAndAfterApi: true }),
      ...(verifyProjectLiveRevision && { projectLiveRevisionCheckedBeforeApiReadOnly: true }),
      ...(effectsDrain && { pendingEffectsDrainRolledBack: effectsDrain }),
      ...(rollback && {
        quarantineChecked: true,
        explicitResume: true,
        signedRecoveryImageMatched: true,
        postCaptureRunAbsentFromSqlAndHttp: true,
        postCaptureRunSha256: fingerprint(backupInput.postCaptureRunPath),
      }),
    };
  }
  if (operation) {
    report.logicalState = {
      projectSha256: fingerprint(fixture.projects.a),
      workflowRunSha256: fingerprint(witness.runPath),
      logicalInstanceSha256: fingerprint(fixture.instanceId),
      receiptSha256: witness.receiptSha256,
      ...(verifyProjectGit && { projectGit: gitState }),
      ...(verifyPrAdvice && { prAdvice }),
      ...(verifyDetachedPrAdvice && {
        detachedPrAdvice: {
          pending: true,
          ledgerSha256: fingerprint(canonicalJson(detachedPrAdvice)),
        },
      }),
      ...(verifyGithubPublications && { githubPublications }),
      ...(verifyPilotOperations && { pilotOperations }),
      ...(verifyProjectLiveRevision && { projectLiveRevision }),
    };
  }
  report.sameSignedRuntimeFilesBeforeAndAfter = true;
} catch (error) {
  if (phase === "postgres") {
    let log = "";
    try {
      log = readFileSync(join(postgresHome, "postgres.log"), "utf8").slice(-2048);
    } catch {}
    const startupFailure = [
      ["could not create shared memory segment", "shm-creation"],
      ["could not resize shared memory segment", "shm-taille"],
      ["could not create any TCP/IP sockets", "socket-tcp"],
      ["could not bind", "bind"],
      ["permission denied", "permission"],
      ["could not open", "fichier-pg"],
      ["invalid", "argument-pg"],
    ].find(([needle]) => log.toLowerCase().includes(needle))?.[1];
    console.error(
      `CREWMUNK_LAB_PHASE:postgres-${startupFailure ?? (log ? "journal-autre" : "sans-journal")}`,
    );
    if (log) console.error(`CREWMUNK_BOOT_PG64:${Buffer.from(log).toString("base64")}`);
  }
  const detail =
    typeof error.message === "string" && /^[a-zA-Z-]{3,40}$/.test(error.message)
      ? error.message
      : error.code;
  console.error(
    `CREWMUNK_LAB_PHASE:${phase}${typeof detail === "string" && /^[A-Za-z0-9_-]+$/.test(detail) ? `-${detail}` : ""}`,
  );
  // The first frame names the failed check; a helper's data: URL is replaced by its file name.
  let at = String(error?.stack)
    .split("\n")
    .find((line) => line.trimStart().startsWith("at "));
  for (const [index, name] of [
    "workflow-witness",
    "oci-backup-data",
    "archive-crypto",
    "restore-github-publications",
    "restore-pilot-operations",
  ].entries())
    at = at?.replaceAll(`data:text/javascript;base64,${process.argv[index + 2]}`, `${name}.mjs`);
  if (at) console.error(`CREWMUNK_LAB_AT:${at.trim().slice(0, 200)}`);
  process.exitCode = 1;
} finally {
  try {
    if (dbPool) await endPool(dbPool);
    await childShutdown(server, "SIGTERM");
  } catch (_) {
    console.error("CREWMUNK_LAB_PHASE:arret-api");
    process.exitCode = 1;
  }
  try {
    await childShutdown(postgres, "SIGINT");
  } catch (_) {
    console.error("CREWMUNK_LAB_PHASE:arret-pg");
    process.exitCode = 1;
  }
}
if (!process.exitCode) {
  report.gracefulApiAndPostgresShutdown = true;
  console.log(JSON.stringify(report));
}
