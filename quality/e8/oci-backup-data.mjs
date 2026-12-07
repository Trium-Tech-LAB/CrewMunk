import assert from "node:assert/strict";
import { createHash, createPublicKey, sign, verify } from "node:crypto";
import {
  chownSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

export const maxArchive = 24 * 1024 * 1024;
const maxFile = 4 * 1024 * 1024;
const maxFiles = 128;
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function manifestFor({ commit, imageDigest, captureId }, archive) {
  assert.match(commit, /^[0-9a-f]{40}$/);
  assert.match(imageDigest, /^sha256:[0-9a-f]{64}$/);
  assert.match(captureId, uuid);
  assert.ok(Buffer.isBuffer(archive) && archive.length > 28 && archive.length <= maxArchive);
  return Buffer.from(
    JSON.stringify({
      format: "crewmunk-oci-backup/v1",
      commit,
      imageDigest,
      captureId,
      archive: { sha256: digest(archive), bytes: archive.length },
    }),
  );
}

export function attestOciArchive(anchor, archive, key) {
  assert.equal(key.type, "private");
  assert.equal(key.asymmetricKeyType, "ed25519");
  const manifest = manifestFor(anchor, archive);
  return { manifest, signature: sign(null, manifest, key) };
}

export function verifyOciArchive(anchor, archive, { manifest, signature, publicKey }) {
  assert.ok(Buffer.isBuffer(manifest) && manifest.length <= 1024);
  assert.ok(Buffer.isBuffer(signature) && signature.length === 64);
  const key = createPublicKey(publicKey);
  assert.equal(key.asymmetricKeyType, "ed25519");
  assert.ok(verify(null, manifest, key, signature));
  assert.ok(manifest.equals(manifestFor(anchor, archive)));
  return JSON.parse(manifest.toString("utf8"));
}

function safePath(path) {
  const parts = path.split("/");
  assert.ok(
    parts.length <= 12 &&
      parts.every((part) => /^[A-Za-z0-9._-]{1,128}$/.test(part) && ![".", ".."].includes(part)),
  );
  assert.ok(["fixture.json", "e2-fixture.json"].includes(path) || parts[0] === "artifacts");
  return path;
}

export function captureStateFiles(stateRoot, owner) {
  const files = [];
  let bytes = 0;
  function visit(path) {
    const absolute = join(stateRoot, safePath(path));
    const stat = lstatSync(absolute);
    assert.equal(stat.uid, owner);
    if (stat.isDirectory()) {
      assert.equal(stat.mode & 0o777, 0o700);
      for (const name of readdirSync(absolute).sort()) visit(`${path}/${name}`);
    } else {
      assert.ok(stat.isFile() && stat.nlink === 1 && (stat.mode & 0o777) === 0o600);
      assert.ok(stat.size <= maxFile && files.length < maxFiles);
      bytes += stat.size;
      assert.ok(bytes <= maxArchive / 2);
      const content = readFileSync(absolute);
      files.push({ path, sha256: digest(content), content: content.toString("base64") });
    }
  }
  for (const path of ["artifacts", "e2-fixture.json", "fixture.json"]) visit(path);
  return files;
}

export function restoreStateFiles(stateRoot, files, { uid, gid }) {
  assert.ok(Array.isArray(files) && files.length > 2 && files.length <= maxFiles);
  assert.equal(new Set(files.map(({ path }) => safePath(path))).size, files.length);
  let bytes = 0;
  const directories = new Set([stateRoot]);
  for (const file of files) {
    const path = join(stateRoot, file.path);
    const content = Buffer.from(file.content, "base64");
    assert.ok(content.length <= maxFile && content.toString("base64") === file.content);
    bytes += content.length;
    assert.ok(bytes <= maxArchive / 2);
    assert.equal(digest(content), file.sha256);
    const missing = [];
    for (let dir = dirname(path); !directories.has(dir); dir = dirname(dir)) missing.push(dir);
    for (const dir of missing.reverse()) {
      mkdirSync(dir, { mode: 0o700 });
      chownSync(dir, uid, gid);
      directories.add(dir);
    }
    writeFileSync(path, content, { mode: 0o600, flag: "wx" });
    chownSync(path, uid, gid);
  }
}

export function readOciInput() {
  const maxInput = Math.ceil((maxArchive * 4) / 3) + 65536;
  const chunks = [];
  let bytes = 0;
  const buffer = Buffer.alloc(16384);
  while (bytes <= maxInput) {
    const length = readSync(0, buffer, 0, buffer.length, null);
    assert.ok(length > 0);
    const chunk = buffer.subarray(0, length);
    const newline = chunk.indexOf(10);
    const frame = newline < 0 ? chunk : chunk.subarray(0, newline);
    bytes += frame.length;
    assert.ok(bytes <= maxInput);
    chunks.push(Buffer.from(frame));
    if (newline >= 0) {
      assert.equal(newline, length - 1);
      return JSON.parse(Buffer.concat(chunks, bytes).toString("utf8"));
    }
  }
  assert.fail("Transfert OCI hors borne.");
}
