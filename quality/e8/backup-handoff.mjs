import assert from "node:assert/strict";
import { createHash, createPublicKey, sign, verify } from "node:crypto";
import {
  constants,
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

export const archiveLimit = 32 * 1024 * 1024;
export const keyLength = 32;
export const registryLimit = 4096;
export const manifestLimit = 2048;
export const signatureLength = 64;
export const publicKeyLimit = 4096;
const format = "crewmunk-backup-handoff/v1";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const sha256 = /^[a-f0-9]{64}$/;
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

export function privateDirectory(path) {
  const directory = dirname(path);
  const metadata = lstatSync(directory);
  assert.equal(path, resolve(path));
  assert.equal(directory, realpathSync(directory));
  assert.ok(metadata.isDirectory() && metadata.uid === process.getuid());
  assert.equal(metadata.mode & 0o7777, 0o700);
  return directory;
}

export function readPrivateFile(path, maxBytes) {
  privateDirectory(path);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const metadata = fstatSync(fd);
    assert.ok(metadata.isFile() && metadata.uid === process.getuid() && metadata.nlink === 1);
    assert.equal(metadata.mode & 0o7777, 0o600);
    assert.ok(metadata.size > 0 && metadata.size <= maxBytes);
    const bytes = Buffer.alloc(metadata.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, length);
      if (count === 0) break;
      length += count;
    }
    assert.equal(length, metadata.size);
    return bytes.subarray(0, length);
  } finally {
    closeSync(fd);
  }
}

export function writePrivateFile(path, bytes, maxBytes) {
  privateDirectory(path);
  assert.ok(bytes.length > 0 && bytes.length <= maxBytes);
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
  const fd = openSync(path, flags, 0o600);
  try {
    const metadata = fstatSync(fd);
    assert.ok(metadata.isFile() && metadata.uid === process.getuid() && metadata.nlink === 1);
    assert.equal(metadata.mode & 0o7777, 0o600);
    writeFileSync(fd, bytes);
  } finally {
    closeSync(fd);
  }
}

function exactJson(bytes) {
  const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const parsed = JSON.parse(raw);
  assert.equal(JSON.stringify(parsed), raw);
  return parsed;
}

function describe(bytes, min, max) {
  assert.ok(Buffer.isBuffer(bytes) && bytes.length >= min && bytes.length <= max);
  return { bytes: bytes.length, sha256: digest(bytes) };
}

function manifestFor(captureId, archive, registry) {
  assert.match(captureId, uuid);
  const body = {
    format,
    captureId,
    archive: describe(archive, 29, archiveLimit),
    registry: describe(registry, 1, registryLimit),
  };
  const withdrawal = exactJson(registry);
  assert.deepEqual(Object.keys(withdrawal).sort(), ["archiveSha256", "conversationId", "fileId"]);
  assert.match(withdrawal.archiveSha256, sha256);
  assert.equal(withdrawal.archiveSha256, body.archive.sha256);
  assert.match(withdrawal.conversationId, uuid);
  assert.match(withdrawal.fileId, uuid);
  return body;
}

export function signBackupHandoff({ captureId, archive, registry, key }) {
  assert.equal(key.type, "private");
  assert.equal(key.asymmetricKeyType, "ed25519");
  const manifest = Buffer.from(JSON.stringify(manifestFor(captureId, archive, registry)));
  return { manifest, signature: sign(null, manifest, key) };
}

export function verifyBackupHandoff({
  captureId,
  archive,
  registry,
  manifest,
  signature,
  publicKey,
}) {
  assert.match(captureId, uuid);
  assert.ok(Buffer.isBuffer(manifest) && manifest.length > 0 && manifest.length <= manifestLimit);
  assert.ok(Buffer.isBuffer(signature) && signature.length === signatureLength);
  const key = createPublicKey(publicKey);
  assert.equal(key.asymmetricKeyType, "ed25519");
  assert.ok(verify(null, manifest, key, signature));
  const expected = manifestFor(captureId, archive, registry);
  assert.ok(manifest.equals(Buffer.from(JSON.stringify(expected))));
  return expected;
}

export function readBackupHandoff(captureId, publicKey, manifest, signature, archive, registry) {
  const trust = privateDirectory(publicKey);
  for (const path of [manifest, signature, archive, registry]) {
    const transport = privateDirectory(path);
    assert.ok(
      trust !== transport &&
        !trust.startsWith(transport + sep) &&
        !transport.startsWith(trust + sep),
    );
  }
  const files = {
    captureId,
    publicKey: readPrivateFile(publicKey, publicKeyLimit),
    manifest: readPrivateFile(manifest, manifestLimit),
    signature: readPrivateFile(signature, signatureLength),
    archive: readPrivateFile(archive, archiveLimit),
    registry: readPrivateFile(registry, registryLimit),
  };
  return {
    evidence: verifyBackupHandoff(files),
    archive: files.archive,
    registry: files.registry,
  };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const paths = process.argv.slice(2);
    assert.equal(paths.length, 6);
    const { evidence } = readBackupHandoff(...paths);
    console.log(JSON.stringify({ status: "PASS", ...evidence }));
  } catch {
    console.error("Dossier de transfert de sauvegarde refusé.");
    process.exitCode = 1;
  }
}
