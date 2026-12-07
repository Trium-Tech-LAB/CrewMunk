import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { LinuxCleanupFailure, finishLinuxProbe } from "./backup-handoff-linux.mjs";
import {
  readBackupHandoff,
  signBackupHandoff,
  verifyBackupHandoff,
  writePrivateFile,
} from "./backup-handoff.mjs";

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

function makeHandoff(keyPair = generateKeyPairSync("ed25519")) {
  const archive = Buffer.from(`Archive opaque de recette ${randomUUID()}`);
  const registry = Buffer.from(
    JSON.stringify({
      archiveSha256: digest(archive),
      fileId: randomUUID(),
      conversationId: randomUUID(),
    }),
  );
  const captureId = randomUUID();
  const signed = signBackupHandoff({ captureId, archive, registry, key: keyPair.privateKey });
  return {
    ...signed,
    captureId,
    archive,
    registry,
    publicKey: keyPair.publicKey.export({ type: "spki", format: "pem" }),
  };
}

test("le manifeste signé désigne exactement les deux fichiers conservés", () => {
  const transfer = makeHandoff();
  assert.deepEqual(verifyBackupHandoff(transfer), {
    format: "crewmunk-backup-handoff/v1",
    captureId: transfer.captureId,
    archive: { bytes: transfer.archive.length, sha256: digest(transfer.archive) },
    registry: { bytes: transfer.registry.length, sha256: digest(transfer.registry) },
  });
});

test("une autre capture bien signée avec la même autorité reste refusée", () => {
  const key = generateKeyPairSync("ed25519");
  const expected = makeHandoff(key);
  const substitute = makeHandoff(key);
  assert.throws(() => verifyBackupHandoff({ ...substitute, captureId: expected.captureId }));
});

test("les octets attendus, la signature et la clé publique sont tous vérifiés", () => {
  const transfer = makeHandoff();
  for (const field of ["archive", "registry", "manifest", "signature"]) {
    const changed = Buffer.from(transfer[field]);
    changed[changed.length - 1] ^= 1;
    assert.throws(() => verifyBackupHandoff({ ...transfer, [field]: changed }));
  }
  assert.throws(() =>
    verifyBackupHandoff({ ...transfer, archive: transfer.archive.subarray(0, -1) }),
  );
  assert.throws(() => verifyBackupHandoff({ ...transfer, publicKey: makeHandoff().publicKey }));
});

test("une signature valide ne couvre ni registre d’une autre archive ni format inconnu", () => {
  const keyPair = generateKeyPairSync("ed25519");
  const transfer = makeHandoff(keyPair);
  const otherRegistry = makeHandoff(keyPair).registry;
  for (const change of [
    { format: "crewmunk-backup-handoff/v99" },
    { registry: { bytes: otherRegistry.length, sha256: digest(otherRegistry) } },
  ]) {
    const manifest = Buffer.from(JSON.stringify({ ...JSON.parse(transfer.manifest), ...change }));
    assert.throws(() =>
      verifyBackupHandoff({
        ...transfer,
        registry: change.registry ? otherRegistry : transfer.registry,
        manifest,
        signature: sign(null, manifest, keyPair.privateKey),
      }),
    );
  }
});

test("un manifeste signé exige l’encodage canonique exact", () => {
  const keyPair = generateKeyPairSync("ed25519");
  const transfer = makeHandoff(keyPair);
  for (const manifest of [
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), transfer.manifest]),
    Buffer.from(transfer.manifest.toString().replace("{", '{"format":"détourné",')),
    Buffer.from(
      JSON.stringify({ captureId: transfer.captureId, ...JSON.parse(transfer.manifest) }),
    ),
  ]) {
    assert.throws(() =>
      verifyBackupHandoff({
        ...transfer,
        manifest,
        signature: sign(null, manifest, keyPair.privateKey),
      }),
    );
  }
});

test("un incident invité n’empêche ni le nettoyage de l’alias ni le contrôle moteur", () => {
  const guestId = "invité-de-recette";
  const alias = "127.0.0.1:0/invite:local";
  const observed = [];
  assert.throws(
    () =>
      finishLinuxProbe(guestId, alias, {
        guest() {
          throw new Error("détail natif privé");
        },
        alias() {
          observed.push("alias");
        },
        engine() {
          observed.push("engine");
          throw new Error("autre détail natif privé");
        },
      }),
    (error) => {
      assert.ok(error instanceof LinuxCleanupFailure);
      assert.deepEqual(error.recovery, {
        guestId,
        localImageAlias: alias,
        failedChecks: ["guest", "engine"],
      });
      assert.equal(error.message, "Nettoyage du banc Linux incomplet.");
      return true;
    },
  );
  assert.deepEqual(observed, ["alias", "engine"]);
});

test("un processus autonome vérifie le transfert sans IPC, avec la confiance fournie séparément", (context) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "crewmunk-e8-handoff-test-")));
  context.after(() => rmSync(root, { recursive: true }));
  const transport = join(root, "transport");
  const trust = join(root, "trust");
  mkdirSync(transport, { mode: 0o700 });
  mkdirSync(trust, { mode: 0o700 });
  const item = makeHandoff();
  const paths = {
    publicKey: join(trust, "public.pem"),
    manifest: join(transport, "manifest.json"),
    signature: join(transport, "manifest.sig"),
    archive: join(transport, "backup.gcm"),
    registry: join(transport, "withdrawals.json"),
  };
  for (const [field, path] of Object.entries(paths))
    writePrivateFile(path, Buffer.from(item[field]), 4096);
  const args = [item.captureId, ...Object.values(paths)];
  const cli = fileURLToPath(new URL("backup-handoff.mjs", import.meta.url));
  const run = (...input) =>
    spawnSync(process.execPath, [cli, ...input], {
      cwd: root,
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "pipe"],
    });
  const verified = run(...args);
  assert.equal(verified.status, 0);
  assert.deepEqual(JSON.parse(verified.stdout), { status: "PASS", ...verifyBackupHandoff(item) });
  const otherKeyPath = join(transport, "public.pem");
  writePrivateFile(otherKeyPath, Buffer.from(item.publicKey), 4096);
  assert.throws(() => readBackupHandoff(item.captureId, otherKeyPath, ...args.slice(2)));
  assert.equal(run(item.captureId, otherKeyPath, ...args.slice(2)).status, 1);
  rmSync(paths.registry);
  assert.equal(run(...args).status, 1);
});

test("le vérificateur peut être chargé en mémoire sans fichiers importés du dépôt", () => {
  const item = makeHandoff();
  const module = readFileSync(new URL("backup-handoff.mjs", import.meta.url)).toString("base64");
  const program = `
    import { readFileSync } from "node:fs";
    const { verifyBackupHandoff } = await import("data:text/javascript;base64,${module}");
    const { archive, registry, manifest, signature } = JSON.parse(readFileSync(0, "utf8"));
    const [captureId, publicKey] = process.argv.slice(1);
    console.log(JSON.stringify(verifyBackupHandoff({
      captureId, publicKey,
      archive: Buffer.from(archive, "base64"),
      registry: Buffer.from(registry, "base64"),
      manifest: Buffer.from(manifest, "base64"),
      signature: Buffer.from(signature, "base64"),
    })));
  `;
  const bytes = Object.fromEntries(
    ["archive", "registry", "manifest", "signature"].map((name) => [
      name,
      item[name].toString("base64"),
    ]),
  );
  const verified = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", program, "--", item.captureId, item.publicKey],
    {
      input: JSON.stringify(bytes),
      encoding: "utf8",
      timeout: 5000,
    },
  );
  assert.equal(verified.status, 0);
  assert.deepEqual(JSON.parse(verified.stdout), verifyBackupHandoff(item));
});
