import { deepStrictEqual } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { ROOT, environmentFor } from "../e2/run.mjs";
import { containerRuntime, supportsCommand } from "./container-runtime.mjs";

export const env = environmentFor("base", {});
export const tar = "/usr/bin/tar";
// Historical name: this is the CLI selected by CREWMUNK_CONTAINER_RUNTIME (Apple Container by default).
export const apple = containerRuntime.binary;
const imageManifest = "application/vnd.oci.image.manifest.v1+json";
const imageIndex = "application/vnd.oci.image.index.v1+json";
export const layerMedia = "application/vnd.oci.image.layer.v1.tar";
const baseCache = join(
  homedir(),
  "Library/Application Support/com.apple.container/content/blobs/sha256",
);

export class Refusal extends Error {}
export function requireCheck(condition, message) {
  if (!condition) throw new Refusal(message);
}
export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const json = (value) => Buffer.from(JSON.stringify(value));
export const readJson = (path) => JSON.parse(readFileSync(path));
export const write = (path, bytes) => writeFileSync(path, bytes, { mode: 0o600, flag: "wx" });

export function execute(
  binary,
  args,
  {
    cwd = ROOT,
    environment = env,
    allowFailure = false,
    input,
    maxBuffer = 64 * 1024 * 1024,
    timeout = 120_000,
  } = {},
) {
  requireCheck(
    binary !== apple || supportsCommand(containerRuntime, args),
    `commande-non-portee-${containerRuntime.name}`,
  );
  const child = spawnSync(binary, args, {
    cwd,
    env: environment,
    timeout,
    killSignal: "SIGKILL",
    maxBuffer,
    input,
  });
  if (!allowFailure) {
    requireCheck(!child.error && child.signal === null, "commande-interrompue");
    requireCheck(child.status === 0, "commande-refusee");
  }
  return child;
}
export const output = (binary, args, options) => execute(binary, args, options).stdout;
export const text = (binary, args, options) =>
  output(binary, args, options).toString("utf8").trim();

export function compile(lab, commit, filters, supportFiles = []) {
  const source = join(lab, "source");
  const archive = join(lab, "source.tar");
  mkdirSync(source, { mode: 0o700 });
  output("git", [
    "archive",
    `--output=${archive}`,
    commit,
    ".npmrc",
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "tsconfig.base.json",
    "apps",
    "packages",
    ...supportFiles,
  ]);
  output(tar, ["-xf", archive, "-C", source]);
  output("pnpm", ["install", "--offline", "--frozen-lockfile", "--ignore-scripts"], {
    cwd: source,
  });
  const build = { cwd: source, environment: { ...env, NODE_ENV: "production" } };
  for (const filter of filters) output("pnpm", ["--filter", filter, "build"], build);
  return source;
}

export function readCachedBlob({ digest, size }) {
  requireCheck(/^sha256:[a-f0-9]{64}$/.test(digest), "digest-cache-invalide");
  const path = join(baseCache, digest.slice(7));
  const entry = lstatSync(path);
  requireCheck(
    entry.isFile() && realpathSync(path) === path && entry.size === size,
    "couche-base-absente-ou-non-canonique",
  );
  const bytes = readFileSync(path);
  requireCheck(`sha256:${sha256(bytes)}` === digest, "couche-base-divergente");
  return bytes;
}

export function cachedImageLayer(store, pinned) {
  const bytes = readCachedBlob(pinned);
  requireCheck(
    `sha256:${sha256(gunzipSync(bytes, { maxOutputLength: 160 * 1024 * 1024 }))}` === pinned.diffId,
    "couche-base-decompressee-divergente",
  );
  return store(`${layerMedia}+gzip`, bytes);
}

export function createLayout(lab, component) {
  const layout = join(lab, "images", component);
  const blobs = join(layout, "blobs/sha256");
  mkdirSync(blobs, { recursive: true, mode: 0o700 });
  const store = (mediaType, bytes) => {
    const name = sha256(bytes);
    write(join(blobs, name), bytes);
    return { mediaType, digest: `sha256:${name}`, size: bytes.length };
  };
  function finish(alias, config, layers, diffIds) {
    const configDescriptor = store(
      "application/vnd.oci.image.config.v1+json",
      json({
        architecture: "arm64",
        os: "linux",
        config,
        rootfs: { type: "layers", diff_ids: diffIds },
      }),
    );
    const manifest = store(
      imageManifest,
      json({ schemaVersion: 2, mediaType: imageManifest, config: configDescriptor, layers }),
    );
    write(join(layout, "oci-layout"), json({ imageLayoutVersion: "1.0.0" }));
    write(
      join(layout, "index.json"),
      json({
        schemaVersion: 2,
        mediaType: imageIndex,
        manifests: [
          {
            ...manifest,
            platform: { architecture: "arm64", os: "linux" },
            annotations: {
              "org.opencontainers.image.ref.name": alias,
              "io.containerd.image.name": alias,
            },
          },
        ],
      }),
    );
    return { layout, digest: manifest.digest, layers: layers.map(({ digest }) => digest) };
  }
  return { store, finish };
}

export function signAndVerify(
  source,
  lab,
  commit,
  images,
  packagedMigrations = join(source, "packages/db/migrations"),
) {
  const migrations = join(source, "packages/db/migrations");
  const journal = readFileSync(join(migrations, "meta/_journal.json"));
  const version = (path) => readJson(join(source, path, "package.json")).version;
  const release = json({
    format: "crewmunk-release/v2",
    commit,
    images,
    versions: {
      platform: version("."),
      schema: String(JSON.parse(journal).entries.at(-1).idx),
      api: version("apps/api"),
      runner: version("apps/worker"),
    },
    migrations: readdirSync(migrations)
      .filter((file) => file.endsWith(".sql"))
      .sort()
      .map((file) => ({ file, sha256: sha256(readFileSync(join(migrations, file))) })),
    migrationJournalSha256: sha256(journal),
  });
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const files = ["release.json", "release.sig", "release.pub"].map((file) => join(lab, file));
  write(files[0], release);
  write(files[1], sign(null, release, privateKey));
  write(files[2], publicKey.export({ type: "spki", format: "pem" }));
  const verify = [
    "infra/verify-release-manifest.mjs",
    ...files,
    commit,
    "--images",
    join(lab, "images"),
    "--migrations",
    packagedMigrations,
  ];
  requireCheck(output(process.execPath, verify).equals(release), "verification-release-divergente");
  const wrong = commit === "0".repeat(40) ? "1".repeat(40) : "0".repeat(40);
  verify[4] = wrong;
  const refused = execute(process.execPath, verify, { allowFailure: true });
  requireCheck(refused.status === 1 && refused.stdout.length === 0, "commit-incorrect-accepte");
  return sha256(release);
}

export function pack(lab, component, image, maxMemberBytes) {
  const archive = join(lab, `${component}.oci.tar`);
  const files = [
    "oci-layout",
    "index.json",
    ...readdirSync(join(image.layout, "blobs/sha256"))
      .sort()
      .map((name) => `blobs/sha256/${name}`),
  ];
  output(tar, [
    "-cf",
    archive,
    "--format",
    "ustar",
    "--no-xattrs",
    "--no-mac-metadata",
    "-C",
    image.layout,
    ...files,
  ]);
  requireCheck(text(tar, ["-tf", archive]) === files.join("\n"), "archive-entrees-divergentes");
  for (const file of files) {
    requireCheck(
      output(tar, ["-xOf", archive, file], { maxBuffer: maxMemberBytes }).equals(
        readFileSync(join(image.layout, file)),
      ),
      "archive-octets-divergents",
    );
  }
  return { archive, archiveSha256: sha256(readFileSync(archive)) };
}

export function verifyImportedImage(image, digest) {
  requireCheck(/^sha256:[a-f0-9]{64}$/.test(digest ?? ""), "reference-importe-invalide");
  if (digest !== image.digest) {
    const path = join(baseCache, digest.slice(7));
    const stat = lstatSync(path);
    requireCheck(
      stat.isFile() && realpathSync(path) === path && stat.size <= 4096,
      "index-indirect-non-canonique",
    );
    const bytes = readFileSync(path);
    requireCheck(`sha256:${sha256(bytes)}` === digest, "index-indirect-divergent");
    try {
      deepStrictEqual(JSON.parse(bytes), {
        ...readJson(join(image.layout, "index.json")),
        annotations: { "com.apple.containerization.index.indirect": "true" },
      });
    } catch {
      throw new Refusal("index-indirect-different-du-layout-verifie");
    }
  }
  const source = join(image.layout, "blobs/sha256");
  for (const name of readdirSync(source)) {
    const cached = join(baseCache, name);
    const expected = readFileSync(join(source, name));
    const stat = lstatSync(cached);
    requireCheck(
      stat.isFile() &&
        stat.size === expected.length &&
        realpathSync(cached) === cached &&
        readFileSync(cached).equals(expected),
      "blob-importe-divergent",
    );
  }
  return digest;
}

export function engineStatus() {
  const result = execute(apple, ["system", "status"], { allowFailure: true });
  if (result.status === 0) return 0;
  requireCheck(
    result.status === 1 &&
      Buffer.concat([result.stdout, result.stderr]).toString("utf8").trim() ===
        "apiserver is not running and not registered with launchd",
    "etat-moteur-incertain",
  );
  return 1;
}
