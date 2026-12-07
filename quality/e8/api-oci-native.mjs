import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { finishLinuxProbe } from "./backup-handoff-linux.mjs";
import {
  apple,
  engineStatus,
  output,
  requireCheck,
  sha256,
  text,
  verifyImportedImage,
} from "./oci-release-local.mjs";

const label = "crewmunk.e8.api-oci";
const native = (args) => output(apple, args, { timeout: 30_000 });
const nativeJson = (args) => JSON.parse(native(args));

function inventory() {
  return {
    guests: nativeJson(["list", "--all", "--format", "json"])
      .map(({ configuration }) => configuration.id)
      .sort(),
    images: nativeJson(["image", "list", "--format", "json"])
      .map(({ reference, descriptor }) => [reference, descriptor.digest])
      .sort(),
    volumes: nativeJson(["volume", "list", "--format", "json"])
      .map(({ name }) => name)
      .sort(),
    networks: nativeJson(["network", "list", "--format", "json"])
      .map(({ id }) => id)
      .sort(),
  };
}

export function verifyApiNode(prepared, api, alias, report) {
  requireCheck(engineStatus() === 1, "moteur-doit-etre-arrete");
  const id = `crewmunk-e8-api-node-${randomUUID()}`;
  const image = () =>
    nativeJson(["image", "list", "--format", "json"]).find((item) => item.reference === alias);
  const guest = () =>
    nativeJson(["list", "--all", "--format", "json"]).find((item) => item.configuration.id === id);
  const noneRunning = () => text(apple, ["list", "--quiet"], { timeout: 10_000 }) === "";
  let imageRequested = false;
  let guestRequested = false;
  let starting = false;
  let before;
  try {
    report.phase = "demarrage-apple";
    starting = true;
    native(["system", "start", "--disable-kernel-install", "--timeout", "15"]);
    requireCheck(noneRunning() && !image() && !guest(), "identites-de-recette-occupees");
    before = inventory();
    report.phase = "import-signe";
    requireCheck(
      sha256(readFileSync(prepared.archive)) === prepared.archiveSha256,
      "archive-api-divergente",
    );
    imageRequested = true;
    native(["image", "load", "--input", prepared.archive]);
    const imported = verifyImportedImage(prepared.image, image()?.descriptor.digest);
    report.importedImageDigest = imported;
    report.phase = "node-oci-isole";
    const program = `
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
const hash = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
assert.equal(process.platform + "/" + process.arch, "linux/arm64");
assert.equal(process.getuid(), 65534);
assert.equal(process.getgid(), 65534);
assert.equal(process.versions.node, "24.22.1");
assert.equal(hash("/proc/self/exe"), "${api.nodeSha256}");
assert.equal(hash("${api.entrypoint}"), "${prepared.contents.entrypointSha256}");
assert.equal(hash("${api.workingDir}/dist/workflow/worker.js"), "${prepared.contents.workflowWorkerSha256}");
assert.deepEqual(readdirSync("/sys/class/net"), ["lo"]);
const root = readFileSync("/proc/self/mounts", "utf8").split("\\n").map(line => line.split(" ")).find(line => line[1] === "/");
assert.ok(root?.[3].split(",").includes("ro"));
console.log(JSON.stringify({osArch: "linux/arm64", node: process.versions.node, uid: process.getuid(), gid: process.getgid(), nodeSha256: hash("/proc/self/exe"), apiAndWorkerFilesVerified: true, effectiveReadOnlyRootfs: true, interfaces: ["lo"]}));`;
    const args = ["--input-type=module", "-e", program];
    guestRequested = true;
    native([
      "create",
      "--scheme",
      "http",
      "--name",
      id,
      "--label",
      `${label}=${id}`,
      "--platform",
      "linux/arm64",
      "--network",
      "none",
      "--no-dns",
      "--cpus",
      "1",
      "--memory",
      "512M",
      "--read-only",
      "--entrypoint",
      api.executable,
      alias,
      ...args,
    ]);
    const config = guest()?.configuration;
    requireCheck(
      config?.labels[label] === id &&
        [imported, prepared.image.digest].includes(config.image.descriptor.digest) &&
        config.readOnly &&
        config.networks?.length === 0 &&
        config.mounts?.length === 0 &&
        config.publishedPorts?.length === 0 &&
        config.publishedSockets?.length === 0 &&
        config.initProcess.executable === api.executable &&
        JSON.stringify(config.initProcess.arguments) === JSON.stringify(args),
      "configuration-node-oci-divergente",
    );
    const observed = JSON.parse(native(["start", "--attach", id]));
    requireCheck(observed.nodeSha256 === api.nodeSha256, "octets-node-oci-divergents");
    report.isolatedNode = observed;
    report.phase = "nettoyage";
  } finally {
    finishLinuxProbe(id, alias, {
      guest() {
        if (!guestRequested) return;
        const current = guest();
        if (current) {
          requireCheck(current.configuration.labels[label] === id, "invite-api-non-possede");
          native(["delete", "--force", id]);
        }
        requireCheck(!guest(), "invite-api-encore-present");
      },
      image() {
        if (!imageRequested) return;
        const current = image();
        if (current) {
          verifyImportedImage(prepared.image, current.descriptor.digest);
          native(["image", "delete", alias]);
        }
        requireCheck(!image(), "alias-api-encore-present");
      },
      inventories() {
        if (!before) return;
        const after = inventory();
        requireCheck(
          JSON.stringify(before) === JSON.stringify(after),
          "inventaires-api-differents",
        );
        report.preservedInventories = Object.fromEntries(
          Object.entries(after).map(([name, items]) => [name, items.length]),
        );
      },
      engine() {
        if (starting && engineStatus() === 0) {
          requireCheck(noneRunning(), "invites-etrangers-actifs");
          native(["system", "stop"]);
        }
        requireCheck(engineStatus() === 1, "moteur-encore-actif");
      },
    });
    report.ownedResourcesRemovedAndEngineStopped = true;
  }
}
