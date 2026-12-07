import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, createPublicKey, sign, verify } from "node:crypto";
import {
  constants,
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { privateDirectory, readPrivateFile } from "./backup-handoff.mjs";

const intentFile = "switch-intent.json";
const signatureFile = "switch-intent.sig";
const format = "crewmunk-host-switch-intent/v1";
const installer = fileURLToPath(new URL("../../infra/install-host-release.mjs", import.meta.url));
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const exists = (path) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

function ownedDirectory(directory) {
  const metadata = lstatSync(directory);
  assert.ok(metadata.isDirectory() && metadata.uid === process.getuid());
  assert.equal(metadata.mode & 0o7777, 0o700);
  assert.equal(realpathSync(directory), directory);
}

function syncDirectory(directory) {
  const fd = openSync(directory, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function writeDurableFile(file, bytes) {
  privateDirectory(file);
  const fd = openSync(
    file,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    writeFileSync(fd, bytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function releaseIdentity({ commit, hostSha256 }) {
  assert.match(commit, /^[a-f0-9]{40}$/);
  assert.match(hostSha256, /^[a-f0-9]{64}$/);
  return { commit, hostSha256 };
}

function switchIntent(initial, update) {
  const from = releaseIdentity(initial);
  const to = releaseIdentity(update);
  assert.notEqual(from.commit, to.commit);
  assert.notEqual(from.hostSha256, to.hostSha256);
  return { format, from, to };
}

export function writeSwitchIntent(root, initial, update, key) {
  ownedDirectory(root);
  assert.equal(key.asymmetricKeyType, "ed25519");
  const bytes = Buffer.from(JSON.stringify(switchIntent(initial, update)));
  writeDurableFile(join(root, intentFile), bytes);
  writeDurableFile(join(root, signatureFile), sign(null, bytes, key));
  syncDirectory(root);
  return digest(bytes);
}

export function loadSwitch(root) {
  ownedDirectory(root);
  const trust = join(root, "recipe-public.pem");
  const key = createPublicKey(readPrivateFile(trust, 4096));
  const bytes = readPrivateFile(join(root, intentFile), 512);
  const signature = readPrivateFile(join(root, signatureFile), 64);
  assert.equal(key.asymmetricKeyType, "ed25519");
  assert.equal(signature.length, 64);
  assert.ok(verify(null, bytes, key, signature));
  const { from, to } = JSON.parse(bytes);
  const intent = switchIntent(from, to);
  assert.ok(bytes.equals(Buffer.from(JSON.stringify(intent))));
  return {
    trust,
    active: join(root, "installed"),
    from: {
      ...intent.from,
      package: join(root, "package-initial"),
      slot: join(root, "slot-initial"),
    },
    to: { ...intent.to, package: join(root, "package-update"), slot: join(root, "slot-update") },
    intentSha256: digest(bytes),
  };
}

export function assertInstalled(release, location, trust, { staging = false } = {}) {
  ownedDirectory(location);
  const output = execFileSync(
    process.execPath,
    [
      installer,
      release.package,
      trust,
      release.commit,
      location,
      "--verify-only",
      ...(staging ? ["--staging"] : []),
    ],
    { encoding: "utf8", stdio: "pipe", timeout: 10_000, maxBuffer: 4096 },
  );
  const observed = JSON.parse(output);
  assert.equal(observed.status, "unchanged");
  assert.equal(observed.commit, release.commit);
  assert.equal(observed.hostSha256, release.hostSha256);
  if (staging) assert.equal(observed.profile, "staging");
  return observed;
}

export function switchInstalledSlots(active, previousSlot, nextSlot, afterDetach) {
  if (previousSlot) {
    assert.equal(exists(previousSlot), false);
    renameSync(active, previousSlot);
  }
  try {
    if (previousSlot) afterDetach?.();
    assert.equal(exists(active), false);
    renameSync(nextSlot, active);
  } catch (error) {
    if (previousSlot && !exists(active)) renameSync(previousSlot, active);
    throw error;
  }
}

function interruptSwitch(root) {
  const { from, to, active, trust } = loadSwitch(root);
  assert.equal(exists(from.slot), false);
  assertInstalled(from, active, trust);
  assertInstalled(to, to.slot, trust);
  switchInstalledSlots(active, from.slot, to.slot, () => {
    syncDirectory(root);
    writeSync(1, "release-initiale-deplacee\n");
    // The second operation never runs without authorization from the parent process.
    const permission = Buffer.alloc(1);
    assert.equal(readSync(0, permission, 0, 1, null), 1);
    assert.equal(permission[0], 0x2b);
  });
}

function recoverSwitch(root) {
  const { from, to, active, trust, intentSha256 } = loadSwitch(root);
  const activeExists = exists(active);
  assert.equal(exists(from.slot), !activeExists);
  assertInstalled(to, to.slot, trust);
  assertInstalled(from, activeExists ? active : from.slot, trust);
  if (!activeExists) {
    assert.equal(exists(active), false);
    renameSync(from.slot, active);
    syncDirectory(root);
    assertInstalled(from, active, trust);
  }
  return {
    status: activeExists ? "unchanged" : "restored",
    commit: from.commit,
    hostSha256: from.hostSha256,
    intentSha256,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [mode, root, ...extra] = process.argv.slice(2);
    assert.equal(extra.length, 0);
    if (mode === "--interrupt") interruptSwitch(root);
    else {
      assert.equal(mode, "--recover");
      console.log(JSON.stringify(recoverSwitch(root)));
    }
  } catch {
    console.error("Reprise de bascule refusée.");
    process.exitCode = 1;
  }
}
