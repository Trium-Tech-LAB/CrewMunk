import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  ROOT,
  createCommandRunner,
  createPostgresResource,
  environmentFor,
  resourceNames,
} from "./run.mjs";

const image =
  "docker.io/library/postgres@sha256:41fc5342eefba6cc2ccda736aaf034bbbb7c3df0fdb81516eba1ba33f360162c";
const reset = (root) =>
  spawnSync(process.execPath, [path.join(ROOT, "quality/e2/run.mjs"), "reset"], {
    cwd: ROOT,
    env: { ...environmentFor("base", {}), CREWMUNK_E2_STATE_ROOT: root },
    encoding: "utf8",
    timeout: 60000,
  });

test(
  "reset natif refuse volume étranger et PG actif puis supprime sa seule recette partielle arrêtée sans schéma",
  { timeout: 120000 },
  async () => {
    const runId = randomUUID();
    const evidence = path.join(
      ROOT,
      "implementation/evidence/e2-local/lifecycle-integration/reset-native",
      runId,
    );
    mkdirSync(evidence, { recursive: true, mode: 0o700 });
    const stateRoot = realpathSync(mkdtempSync(path.join(tmpdir(), "crewmunk-e2-reset-own-")));
    const foreignRoot = realpathSync(mkdtempSync(path.join(tmpdir(), "crewmunk-e2-reset-label-")));
    const id = randomUUID();
    const labelOwner = randomUUID();
    const names = resourceNames(id);
    const marker = {
      format: "crewmunk-e2-pg-v1",
      resourceId: id,
      worktree: ROOT,
      image,
      port: 55555,
      ...names,
    };
    writeFileSync(path.join(foreignRoot, "resource.json"), JSON.stringify(marker), { mode: 0o600 });
    const commands = createCommandRunner({
      evidenceDir: path.join(evidence, "checks"),
      secrets: [],
    });
    const native = async (label, args) => {
      const value = await commands.command(label, ["/usr/local/bin/container", ...args]);
      assert.equal(value.code, 0, "commande possédée bornée doit réussir");
      return value.stdout;
    };
    let resource;
    let foreignCreated = false;
    let ownReset = false;
    const record = () =>
      writeFileSync(
        path.join(evidence, "RESOURCE_REGISTER.json"),
        JSON.stringify(
          {
            owner: "g0_inventory",
            runId,
            stateRoot,
            ownNames: resource?.names,
            foreignRoot,
            testOwnedForeignVolume: names.volumeName,
            actualTestOwner: labelOwner,
            foreignCreated,
            ownReset,
            dataIsSynthetic: true,
          },
          null,
          2,
        ),
        { mode: 0o600 },
      );
    record();
    try {
      resource = await createPostgresResource({
        stateRoot,
        evidenceDir: path.join(evidence, "pg"),
      });
      record();
      await native("create-test-owned-foreign-label", [
        "volume",
        "create",
        "--label",
        `crewmunk.e2.owner=${labelOwner}`,
        "-s",
        "2G",
        names.volumeName,
      ]);
      foreignCreated = true;
      record();
      const before = readFileSync(path.join(foreignRoot, "resource.json"));
      const deniedForeign = reset(foreignRoot);
      assert.equal(deniedForeign.status !== 0 && deniedForeign.signal === null, true);
      assert.equal(readFileSync(path.join(foreignRoot, "resource.json")).equals(before), true);
      const volume = JSON.parse(
        await native("foreign-label-still-present", ["volume", "inspect", names.volumeName]),
      )[0];
      assert.equal(
        volume.name === names.volumeName && volume.labels?.["crewmunk.e2.owner"] === labelOwner,
        true,
      );
      assert.equal(
        lstatSync(volume.source).uid === process.getuid() &&
          !lstatSync(volume.source).isSymbolicLink(),
        true,
      );
      // This volume is foreign to reset's marker, but was created by this exact test and label.
      await native("cleanup-exact-test-owned-foreign-volume", [
        "volume",
        "delete",
        names.volumeName,
      ]);
      foreignCreated = false;
      assert.deepEqual(readdirSync(foreignRoot), ["resource.json"]);
      rmSync(foreignRoot, { recursive: true });
      const deniedActive = reset(stateRoot);
      assert.equal(deniedActive.status !== 0 && deniedActive.signal === null, true);
      assert.equal(
        await resource.sql("SELECT 1"),
        "1",
        "refus ne doit pas arrêter le PG possédé actif",
      );
      await resource.stop();
      const accepted = reset(stateRoot);
      assert.equal(
        accepted.status,
        0,
        "reset partiel arrêté doit réussir sans fixture ni tables métier",
      );
      assert.equal(accepted.signal, null);
      ownReset = true;
      assert.equal(exists(stateRoot) || exists(`${stateRoot}.lock`), false);
      const preserved = await resource.verifyPreservation();
      assert.equal(preserved.preserved, true);
      assert.equal(preserved.finalAll.includes(resource.names.containerName), false);
      assert.equal(preserved.finalVolumes.includes(resource.names.volumeName), false);
      writeFileSync(
        path.join(evidence, "RESULT.json"),
        JSON.stringify(
          {
            code: 0,
            foreignNativeRefused: true,
            foreignExitCode: deniedForeign.status,
            activeExitCode: deniedActive.status,
            stoppedExitCode: accepted.status,
            activeNativeRefused: true,
            activeStillUsable: true,
            partialStoppedResetWithoutSchema: true,
            preserved: true,
          },
          null,
          2,
        ),
        { mode: 0o600 },
      );
    } finally {
      try {
        if (foreignCreated) {
          const volume = JSON.parse(
            await native("foreign-cleanup-owner-check", ["volume", "inspect", names.volumeName]),
          )[0];
          assert.equal(
            volume.name === names.volumeName && volume.labels?.["crewmunk.e2.owner"] === labelOwner,
            true,
            "Nettoyage volume non possédé refusé.",
          );
          await native("foreign-cleanup-exact", ["volume", "delete", names.volumeName]);
          foreignCreated = false;
        }
        if (resource && !ownReset) await resource.destroy();
        else if (resource) {
          const initial = JSON.parse(
            readFileSync(path.join(evidence, "pg/INITIAL_RESOURCES.json"), "utf8"),
          );
          const proof = await resource.verifyPreservation();
          if (initial.engineStarted && proof.finalRunning.length === 0)
            await native("restore-test-owned-engine", ["system", "stop"]);
        }
        if (
          exists(foreignRoot) &&
          readdirSync(foreignRoot).every((name) => name === "resource.json")
        )
          rmSync(foreignRoot, { recursive: true });
      } finally {
        await resource?.closeCommands();
        await commands.close();
        record();
      }
    }
  },
);
function exists(file) {
  try {
    lstatSync(file);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}
