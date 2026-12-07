import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { expect } from "vitest";
import { buildApp } from "../../apps/api/src/app.js";
import type { WorkshopSimulator } from "../../apps/api/src/workshop/index.js";
import { createDatabase } from "../../packages/db/src/index.js";
const path = process.env.CREWMUNK_E2_CONTEXT_PATH;
if (!path || (statSync(path).mode & 0o777) !== 0o600) throw new Error("Contexte T4 privé requis.");
export const context = JSON.parse(readFileSync(path, "utf8"));
export const fixture = JSON.parse(readFileSync(context.fixturePath, "utf8"));
export const { pool } = createDatabase(context.databaseUrl);
export let app: ReturnType<typeof buildApp>;
export let a = "",
  b = "";
export const project = fixture.projects.a;
export const createdIds: string[] = [];
export async function open(simulator?: WorkshopSimulator) {
  app = buildApp(context, {
    artifactRoot: context.artifactRoot,
    simulationOnly: true,
    ...(simulator ? { simulator } : {}),
  });
  await app.listen({ host: "127.0.0.1", port: 3202 });
  a = await login("a");
  b = await login("b");
}
export async function close() {
  await app?.close();
}
export async function login(key: "a" | "b") {
  const response = await fetch(`${context.apiOrigin}/api/e1/login`, {
    method: "POST",
    headers: {
      origin: context.webOrigin,
      "x-crewmunk-csrf": "1",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      email: fixture.identities[key].email,
      password: fixture.identities[key].password,
    }),
    signal: AbortSignal.timeout(8000),
  });
  expect(response.status).toBe(200);
  const value = response.headers
    .getSetCookie()
    .map((v) => v.split(";", 1)[0])
    .join("; ");
  if (key === "a") a = value;
  else b = value;
  return value;
}
export function request(
  suffix: string,
  body?: unknown,
  options: {
    who?: string;
    method?: string;
    origin?: string;
    csrf?: boolean;
    project?: string;
  } = {},
) {
  return fetch(`${context.apiOrigin}/api/e2/projects/${options.project ?? project}${suffix}`, {
    method: options.method ?? (body === undefined ? "GET" : "POST"),
    headers: {
      cookie: options.who ?? a,
      origin: options.origin ?? context.webOrigin,
      ...(options.csrf === false ? {} : { "x-crewmunk-csrf": "1" }),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
}
export async function error(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  const data = await response.json();
  expect(data.error?.code === code).toBe(true);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return data;
}
export async function conversation(text = "Message public sélectionné") {
  const made = await request("/conversations", {
    requestKey: randomUUID(),
    title: "Préparer une modification T4",
  });
  expect(made.status).toBe(201);
  const id = (await made.json()).conversation.id;
  createdIds.push(id);
  const response = await request(`/conversations/${id}/messages`, {
    requestKey: randomUUID(),
    expectedRevision: 1,
    text,
  });
  expect(response.status).toBe(201);
  const m = (await response.json()).message;
  return { id, messageId: m.id, revision: 2 };
}
export const inference = (
  c: { messageId: string; revision: number },
  extra: Record<string, unknown> = {},
) => ({
  expectedRevision: c.revision,
  profileId: "local-deterministic",
  messageIds: [c.messageId],
  attachmentIds: [],
  excerpts: [],
  ...extra,
});
export async function disposeOwnedRows() {
  // Exact IDs created by this QA suite only, after its API is closed; no user data or permission reset.
  if (!createdIds.length) return;
  await pool.query(
    "UPDATE workshop_attempts SET state='cancelled',error_code=NULL,assistant_message_id=NULL,finished_at=clock_timestamp() WHERE conversation_id=ANY($1::uuid[])",
    [createdIds],
  );
  for (const table of [
    "workshop_messages",
    "workshop_attempts",
    "workshop_previews",
    "workshop_attachments",
    "workshop_drafts",
  ])
    await pool.query(`DELETE FROM ${table} WHERE conversation_id=ANY($1::uuid[])`, [createdIds]);
  await pool.query("DELETE FROM workshop_conversations WHERE id=ANY($1::uuid[])", [createdIds]);
  createdIds.length = 0;
}

export async function lockedRequest(
  start: () => Promise<Response>,
  mutate: (
    blocker: import("../../packages/db/src/index.js").PoolClient,
    pid: number,
  ) => Promise<void>,
) {
  const blocker = await pool.connect();
  const monitor = await pool.connect();
  let pending: Promise<Response> | undefined;
  try {
    await blocker.query("BEGIN");
    await blocker.query("SELECT id FROM projects WHERE id=$1 FOR UPDATE", [project]);
    const holder = (await blocker.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    pending = start();
    void pending.catch(() => {});
    const deadline = performance.now() + 2000;
    let observed: number | undefined;
    for (let reads = 0; reads < 256 && performance.now() < deadline; reads++) {
      const remaining = Math.floor(deadline - performance.now());
      if (remaining <= 0) break;
      const query = {
        text: "SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid)) AND wait_event_type='Lock' AND query='SELECT id FROM projects WHERE id=$1 FOR UPDATE'",
        values: [holder],
        query_timeout: remaining,
      };
      const result = await monitor.query(query);
      if (result.rowCount === 1) {
        observed = result.rows[0].pid;
        break;
      }
    }
    if (observed === undefined)
      throw new Error("Verrou projet précis non observé dans256lectures/2s.");
    await mutate(blocker, observed);
    await blocker.query("COMMIT");
    return await pending;
  } finally {
    monitor.release(true);
    await blocker.query("ROLLBACK");
    blocker.release();
    if (pending) await pending.catch(() => {});
  }
}
