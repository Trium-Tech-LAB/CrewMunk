import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileArtifactStore } from "../../apps/api/dist/workshop/artifacts.js";
import { invalidateAttachment } from "../../apps/api/dist/workshop/integrity.js";
import {
  assertDatabaseMigrationsCurrent,
  createDatabase,
  migrateDatabase,
} from "../../packages/db/dist/index.js";
import { ROOT, availablePort, createPostgresResource, environmentFor } from "../e2/run.mjs";
import {
  captureAcceptedWorkflow,
  inspectRestoredGallery,
  reauthenticateRestoredWorkflow,
  restoreAcceptedWorkflow,
} from "./accepted-workflow-fixture.mjs";
import { sealArchive, unsealArchive } from "./archive-crypto.mjs";
import {
  archiveLimit,
  keyLength,
  privateDirectory,
  readBackupHandoff,
  readPrivateFile,
  registryLimit,
  writePrivateFile,
} from "./backup-handoff.mjs";
import { containerRuntime } from "./container-runtime.mjs";
import { restoreOldWriter } from "./restore-old-writer.mjs";

const [mode, requestedArchive, requestedKey, requestedRegistry, ...extra] = process.argv.slice(2);
const signedHandoff = mode === "--restore-signed-reconciliation";
const reconciliation =
  signedHandoff || ["--capture-reconciliation", "--restore-reconciliation"].includes(mode);
// COLLAB19: restore an older backup with the old worker and sessions alive (restore-old-writer.mjs).
const oldWriter = mode === "--old-writer";
if (
  oldWriter
    ? process.argv.length !== 3
    : mode !== undefined &&
      ((!reconciliation && !["--capture-archive", "--restore-archive"].includes(mode)) ||
        !requestedArchive ||
        !requestedKey ||
        reconciliation !== Boolean(requestedRegistry) ||
        extra.length !== (signedHandoff ? 4 : 0))
)
  throw new Error("Mode de recette E8 inconnu.");

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const pgArgs = [
  "--host",
  "127.0.0.1",
  "--username",
  "crewmunk",
  "--dbname",
  "crewmunk_test",
  "--no-password",
];
const labRoot = realpathSync(mkdtempSync(join(tmpdir(), "crewmunk-e8-")));
const archivePath = join(labRoot, "backup.gcm");
const receipt = {
  control: "E8-LAB-01",
  status: "FAIL",
  containerRuntime: containerRuntime.name,
  checks: {},
  scope: "PostgreSQL 18 et artefacts synthétiques, récupération locale sans consommateur de jobs",
  acceptedWorkflow: {
    control: "E8-LAB-09",
    status: "FAIL",
    scope:
      "Parcours E6 accepté avec trois sessions API en source et lecture SQL seule en récupération",
    limits:
      "La lecture E5/E6 après réauthentification, le retour en service, la reprise d’un job réel, la gestion durable des clés et la sauvegarde hors hôte restent à qualifier.",
    checks: {},
  },
  restoredAuthentication: {
    control: "E8-LAB-10",
    status: "FAIL",
    scope:
      "Trois nouvelles sessions E1 sur le clone restauré, via injection locale sans écoute HTTP",
    limits:
      "La recette couvre les droits E1. La lecture E5/E6, la reprise des jobs et la récupération des clés d’archive sur staging restent à qualifier.",
    checks: {},
  },
  recoveredGallery: {
    control: "E8-LAB-12",
    status: "FAIL",
    scope: "Inspection E5/E6 du clone restauré avec trois sessions, après réapplication du retrait",
    limits:
      "La reprise des exécutions, la réconciliation externe et le retour en service restent à qualifier.",
    checks: {},
  },
  postSnapshotRemoval: {
    control: "E7-DATA-03",
    scope: "Retrait logique d’une pièce dans une copie isolée et vérification d’un témoin",
    limits: "Purge physique, redémarrage et reprise en haute disponibilité restent à qualifier.",
    checks: {},
  },
};
let interrupted = false;
let phase = "source";
let postgresAttempted = false;
let decryptionAttempted = false;
const stop = () => {
  interrupted = true;
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

function insistRunning() {
  if (interrupted) throw new Error("Recette interrompue.");
}

// The E2 test collector handles text. Keep the native dump binary and private.
function pgTool(resource, tool, args, input) {
  insistRunning();
  const { password } = new URL(resource.handoff.databaseUrl);
  const result = spawnSync(
    containerRuntime.binary,
    [
      "exec",
      "--env",
      "PGPASSWORD",
      ...(input ? ["--interactive"] : []),
      resource.names.containerName,
      tool,
      ...pgArgs,
      ...args,
    ],
    {
      input,
      timeout: 30_000,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...environmentFor("base", {}), PGPASSWORD: password },
    },
  );
  if (result.status !== 0) {
    receipt.commandFailure = {
      tool,
      exitCode: result.status,
      signal: result.signal,
      timedOut: result.error?.code === "ETIMEDOUT",
    };
    throw new Error("Commande de recette PostgreSQL refusée.");
  }
  return result.stdout;
}

async function inFreshPostgres(name, run) {
  insistRunning();
  postgresAttempted = true;
  const stateRoot = join(labRoot, name);
  mkdirSync(stateRoot, { mode: 0o700 });
  const resource = await createPostgresResource({
    stateRoot,
    evidenceDir: join(labRoot, `${name}-receipt`),
  });
  try {
    insistRunning();
    const port = Number(new URL(resource.handoff.databaseUrl).port);
    let connection = createDatabase(resource.handoff.databaseUrl);
    try {
      const version = (await connection.pool.query("SHOW server_version_num")).rows[0]
        .server_version_num;
      assert.equal(Math.floor(Number(version) / 10_000), 18);
      const artifacts = join(stateRoot, "artifacts");
      mkdirSync(artifacts, { mode: 0o700 });
      const store = new FileArtifactStore(artifacts);
      await store.init();
      return await run(resource, connection, store, stateRoot, async () => {
        const cluster = async (pool) =>
          (
            await pool.query(
              "SELECT system_identifier::text AS identity, pg_postmaster_start_time()::text AS started FROM pg_control_system()",
            )
          ).rows[0];
        const before = await cluster(connection.pool);
        await connection.pool.end();
        connection = undefined;
        await resource.stop();
        await availablePort(port);
        insistRunning();
        await resource.start();
        connection = createDatabase(resource.handoff.databaseUrl);
        const after = await cluster(connection.pool);
        assert.equal(after.identity, before.identity);
        assert.notEqual(after.started, before.started);
        return connection.pool;
      });
    } finally {
      await connection?.pool.end();
    }
  } finally {
    await resource.destroy();
    assert.equal(existsSync(stateRoot), false);
    await availablePort(Number(new URL(resource.handoff.databaseUrl).port));
    receipt.checks[`${name}Removed`] = true;
  }
}

async function seed(pool, fixtures) {
  const user = "synthetic-e8-owner";
  const organization = randomUUID();
  const project = randomUUID();
  const conversation = randomUUID();
  const requestKey = randomUUID();
  await pool.query('INSERT INTO "user" (id,name,email) VALUES($1,$2,$3)', [
    user,
    "Identité E8",
    "e8@example.invalid",
  ]);
  await pool.query("INSERT INTO organizations (id,name) VALUES($1,$2)", [
    organization,
    "Recette E8",
  ]);
  await pool.query("INSERT INTO projects (id,organization_id,name) VALUES($1,$2,$3)", [
    project,
    organization,
    "Projet E8",
  ]);
  await pool.query("INSERT INTO organization_memberships (organization_id,user_id) VALUES($1,$2)", [
    organization,
    user,
  ]);
  await pool.query("INSERT INTO project_memberships (project_id,user_id) VALUES($1,$2)", [
    project,
    user,
  ]);
  await pool.query(
    "INSERT INTO project_capabilities (project_id,user_id,capability) VALUES($1,$2,'project.use_workshop'),($1,$2,'project.read')",
    [project, user],
  );
  await pool.query(
    `INSERT INTO workshop_conversations
       (id,project_id,owner_id,title,revision,create_request_key,create_payload_hash,created_at,updated_at)
     VALUES($1,$2,$3,'Conversation E8',1,$4,$5,now(),now())`,
    [conversation, project, user, requestKey, digest(fixtures[0].bytes)],
  );
  for (const { id, name, bytes } of fixtures) {
    await pool.query(
      `INSERT INTO workshop_attachments
         (id,conversation_id,name,media_type,byte_length,sha256,created_at)
       VALUES($1,$2,$3,'text/plain',$4,$5,now())`,
      [id, conversation, name, bytes.length, digest(bytes)],
    );
  }
}

async function readReference(pool, fileId) {
  const { rows } = await pool.query(
    `SELECT a.sha256, a.byte_length, c.id AS conversation, c.revision, c.owner_id, c.project_id
     FROM workshop_attachments a
     JOIN workshop_conversations c ON c.id=a.conversation_id
     JOIN projects p ON p.id=c.project_id
     JOIN organization_memberships om ON om.organization_id=p.organization_id AND om.user_id=c.owner_id
     JOIN project_capabilities pc ON pc.project_id=p.id AND pc.user_id=c.owner_id
     WHERE a.id=$1 AND a.revoked_at IS NULL AND pc.capability='project.use_workshop'`,
    [fileId],
  );
  assert.ok(rows.length <= 1);
  return rows[0];
}

async function withdrawAttachment(pool, { fileId, conversationId }) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await invalidateAttachment(client, conversationId, fileId);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function captureArchive(path, key, includeWithdrawal) {
  return inFreshPostgres("source", async (resource, { db, pool }, store, stateRoot) => {
    const migrations = join(ROOT, "packages/db/migrations");
    await migrateDatabase(db, migrations);
    await assertDatabaseMigrationsCurrent(pool);
    phase = "source-accepted-workflow";
    const { workflow, authentication } = await captureAcceptedWorkflow(stateRoot, resource, pool);
    receipt.acceptedWorkflow.checks.acceptanceObservedByThreeAuthenticatedSessions = true;
    receipt.acceptedWorkflow.checks.sourceApplicationClosedBeforeCapture = true;
    phase = "source-attachments";
    const fixtures = [
      {
        id: randomUUID(),
        name: "note.txt",
        bytes: Buffer.from("Pièce retirée après le dump.\n"),
      },
      {
        id: randomUUID(),
        name: "temoin.txt",
        bytes: Buffer.from("Témoin synthétique préservé.\n"),
      },
    ];
    await seed(pool, fixtures);
    const references = [];
    const attachments = [];
    for (const { id, bytes } of fixtures) {
      await store.put(id, bytes);
      const reference = await readReference(pool, id);
      assert.ok(reference);
      assert.equal(reference.revision, 1);
      assert.equal(reference.sha256, digest(bytes));
      const object = await store.readVerified(id, reference.sha256, reference.byte_length);
      assert.deepEqual(object, bytes);
      references.push(reference);
      attachments.push({
        id,
        sha256: reference.sha256,
        byteLength: reference.byte_length,
        content: object.toString("base64"),
      });
    }
    const dump = pgTool(resource, "pg_dump", [
      "--format=custom",
      "--no-owner",
      "--no-privileges",
      "--exclude-table-data=public.session",
    ]);
    receipt.restoredAuthentication.checks.sourceSessionTokensExcluded = true;
    assert.equal(dump.subarray(0, 5).toString("ascii"), "PGDMP");
    const dumpSha256 = digest(dump);
    const archive = sealArchive(
      { version: 2, dump: dump.toString("base64"), dumpSha256, attachments, workflow },
      key,
    );
    writePrivateFile(path, archive, archiveLimit);
    if (!includeWithdrawal) {
      return { archiveSha256: digest(archive), stateSha256: workflow.stateSha256 };
    }
    const { rowCount } = await pool.query(
      "UPDATE workshop_conversations SET revision=2 WHERE id=$1 AND revision=1",
      [references[0].conversation],
    );
    assert.equal(rowCount, 1);
    assert.equal((await readReference(pool, fixtures[0].id)).revision, 2);
    receipt.checks.snapshotTaken = true;

    phase = "post-snapshot-removal-source";
    const removal = { fileId: fixtures[0].id, conversationId: references[0].conversation };
    await withdrawAttachment(pool, removal);
    assert.equal(await readReference(pool, removal.fileId), undefined);
    assert.equal((await readReference(pool, fixtures[1].id)).revision, 2);
    receipt.postSnapshotRemoval.checks.sourceWithdrawal = true;
    // Keep the withdrawal registry outside the backup so it survives restoring an older snapshot.
    const registry = { archiveSha256: digest(archive), ...removal };
    return {
      attachments,
      references,
      registry,
      dumpSha256,
      workflow,
      authentication,
      sourceId: resource.handoff.resourceId,
    };
  });
}

function openArchive(archive, key) {
  const decoded = unsealArchive(archive, key);
  const dump = Buffer.from(decoded.dump, "base64");
  assert.equal(decoded.version, 2);
  assert.equal(dump.subarray(0, 5).toString("ascii"), "PGDMP");
  assert.equal(digest(dump), decoded.dumpSha256);
  assert.equal(decoded.attachments.length, 2);
  return { decoded, dump };
}

async function readReconciliation(archive, opened, verifiedRegistry) {
  const request = once(process, "message", {
    signal: AbortSignal.timeout(5_000),
  });
  process.send({ readyForReconciliation: true });
  const [authorization] = await request;
  assert.equal(digest(archive), authorization.archiveSha256);
  const bytes = verifiedRegistry ?? readPrivateFile(requestedRegistry, registryLimit);
  assert.equal(digest(bytes), authorization.registrySha256);
  const registry = JSON.parse(bytes);
  const { references, sourceId, authentication } = authorization.fixture;
  const [withdrawn] = opened.decoded.attachments;
  assert.deepEqual(registry, {
    archiveSha256: authorization.archiveSha256,
    fileId: withdrawn.id,
    conversationId: references[0].conversation,
  });
  return { registry, sourceId, authentication, references, registrySha256: digest(bytes) };
}

async function restoreArchive({ decoded, dump }, expected, restartTarget = false) {
  phase = "restore";
  return inFreshPostgres("target", async (resource, connection, store, stateRoot, restart) => {
    let { pool } = connection;
    const { rows: versions } = await pool.query("SHOW server_version_num");
    const postgresVersion = Number(versions[0].server_version_num);
    if (expected) assert.notEqual(resource.handoff.resourceId, expected.sourceId);
    assert.equal(
      (await pool.query("SELECT to_regclass('public.projects') AS projects")).rows[0].projects,
      null,
    );
    pgTool(
      resource,
      "pg_restore",
      ["--single-transaction", "--exit-on-error", "--no-owner", "--no-privileges"],
      dump,
    );
    await assertDatabaseMigrationsCurrent(pool);
    for (const [index, attachment] of decoded.attachments.entries()) {
      const reference = await readReference(pool, attachment.id);
      assert.ok(reference);
      assert.equal(reference.revision, 1);
      if (expected) assert.deepEqual(reference, expected.references[index]);
      assert.equal(attachment.sha256, reference.sha256);
      assert.equal(attachment.byteLength, reference.byte_length);
      const object = Buffer.from(attachment.content, "base64");
      assert.equal(digest(object), attachment.sha256);
      assert.equal(object.length, attachment.byteLength);
      await store.put(attachment.id, object);
      const restored = await store.readVerified(
        attachment.id,
        reference.sha256,
        reference.byte_length,
      );
      assert.deepEqual(restored, object);
    }
    receipt.checks.freshDatabaseRestored = true;
    receipt.checks.snapshotAndAttachmentVerified = true;
    receipt.postSnapshotRemoval.checks.olderSnapshotRecreatedWithdrawnAttachment = true;

    phase = "restore-accepted-workflow";
    const recovered = await restoreAcceptedWorkflow(stateRoot, pool, decoded.workflow);
    if (!expected) {
      const { rows } = await pool.query("SELECT NOT EXISTS (SELECT 1 FROM session) AS empty");
      assert.equal(rows[0]?.empty, true);
      return recovered.stateSha256;
    }

    Object.assign(receipt.acceptedWorkflow, {
      stateSha256Before: decoded.workflow.stateSha256,
      stateSha256After: recovered.stateSha256,
      snapshotBlobs: decoded.workflow.blobs.length,
      galleryFiles: decoded.workflow.galleryAssets.length,
      authenticationSessionsInSource: 3,
    });
    receipt.acceptedWorkflow.checks.revisionsMandatesDecisionAndHistoryPreserved = true;
    receipt.acceptedWorkflow.checks.artifactBytesVerified = true;
    receipt.acceptedWorkflow.checks.witnessJobStillCreated = true;
    receipt.acceptedWorkflow.checks.recoveryReadOnlyWithoutApplication = true;

    phase = "post-snapshot-removal-restore";
    const [withdrawn, witness] = decoded.attachments;
    const removal = { fileId: withdrawn.id, conversationId: expected.references[0].conversation };
    async function applyRegistry(registry) {
      assert.deepEqual(
        registry,
        { archiveSha256: receipt.archiveSha256, ...removal },
        "Registre du retrait et de l’archive attendu.",
      );
      await withdrawAttachment(pool, removal);
    }

    await assert.rejects(applyRegistry(undefined), /Registre du retrait/);
    await assert.rejects(
      applyRegistry({ ...expected.registry, fileId: witness.id }),
      /Registre du retrait/,
    );
    assert.deepEqual(await readReference(pool, withdrawn.id), expected.references[0]);
    receipt.postSnapshotRemoval.checks.missingOrMismatchedRegistryRejected = true;

    await applyRegistry(expected.registry);
    assert.equal(await readReference(pool, withdrawn.id), undefined);
    const retained = await store.readVerified(withdrawn.id, withdrawn.sha256, withdrawn.byteLength);
    assert.deepEqual(retained, Buffer.from(withdrawn.content, "base64"));
    assert.deepEqual(await readReference(pool, witness.id), expected.references[1]);
    const preserved = await store.readVerified(witness.id, witness.sha256, witness.byteLength);
    assert.deepEqual(preserved, Buffer.from(witness.content, "base64"));
    receipt.postSnapshotRemoval.checks.sourceWithdrawalReappliedOnRestoredCopy = true;
    receipt.postSnapshotRemoval.checks.neighborAttachmentPreserved = true;
    receipt.postSnapshotRemoval.checks.revokedBlobRetained = true;

    if (restartTarget) {
      phase = "restart-quarantine";
      pool = await restart();
      await assertDatabaseMigrationsCurrent(pool);
      assert.equal(await recovered.verifyUnchanged(pool), recovered.stateSha256);
      assert.equal(await readReference(pool, withdrawn.id), undefined);
      assert.deepEqual(await readReference(pool, witness.id), expected.references[1]);
      assert.deepEqual(
        await store.readVerified(witness.id, witness.sha256, witness.byteLength),
        preserved,
      );
    }

    phase = "reauthenticate-restored-workflow";
    const authenticationSessionsInTarget = await reauthenticateRestoredWorkflow(
      resource,
      pool,
      expected.authentication,
      {
        projectId: decoded.workflow.subject.projectId,
        neighborId: expected.references[0].project_id,
      },
    );
    receipt.restoredAuthentication.authenticationSessionsInTarget = authenticationSessionsInTarget;
    receipt.restoredAuthentication.checks.freshSecretAndNewSessions = true;
    receipt.restoredAuthentication.checks.projectCapabilitiesPreserved = true;
    receipt.restoredAuthentication.checks.otherProjectHiddenForAllSessions = true;
    receipt.restoredAuthentication.checks.e1OnlyWithoutHttpListener = true;
    assert.equal(await recovered.verifyUnchanged(pool), recovered.stateSha256);
    receipt.restoredAuthentication.checks.witnessAndDrainUnchangedAfterClose = true;

    phase = "inspect-restored-gallery";
    receipt.recoveredGallery.checks = await inspectRestoredGallery(
      stateRoot,
      resource,
      pool,
      expected.authentication,
      decoded.workflow.subject,
      expected.references[0].project_id,
    );
    assert.equal(await recovered.verifyUnchanged(pool), recovered.stateSha256);
    receipt.recoveredGallery.checks.e6StateAndDrainUnchanged = true;
    assert.equal(await readReference(pool, withdrawn.id), undefined);
    receipt.recoveredGallery.checks.withdrawalStillApplied = true;
    return { stateSha256: recovered.stateSha256, postgresVersion };
  });
}

let key;
let processResult;
let failure;
try {
  if (oldWriter) {
    processResult = await restoreOldWriter({
      inFreshPostgres,
      pgTool,
      setPhase: (value) => {
        phase = value;
      },
    });
  } else if (mode) {
    phase = "validate-archive";
    const paths = [requestedArchive, requestedKey, ...(reconciliation ? [requestedRegistry] : [])];
    assert.equal(new Set(paths.map(privateDirectory)).size, paths.length);
    if (reconciliation) assert.equal(typeof process.send, "function");
    if (mode === "--capture-archive" || mode === "--capture-reconciliation") {
      phase = "source";
      key = randomBytes(keyLength);
      const captured = await captureArchive(requestedArchive, key, reconciliation);
      insistRunning();
      writePrivateFile(requestedKey, key, keyLength);
      if (reconciliation) {
        const { registry, references, sourceId, authentication, workflow } = captured;
        const bytes = Buffer.from(JSON.stringify(registry));
        writePrivateFile(requestedRegistry, bytes, registryLimit);
        // Plaintext fixture passwords pass only through memory and IPC.
        await new Promise((resolve, reject) =>
          process.send({ references, sourceId, authentication }, (error) =>
            error ? reject(error) : resolve(),
          ),
        );
        processResult = {
          archiveSha256: registry.archiveSha256,
          registrySha256: digest(bytes),
          stateSha256: workflow.stateSha256,
        };
      } else processResult = captured;
      processResult.sourceRemoved = receipt.checks.sourceRemoved === true;
    } else {
      let transfer;
      if (signedHandoff) {
        phase = "validate-handoff";
        const [captureId, publicKey, manifest, signature] = extra;
        transfer = readBackupHandoff(
          captureId,
          publicKey,
          manifest,
          signature,
          requestedArchive,
          requestedRegistry,
        );
        phase = "validate-archive";
      }
      key = readPrivateFile(requestedKey, keyLength);
      assert.equal(key.length, keyLength);
      const archive = transfer?.archive ?? readPrivateFile(requestedArchive, archiveLimit);
      decryptionAttempted = true;
      const opened = openArchive(archive, key);
      if (reconciliation) {
        phase = "validate-registry";
        const expected = await readReconciliation(archive, opened, transfer?.registry);
        receipt.archiveSha256 = expected.registry.archiveSha256;
        const restored = await restoreArchive(opened, expected, true);
        const checks = receipt.recoveredGallery.checks;
        processResult = {
          ...restored,
          archiveSha256: receipt.archiveSha256,
          registrySha256: expected.registrySha256,
          targetRemoved: receipt.checks.targetRemoved === true,
          restartedSameCluster: true,
          withdrawalStillApplied: checks.withdrawalStillApplied,
          witnessStillCreated: checks.eligibleJobUnclaimed,
          noHttpOrPreviewListener: checks.noHttpOrPreviewListener,
          noMutationRoutesOrSse: checks.noMutationRoutesOrSse,
          sessionsRemoved: checks.sessionsRemoved,
          galleryReadbackVerified: checks.acceptanceAndHistoryIdentical,
          sessions: checks.sessions,
          artifactByteChecks: checks.artifactByteChecks,
          ...(transfer ? { signedHandoffVerifiedBeforeDecryption: true } : {}),
        };
      } else {
        const stateSha256 = await restoreArchive(opened);
        processResult = {
          archiveSha256: digest(archive),
          stateSha256,
          targetRemoved: receipt.checks.targetRemoved === true,
          freshPostgres: true,
          witnessStillCreated: true,
          noSessionsInClone: true,
          attachments: opened.decoded.attachments.length,
          workflowBlobs: opened.decoded.workflow.blobs.length,
          galleryFiles: opened.decoded.workflow.galleryAssets.length,
        };
      }
    }
  } else {
    key = randomBytes(keyLength);
    const expected = await captureArchive(archivePath, key, true);
    phase = "integrity";
    const archive = readFileSync(archivePath);
    const tampered = Buffer.from(archive);
    tampered[tampered.length - 1] ^= 1;
    assert.throws(() => unsealArchive(tampered, key));
    const opened = openArchive(archive, key);
    assert.equal(opened.decoded.dumpSha256, expected.dumpSha256);
    assert.deepEqual(opened.decoded.attachments, expected.attachments);
    assert.deepEqual(opened.decoded.workflow, expected.workflow);
    receipt.checks.archiveAuthenticated = true;
    receipt.archiveSha256 = digest(archive);
    await restoreArchive(opened, expected);
  }

  insistRunning();
  phase = "complete";
  receipt.status = "PASS";
  receipt.acceptedWorkflow.status = "PASS";
  receipt.restoredAuthentication.status = "PASS";
  receipt.recoveredGallery.status = "PASS";
} catch (error) {
  process.exitCode = 1;
  // The tagged checks name what failed; the archive modes keep their silent refusal.
  if (oldWriter)
    failure = { message: String(error?.message ?? error).slice(0, 4000), ...error?.receipt };
} finally {
  key?.fill(0);
  let cleanupRequired = false;
  try {
    if (mode) {
      cleanupRequired =
        (reconciliation || oldWriter) &&
        ["source", "target"].some((name) => existsSync(join(labRoot, name)));
      assert.equal(cleanupRequired, false, "Ressource de recette à retirer.");
      rmSync(labRoot, { recursive: true });
    } else {
      rmSync(archivePath, { force: true });
      receipt.checks.archiveRemoved = !existsSync(archivePath);
      assert.equal(receipt.checks.archiveRemoved, true);
    }
  } catch {
    phase = "archive-cleanup";
    receipt.status = "FAIL";
    receipt.acceptedWorkflow.status = "FAIL";
    receipt.restoredAuthentication.status = "FAIL";
    receipt.recoveredGallery.status = "FAIL";
    process.exitCode = 1;
  }
  process.off("SIGINT", stop);
  process.off("SIGTERM", stop);
  if (process.connected) process.disconnect();
  if (mode) {
    console.log(
      JSON.stringify(
        receipt.status === "PASS"
          ? { phase, status: "PASS", ...processResult }
          : {
              phase,
              status: "FAIL",
              postgresAttempted,
              ...(signedHandoff ? { decryptionAttempted } : {}),
              ...(failure ? { failure } : {}),
              ...(cleanupRequired ? { cleanupRequired, privateReceiptDirectory: labRoot } : {}),
            },
      ),
    );
  } else {
    console.log(JSON.stringify({ ...receipt, phase, privateReceiptDirectory: labRoot }));
  }
}
