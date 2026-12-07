import { join } from "node:path";
import type { Pool } from "@crewmunk/db";
import { syncPath } from "../sync-path.js";
import { FileArtifactStore } from "../workshop/artifacts.js";
import { WorkshopError, isStorageSpaceError } from "../workshop/errors.js";
/** Snapshot bytes are durable before their SQL metadata becomes visible. */
export class SnapshotStore extends FileArtifactStore {
  override async put(id: string, bytes: Uint8Array) {
    await super.put(id, bytes);
    try {
      await syncPath(join(this.root, "blobs", id));
      await syncPath(join(this.root, "blobs"), true);
    } catch (error) {
      await this.removeOwned(id);
      if (isStorageSpaceError(error)) throw new WorkshopError("STORAGE_UNAVAILABLE");
      throw new Error("Instantané durable indisponible.");
    }
  }
}

export async function reconcileSnapshots(pool: Pool, store: SnapshotStore): Promise<void> {
  // Called only after the API's existing exclusive lease and before serving requests.
  // E2's namespace is deliberately outside this store.
  const rows = await pool.query(
    "SELECT file_id FROM workflow_submission_previews UNION SELECT file_id FROM workflow_request_revisions",
  );
  const referenced = new Set<string>(rows.rows.map((row) => row.file_id));
  for (const id of await store.ownedIds()) if (!referenced.has(id)) await store.removeOwned(id);
}

export async function verifyReferencedSnapshots(pool: Pool, store: SnapshotStore): Promise<void> {
  const { rows } = await pool.query<{ file_id: string; hash: string; bytes: number }>(
    `SELECT file_id,sha256 AS hash,byte_length AS bytes FROM workflow_submission_previews
     UNION SELECT file_id,file_hash,file_bytes FROM workflow_request_revisions`,
  );
  // An unreferenced file may be newer than the restored database backup.
  for (const row of rows) await store.readVerified(row.file_id, row.hash, row.bytes);
}
