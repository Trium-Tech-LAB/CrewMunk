import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { sealArchive, unsealArchive } from "./archive-crypto.mjs";
import { attestOciArchive, restoreStateFiles, verifyOciArchive } from "./oci-backup-data.mjs";

test("lie les octets chiffrés au commit, à la capture et à l’image OCI", () => {
  const key = randomBytes(32);
  const anchor = {
    commit: "1".repeat(40),
    captureId: randomUUID(),
    imageDigest: `sha256:${"2".repeat(64)}`,
  };
  const archive = sealArchive({ version: 1, candidate: "synthetic" }, key);
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const authority = {
    ...attestOciArchive(anchor, archive, privateKey),
    publicKey: publicKey.export({ format: "pem", type: "spki" }),
  };
  const manifest = verifyOciArchive(anchor, archive, authority);
  assert.equal(manifest.archive.bytes, archive.length);
  assert.deepEqual(unsealArchive(archive, key), { version: 1, candidate: "synthetic" });
  assert.throws(() => unsealArchive(archive, randomBytes(32)));
  assert.throws(() => verifyOciArchive({ ...anchor, captureId: randomUUID() }, archive, authority));
  assert.throws(() => verifyOciArchive({ ...anchor, commit: "0".repeat(40) }, archive, authority));
  assert.throws(() =>
    verifyOciArchive({ ...anchor, imageDigest: `sha256:${"3".repeat(64)}` }, archive, authority),
  );
  const altered = Buffer.from(archive);
  altered[altered.length - 1] ^= 1;
  assert.throws(() => verifyOciArchive(anchor, altered, authority));
  assert.throws(() =>
    verifyOciArchive(anchor, archive, {
      ...authority,
      publicKey: generateKeyPairSync("ed25519").publicKey.export({ format: "pem", type: "spki" }),
    }),
  );
});

test("refuse chemins sortants, doublons et contexte source avant toute écriture", () => {
  const root = mkdtempSync(join(tmpdir(), "crewmunk-e8-oci-test-"));
  const id = { uid: process.getuid(), gid: process.getgid() };
  try {
    for (const path of ["../hors", "artifacts/../../hors", "/hors", "context.json"]) {
      assert.throws(() =>
        restoreStateFiles(
          root,
          [{ path: "fixture.json" }, { path: "e2-fixture.json" }, { path }],
          id,
        ),
      );
    }
    assert.throws(() =>
      restoreStateFiles(
        root,
        [{ path: "fixture.json" }, { path: "e2-fixture.json" }, { path: "fixture.json" }],
        id,
      ),
    );
    assert.deepEqual(readdirSync(root), []);
  } finally {
    rmSync(root, { recursive: true });
  }
});
