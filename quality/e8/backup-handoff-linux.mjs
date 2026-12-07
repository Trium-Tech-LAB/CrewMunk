import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createPublicKey, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { environmentFor } from "../e2/run.mjs";
import {
  manifestLimit,
  publicKeyLimit,
  readPrivateFile,
  signatureLength,
} from "./backup-handoff.mjs";
import { containerRuntime, supportsCommand } from "./container-runtime.mjs";

const container = containerRuntime.binary;
const image = "ghcr.io/convex/convex-dashboard:latest";
const imageIndex = "sha256:caf95d3f2241cddc103a84b728294fa0777c6acc291a2c4612c1d06faaa1c43a";
const linuxManifest = "sha256:3a676497f434f5ad47332d21c76dfe930156993617e1d9c1231251d04f5fbfd5";
const node = "/usr/bin/node";
const nodeSha256 = "c8c5721679d8d1a09e9987e345d5f9a64899bb85f7a384783ba8a93e6e62348a";
const env = environmentFor("base", {});

export class LinuxCleanupFailure extends Error {
  constructor(guestId, localImageAlias, failedChecks) {
    super("Nettoyage du banc Linux incomplet.");
    this.recovery = { guestId, localImageAlias, failedChecks };
  }
}

export function finishLinuxProbe(guestId, localImageAlias, checks) {
  const failedChecks = [];
  for (const [part, check] of Object.entries(checks)) {
    try {
      check();
    } catch {
      failedChecks.push(part);
    }
  }
  if (failedChecks.length) throw new LinuxCleanupFailure(guestId, localImageAlias, failedChecks);
}

function native(args, input) {
  assert.ok(
    supportsCommand(containerRuntime, args),
    `Command not ported to ${containerRuntime.name}.`,
  );
  const result = spawnSync(container, args, {
    env,
    input,
    encoding: "utf8",
    timeout: 45_000,
    maxBuffer: 512 * 1024,
  });
  assert.ok(!result.error);
  return result;
}

function readNative(args, input) {
  const result = native(args, input);
  assert.equal(result.status, 0);
  return result.stdout;
}

export function verifyHandoffOnLinux(
  [captureId, keyPath, manifestPath, signaturePath],
  archive,
  registry,
) {
  assert.equal(process.platform, "darwin");
  const id = `crewmunk-e8-handoff-${randomUUID()}`;
  // This CLI lacks --pull never. On a cache miss, the only registry address is an invalid loopback endpoint.
  const alias = `127.0.0.1:0/${id}:local`;
  const imageList = () => JSON.parse(readNative(["image", "list", "--format", "json"]));
  const containers = () => JSON.parse(readNative(["list", "--all", "--format", "json"]));
  const lookup = (reference) => imageList().find((item) => item.reference === reference);
  const owner = () => containers().find((item) => item.configuration.id === id);
  const initial = native(["system", "status"]).status;
  assert.ok([0, 1].includes(initial));
  let engineStarted = false;
  let aliasRequested = false;
  let guestRequested = false;
  try {
    if (initial === 1) {
      engineStarted = true;
      readNative(["system", "start", "--disable-kernel-install", "--timeout", "15"]);
    }
    assert.equal(readNative(["list", "--quiet"]).trim(), "");
    assert.equal(lookup(image)?.descriptor.digest, imageIndex);
    assert.equal(lookup(alias), undefined);
    assert.equal(owner(), undefined);
    aliasRequested = true;
    readNative(["image", "tag", image, alias]);
    assert.equal(lookup(alias)?.descriptor.digest, imageIndex);

    const verifier = readFileSync(new URL("backup-handoff.mjs", import.meta.url)).toString(
      "base64",
    );
    const program = `
      import assert from "node:assert/strict";
      import { createHash } from "node:crypto";
      import { readFileSync, readdirSync } from "node:fs";
      const { verifyBackupHandoff } = await import("data:text/javascript;base64,${verifier}");
      assert.equal(process.platform, "linux");
      assert.equal(process.arch, "arm64");
      assert.match(process.versions.node, /^24\./);
      assert.equal(process.getuid(), 65534);
      assert.equal(process.send, undefined);
      assert.deepEqual(readdirSync("/sys/class/net").filter((name) => name !== "lo"), []);
      const observedNode = createHash("sha256").update(readFileSync("${node}")).digest("hex");
      assert.equal(observedNode, "${nodeSha256}");
      const { archive, registry, manifest, signature } = JSON.parse(readFileSync(0, "utf8"));
      const [captureId, publicKey] = process.argv.slice(1);
      const evidence = verifyBackupHandoff({
        captureId,
        publicKey: Buffer.from(publicKey, "base64"),
        archive: Buffer.from(archive, "base64"),
        registry: Buffer.from(registry, "base64"),
        manifest: Buffer.from(manifest, "base64"),
        signature: Buffer.from(signature, "base64"),
      });
      console.log(JSON.stringify({ platform: process.platform, arch: process.arch, nodeVersion: process.versions.node, nodeSha256: observedNode, evidence }));
    `;
    const trustedKey = createPublicKey(readPrivateFile(keyPath, publicKeyLimit));
    const publicKey = Buffer.from(trustedKey.export({ type: "spki", format: "pem" })).toString(
      "base64",
    );
    const args = ["--input-type=module", "-e", program, "--", captureId, publicKey];
    guestRequested = true;
    readNative([
      "create",
      "--scheme",
      "http",
      "--name",
      id,
      "--label",
      `crewmunk.e8.handoff=${id}`,
      "--platform",
      "linux/arm64",
      "--network",
      "none",
      "--no-dns",
      "--read-only",
      "--cpus",
      "1",
      "--memory",
      "512M",
      "--interactive",
      "--user",
      "65534:65534",
      "--entrypoint",
      node,
      alias,
      ...args,
    ]);
    const [guest] = JSON.parse(readNative(["inspect", id]));
    const config = guest.configuration;
    assert.equal(config.id, id);
    assert.equal(config.labels["crewmunk.e8.handoff"], id);
    assert.ok([imageIndex, linuxManifest].includes(config.image.descriptor.digest));
    assert.equal(config.initProcess.executable, node);
    assert.deepEqual(config.initProcess.arguments, args);
    assert.deepEqual(config.mounts, []);
    assert.deepEqual(config.networks, []);
    assert.deepEqual(config.publishedPorts, []);
    assert.deepEqual(config.publishedSockets, []);
    assert.equal(config.readOnly, true);

    const files = {
      archive,
      registry,
      manifest: readPrivateFile(manifestPath, manifestLimit),
      signature: readPrivateFile(signaturePath, signatureLength),
    };
    const input = JSON.stringify(
      Object.fromEntries(
        Object.entries(files).map(([name, bytes]) => [name, bytes.toString("base64")]),
      ),
    );
    const observed = JSON.parse(readNative(["start", "--attach", "--interactive", id], input));
    return {
      ...observed,
      containerRuntime: containerRuntime.name,
      imageIndex,
      linuxManifest,
      configuredImageDigest: config.image.descriptor.digest,
    };
  } finally {
    finishLinuxProbe(id, alias, {
      guest() {
        if (!guestRequested) return;
        const guest = owner();
        if (guest) {
          assert.equal(guest.configuration.labels["crewmunk.e8.handoff"], id);
          readNative(["delete", "--force", id]);
        }
        assert.equal(owner(), undefined);
      },
      alias() {
        if (!aliasRequested) return;
        const existing = lookup(alias);
        if (existing) {
          assert.equal(existing.descriptor.digest, imageIndex);
          readNative(["image", "delete", alias]);
        }
        assert.equal(lookup(alias), undefined);
        assert.equal(lookup(image)?.descriptor.digest, imageIndex);
      },
      engine() {
        if (engineStarted && native(["system", "status"]).status === 0) {
          assert.equal(readNative(["list", "--quiet"]).trim(), "");
          readNative(["system", "stop"]);
        }
        assert.equal(native(["system", "status"]).status, initial);
      },
    });
  }
}
