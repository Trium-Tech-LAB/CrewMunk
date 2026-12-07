import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { environmentFor } from "../e2/run.mjs";
import { LinuxCleanupFailure, verifyHandoffOnLinux } from "./backup-handoff-linux.mjs";
import {
  archiveLimit,
  keyLength,
  manifestLimit,
  publicKeyLimit,
  readPrivateFile,
  registryLimit,
  signBackupHandoff,
  signatureLength,
  writePrivateFile,
} from "./backup-handoff.mjs";
import { containerRuntime } from "./container-runtime.mjs";

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

function prepareSignedHandoff(root, archive, registry) {
  const transfer = join(root, "handoff");
  const trust = join(root, "trust");
  mkdirSync(transfer, { mode: 0o700 });
  mkdirSync(trust, { mode: 0o700 });
  const captureId = randomUUID();
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const { manifest, signature } = signBackupHandoff({
    captureId,
    archive,
    registry,
    key: privateKey,
  });
  const manifestPath = join(transfer, "manifest.json");
  const signaturePath = join(transfer, "manifest.sig");
  const publicKeyPath = join(trust, "handoff-public.pem");
  writePrivateFile(manifestPath, manifest, manifestLimit);
  writePrivateFile(signaturePath, signature, signatureLength);
  writePrivateFile(
    publicKeyPath,
    publicKey.export({ type: "spki", format: "pem" }),
    publicKeyLimit,
  );
  return {
    args: [captureId, publicKeyPath, manifestPath, signaturePath],
    sha256: digest(manifest),
  };
}

async function runSeparateProcesses() {
  const linux = process.argv.length === 4 && process.argv[3] === "--verify-linux";
  const signed =
    (process.argv.length === 3 || linux) && process.argv[2] === "--reconcile-signed-withdrawals";
  const reconcile =
    signed || (process.argv.length === 3 && process.argv[2] === "--reconcile-withdrawals");
  const receipt = {
    control: signed ? "E8-LAB-17" : reconcile ? "E8-LAB-15" : "E8-LAB-11",
    status: "FAIL",
    containerRuntime: containerRuntime.name,
    checks: {},
    limits: "Reprise après sortie normale du processus, sur le même hôte et sous le même compte.",
    ...(reconcile
      ? { scope: "Archive et retrait synthétiques, PostgreSQL 18 local en quarantaine" }
      : {}),
  };
  const root = realpathSync(mkdtempSync(join(tmpdir(), "crewmunk-e8-separated-")));
  let active;
  let interrupted = false;
  const stop = () => {
    interrupted = true;
    active?.kill("SIGTERM");
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  async function run(mode, archive, key, registry, authorization, handoff = []) {
    assert.ok(!interrupted);
    const child = spawn(
      process.execPath,
      [
        fileURLToPath(new URL("restore-local.mjs", import.meta.url)),
        mode,
        archive,
        key,
        ...(registry ? [registry] : []),
        ...handoff,
      ],
      {
        env: { ...environmentFor("base", {}), CREWMUNK_CONTAINER_RUNTIME: containerRuntime.name },
        stdio: ["ignore", "pipe", "ignore", ...(registry ? ["ipc"] : [])],
      },
    );
    active = child;
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      if (stdout.length + chunk.length > 8192) child.kill("SIGTERM");
      else stdout += chunk;
    });
    let fixture;
    child.once("message", (message) => {
      if (!authorization) fixture = message;
      else if (message?.readyForReconciliation === true)
        child.send(authorization, (error) => {
          if (error) child.kill("SIGTERM");
        });
      else child.kill("SIGTERM");
    });
    try {
      const [exitCode, signal] = await once(child, "close");
      assert.ok(!interrupted);
      assert.equal(signal, null);
      return { exitCode, pid: child.pid, result: JSON.parse(stdout), fixture };
    } finally {
      active = undefined;
    }
  }
  async function refuse(archive, key) {
    const { exitCode, result } = await run("--restore-archive", archive, key);
    assert.equal(exitCode, 1);
    assert.deepEqual(result, {
      phase: "validate-archive",
      status: "FAIL",
      postgresAttempted: false,
    });
  }

  async function reconcileArchive(archive, key, registry) {
    const capture = await run("--capture-reconciliation", archive, key, registry);
    if (capture.exitCode !== 0) receipt.captureFailure = capture.result;
    assert.equal(capture.exitCode, 0);
    assert.equal(capture.result.status, "PASS");
    assert.equal(capture.result.sourceRemoved, true);
    assert.ok(capture.fixture);
    receipt.checks.sourceExitedAndRemoved = true;

    const targetDirectory = join(root, "transferred");
    mkdirSync(targetDirectory, { mode: 0o700 });
    const transferred = join(targetDirectory, "received.gcm");
    const bytes = readPrivateFile(archive, archiveLimit);
    assert.equal(digest(bytes), capture.result.archiveSha256);
    writePrivateFile(transferred, bytes, archiveLimit);
    assert.equal(digest(readPrivateFile(transferred, archiveLimit)), capture.result.archiveSha256);
    rmSync(archive);
    receipt.checks.transferredArchiveWithSameDigest = true;

    const authorization = {
      archiveSha256: capture.result.archiveSha256,
      registrySha256: capture.result.registrySha256,
      fixture: capture.fixture,
    };
    async function refuseRegistry(path, proof = authorization) {
      const { exitCode, result } = await run(
        "--restore-reconciliation",
        transferred,
        key,
        path,
        proof,
      );
      assert.equal(exitCode, 1);
      assert.deepEqual(result, {
        phase: "validate-registry",
        status: "FAIL",
        postgresAttempted: false,
      });
    }
    await refuseRegistry(join(dirname(registry), "missing.json"));
    receipt.checks.registryMissingRefusedBeforePostgres = true;
    const registryBytes = readPrivateFile(registry, registryLimit);
    assert.equal(digest(registryBytes), authorization.registrySha256);
    const substituted = join(dirname(registry), "substituted.json");
    const otherArchive = Buffer.from(
      JSON.stringify({ ...JSON.parse(registryBytes), archiveSha256: "0".repeat(64) }),
    );
    writePrivateFile(substituted, otherArchive, registryLimit);
    await refuseRegistry(substituted);
    await refuseRegistry(substituted, { ...authorization, registrySha256: digest(otherArchive) });
    receipt.checks.registryHashAndArchiveBindingEnforced = true;
    const wrongWithdrawal = join(dirname(registry), "wrong-withdrawal.json");
    const otherFile = Buffer.from(
      JSON.stringify({ ...JSON.parse(registryBytes), fileId: randomUUID() }),
    );
    writePrivateFile(wrongWithdrawal, otherFile, registryLimit);
    await refuseRegistry(wrongWithdrawal, { ...authorization, registrySha256: digest(otherFile) });
    receipt.checks.registryWithdrawalTargetEnforcedBeforePostgres = true;

    let handoff = [];
    if (signed) {
      const prepared = prepareSignedHandoff(root, bytes, registryBytes);
      handoff = prepared.args;
      const verifier = spawnSync(
        process.execPath,
        [
          fileURLToPath(new URL("backup-handoff.mjs", import.meta.url)),
          ...handoff,
          transferred,
          registry,
        ],
        { env: environmentFor("base", {}), encoding: "utf8", timeout: 10_000, maxBuffer: 8192 },
      );
      assert.equal(verifier.status, 0);
      const verified = JSON.parse(verifier.stdout);
      assert.equal(verified.status, "PASS");
      assert.equal(verified.archive.sha256, authorization.archiveSha256);
      assert.equal(verified.registry.sha256, authorization.registrySha256);
      receipt.handoffManifestSha256 = prepared.sha256;
      receipt.handoffFormat = verified.format;
      receipt.checks.standaloneVerifierWithoutIpcOrDecryptionKey = true;
      if (linux) {
        const { evidence, ...guest } = verifyHandoffOnLinux(handoff, bytes, registryBytes);
        assert.deepEqual({ status: "PASS", ...evidence }, verified);
        receipt.linux = guest;
        receipt.checks.sameHandoffVerifiedInIsolatedLinuxWithoutDecryptionKey = true;
      }
      const rejected = await run(
        "--restore-signed-reconciliation",
        transferred,
        join(dirname(key), "missing.key"),
        registry,
        authorization,
        [randomUUID(), ...handoff.slice(1)],
      );
      assert.equal(rejected.exitCode, 1);
      assert.deepEqual(rejected.result, {
        phase: "validate-handoff",
        status: "FAIL",
        postgresAttempted: false,
        decryptionAttempted: false,
      });
      receipt.checks.wrongCaptureRefusedBeforeDecryptionAndPostgres = true;
    }
    const restore = await run(
      signed ? "--restore-signed-reconciliation" : "--restore-reconciliation",
      transferred,
      key,
      registry,
      authorization,
      handoff,
    );
    if (restore.exitCode !== 0) receipt.restoreFailure = restore.result;
    assert.equal(restore.exitCode, 0);
    assert.equal(restore.result.status, "PASS");
    assert.notEqual(restore.pid, capture.pid);
    assert.equal(restore.result.archiveSha256, capture.result.archiveSha256);
    assert.equal(restore.result.registrySha256, capture.result.registrySha256);
    assert.equal(restore.result.stateSha256, capture.result.stateSha256);
    if (signed) {
      assert.equal(restore.result.signedHandoffVerifiedBeforeDecryption, true);
      receipt.checks.signedHandoffVerifiedBeforeDecryption = true;
    }
    for (const check of [
      "targetRemoved",
      "restartedSameCluster",
      "withdrawalStillApplied",
      "witnessStillCreated",
      "noHttpOrPreviewListener",
      "noMutationRoutesOrSse",
      "sessionsRemoved",
      "galleryReadbackVerified",
    ]) {
      assert.equal(restore.result[check], true, check);
      receipt.checks[check] = true;
    }
    Object.assign(receipt, {
      archiveSha256: restore.result.archiveSha256,
      registrySha256: restore.result.registrySha256,
      stateSha256: restore.result.stateSha256,
      postgresVersion: restore.result.postgresVersion,
      sessions: restore.result.sessions,
      artifactByteChecks: restore.result.artifactByteChecks,
      capturePid: capture.pid,
      restorePid: restore.pid,
    });
    receipt.checks.distinctProcessesAndMatchingArchive = true;
  }

  try {
    assert.ok(reconcile || process.argv.length === 2);
    const archiveDirectory = join(root, "archive");
    const keyDirectory = join(root, "keys");
    mkdirSync(archiveDirectory, { mode: 0o700 });
    mkdirSync(keyDirectory, { mode: 0o700 });
    const archive = join(archiveDirectory, "backup.gcm");
    const key = join(keyDirectory, "archive.key");
    if (reconcile) {
      const registryDirectory = join(root, "registry");
      mkdirSync(registryDirectory, { mode: 0o700 });
      await reconcileArchive(archive, key, join(registryDirectory, "withdrawals.json"));
      receipt.status = "PASS";
      return;
    }

    const capture = await run("--capture-archive", archive, key);
    assert.equal(capture.exitCode, 0);
    assert.equal(capture.result.status, "PASS");
    assert.equal(capture.result.sourceRemoved, true);
    receipt.checks.sourceExitedAndRemoved = true;

    await refuse(archive, join(keyDirectory, "missing.key"));
    receipt.checks.noPostgresWithoutKey = true;
    const wrong = join(keyDirectory, "wrong.key");
    const wrongBytes = randomBytes(keyLength);
    try {
      writePrivateFile(wrong, wrongBytes, keyLength);
    } finally {
      wrongBytes.fill(0);
    }
    await refuse(archive, wrong);
    receipt.checks.noPostgresWithWrongKey = true;
    const symlink = join(keyDirectory, "symlink.key");
    symlinkSync(key, symlink);
    await refuse(archive, symlink);
    receipt.checks.noPostgresWithSymlink = true;

    const corrupted = join(archiveDirectory, "corrupted.gcm");
    const altered = readPrivateFile(archive, archiveLimit);
    altered[altered.length - 1] ^= 1;
    writePrivateFile(corrupted, altered, archiveLimit);
    await refuse(corrupted, key);
    receipt.checks.noPostgresWithAlteredArchive = true;

    const restore = await run("--restore-archive", archive, key);
    assert.equal(restore.exitCode, 0);
    assert.equal(restore.result.status, "PASS");
    assert.equal(restore.result.targetRemoved, true);
    assert.notEqual(restore.pid, capture.pid);
    assert.equal(restore.result.archiveSha256, capture.result.archiveSha256);
    assert.equal(restore.result.stateSha256, capture.result.stateSha256);
    assert.match(restore.result.archiveSha256, /^[a-f0-9]{64}$/);
    assert.match(restore.result.stateSha256, /^[a-f0-9]{64}$/);
    receipt.checks.distinctProcessesAndMatchingArchive = true;
    receipt.checks.freshPostgres = restore.result.freshPostgres === true;
    receipt.checks.acceptedWorkflowUnchanged = true;
    receipt.checks.witnessStillCreated = restore.result.witnessStillCreated === true;
    receipt.checks.noSessionsInClone = restore.result.noSessionsInClone === true;
    receipt.checks.targetRemoved = true;
    assert.ok(Object.values(receipt.checks).every(Boolean));
    Object.assign(receipt, {
      status: "PASS",
      archiveSha256: restore.result.archiveSha256,
      stateSha256: restore.result.stateSha256,
      attachments: restore.result.attachments,
      workflowBlobs: restore.result.workflowBlobs,
      galleryFiles: restore.result.galleryFiles,
      capturePid: capture.pid,
      restorePid: restore.pid,
    });
  } catch (error) {
    if (error instanceof LinuxCleanupFailure) receipt.linuxCleanupRequired = error.recovery;
    process.exitCode = 1;
  } finally {
    try {
      rmSync(root, { recursive: true });
      receipt.checks.archiveAndKeysRemoved = true;
    } catch {
      receipt.status = "FAIL";
      process.exitCode = 1;
    }
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    console.log(JSON.stringify(receipt));
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await runSeparateProcesses();
