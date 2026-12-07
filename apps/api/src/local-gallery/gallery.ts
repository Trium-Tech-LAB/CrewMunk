import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { E3ScreenRouteSchema, type E3Target } from "@crewmunk/contracts";
import { WorkflowError, hashCanonical } from "@crewmunk/domain";
import { z } from "zod";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const artifactFields = {
  sourceSha: z.string().regex(/^[a-f0-9]{40}$/),
  sha256: digest,
  captureSha256: digest,
};

const manifestSchema = z.strictObject({
  screen: z.string().min(1).max(100),
  route: E3ScreenRouteSchema,
  base: z.strictObject({
    ...artifactFields,
    html: z.literal("base.html"),
    capture: z.literal("base.png"),
  }),
  candidate: z.strictObject({
    ...artifactFields,
    html: z.literal("candidate.html"),
    capture: z.literal("candidate.png"),
  }),
  diff: z.literal("candidate.diff"),
  diffSha256: digest,
});

export type Build = "base" | "candidate";
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

async function file(root: string, name: string, maxBytes: number, expected?: string) {
  try {
    const handle = await open(join(root, name), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size === 0 || info.size > maxBytes) throw new Error();
      const bytes = await handle.readFile();
      if (bytes.length !== info.size || (expected && sha256(bytes) !== expected)) throw new Error();
      return bytes;
    } finally {
      await handle.close();
    }
  } catch {
    throw new WorkflowError("CONTENT_UNAVAILABLE");
  }
}

async function readManifest(root: string) {
  const raw = await file(root, "manifest.json", 8192);
  return manifestSchema.parse(JSON.parse(raw.toString("utf8")));
}

interface OriginalGallery {
  baseIdentity: string;
  html: (build: Build) => Promise<Buffer>;
  capture: (build: Build) => Promise<Buffer>;
}

export async function openGallery(root: string, original?: OriginalGallery) {
  if (!isAbsolute(root) || (await realpath(root)) !== root)
    throw new Error("Racine locale de galerie canonique requise.");
  const manifest = await readManifest(root);
  const identity = hashCanonical(manifest);
  const baseIdentity = hashCanonical(manifest.base);
  if (
    manifest.base.sourceSha === manifest.candidate.sourceSha ||
    manifest.base.sha256 === manifest.candidate.sha256
  )
    throw new Error("Les builds de la galerie doivent être distinctes.");
  if (original && baseIdentity !== original.baseIdentity)
    throw new Error("La correction doit conserver la même build de départ.");

  const readHtml = (build: Build) =>
    build === "base" && original
      ? original.html("base")
      : file(root, manifest[build].html, 512 * 1024, manifest[build].sha256);
  const readCapture = (build: Build) =>
    build === "base" && original
      ? original.capture("base")
      : file(root, manifest[build].capture, 4 * 1024 * 1024, manifest[build].captureSha256);
  const readDiff = () => file(root, manifest.diff, 128 * 1024, manifest.diffSha256);

  async function assertManifestCurrent() {
    try {
      if (hashCanonical(await readManifest(root)) === identity) return;
    } catch {
      // An unreadable or invalid manifest cannot authenticate the loaded build.
    }
    throw new WorkflowError("CONTENT_UNAVAILABLE");
  }

  async function readBound<T>(read: () => Promise<T>) {
    await assertManifestCurrent();
    const result = await read();
    await assertManifestCurrent();
    return result;
  }

  const verify = () =>
    readBound(() =>
      Promise.all([
        readHtml("base"),
        readHtml("candidate"),
        readCapture("base"),
        readCapture("candidate"),
        readDiff(),
      ]),
    );
  await verify();

  const version = (build: Build) => ({
    sourceSha: manifest[build].sourceSha,
    sha256: manifest[build].sha256,
  });
  return {
    identity,
    baseIdentity,
    baseCaptureSha256: manifest.base.captureSha256,
    config: {
      enabled: true as const,
      screen: manifest.screen,
      route: manifest.route,
      base: version("base"),
    },
    candidate: version("candidate"),
    async verifyTarget(target: E3Target) {
      if (target.kind === "unqualified") return;
      if (
        target.route !== manifest.route ||
        target.sourceSha !== manifest.base.sourceSha ||
        target.sha256 !== manifest.base.sha256 ||
        (target.captureSha256 !== undefined && target.captureSha256 !== manifest.base.captureSha256)
      )
        throw new WorkflowError("CONTENT_UNAVAILABLE");
      try {
        const current = await readManifest(root);
        if (
          current.screen !== manifest.screen ||
          current.route !== manifest.route ||
          hashCanonical(current.base) !== baseIdentity
        )
          throw new Error();
        await readHtml("base");
        if (target.captureSha256 !== undefined) await readCapture("base");
      } catch {
        throw new WorkflowError("CONTENT_UNAVAILABLE");
      }
    },
    assertManifestCurrent,
    html: (build: Build) => readBound(() => readHtml(build)),
    capture: (build: Build) => readBound(() => readCapture(build)),
    diff: () => readBound(readDiff),
    available: () =>
      verify().then(
        () => true,
        () => false,
      ),
  };
}

export type Gallery = Awaited<ReturnType<typeof openGallery>>;
