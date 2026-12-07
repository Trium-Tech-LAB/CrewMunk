import { createHash } from "node:crypto";
import { constants, closeSync, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { join } from "node:path";

const imageIndex = "application/vnd.oci.image.index.v1+json";
const imageManifest = "application/vnd.oci.image.manifest.v1+json";
const imageConfig = "application/vnd.oci.image.config.v1+json";
const layerType = /^application\/vnd\.oci\.image\.layer\.v1\.tar(?:\+gzip|\+zstd)?$/;
const digestFormat = /^sha256:[a-f0-9]{64}$/;
const maxMetadataBytes = 2 * 1024 * 1024;
const maxLayoutMetadataBytes = 16 * 1024 * 1024;

function invalidLayout() {
  return new Error("Le contenu OCI ne correspond pas au manifeste signé.");
}

function readFile(path, read) {
  if (realpathSync(path) !== path) throw invalidLayout();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile()) throw invalidLayout();
    const result = read(fd, before.size);
    const after = fstatSync(fd, { bigint: true });
    if (
      before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs
    )
      throw invalidLayout();
    return result;
  } finally {
    closeSync(fd);
  }
}

function metadataBytes(fd, size) {
  if (size > maxMetadataBytes) throw invalidLayout();
  const bytes = Buffer.alloc(Number(size));
  let offset = 0;
  while (offset < bytes.length) {
    const length = readSync(fd, bytes, offset, bytes.length - offset, null);
    if (!length) throw invalidLayout();
    offset += length;
  }
  return bytes;
}

function decodeMetadata(bytes) {
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}

function metadata(path) {
  return readFile(path, (fd, size) => decodeMetadata(metadataBytes(fd, size)));
}

function descriptors(index) {
  if (
    index?.schemaVersion !== 2 ||
    (index.mediaType !== undefined && index.mediaType !== imageIndex) ||
    !Array.isArray(index.manifests) ||
    !index.manifests.length ||
    index.manifests.length > 128
  )
    throw invalidLayout();
  return index.manifests;
}

function verifyLayout(root, signedDigest) {
  if (metadata(join(root, "oci-layout"))?.imageLayoutVersion !== "1.0.0") throw invalidLayout();
  const matching = descriptors(metadata(join(root, "index.json"))).filter(
    (entry) => entry?.digest === signedDigest,
  );
  if (matching.length !== 1) throw invalidLayout();

  const chunk = Buffer.alloc(1024 * 1024);
  const cached = new Map();
  let imageNodes = 0;
  let layoutMetadataBytes = 0;

  function blob(entry, json) {
    if (
      typeof entry?.digest !== "string" ||
      !digestFormat.test(entry.digest) ||
      !Number.isSafeInteger(entry.size) ||
      entry.size < 0 ||
      (json && entry.size > maxMetadataBytes)
    )
      throw invalidLayout();
    const known = cached.get(entry.digest);
    if (known) {
      if (known.size !== entry.size || known.mediaType !== entry.mediaType) throw invalidLayout();
      return known.metadata;
    }
    if (cached.size >= 512) throw invalidLayout();
    if (json) {
      layoutMetadataBytes += entry.size;
      if (layoutMetadataBytes > maxLayoutMetadataBytes) throw invalidLayout();
    }
    const path = join(root, "blobs", "sha256", entry.digest.slice(7));
    const value = readFile(path, (fd, size) => {
      if (size !== BigInt(entry.size)) throw invalidLayout();
      const hash = createHash("sha256");
      let bytes;
      if (json) {
        bytes = metadataBytes(fd, size);
        hash.update(bytes);
      } else {
        let read = 0;
        while (read < entry.size) {
          const length = readSync(fd, chunk, 0, Math.min(chunk.length, entry.size - read), null);
          if (!length) throw invalidLayout();
          hash.update(chunk.subarray(0, length));
          read += length;
        }
      }
      if (`sha256:${hash.digest("hex")}` !== entry.digest) throw invalidLayout();
      return bytes ? decodeMetadata(bytes) : undefined;
    });
    cached.set(entry.digest, { size: entry.size, mediaType: entry.mediaType, metadata: value });
    return value;
  }

  function image(entry, depth) {
    imageNodes++;
    if (depth > 4 || imageNodes > 1024) throw invalidLayout();
    if (entry?.mediaType === imageIndex) {
      for (const child of descriptors(blob(entry, true))) image(child, depth + 1);
      return;
    }
    if (entry?.mediaType !== imageManifest) throw invalidLayout();
    const manifest = blob(entry, true);
    if (
      manifest?.schemaVersion !== 2 ||
      (manifest.mediaType !== undefined && manifest.mediaType !== imageManifest) ||
      manifest.artifactType !== undefined ||
      manifest.config?.mediaType !== imageConfig ||
      !Array.isArray(manifest.layers) ||
      manifest.layers.length > 256
    )
      throw invalidLayout();
    const config = blob(manifest.config, true);
    if (
      typeof config?.os !== "string" ||
      !config.os ||
      typeof config.architecture !== "string" ||
      !config.architecture ||
      config.rootfs?.type !== "layers" ||
      !Array.isArray(config.rootfs.diff_ids) ||
      config.rootfs.diff_ids.length !== manifest.layers.length ||
      !config.rootfs.diff_ids.every((id) => typeof id === "string" && digestFormat.test(id))
    )
      throw invalidLayout();
    for (const layer of manifest.layers) {
      if (typeof layer?.mediaType !== "string" || !layerType.test(layer.mediaType)) {
        throw invalidLayout();
      }
      blob(layer, false);
    }
  }

  image(matching[0], 0);
}

export function verifyReleaseImages(directory, images) {
  const root = realpathSync(directory);
  for (const [component, digest] of Object.entries(images)) {
    verifyLayout(join(root, component), digest);
  }
}
