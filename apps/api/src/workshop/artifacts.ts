import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, statfs, unlink } from "node:fs/promises";
import { join } from "node:path";
import { validateArtifactRoot } from "../fixture-e2.js";
import { ownerOnlyOrUnderLocalAppData } from "../owner-only.js";
import { WorkshopError, isStorageSpaceError } from "./errors.js";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DEFAULT_RESERVE_BYTES = 64n * 1024n * 1024n;
export type ArtifactStorageStatus = "ready" | "pressure" | "unknown";

export class FileArtifactStore {
  private readonly reserveBytes: bigint;

  constructor(readonly root: string) {
    const reserve = process.env.CREWMUNK_ARTIFACT_MIN_FREE_BYTES;
    if (reserve !== undefined && !/^[1-9]\d{0,17}$/.test(reserve))
      throw new Error("Réserve de stockage invalide.");
    this.reserveBytes = reserve === undefined ? DEFAULT_RESERVE_BYTES : BigInt(reserve);
  }
  async init() {
    await validateArtifactRoot(this.root);
    try {
      await mkdir(join(this.root, "blobs"), { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    await this.directory();
  }
  private async directory() {
    await validateArtifactRoot(this.root);
    const path = join(this.root, "blobs");
    const info = await lstat(path);
    if (
      !info.isDirectory() ||
      info.isSymbolicLink() ||
      !ownerOnlyOrUnderLocalAppData(path, info, 0o700) ||
      (await realpath(path)) !== path
    )
      throw new Error("Stockage de pièces E2 invalide.");
    return path;
  }
  private async statusFor(directory: string, byteLength = 0): Promise<ArtifactStorageStatus> {
    try {
      const { frsize, bsize, bavail, files, ffree } = await statfs(directory, { bigint: true });
      const blockSize = frsize > 0n ? frsize : bsize;
      if (blockSize <= 0n) return "unknown";
      if (files > 0n && ffree <= 0n) return "pressure";
      const blocksNeeded = (BigInt(byteLength) + blockSize - 1n) / blockSize;
      return (bavail - blocksNeeded) * blockSize >= this.reserveBytes ? "ready" : "pressure";
    } catch {
      return "unknown";
    }
  }
  async storageStatus(): Promise<ArtifactStorageStatus> {
    try {
      return await this.statusFor(await this.directory());
    } catch {
      return "unknown";
    }
  }
  async assertWritable() {
    if ((await this.storageStatus()) !== "ready") throw new WorkshopError("STORAGE_UNAVAILABLE");
  }
  private async path(id: string, writeBytes?: number) {
    if (!UUID.test(id)) throw new Error("Identité de pièce E2 invalide.");
    const directory = await this.directory();
    if (writeBytes !== undefined && (await this.statusFor(directory, writeBytes)) !== "ready")
      throw new WorkshopError("STORAGE_UNAVAILABLE");
    return join(directory, id);
  }
  async put(id: string, bytes: Uint8Array): Promise<void> {
    let created = false;
    try {
      const file = await open(
        await this.path(id, bytes.byteLength),
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      );
      created = true;
      try {
        await file.writeFile(bytes);
      } finally {
        await file.close();
      }
    } catch (error) {
      // Only successful exclusive open establishes ownership; EEXIST never deletes anything.
      if (created) {
        try {
          await this.removeOwned(id);
        } catch {
          throw new Error("Écriture de pièce E2 impossible ; nettoyage incomplet.");
        }
      }
      if (error instanceof WorkshopError) throw error;
      if (isStorageSpaceError(error)) throw new WorkshopError("STORAGE_UNAVAILABLE");
      throw new Error("Écriture de pièce E2 impossible.");
    }
  }
  async readVerified(id: string, sha256: string, byteLength: number): Promise<Uint8Array> {
    try {
      const path = await this.path(id);
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const stat = await file.stat();
        if (
          !stat.isFile() ||
          !ownerOnlyOrUnderLocalAppData(path, stat, 0o600) ||
          stat.size !== byteLength
        )
          throw new Error();
        const bytes = await file.readFile();
        if (
          bytes.length !== byteLength ||
          createHash("sha256").update(bytes).digest("hex") !== sha256
        )
          throw new Error();
        return bytes;
      } finally {
        await file.close();
      }
    } catch {
      throw new WorkshopError("ARTIFACT_UNAVAILABLE");
    }
  }

  async removeOwned(id: string): Promise<void> {
    try {
      await unlink(await this.path(id));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  async ownedIds(): Promise<string[]> {
    const names = await readdir(await this.directory());
    if (names.some((name) => !UUID.test(name)))
      throw new Error("Objet inattendu dans le stockage E2 possédé.");
    return names;
  }
}
