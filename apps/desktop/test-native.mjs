// Runs the native tests (`pnpm test:native`) with LOCAL/SYNTHETIC updater vectors: a minisign key
// pair made in memory, as `tauri signer` makes one, and a package signed for one version, with its
// tampered, truncated and mis-signed variants. Only public material and signatures are written, in
// a private temporary directory removed afterwards; the secret key never leaves this process.
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const b64 = (bytes) => Buffer.from(bytes).toString("base64");

function minisignKey() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const id = randomBytes(8);
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const text = `untrusted comment: minisign public key: ${id.toString("hex").toUpperCase()}\n${b64(Buffer.concat([Buffer.from("Ed"), id, raw]))}\n`;
  // The updater's `pubkey` and an update's `signature` are the base64 of minisign's text files.
  return { privateKey, id, pubkey: b64(text) };
}

// A prehashed ("ED") minisign signature with its trusted comment, as `tauri signer sign` writes it.
function signature(key, bytes, version) {
  const signed = sign(null, createHash("blake2b512").update(bytes).digest(), key.privateKey);
  const comment = `timestamp:${Math.floor(Date.now() / 1000)}\tfile:Crewmunk.app.tar.gz${version ? `\tversion:${version}` : ""}`;
  const global = sign(null, Buffer.concat([signed, Buffer.from(comment)]), key.privateKey);
  return b64(
    `untrusted comment: signature from tauri secret key\n${b64(Buffer.concat([Buffer.from("ED"), key.id, signed]))}\ntrusted comment: ${comment}\n${b64(global)}\n`,
  );
}

const trusted = minisignKey();
const other = minisignKey();
const version = "99.0.0";
const pkg = randomBytes(4096);
const tampered = Buffer.from(pkg);
tampered[100] ^= 1;
const vectors = {
  pubkey: trusted.pubkey,
  version,
  package: pkg.toString("hex"),
  tampered: tampered.toString("hex"),
  truncated: pkg.subarray(0, 2048).toString("hex"),
  signatures: {
    good: signature(trusted, pkg, version),
    otherVersion: signature(trusted, pkg, "98.0.0"),
    unversioned: signature(trusted, pkg),
    otherKey: signature(other, pkg, version),
  },
};

const dir = mkdtempSync(join(tmpdir(), "crewmunk-updater-vectors-"));
try {
  writeFileSync(join(dir, "vectors.json"), JSON.stringify(vectors), { mode: 0o600 });
  const run = spawnSync(
    "cargo",
    ["test", "--locked", "--manifest-path", join(here, "src-tauri/Cargo.toml")],
    {
      stdio: "inherit",
      env: { ...process.env, CREWMUNK_UPDATE_VECTORS: join(dir, "vectors.json") },
    },
  );
  process.exitCode = run.status ?? 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
