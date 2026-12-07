import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { apiRuntime } from "../e8/api-oci-local.mjs";
import { finishLinuxProbe } from "../e8/backup-handoff-linux.mjs";
import {
  apple,
  cachedImageLayer,
  createLayout,
  engineStatus,
  layerMedia,
  output,
  pack,
  readCachedBlob,
  sha256,
  tar,
  text,
  verifyImportedImage,
} from "../e8/oci-release-local.mjs";

// Same pinned toolchain layers as the isolated API bench.
const baseLayer = {
  digest: "sha256:51365f04b68881c6fd3d04aa38cdb689fdee6efba2aa6afcf2da5385022cf475",
  size: 30142298,
  diffId: "sha256:4819483eb3e46dfb249c0b42f3138e2ec3bdcb7b412e4bca96bb9967a86f6c7f",
};
const nodeLayer = {
  digest: "sha256:0a690412758cdbfe6c01201e8bb7b52446af46948aa16f62a47bcef441c2d1a7",
  size: 74792782,
};
const label = "crewmunk.par03.web-compilation";
const native = (args) => text(apple, args, { timeout: 30_000, maxBuffer: 512 * 1024 });
const json = (args) => JSON.parse(native(args));

function prepareCompiler(lab, alias, imported, head) {
  const stage = join(lab, "stage");
  const compilerRoot = join(stage, "opt/par03");
  const libraries = join(compilerRoot, "lib");
  const typescript = dirname(fileURLToPath(import.meta.resolve("typescript")));
  const { executable, nodeSha256 } = apiRuntime;
  mkdirSync(libraries, { recursive: true });
  mkdirSync(dirname(join(stage, executable)), { recursive: true });
  const node = output(tar, ["-xOf", "-", "usr/bin/node"], {
    input: readCachedBlob(nodeLayer),
    maxBuffer: 128 * 1024 * 1024,
  });
  assert.equal(sha256(node), nodeSha256);
  writeFileSync(join(stage, executable), node, { mode: 0o755, flag: "wx" });
  const toolchain = readdirSync(typescript)
    .filter((name) => name === "typescript.js" || /^lib\.[a-z0-9.]+\.d\.ts$/.test(name))
    .sort();
  assert.ok(toolchain.includes("lib.dom.d.ts") && toolchain.includes("lib.es2022.d.ts"));
  for (const name of toolchain) copyFileSync(join(typescript, name), join(libraries, name));
  copyFileSync(new URL("par03-web-compiler.mjs", import.meta.url), join(compilerRoot, "build.mjs"));
  for (const [name, source] of [
    ["imported", imported],
    ["head", head],
  ]) {
    assert.ok(Buffer.isBuffer(source) && source.length > 0 && source.length <= 4096);
    writeFileSync(join(compilerRoot, `${name}.ts`), source, { flag: "wx" });
  }
  for (const directory of ["usr", "usr/bin", "opt", "opt/par03", "opt/par03/lib"])
    chmodSync(join(stage, directory), 0o755);
  for (const name of toolchain) chmodSync(join(libraries, name), 0o644);
  for (const name of ["build.mjs", "imported.ts", "head.ts"])
    chmodSync(join(compilerRoot, name), 0o644);
  chmodSync(join(stage, executable), 0o755);
  const layer = output(
    tar,
    [
      "-cf",
      "-",
      "--uid",
      "0",
      "--gid",
      "0",
      "--uname",
      "root",
      "--gname",
      "root",
      "--no-xattrs",
      "--no-mac-metadata",
      "-C",
      stage,
      "usr",
      "opt",
    ],
    { maxBuffer: 160 * 1024 * 1024 },
  );
  const { store, finish } = createLayout(lab, "par03");
  const image = finish(
    alias,
    {
      User: apiRuntime.user,
      Entrypoint: [executable],
      Cmd: ["/opt/par03/build.mjs"],
      Env: ["PATH=/usr/bin:/bin"],
    },
    [cachedImageLayer(store, baseLayer), store(`${layerMedia}+gzip`, gzipSync(layer))],
    [baseLayer.diffId, `sha256:${sha256(layer)}`],
  );
  return {
    image,
    ...pack(lab, "par03", image, 128 * 1024 * 1024),
    compilerSha256: sha256(readFileSync(join(libraries, "typescript.js"))),
  };
}

export function compileImportedWeb(stateRoot, { imported, head }) {
  assert.equal(engineStatus(), 0);
  assert.equal(realpathSync(stateRoot), stateRoot);
  const id = `crewmunk-par03-${randomUUID()}`;
  // A cache miss can only try a nonexistent loopback endpoint.
  const alias = `127.0.0.1:0/${id}:local`;
  const list = () => json(["list", "--all", "--format", "json"]);
  const images = () => json(["image", "list", "--format", "json"]);
  const guest = () => list().find(({ configuration }) => configuration.id === id);
  const lookup = () => images().find(({ reference }) => reference === alias);
  const inventory = () => [
    list()
      .map(({ configuration, status }) => [configuration.id, status])
      .sort(),
    images()
      .map(({ reference, descriptor }) => [reference, descriptor.digest])
      .sort(),
    native(["volume", "list", "--quiet"]).split(/\s+/).filter(Boolean).sort(),
    json(["network", "list", "--format", "json"])
      .map(({ id }) => id)
      .sort(),
  ];
  const before = inventory();
  const lab = mkdtempSync(join(stateRoot, "par03-build-"));
  let prepared;
  let imageRequested = false;
  let guestRequested = false;
  try {
    prepared = prepareCompiler(lab, alias, imported, head);
    assert.ok(!lookup() && !guest());
    imageRequested = true;
    native(["image", "load", "--input", prepared.archive]);
    const importedDigest = verifyImportedImage(prepared.image, lookup()?.descriptor.digest);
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
      "--read-only",
      "--cpus",
      "1",
      "--memory",
      "512M",
      alias,
    ]);
    const configured = guest()?.configuration;
    assert.equal(configured?.labels[label], id);
    assert.ok([prepared.image.digest, importedDigest].includes(configured.image.descriptor.digest));
    assert.equal(configured.initProcess.executable, apiRuntime.executable);
    assert.deepEqual(configured.initProcess.arguments, ["/opt/par03/build.mjs"]);
    assert.equal(configured.readOnly, true);
    for (const field of ["networks", "mounts", "publishedPorts", "publishedSockets"])
      assert.deepEqual(configured[field], []);
    const observed = JSON.parse(native(["start", "--attach", id]));
    assert.equal(observed.nodeSha256, apiRuntime.nodeSha256);
    assert.equal(observed.compilerSha256, prepared.compilerSha256);
    assert.deepEqual(
      observed.attempts.map(({ diagnosticCodes }) => diagnosticCodes),
      [[2322], []],
    );
    assert.deepEqual(
      observed.attempts.map(({ emitted }) => emitted.length),
      [0, 1],
    );
    assert.deepEqual(
      observed.attempts.map(({ sourceSha256 }) => sourceSha256),
      [sha256(imported), sha256(head)],
    );
    return {
      ...observed,
      imageDigest: prepared.image.digest,
      imageArchiveSha256: prepared.archiveSha256,
      noMountsOrPublishedSockets: true,
      inventoryRestored: true,
    };
  } finally {
    try {
      finishLinuxProbe(id, alias, {
        guest() {
          if (!guestRequested) return;
          const current = guest();
          if (current) {
            assert.equal(current.configuration.labels[label], id);
            native(["delete", "--force", id]);
          }
          assert.equal(guest(), undefined);
        },
        image() {
          if (!imageRequested) return;
          const current = lookup();
          if (current) {
            verifyImportedImage(prepared.image, current.descriptor.digest);
            native(["image", "delete", alias]);
          }
          assert.equal(lookup(), undefined);
        },
        inventory() {
          assert.deepEqual(inventory(), before, "Inventaire PAR03 modifié");
        },
        engine() {
          assert.equal(engineStatus(), 0);
        },
      });
    } finally {
      rmSync(lab, { recursive: true });
    }
  }
}
