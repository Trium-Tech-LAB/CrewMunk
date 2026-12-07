import type { PoolClient } from "@crewmunk/db";
import type { ApplicationServices } from "../services.js";
import type { FileArtifactStore } from "./artifacts.js";
export async function invalidateAttachment(client: PoolClient, conversationId: string, id: string) {
  const changed = await client.query(
    "UPDATE workshop_attachments SET revoked_at=clock_timestamp() WHERE id=$1 AND conversation_id=$2 AND revoked_at IS NULL RETURNING id",
    [id, conversationId],
  );
  if (changed.rowCount)
    await client.query(
      "UPDATE workshop_previews SET invalidated_at=clock_timestamp() WHERE conversation_id=$1 AND invalidated_at IS NULL",
      [conversationId],
    );
}
export async function reconcileArtifacts(services: ApplicationServices, store: FileArtifactStore) {
  const client = await services.pool.connect();
  try {
    await client.query("BEGIN");
    const rows = (await client.query("SELECT * FROM workshop_attachments ORDER BY id FOR UPDATE"))
      .rows;
    const known = new Set(rows.map((row) => row.id));
    for (const id of await store.ownedIds()) if (!known.has(id)) await store.removeOwned(id);
    for (const row of rows)
      if (!row.revoked_at) {
        try {
          await store.readVerified(row.id, row.sha256, row.byte_length);
        } catch {
          await invalidateAttachment(client, row.conversation_id, row.id);
        }
      }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
