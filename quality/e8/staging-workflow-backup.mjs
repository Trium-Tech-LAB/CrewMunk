import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, createPublicKey, sign, verify } from "node:crypto";
import {
  constants,
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
} from "node:fs";
import { join } from "node:path";
import { readExecutionDrain } from "../../apps/api/dist/execution-maintenance.js";
import { validateStagingWorkflowStorage } from "../../apps/api/dist/workflow/staging-storage.js";
import { assertDatabaseMigrationsCurrent } from "../../packages/db/dist/index.js";
import { environmentFor, resourceNames } from "../e2/run.mjs";
import { sealArchive, unsealArchive } from "./archive-crypto.mjs";
import { keyLength, readPrivateFile, writePrivateFile } from "./backup-handoff.mjs";
import { containerRuntime } from "./container-runtime.mjs";
import { maxArchive } from "./oci-backup-data.mjs";

const format = "crewmunk-staging-workflow-backup/v1";
const identityFormat = "crewmunk-staging-identity-backup/v1";
const marker = "artifacts/.workflow-runtime.json";
const blobs = "artifacts/blobs";
const sha256 = /^[a-f0-9]{64}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const clusterId = /^[1-9][0-9]{0,19}$/;
const maxDump = 8 * 1024 * 1024;
const maxFile = 4 * 1024 * 1024;
const maxVolume = 8 * 1024 * 1024;
const maxFiles = 128;
const digest = (value) => createHash("sha256").update(value).digest("hex");
const pgIdentityQuery = `SELECT system_identifier::text AS identity,
  current_setting('server_version_num') AS version, current_database() AS database
  FROM pg_control_system()`;

function anchorFor({ commit, captureId, buildSha256, identityMigrations, stateRoot }) {
  assert.match(commit, /^[0-9a-f]{40}$/);
  assert.match(captureId, uuid);
  assert.match(buildSha256, sha256);
  const identityOnly = identityMigrations !== undefined;
  assert.ok(
    identityOnly
      ? typeof identityMigrations === "string" && stateRoot === undefined
      : typeof stateRoot === "string",
    "Indiquer les migrations d’identité ou le volume du workflow de staging.",
  );
  return { format: identityOnly ? identityFormat : format, commit, captureId, buildSha256 };
}

function manifestFor(anchor, archive) {
  assert.ok(Buffer.isBuffer(archive) && archive.length > 28 && archive.length <= maxArchive);
  return Buffer.from(
    JSON.stringify({ ...anchor, archive: { sha256: digest(archive), bytes: archive.length } }),
  );
}

function assertPrivateVolume(stateRoot) {
  assert.ok(stateRoot !== "/" && realpathSync(stateRoot) === stateRoot);
  const stat = lstatSync(stateRoot);
  assert.ok(stat.isDirectory() && stat.uid === process.getuid() && (stat.mode & 0o7777) === 0o700);
}

// The synthetic PG container already owns these version-matched tools. Keep binary data out of logs.
function pgTool(pgResource, tool, args, input) {
  const { containerName } = resourceNames(pgResource.handoff.resourceId);
  assert.equal(pgResource.names.containerName, containerName);
  const url = new URL(pgResource.handoff.databaseUrl);
  assert.ok(
    url.protocol === "postgresql:" &&
      url.hostname === "127.0.0.1" &&
      url.port &&
      url.username === "crewmunk" &&
      url.pathname === "/crewmunk_test" &&
      /^[A-Za-z0-9_-]{43}$/.test(url.password) &&
      !url.search &&
      !url.hash,
    "Instance de recette PostgreSQL invalide.",
  );
  const result = spawnSync(
    containerRuntime.binary,
    [
      "exec",
      "--env",
      "PGPASSWORD",
      ...(input ? ["--interactive"] : []),
      containerName,
      tool,
      "--host=127.0.0.1",
      "--username=crewmunk",
      "--dbname=crewmunk_test",
      "--no-password",
      ...args,
    ],
    {
      input,
      timeout: 30_000,
      maxBuffer: maxDump,
      env: { ...environmentFor("base", {}), PGPASSWORD: url.password },
    },
  );
  if (result.status !== 0 || result.error) {
    const cause = result.error?.code === "ETIMEDOUT" ? "hors délai" : "refusée";
    throw new Error(`Commande PostgreSQL de recette ${tool} ${cause}.`);
  }
  return result.stdout;
}

async function nativeCluster(pool, pgResource) {
  const {
    rows: [observed],
  } = await pool.query(pgIdentityQuery);
  assert.ok(
    observed &&
      clusterId.test(observed.identity) &&
      /^18[0-9]{4}$/.test(observed.version) &&
      observed.database === "crewmunk_test",
    "PostgreSQL 18 de recette attendu.",
  );
  const native = pgTool(pgResource, "psql", [
    "-X",
    "--tuples-only",
    "--no-align",
    "--set=ON_ERROR_STOP=1",
    "--command",
    pgIdentityQuery,
  ])
    .toString("utf8")
    .trim();
  assert.ok(
    native === `${observed.identity}|${observed.version}|${observed.database}`,
    "Le pool et le conteneur PostgreSQL diffèrent.",
  );
  return observed.identity;
}

async function assertDrained(pool) {
  const status = await readExecutionDrain(pool);
  assert.ok(status.state === "drained" && !status.orphanedWorkflow, "Vidange staging requise.");
}

function describeVolume(files) {
  return {
    storageBindingSha256: files[0]?.sha256 ?? null,
    fileCount: files.length,
    fileBytes: files.reduce((sum, file) => sum + file.bytes, 0),
    filesSha256: digest(
      JSON.stringify(files.map(({ path, sha256, bytes }) => ({ path, sha256, bytes }))),
    ),
  };
}

async function readMigrationsSha256(pool) {
  const { rows: migrations } = await pool.query(
    `SELECT hash, created_at::text AS "createdAt"
     FROM drizzle.__drizzle_migrations ORDER BY created_at,id`,
  );
  return digest(JSON.stringify(migrations));
}

// E1 memberships also populate workflow_authority_versions and workshop_access_versions.
const effectTables = [
  "e6_local_gallery_mandates",
  "github_pr_advice",
  "github_pr_advice_detached",
  "github_pr_analysis_admissions",
  "github_publications",
  "github_repository_creations",
  "github_request_pulls",
  "project_git_build_recipes",
  "project_git_build_trials",
  "project_git_builds",
  "project_git_origins",
  "project_github_repositories",
  "project_idea_brief_revisions",
  "project_idea_briefs",
  "project_pilot_operations",
  "project_test_setting_revisions",
  "workflow_answers",
  "workflow_decision_rules",
  "workflow_decisions",
  "workflow_dependencies",
  "workflow_document_events",
  "workflow_fixture_identity",
  "workflow_mutations",
  "workflow_plan_invalidations",
  "workflow_plans",
  "workflow_questions",
  "workflow_request_revisions",
  "workflow_requests",
  "workflow_reservations",
  "workflow_role_assignments",
  "workflow_role_history",
  "workflow_runs",
  "workflow_submission_previews",
  "workshop_attachments",
  "workshop_attempts",
  "workshop_conversations",
  "workshop_drafts",
  "workshop_fixture_identity",
  "workshop_messages",
  "workshop_previews",
  "workshop_source_versions",
];

async function readIdentityDatabase(pool, identityMigrations) {
  const { entries } = JSON.parse(
    readPrivateFile(join(identityMigrations, "meta/_journal.json"), 512 * 1024).toString("utf8"),
  );
  assert.ok(
    Array.isArray(entries) &&
      entries.length === 33 &&
      entries[32]?.idx === 32 &&
      entries[32]?.tag === "0032_project_live_revisions",
    "Le slot d’identité doit contenir l’historique de migrations jusqu’à 0032.",
  );
  await assertDatabaseMigrationsCurrent(pool, identityMigrations);
  const {
    rows: [identity],
  } = await pool.query(`SELECT
    (SELECT draining FROM public.execution_maintenance WHERE singleton) IS TRUE AS draining,
    to_regclass('public.workflow_runtime_identity') IS NULL
      AND to_regnamespace('crewmunk_e3_jobs') IS NULL
      AND to_regnamespace('pgboss') IS NULL AS unprovisioned,
    ${effectTables.map((name) => `NOT EXISTS (SELECT FROM public.${name})`).join(" AND\n    ")}
      AND NOT EXISTS (SELECT FROM public.outbox_events WHERE type LIKE 'workflow.%') AS pristine`);
  assert.ok(
    identity?.draining && identity.unprovisioned && identity.pristine,
    "Base d’identité 0032 fermée et sans effet métier requise.",
  );
  return { migrationsSha256: await readMigrationsSha256(pool), files: [] };
}

async function readStagingVolume(pool, stateRoot) {
  assertPrivateVolume(stateRoot);
  await assertDatabaseMigrationsCurrent(pool);
  await validateStagingWorkflowStorage(pool, stateRoot);
  await assertDrained(pool);
  const { rows: references } = await pool.query(
    `SELECT file_id::text AS id, sha256, byte_length AS bytes FROM public.workflow_submission_previews
     UNION SELECT file_id::text, file_hash, file_bytes FROM public.workflow_request_revisions
     ORDER BY id LIMIT $1`,
    [maxFiles],
  );
  assert.ok(references.length > 0 && references.length < maxFiles);
  const expectedBlobs = new Map(references.map(({ id, ...reference }) => [id, reference]));
  assert.ok(expectedBlobs.size === references.length, "Références d’instantanés E3 incohérentes.");
  const observedBlobs = readdirSync(join(stateRoot, blobs)).sort();
  assert.ok(
    readdirSync(stateRoot).join("\0") === "artifacts" &&
      readdirSync(join(stateRoot, "artifacts")).sort().join("\0") ===
        ".workflow-runtime.json\0blobs" &&
      observedBlobs.length < maxFiles &&
      observedBlobs.every((id) => uuid.test(id)),
    "Inventaire des fichiers staging invalide.",
  );
  const files = [];
  let volumeBytes = 0;
  const read = (path, limit) => {
    const content = readPrivateFile(join(stateRoot, path), limit);
    volumeBytes += content.length;
    assert.ok(volumeBytes <= maxVolume, "Volume de recette hors borne.");
    const file = { path, sha256: digest(content), bytes: content.length, content };
    files.push(file);
    return file;
  };
  read(marker, 512);
  for (const id of observedBlobs) {
    const reference = expectedBlobs.get(id);
    const file = read(`${blobs}/${id}`, maxFile);
    if (reference) {
      assert.ok(
        file.sha256 === reference.sha256 && file.bytes === reference.bytes,
        "Instantané E3 différent de sa référence SQL.",
      );
      expectedBlobs.delete(id);
    }
  }
  assert.ok(expectedBlobs.size === 0, "Instantané E3 référencé absent du volume.");
  return { migrationsSha256: await readMigrationsSha256(pool), files };
}

function readBackupSource({ pool, identityMigrations, stateRoot }) {
  return identityMigrations !== undefined
    ? readIdentityDatabase(pool, identityMigrations)
    : readStagingVolume(pool, stateRoot);
}

function decode(content, maxBytes) {
  assert.ok(
    typeof content === "string" &&
      content.length > 0 &&
      content.length <= Math.ceil(maxBytes / 3) * 4,
  );
  const bytes = Buffer.from(content, "base64");
  assert.ok(bytes.length <= maxBytes && bytes.toString("base64") === content);
  return bytes;
}

function assertDump(dump) {
  assert.ok(dump.length > 5 && dump.length <= maxDump);
  assert.equal(dump.subarray(0, 5).toString("ascii"), "PGDMP");
}

function openBackup(anchor, sealed, archiveKey, trustedSigningKey, stateRoot) {
  try {
    assert.ok(Buffer.isBuffer(archiveKey) && archiveKey.length === keyLength);
    const { archive, manifest, signature } = sealed;
    assert.ok(Buffer.isBuffer(manifest) && manifest.length > 0 && manifest.length <= 1024);
    assert.ok(Buffer.isBuffer(signature) && signature.length === 64);
    const key =
      Buffer.isBuffer(trustedSigningKey) || typeof trustedSigningKey === "string"
        ? createPublicKey(trustedSigningKey)
        : trustedSigningKey;
    assert.ok(key.type === "public" && key.asymmetricKeyType === "ed25519");
    assert.ok(
      verify(null, manifest, key, signature) && manifest.equals(manifestFor(anchor, archive)),
    );
    const body = unsealArchive(archive, archiveKey);
    assert.ok(JSON.stringify(body.anchor) === JSON.stringify(anchor));
    assert.match(body.sourceCluster, clusterId);
    assert.match(body.migrationsSha256, sha256);
    const dump = decode(body.dump.content, maxDump);
    assertDump(dump);
    assert.ok(digest(dump) === body.dump.sha256);
    assert.ok(Array.isArray(body.files));
    if (anchor.format === identityFormat) {
      assert.deepEqual(Object.keys(body).sort(), [
        "anchor",
        "dump",
        "files",
        "migrationsSha256",
        "sourceCluster",
      ]);
      assert.deepEqual(Object.keys(body.dump).sort(), ["content", "sha256"]);
      assert.equal(body.files.length, 0);
      return {
        dump,
        sourceCluster: body.sourceCluster,
        migrationsSha256: body.migrationsSha256,
        files: [],
      };
    }
    assert.ok(body.files.length >= 2 && body.files.length <= maxFiles);
    let volumeBytes = 0;
    let previous = "";
    const files = body.files.map((file, index) => {
      const isMarker = index === 0;
      assert.ok(
        isMarker
          ? file.path === marker
          : file.path.startsWith(`${blobs}/`) &&
              uuid.test(file.path.slice(blobs.length + 1)) &&
              file.path > previous,
      );
      previous = file.path;
      const content = decode(file.content, isMarker ? 512 : maxFile);
      volumeBytes += content.length;
      assert.ok(
        volumeBytes <= maxVolume &&
          content.length === file.bytes &&
          digest(content) === file.sha256,
      );
      return { path: file.path, sha256: file.sha256, bytes: file.bytes, content };
    });
    const binding = JSON.parse(files[0].content.toString("utf8"));
    assert.ok(
      binding.format === "crewmunk-e3-runtime-v1" &&
        uuid.test(binding.instanceId) &&
        binding.stateRootSha256 === digest(stateRoot),
    );
    return {
      dump,
      sourceCluster: body.sourceCluster,
      migrationsSha256: body.migrationsSha256,
      files,
    };
  } catch {
    throw Object.assign(new Error("Archive staging invalide ou hors provenance."), {
      code: "STAGING_BACKUP_INVALID",
    });
  }
}

function projection({ archive, dump, migrationsSha256, files }) {
  return {
    postgresMajor: 18,
    migrationsSha256,
    archiveSha256: digest(archive),
    archiveBytes: archive.length,
    dumpSha256: digest(dump),
    dumpBytes: dump.length,
    ...describeVolume(files),
  };
}

/** The caller stops the staging API and all other writers before this capture. */
export async function captureStagingWorkflowBackup(options) {
  const { pool, pgResource, archiveKey, signingKey } = options;
  const anchor = anchorFor(options);
  assert.ok(Buffer.isBuffer(archiveKey) && archiveKey.length === keyLength);
  assert.ok(signingKey.type === "private" && signingKey.asymmetricKeyType === "ed25519");
  const sourceCluster = await nativeCluster(pool, pgResource);
  const { migrationsSha256, files } = await readBackupSource(options);
  const dump = pgTool(pgResource, "pg_dump", [
    "--format=custom",
    "--no-owner",
    "--no-privileges",
    "--exclude-table-data=public.session",
  ]);
  assertDump(dump);
  const after = await readBackupSource(options);
  assert.equal(after.migrationsSha256, migrationsSha256);
  assert.deepEqual(describeVolume(after.files), describeVolume(files));
  const archive = sealArchive(
    {
      anchor,
      sourceCluster,
      migrationsSha256,
      dump: { sha256: digest(dump), content: dump.toString("base64") },
      files: files.map((file) => ({ ...file, content: file.content.toString("base64") })),
    },
    archiveKey,
  );
  const manifest = manifestFor(anchor, archive);
  return {
    archive,
    manifest,
    signature: sign(null, manifest, signingKey),
    projection: projection({ archive, dump, migrationsSha256, files }),
  };
}

async function assertFreshDatabase(pool) {
  const {
    rows: [{ empty }],
  } = await pool.query(`SELECT
    NOT EXISTS (SELECT FROM pg_namespace WHERE nspname NOT IN
      ('pg_catalog','information_schema','public','pg_toast'))
    AND NOT EXISTS (SELECT FROM pg_class WHERE relnamespace='public'::regnamespace)
    AND NOT EXISTS (SELECT FROM pg_proc WHERE pronamespace='public'::regnamespace) AS empty`);
  assert.ok(empty, "Base de restauration de recette vide requise.");
}

function syncPath(path, flags) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | flags);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** A failure leaves this disposable target quarantined. API activation belongs to the caller. */
export async function restoreStagingWorkflowBackup(options) {
  const { pool, pgResource, stateRoot, sealed, archiveKey, trustedSigningKey } = options;
  const anchor = anchorFor(options);
  const restored = openBackup(anchor, sealed, archiveKey, trustedSigningKey, stateRoot);
  if (anchor.format === format) {
    assertPrivateVolume(stateRoot);
    assert.equal(
      readdirSync(stateRoot).length,
      0,
      "Volume de restauration de recette vide requis.",
    );
  }
  assert.ok(
    (await nativeCluster(pool, pgResource)) !== restored.sourceCluster,
    "La restauration nécessite une seconde instance PostgreSQL.",
  );
  await assertFreshDatabase(pool);
  pgTool(
    pgResource,
    "pg_restore",
    ["--single-transaction", "--exit-on-error", "--no-owner", "--no-privileges"],
    restored.dump,
  );

  if (anchor.format === format) {
    mkdirSync(join(stateRoot, "artifacts"), { mode: 0o700 });
    mkdirSync(join(stateRoot, blobs), { mode: 0o700 });
    for (const file of restored.files) {
      const path = join(stateRoot, file.path);
      writePrivateFile(path, file.content, maxFile);
      syncPath(path, 0);
    }
    for (const dir of [blobs, "artifacts", ""])
      syncPath(join(stateRoot, dir), constants.O_DIRECTORY);
  }

  const snapshot = await readBackupSource(options);
  assert.equal(snapshot.migrationsSha256, restored.migrationsSha256);
  assert.deepEqual(describeVolume(snapshot.files), describeVolume(restored.files));
  const {
    rows: [{ empty }],
  } = await pool.query("SELECT NOT EXISTS (SELECT FROM public.session) AS empty");
  assert.ok(empty, "Des sessions préexistantes ont été restaurées.");
  return projection({ archive: sealed.archive, dump: restored.dump, ...snapshot });
}
