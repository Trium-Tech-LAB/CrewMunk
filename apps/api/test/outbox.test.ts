// The one writer of outbox_events (E1 and the workflow): its statement and values, checked with a
// recording client; the E1 and E3 integration suites read the rows back from PostgreSQL.
import type { PoolClient } from "@crewmunk/db";
import { expect, test } from "vitest";
import { writeOutboxEvent } from "../src/outbox.js";
import { outbox } from "../src/workflow/data.js";

function recorder() {
  const calls: { sql: string; values: unknown[] }[] = [];
  const c = {
    query: async (sql: string, values: unknown[]) => {
      calls.push({ sql, values });
      return { rows: [], rowCount: 1 };
    },
  } as unknown as PoolClient;
  return { c, calls };
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

test("OUTBOX-01: one insert, the given key and id kept, the payload as JSON", async () => {
  const { c, calls } = recorder();
  await writeOutboxEvent(c, {
    projectId: "p",
    actorUserId: "u",
    type: "invitation.created",
    eventKey: "invitation.created:i",
    payload: { id: "i", role: "member" },
    eventId: "e",
  });
  expect(calls).toEqual([
    {
      sql: "INSERT INTO outbox_events (id,event_key,project_id,actor_user_id,type,payload) VALUES ($1,$2,$3,$4,$5,$6::jsonb)",
      values: [
        "e",
        "invitation.created:i",
        "p",
        "u",
        "invitation.created",
        '{"id":"i","role":"member"}',
      ],
    },
  ]);
});

test("OUTBOX-02: a workflow event is keyed <type>:<id>, with a fresh event id and { id } by default", async () => {
  const { c, calls } = recorder();
  await outbox(c, "p", "u", "run.queued", "r");
  const [call] = calls;
  expect(call?.values.slice(1)).toEqual(["run.queued:r", "p", "u", "run.queued", '{"id":"r"}']);
  expect(call?.values[0]).toMatch(uuid);
});
