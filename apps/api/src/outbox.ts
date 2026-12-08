import { randomUUID } from "node:crypto";
import type { PoolClient } from "@crewmunk/db";

/**
 * The one writer of outbox_events: E1 (people, invitations, access) and the workflow name the
 * event key themselves; a given event id is kept, otherwise a fresh one.
 */
export async function writeOutboxEvent(
  c: PoolClient,
  event: {
    projectId: string;
    actorUserId: string;
    type: string;
    eventKey: string;
    payload: object;
    eventId?: string;
  },
) {
  await c.query(
    "INSERT INTO outbox_events (id,event_key,project_id,actor_user_id,type,payload) VALUES ($1,$2,$3,$4,$5,$6::jsonb)",
    [
      event.eventId ?? randomUUID(),
      event.eventKey,
      event.projectId,
      event.actorUserId,
      event.type,
      JSON.stringify(event.payload),
    ],
  );
}
