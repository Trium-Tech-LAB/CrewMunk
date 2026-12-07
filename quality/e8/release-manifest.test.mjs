import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const verifier = fileURLToPath(new URL("../../infra/verify-release-manifest.mjs", import.meta.url));
const commit = "a".repeat(40);
const manifest = {
  format: "crewmunk-release/v1",
  commit,
  images: { api: `sha256:${"b".repeat(64)}` },
  versions: { platform: "1.2.0", schema: "14", api: "1", runner: "2.3.0" },
  migrations: [
    { file: "0013_scope_workflow_capability_authority.sql", sha256: "c".repeat(64) },
    { file: "0014_document_workflow.sql", sha256: "d".repeat(64) },
  ],
};
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const trustedKey = publicKey.export({ format: "pem", type: "spki" });
const encode = (value) => Buffer.from(JSON.stringify(value));

function verifyFixture(
  context,
  {
    bytes = encode(manifest),
    signature = sign(null, bytes, privateKey),
    key = trustedKey,
    expected = commit,
    imagesPath,
    migrationsPath,
  } = {},
) {
  const directory = mkdtempSync(join(tmpdir(), "crewmunk-e8-manifest-"));
  context.after(() => rmSync(directory, { recursive: true }));
  const manifestFile = join(directory, "release.json");
  const signatureFile = join(directory, "release.sig");
  const keyFile = join(directory, "release.pub");
  writeFileSync(manifestFile, bytes);
  writeFileSync(signatureFile, signature);
  writeFileSync(keyFile, key);
  const args = [verifier, manifestFile, signatureFile, keyFile, expected];
  if (imagesPath) args.push("--images", imagesPath);
  if (migrationsPath) args.push("--migrations", migrationsPath);
  return spawnSync(process.execPath, args, { encoding: "utf8", timeout: 5000 });
}

function assertRefused(result, reason) {
  assert.equal(result.error, undefined);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, reason);
}

test("rend le manifeste signé pour le commit explicitement attendu", (context) => {
  const result = verifyFixture(context);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, JSON.stringify(manifest));
});

test("refuse un digest modifié après signature", (context) => {
  const signature = sign(null, encode(manifest), privateKey);
  const bytes = encode({ ...manifest, images: { api: `sha256:${"e".repeat(64)}` } });
  assertRefused(verifyFixture(context, { bytes, signature }), /Signature Ed25519 invalide/);
});

test("refuse une signature portant sur un commit différent du commit attendu", (context) => {
  assertRefused(verifyFixture(context, { expected: "f".repeat(40) }), /Commit attendu différent/);
});

test("refuse une clé publique de confiance différente", (context) => {
  const other = generateKeyPairSync("ed25519").publicKey.export({ format: "pem", type: "spki" });
  assertRefused(verifyFixture(context, { key: other }), /Signature Ed25519 invalide/);
});

test("refuse une clé qui ne peut pas vérifier Ed25519", (context) => {
  const key = generateKeyPairSync("x25519").publicKey.export({ format: "pem", type: "spki" });
  assertRefused(verifyFixture(context, { key }), /Clé publique Ed25519 attendue/);
});

test("refuse une signature au format incorrect", (context) => {
  assertRefused(
    verifyFixture(context, { signature: Buffer.alloc(63) }),
    /Signature Ed25519 invalide/,
  );
});

test("refuse un champ en double même dans un document signé", (context) => {
  const bytes = Buffer.from(JSON.stringify(manifest).replace('"commit":', '"commit":"","commit":'));
  assertRefused(verifyFixture(context, { bytes }), /Format du manifeste invalide/);
});

test("refuse les manifestes signés dont la structure est incomplète ou ambiguë", (context) => {
  for (const malformed of [
    { ...manifest, unexpected: true },
    { ...manifest, commit: commit.slice(0, 7) },
    { ...manifest, images: { api: "latest" } },
    { ...manifest, images: {} },
    { ...manifest, images: { api: [manifest.images.api] } },
    { ...manifest, versions: { platform: "1.2.0", schema: "14", api: "1" } },
    { ...manifest, migrations: [] },
    { ...manifest, migrations: [...manifest.migrations].reverse() },
    { ...manifest, migrations: [manifest.migrations[0], manifest.migrations[0]] },
    { ...manifest, migrations: [{ file: "0014_document_workflow.sql", sha256: "court" }] },
    {
      ...manifest,
      migrations: [{ file: "../0014_document_workflow.sql", sha256: "d".repeat(64) }],
    },
  ]) {
    assertRefused(
      verifyFixture(context, { bytes: encode(malformed) }),
      /Format du manifeste invalide/,
    );
  }
});

const configType = "application/vnd.oci.image.config.v1+json";
const manifestType = "application/vnd.oci.image.manifest.v1+json";
const indexType = "application/vnd.oci.image.index.v1+json";
const ociRefusal = /images OCI locales ne correspondent pas/;

function imageFixture(context, component, root = mkdtempSync(join(tmpdir(), "crewmunk-e8-oci-"))) {
  if (component === "api") context.after(() => rmSync(root, { recursive: true }));
  const layout = join(root, component);
  const blobs = join(layout, "blobs", "sha256");
  mkdirSync(blobs, { recursive: true });
  const descriptor = (mediaType, bytes) => {
    const hash = createHash("sha256").update(bytes).digest("hex");
    writeFileSync(join(blobs, hash), bytes, { flag: "wx" });
    return { mediaType, digest: `sha256:${hash}`, size: bytes.length };
  };
  // A valid empty tar archive contains two zero-filled 512-byte blocks.
  const layer = descriptor("application/vnd.oci.image.layer.v1.tar", Buffer.alloc(1024));
  const config = descriptor(
    configType,
    encode({
      os: "linux",
      architecture: "arm64",
      rootfs: { type: "layers", diff_ids: [layer.digest] },
    }),
  );
  const image = descriptor(
    manifestType,
    encode({
      schemaVersion: 2,
      mediaType: manifestType,
      config,
      layers: [layer],
    }),
  );
  const index = descriptor(
    indexType,
    encode({
      schemaVersion: 2,
      mediaType: indexType,
      manifests: [{ ...image, platform: { os: "linux", architecture: "arm64" } }],
    }),
  );
  writeFileSync(join(layout, "oci-layout"), encode({ imageLayoutVersion: "1.0.0" }));
  const indexPath = join(layout, "index.json");
  const setIndex = (...manifests) =>
    writeFileSync(indexPath, encode({ schemaVersion: 2, manifests }));
  setIndex(index);
  return {
    root,
    index,
    image,
    setIndex,
    descriptor,
    layerPath: join(blobs, layer.digest.slice(7)),
  };
}

function verifyImages(context, fixtures, override = {}) {
  const images = Object.fromEntries(
    fixtures.map(({ component, fixture }) => [component, fixture.index.digest]),
  );
  return verifyFixture(context, {
    bytes: encode({ ...manifest, images: { ...images, ...override } }),
    imagesPath: fixtures[0].fixture.root,
  });
}

test("vérifie les octets de deux composants OCI épinglés, dont un index d’image", (context) => {
  const api = imageFixture(context, "api");
  const worker = imageFixture(context, "worker", api.root);
  worker.setIndex(worker.image);
  const result = verifyImages(context, [
    { component: "api", fixture: api },
    { component: "worker", fixture: { ...worker, index: worker.image } },
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).images, {
    api: api.index.digest,
    worker: worker.image.digest,
  });
});

test("refuse une couche qui possède le bon nom et la bonne longueur mais des octets altérés", (context) => {
  const fixture = imageFixture(context, "api");
  writeFileSync(fixture.layerPath, Buffer.alloc(1024, 1));
  assertRefused(verifyImages(context, [{ component: "api", fixture }]), ociRefusal);
});

test("refuse une couche manquante puis son remplacement par un lien symbolique", (context) => {
  const fixture = imageFixture(context, "api");
  const detached = join(fixture.root, "couche-detachee");
  renameSync(fixture.layerPath, detached);
  assertRefused(verifyImages(context, [{ component: "api", fixture }]), ociRefusal);
  symlinkSync(detached, fixture.layerPath);
  assertRefused(verifyImages(context, [{ component: "api", fixture }]), ociRefusal);
});

test("refuse un index qui ne pointe pas vers le digest signé ou indique une taille divergente", (context) => {
  const fixture = imageFixture(context, "api");
  fixture.setIndex(fixture.image);
  assertRefused(verifyImages(context, [{ component: "api", fixture }]), ociRefusal);
  fixture.setIndex({ ...fixture.index, size: fixture.index.size + 1 });
  assertRefused(verifyImages(context, [{ component: "api", fixture }]), ociRefusal);
});

test("exige les octets de tous les composants signés", (context) => {
  const fixture = imageFixture(context, "api");
  assertRefused(
    verifyImages(context, [{ component: "api", fixture }], { worker: fixture.index.digest }),
    ociRefusal,
  );
});

test("borne la somme des métadonnées vérifiées d’un composant", (context) => {
  const fixture = imageFixture(context, "api");
  const config = fixture.descriptor(
    configType,
    encode({
      os: "linux",
      architecture: "arm64",
      rootfs: { type: "layers", diff_ids: [] },
    }),
  );
  const paddedAnnotation = "a".repeat(1_950_000);
  const manifests = Array.from({ length: 9 }, (_, index) =>
    fixture.descriptor(
      manifestType,
      encode({
        schemaVersion: 2,
        config,
        layers: [],
        annotations: { "example.invalid/test": paddedAnnotation + index },
      }),
    ),
  );
  const index = fixture.descriptor(indexType, encode({ schemaVersion: 2, manifests }));
  fixture.setIndex(index);
  assertRefused(
    verifyImages(context, [{ component: "api", fixture: { ...fixture, index } }]),
    ociRefusal,
  );
});

const migrationRoot = fileURLToPath(new URL("../../packages/db/migrations/", import.meta.url));
const migrationRefusal = /migrations locales ne correspondent pas/;

function migrationFixture(context) {
  const root = mkdtempSync(join(tmpdir(), "crewmunk-e8-migrations-"));
  context.after(() => rmSync(root, { recursive: true }));
  mkdirSync(join(root, "meta"));
  const journalPath = join(root, "meta", "_journal.json");
  const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
  let journal = readFileSync(join(migrationRoot, "meta", "_journal.json"));
  writeFileSync(journalPath, journal);
  const filenames = JSON.parse(journal).entries.map(({ tag }) => `${tag}.sql`);
  const migrations = filenames.map((file) => {
    const bytes = readFileSync(join(migrationRoot, file));
    writeFileSync(join(root, file), bytes, { flag: "wx" });
    return { file, sha256: sha256(bytes) };
  });

  return {
    root,
    journalPath,
    filenames,
    setJournal(value) {
      journal = encode(value);
      writeFileSync(journalPath, journal);
    },
    signed(overrides = {}) {
      return encode({
        ...manifest,
        ...overrides,
        format: "crewmunk-release/v2",
        migrations,
        migrationJournalSha256: sha256(journal),
      });
    },
  };
}

test("vérifie ensemble layout OCI, journal et SQL réels du dépôt", (context) => {
  const migrations = migrationFixture(context);
  const api = imageFixture(context, "api");
  const bytes = migrations.signed({ images: { api: api.index.digest } });
  const result = verifyFixture(context, {
    bytes,
    imagesPath: api.root,
    migrationsPath: migrations.root,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, bytes.toString("utf8"));
});

test("le contrôle des migrations exige un journal couvert par le format signé v2", (context) => {
  const migrations = migrationFixture(context);
  assertRefused(
    verifyFixture(context, { migrationsPath: migrations.root }),
    /journal signé de migrations est requis/,
  );
  const bytes = encode({ ...manifest, format: "crewmunk-release/v2" });
  assertRefused(verifyFixture(context, { bytes }), /Format du manifeste invalide/);
});

test("refuse un horodatage Drizzle modifié après signature à SQL identique", (context) => {
  const migrations = migrationFixture(context);
  const bytes = migrations.signed();
  const journal = JSON.parse(readFileSync(migrations.journalPath));
  journal.entries[0].when += 1;
  migrations.setJournal(journal);
  assertRefused(
    verifyFixture(context, { bytes, migrationsPath: migrations.root }),
    migrationRefusal,
  );
});

test("refuse un journal concordant avec sa signature mais hors ordre effectif", (context) => {
  const migrations = migrationFixture(context);
  const journal = JSON.parse(readFileSync(migrations.journalPath));
  journal.entries[1].when = journal.entries[0].when;
  migrations.setJournal(journal);
  const bytes = migrations.signed();
  assertRefused(
    verifyFixture(context, { bytes, migrationsPath: migrations.root }),
    migrationRefusal,
  );
});

test("refuse une migration SQL altérée avec journal intact", (context) => {
  const migrations = migrationFixture(context);
  const bytes = migrations.signed();
  const file = join(migrations.root, migrations.filenames.at(-1));
  const original = readFileSync(file);
  original[0] ^= 1;
  writeFileSync(file, original);
  assertRefused(
    verifyFixture(context, { bytes, migrationsPath: migrations.root }),
    migrationRefusal,
  );
});

test("refuse une migration manquante, un lien de substitution et un SQL non déclaré", (context) => {
  const migrations = migrationFixture(context);
  const bytes = migrations.signed();
  const source = join(migrations.root, migrations.filenames[0]);
  const renamed = join(migrations.root, "sql-deplace");
  renameSync(source, renamed);
  const check = () =>
    assertRefused(
      verifyFixture(context, { bytes, migrationsPath: migrations.root }),
      migrationRefusal,
    );
  check();
  symlinkSync(renamed, source);
  check();
  rmSync(source);
  renameSync(renamed, source);
  writeFileSync(join(migrations.root, "9999_retouche.sql"), "SELECT 1;");
  check();
});

// P5 (R10): v3 also signs the desktop protocol the release's API serves, so an update that would
// lock out the installed desktop clients is refused from signed data, before any change.
const v3 = (signed, versions) => {
  const { format: _format, ...rest } = JSON.parse(signed);
  return encode({ format: "crewmunk-release/v3", ...rest, versions });
};

test("P5 : le format v3 signe le protocole desktop et garde le contrôle des migrations", (context) => {
  const migrations = migrationFixture(context);
  const bytes = v3(migrations.signed(), { ...manifest.versions, desktopProtocol: "1" });
  const result = verifyFixture(context, { bytes, migrationsPath: migrations.root });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, bytes.toString("utf8"));
});

test("P5 : refuse un v3 sans protocole desktop valide et un v2 qui en déclare un", (context) => {
  const migrations = migrationFixture(context);
  const signed = migrations.signed();
  for (const versions of [
    manifest.versions,
    { ...manifest.versions, desktopProtocol: "" },
    { ...manifest.versions, desktopProtocol: "1.0" },
    { ...manifest.versions, desktopProtocol: 1 },
  ])
    assertRefused(verifyFixture(context, { bytes: v3(signed, versions) }), /Format du manifeste/);
  const v2 = encode({
    ...JSON.parse(signed),
    versions: { ...manifest.versions, desktopProtocol: "1" },
  });
  assertRefused(verifyFixture(context, { bytes: v2 }), /Format du manifeste invalide/);
});
