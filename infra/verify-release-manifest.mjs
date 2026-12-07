import { createHash, createPublicKey, verify } from "node:crypto";
import {
  constants,
  closeSync,
  fstatSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
} from "node:fs";
import { join } from "node:path";

import { verifyReleaseImages } from "./verify-oci-layout.mjs";

const commitPattern = /^[a-f0-9]{40}$/;
const sha256Pattern = /^[a-f0-9]{64}$/;
const versionPattern = /^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,63}$/;
const protocolPattern = /^[1-9][0-9]{0,3}$/;
const componentPattern = /^[a-z][a-z0-9-]{0,39}$/;
const imagePattern = /^sha256:[a-f0-9]{64}$/;
const migrationPattern = /^[0-9]{4}_[a-z0-9_]{1,90}\.sql$/;
const publicKeyPattern =
  /^-----BEGIN PUBLIC KEY-----\r?\n(?:[a-zA-Z0-9+/=]+\r?\n)+-----END PUBLIC KEY-----\r?\n?$/;

class VerificationError extends Error {}

function readBoundedFile(path, maximum, flags = 0) {
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | flags);
  try {
    const information = fstatSync(descriptor);
    if (!information.isFile() || information.size > maximum) {
      throw new VerificationError("Fichier de vérification hors limite.");
    }
    const bytes = Buffer.alloc(information.size + 1);
    const length = readSync(descriptor, bytes);
    if (length !== information.size) {
      throw new VerificationError("Impossible de lire un fichier de vérification stable.");
    }
    return bytes.subarray(0, length);
  } finally {
    closeSync(descriptor);
  }
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasFields(value, keys) {
  return (
    isRecord(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

function matches(value, pattern) {
  return typeof value === "string" && pattern.test(value);
}

function validManifest(value) {
  const fields = ["format", "commit", "images", "versions", "migrations"];
  const versions = ["platform", "schema", "api", "runner"];
  // v3 (P5) also signs the desktop protocol the release's API announces.
  const v3 = value?.format === "crewmunk-release/v3";
  if (value?.format === "crewmunk-release/v2" || v3) {
    fields.push("migrationJournalSha256");
    if (!matches(value.migrationJournalSha256, sha256Pattern)) return false;
    if (v3) {
      versions.push("desktopProtocol");
      if (!matches(value.versions?.desktopProtocol, protocolPattern)) return false;
    }
  } else if (value?.format !== "crewmunk-release/v1") {
    return false;
  }
  if (
    !hasFields(value, fields) ||
    !matches(value.commit, commitPattern) ||
    !isRecord(value.images) ||
    !hasFields(value.versions, versions) ||
    !Array.isArray(value.migrations)
  ) {
    return false;
  }

  const images = Object.entries(value.images);
  return (
    images.length > 0 &&
    images.every(
      ([component, digest]) => componentPattern.test(component) && matches(digest, imagePattern),
    ) &&
    Object.values(value.versions).every((version) => matches(version, versionPattern)) &&
    value.migrations.length > 0 &&
    value.migrations.every(
      (migration, index, migrations) =>
        hasFields(migration, ["file", "sha256"]) &&
        matches(migration.file, migrationPattern) &&
        matches(migration.sha256, sha256Pattern) &&
        (index === 0 || migrations[index - 1].file.slice(0, 4) < migration.file.slice(0, 4)),
    )
  );
}

function parseManifest(bytes) {
  let value;
  let encoded;
  try {
    encoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    value = JSON.parse(encoded);
    // Re-encoding rejects duplicate fields and ambiguous encodings.
    if (JSON.stringify(value) !== encoded || !validManifest(value)) throw new Error();
  } catch {
    throw new VerificationError("Format du manifeste invalide.");
  }
  return value;
}

function verifyMigrationFiles(directory, manifest) {
  const root = realpathSync(directory);
  const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  function readVerified(name, sha, limit) {
    const path = join(root, name);
    if (realpathSync(path) !== path) throw new Error();
    const bytes = readBoundedFile(path, limit, constants.O_NOFOLLOW);
    if (createHash("sha256").update(bytes).digest("hex") !== sha) throw new Error();
    return utf8.decode(bytes);
  }
  const journal = JSON.parse(
    readVerified("meta/_journal.json", manifest.migrationJournalSha256, 1024 * 1024),
  );
  if (
    journal?.version !== "7" ||
    journal.dialect !== "postgresql" ||
    !Array.isArray(journal.entries) ||
    journal.entries.length !== manifest.migrations.length
  )
    throw new Error();

  const files = readdirSync(root)
    .filter((name) => name.endsWith(".sql"))
    .sort();
  if (files.length !== manifest.migrations.length) throw new Error();
  for (const [index, migration] of manifest.migrations.entries()) {
    const entry = journal.entries[index];
    if (
      entry?.idx !== index ||
      entry.version !== journal.version ||
      !Number.isSafeInteger(entry.when) ||
      entry.when <= (index === 0 ? 0 : journal.entries[index - 1].when) ||
      typeof entry.breakpoints !== "boolean" ||
      `${entry.tag}.sql` !== migration.file ||
      files[index] !== migration.file
    )
      throw new Error();
    readVerified(migration.file, migration.sha256, 4 * 1024 * 1024);
  }
}

function loadPublicKey(path) {
  const pem = readBoundedFile(path, 4096).toString("utf8");
  try {
    const key = publicKeyPattern.test(pem) ? createPublicKey(pem) : null;
    if (key?.asymmetricKeyType !== "ed25519") throw new Error();
    return key;
  } catch {
    throw new VerificationError("Clé publique Ed25519 attendue.");
  }
}

try {
  const [manifestPath, signaturePath, publicKeyPath, expectedCommit, ...options] =
    process.argv.slice(2);
  if (expectedCommit === undefined || options.length % 2) {
    throw new VerificationError(
      "Commande attendue — node infra/verify-release-manifest.mjs manifeste.json signature.sig cle-publique.pem commit-attendu [--images dossier-oci] [--migrations dossier-sql]",
    );
  }
  const directories = new Map();
  for (let index = 0; index < options.length; index += 2) {
    const flag = options[index];
    const directory = options[index + 1];
    if (!["--images", "--migrations"].includes(flag) || !directory || directories.has(flag)) {
      throw new VerificationError("Options de vérification invalides.");
    }
    directories.set(flag, directory);
  }
  if (!commitPattern.test(expectedCommit)) {
    throw new VerificationError("Commit attendu invalide.");
  }

  const manifestBytes = readBoundedFile(manifestPath, 64 * 1024);
  const signature = readBoundedFile(signaturePath, 64);
  const publicKey = loadPublicKey(publicKeyPath);
  if (signature.length !== 64 || !verify(null, manifestBytes, publicKey, signature)) {
    throw new VerificationError("Signature Ed25519 invalide.");
  }
  const manifest = parseManifest(manifestBytes);
  if (manifest.commit !== expectedCommit) {
    throw new VerificationError("Commit attendu différent du commit signé.");
  }
  const images = directories.get("--images");
  if (images) {
    try {
      verifyReleaseImages(images, manifest.images);
    } catch {
      throw new VerificationError(
        "Les images OCI locales ne correspondent pas au manifeste signé.",
      );
    }
  }
  const migrations = directories.get("--migrations");
  if (migrations) {
    if (manifest.format === "crewmunk-release/v1") {
      throw new VerificationError("Un journal signé de migrations est requis (manifeste v2).");
    }
    try {
      verifyMigrationFiles(migrations, manifest);
    } catch {
      throw new VerificationError(
        "Les migrations locales ne correspondent pas au manifeste signé.",
      );
    }
  }
  process.stdout.write(manifestBytes);
} catch (error) {
  console.error(
    error instanceof VerificationError ? error.message : "Vérification du manifeste impossible.",
  );
  process.exitCode = 1;
}
