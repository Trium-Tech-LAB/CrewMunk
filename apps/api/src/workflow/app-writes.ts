import { randomUUID } from "node:crypto";
import {
  APP_OPERATIONS,
  APP_WRITE_TTL_HOURS,
  type AppCallRefusal,
  type AppCallResult,
  type AppOperation,
  type AppWriteDto,
  AppWriteDtoSchema,
  PROJECT_APPS,
  type ProjectApp,
} from "@crewmunk/contracts";
import type { Pool } from "@crewmunk/db";
import type { ModelSecrets } from "../model-secrets.js";
import {
  APP_CALL_TIMEOUT_MS,
  type AppCallContext,
  at,
  clip,
  inTransaction,
  linearRequest,
  readBounded,
} from "./app-gateway.js";
import { authority } from "./data.js";

// P3 lot D (ADR-017, D39, contract §5): App writes, one card each. Iris only proposes a write:
// the gateway validates it and records it (`project_app_writes`), and the reply shows it as a card
// to the person who asked. Only that person's confirmation sends it, after their rights and the
// connection are checked again, at most once: the row's id is the id the App's object gets, so an
// unclear outcome (`unknown`) is settled by reading that id back before anything is sent again.
// Writes need the right to submit work in the project (Can contribute), on top of reading it.
export const APP_WRITE_RIGHT = "project.submit_requests";
// A send left `sending` this long (a crash, a lost connection) counts as unknown.
const SENDING_STALE_MS = 3 * APP_CALL_TIMEOUT_MS + 60_000;
// The times one write is sent to the App, retries after an unknown outcome included. Reading an
// unclear write back is no send: it stays possible after the last send, so a write Linear took is
// still settled once Linear answers again.
const SENDS_PER_WRITE = 5;
// Every request for one write, read backs included, is an App call row (`call_index` 0 to 99).
const CALLS_PER_WRITE = 100;
const IDENTIFIER_MAX = 40;
const URL_MAX = 300;

type WriteRow = {
  id: string;
  project_id: string;
  app: string;
  operation: string;
  input: Record<string, unknown>;
  proposed_by: string;
  created_at: Date | string;
  state: AppWriteDto["state"];
  decided_at: Date | string | null;
  reason: string | null;
  result: { identifier: string | null; url: string | null } | null;
  sends: number;
};

const time = (value: Date | string) => new Date(value);
const expiresAt = (row: WriteRow) =>
  new Date(time(row.created_at).getTime() + APP_WRITE_TTL_HOURS * 3_600_000);
const stale = (row: WriteRow) =>
  row.state === "sending" &&
  row.decided_at !== null &&
  Date.now() - time(row.decided_at).getTime() > SENDING_STALE_MS;

/** The card's view of a write row (from SQL or `to_jsonb`), its lapses applied. */
export function writeDto(row: WriteRow): AppWriteDto {
  const state =
    row.state === "proposed" && expiresAt(row).getTime() <= Date.now()
      ? "expired"
      : stale(row)
        ? "unknown"
        : row.state;
  return AppWriteDtoSchema.parse({
    id: row.id,
    operation: row.operation,
    input: row.input,
    state,
    ...(row.state === "refused" && row.reason && { reason: row.reason }),
    ...(row.state === "done" && row.result && { result: row.result }),
    createdAt: time(row.created_at).toISOString(),
    expiresAt: expiresAt(row).toISOString(),
  });
}
// The write a reply's Iris call proposed, as `app_write` for messageDto.
export const appWriteColumn = (call: string) =>
  `(SELECT to_jsonb(w) FROM project_app_writes w WHERE w.iris_call_id=${call}) AS app_write`;

/**
 * Records the write a reply proposes, without sending anything. One per reply: a second proposal
 * in the same reply is refused. Returns what the script (then Iris) is told.
 */
export async function proposeWrite(
  pool: Pool,
  secrets: ModelSecrets | undefined,
  context: AppCallContext,
  operationName: string,
  input: unknown,
): Promise<AppCallResult> {
  if (!Object.hasOwn(APP_OPERATIONS, operationName))
    return { ok: false, reason: "unknown_operation" };
  const operation = operationName as AppOperation;
  const manifest = APP_OPERATIONS[operation];
  if ((manifest.effect as string) !== "write") return { ok: false, reason: "unknown_operation" };
  const parsed = manifest.input.safeParse(input ?? {});
  if (!parsed.success) return { ok: false, reason: "invalid_input" };
  const app = manifest.app as ProjectApp;
  const { projectId, actorId, executionId } = context;
  return inTransaction(pool, async (c): Promise<AppCallResult> => {
    if (!(await authority(c, projectId, actorId, APP_WRITE_RIGHT)))
      return { ok: false, reason: "not_allowed" };
    const {
      rows: [row],
    } = await c.query(
      "SELECT secret_ciphertext,key_id,refused_at FROM project_apps WHERE project_id=$1 AND app=$2",
      [projectId, app],
    );
    if (
      !row ||
      row.refused_at ||
      secrets?.open(row.secret_ciphertext, row.key_id, { projectId, app }) === undefined
    )
      return { ok: false, reason: "not_connected" };
    const id = randomUUID();
    const inserted = await c.query(
      `INSERT INTO project_app_writes(id,project_id,app,operation,input,proposed_by,iris_call_id)
       VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (iris_call_id) DO NOTHING`,
      [id, projectId, app, operation, JSON.stringify(parsed.data), actorId, executionId],
    );
    if (!inserted.rowCount) return { ok: false, reason: "limit_reached" };
    return { ok: true, data: { proposed: true, waitsForConfirmation: true } };
  });
}

type Sent =
  | { outcome: "done"; result: { identifier: string | null; url: string | null } }
  | { outcome: "absent" }
  | { outcome: "refused"; reason: AppCallRefusal; keyRefused?: true }
  | { outcome: "unknown" }
  // Linear answered a write with errors: most likely not made, settled by reading it back.
  | { outcome: "failed"; reason: AppCallRefusal };

// One Linear request. An answer with errors comes back as `absent` for the caller to settle: a
// lookup found nothing, a read back stays unknown, a write is read back before it is refused. No
// answer, a server error or an unreadable one leaves the outcome unknown.
async function linear(
  fetchImpl: typeof fetch,
  key: string,
  query: string,
  variables: object,
): Promise<{ data: unknown } | Exclude<Sent, { outcome: "done" }>> {
  const request = linearRequest(key, query, variables);
  let response: Response;
  try {
    response = await fetchImpl(`${PROJECT_APPS.linear.host}${request.path}`, {
      ...request.init,
      redirect: "manual",
      signal: AbortSignal.timeout(APP_CALL_TIMEOUT_MS),
    });
  } catch {
    return { outcome: "unknown" };
  }
  try {
    if (response.status === 401) {
      await response.body?.cancel().catch(() => {});
      return { outcome: "refused", reason: "app_refused", keyRefused: true };
    }
    if (response.status === 429) {
      await response.body?.cancel().catch(() => {});
      return { outcome: "refused", reason: "limit_reached" };
    }
    const body = await readBounded(response);
    if (response.status >= 500 || body === undefined) return { outcome: "unknown" };
    const code = at(body, "errors", 0, "extensions", "code");
    if (code === "AUTHENTICATION_ERROR")
      return { outcome: "refused", reason: "app_refused", keyRefused: true };
    if (code === "RATELIMITED") return { outcome: "refused", reason: "limit_reached" };
    if (at(body, "errors") !== undefined) return { outcome: "absent" };
    if (response.status !== 200) return { outcome: "unknown" };
    return { data: at(body, "data") };
  } catch {
    return { outcome: "unknown" };
  }
}

// Only a link into Linear's own app is kept, so a card never links elsewhere.
const LINEAR_LINK = "https://linear.app/";
const made = (identifier: unknown, url: unknown): Sent => {
  const link = clip(url, URL_MAX);
  return {
    outcome: "done",
    result: {
      identifier: clip(identifier, IDENTIFIER_MAX),
      url: link?.startsWith(LINEAR_LINK) ? link : null,
    },
  };
};

// Reads the write back by its id: done, absent, or unknown. Only a list Linear answered, empty,
// proves the write absent (and lets it be sent again): an error, a refusal or an answer of
// another shape settles nothing. Archived objects count as found.
async function readBack(
  fetchImpl: typeof fetch,
  key: string,
  operation: AppOperation,
  id: string,
): Promise<Sent> {
  const issue = operation === "linear.createIssue";
  const answer = await linear(
    fetchImpl,
    key,
    issue
      ? "query ($id: ID!) { issues(first: 1, includeArchived: true, filter: { id: { eq: $id } }) { nodes { identifier url } } }"
      : "query ($id: ID!) { comments(first: 1, includeArchived: true, filter: { id: { eq: $id } }) { nodes { url issue { identifier } } } }",
    { id },
  );
  if (!("data" in answer)) return answer.outcome === "absent" ? { outcome: "unknown" } : answer;
  const nodes = at(answer.data, issue ? "issues" : "comments", "nodes");
  if (!Array.isArray(nodes)) return { outcome: "unknown" };
  const found = nodes[0];
  if (found === undefined) return { outcome: "absent" };
  return issue
    ? made(at(found, "identifier"), at(found, "url"))
    : made(at(found, "issue", "identifier"), at(found, "url"));
}

// The fields of the two Linear writes; the input was validated by its schema when proposed.
type WriteInput = {
  team?: string;
  title?: string;
  description?: string;
  issue?: string;
  body?: string;
};
async function send(fetchImpl: typeof fetch, key: string, row: WriteRow): Promise<Sent> {
  const input = row.input as WriteInput;
  if (row.operation === "linear.createIssue") {
    const teams = await linear(
      fetchImpl,
      key,
      "query ($key: String!) { teams(first: 1, filter: { key: { eq: $key } }) { nodes { id } } }",
      { key: input.team },
    );
    if (!("data" in teams))
      return teams.outcome === "absent" ? { outcome: "refused", reason: "unexpected" } : teams;
    const teamId = at(teams.data, "teams", "nodes", 0, "id");
    if (typeof teamId !== "string") return { outcome: "refused", reason: "not_found" };
    const created = await linear(
      fetchImpl,
      key,
      "mutation ($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { identifier url } } }",
      {
        input: {
          id: row.id,
          teamId,
          title: input.title,
          ...(input.description !== undefined && { description: input.description }),
        },
      },
    );
    if (!("data" in created))
      return created.outcome === "absent" ? { outcome: "failed", reason: "unexpected" } : created;
    const issue = at(created.data, "issueCreate", "issue");
    return at(created.data, "issueCreate", "success") === true && issue
      ? made(at(issue, "identifier"), at(issue, "url"))
      : { outcome: "unknown" };
  }
  const posted = await linear(
    fetchImpl,
    key,
    "mutation ($input: CommentCreateInput!) { commentCreate(input: $input) { success comment { url issue { identifier } } } }",
    { input: { id: row.id, issueId: input.issue, body: input.body } },
  );
  if (!("data" in posted))
    return posted.outcome === "absent" ? { outcome: "failed", reason: "not_found" } : posted;
  const comment = at(posted.data, "commentCreate", "comment");
  return at(posted.data, "commentCreate", "success") === true && comment
    ? made(at(comment, "issue", "identifier"), at(comment, "url"))
    : { outcome: "unknown" };
}

type Settled = Exclude<Sent, { outcome: "absent" | "failed" }>;
const decided = "decided_at=coalesce(decided_at, greatest(clock_timestamp(), created_at))";
// The App call row's outcome for a send, in the words project_app_calls keeps.
const callOutcome = (sent: Settled) =>
  sent.outcome === "done"
    ? "ok"
    : sent.outcome === "unknown"
      ? "unreachable"
      : ["not_found", "app_refused", "limit_reached"].includes(sent.reason)
        ? sent.reason
        : "unexpected";

/**
 * The person's answer on a write's card. Null when it is not theirs to decide (another person's,
 * another project's, or a reply that was never shown). Confirming sends it once; confirming a write
 * whose outcome is unknown reads it back first. Cancelling stops a write not yet sent.
 */
export async function decideWrite(
  pool: Pool,
  fetchImpl: typeof fetch,
  secrets: ModelSecrets | undefined,
  decision: { projectId: string; writeId: string; actorId: string; confirm: boolean },
): Promise<{ write: AppWriteDto } | null> {
  const { projectId, writeId, actorId, confirm } = decision;
  type Step =
    | { done: AppWriteDto }
    | { send: WriteRow; key: string; ciphertext: string; check: boolean; callId: string }
    | null;
  const step = await inTransaction(pool, async (c): Promise<Step> => {
    if (!(await authority(c, projectId, actorId, "project.read"))) return null;
    const {
      rows: [row],
    } = await c.query<WriteRow>(
      `SELECT w.* FROM project_app_writes w WHERE w.id=$1 AND w.project_id=$2 AND w.proposed_by=$3
         AND EXISTS(SELECT 1 FROM chat_messages m WHERE m.iris_call_id=w.iris_call_id)
       FOR UPDATE`,
      [writeId, projectId, actorId],
    );
    if (!row) return null;
    const shown = writeDto(row);
    const update = async (sql: string, values: unknown[] = []) =>
      (
        await c.query<WriteRow>(`UPDATE project_app_writes SET ${sql} WHERE id=$1 RETURNING *`, [
          writeId,
          ...values,
        ])
      ).rows[0] as WriteRow;
    if (shown.state === "expired" && row.state === "proposed")
      return { done: writeDto(await update("state='expired'")) };
    if (!confirm)
      return {
        done:
          row.state === "proposed" ? writeDto(await update(`state='cancelled',${decided}`)) : shown,
      };
    // Only a write not sent yet, or one whose outcome is unknown, is sent (or read back).
    if (shown.state !== "proposed" && shown.state !== "unknown") return { done: shown };
    const refuse = async (reason: AppCallRefusal) => ({
      done: writeDto(await update(`state='refused',reason=$2,${decided}`, [reason])),
    });
    // A person who lost the right to submit work since the proposal cannot send it. A write
    // whose outcome is unknown stays so, here and below: it may have happened.
    if (!(await authority(c, projectId, actorId, APP_WRITE_RIGHT)))
      return shown.state === "unknown" ? { done: shown } : refuse("not_allowed");
    const app = row.app as ProjectApp;
    const {
      rows: [connection],
    } = await c.query(
      "SELECT secret_ciphertext,key_id,refused_at FROM project_apps WHERE project_id=$1 AND app=$2",
      [projectId, app],
    );
    const key =
      connection && !connection.refused_at
        ? secrets?.open(connection.secret_ciphertext, connection.key_id, { projectId, app })
        : undefined;
    if (key === undefined)
      return shown.state === "unknown" ? { done: shown } : refuse("not_connected");
    const {
      rows: [count],
    } = await c.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM project_app_calls WHERE execution_id=$1",
      [writeId],
    );
    const index = count?.n ?? 0;
    if (index >= CALLS_PER_WRITE)
      return shown.state === "unknown" ? { done: shown } : refuse("limit_reached");
    const check = shown.state === "unknown";
    const callId = randomUUID();
    await c.query(
      `INSERT INTO project_app_calls(id,project_id,app,operation,actor_id,execution_id,call_index)
       VALUES($1,$2,$3,$4,$5,$6,$7)`,
      [callId, projectId, app, row.operation, actorId, writeId, index],
    );
    // A first send is counted now; a send after a read back is counted when the read back
    // finds nothing.
    const sending = await update(
      `state='sending',decided_at=greatest(clock_timestamp(), created_at)${check ? "" : ",sends=sends+1"}`,
    );
    return { send: sending, key, ciphertext: connection.secret_ciphertext, check, callId };
  });
  if (step === null) return null;
  if ("done" in step) return { write: step.done };
  const { send: row, key, ciphertext, check, callId } = step;
  const operation = row.operation as AppOperation;
  // An unknown outcome is read back first: a write that happened is never sent twice.
  let sent: Sent = check
    ? await readBack(fetchImpl, key, operation, row.id)
    : { outcome: "absent" };
  // A read back Linear refused (a revoked key, a rate limit) settles nothing: the write may have
  // happened, so it stays unknown; the refusal is still recorded and a refused key marked.
  const settled = !(check && sent.outcome === "refused");
  if (sent.outcome === "absent") {
    const counted =
      !check ||
      Boolean(
        (
          await pool.query(
            "UPDATE project_app_writes SET sends=sends+1 WHERE id=$1 AND state='sending' AND sends<$2",
            [row.id, SENDS_PER_WRITE],
          )
        ).rowCount,
      );
    // Known absent after its last send: refused, nothing more is sent.
    sent = counted
      ? await send(fetchImpl, key, row)
      : { outcome: "refused", reason: "limit_reached" };
  }
  // A write Linear answered with errors (even beside partial data) is refused only once a read
  // back proves it absent; otherwise it stays unknown, to be checked again.
  let keyRefused = sent.outcome === "refused" && sent.keyRefused === true;
  if (sent.outcome === "failed") {
    const back = await readBack(fetchImpl, key, operation, row.id);
    keyRefused = back.outcome === "refused" && back.keyRefused === true;
    sent =
      back.outcome === "absent"
        ? { outcome: "refused", reason: sent.reason }
        : back.outcome === "refused"
          ? { outcome: "unknown" }
          : back;
  }
  const final: Settled =
    sent.outcome === "absent" || sent.outcome === "failed"
      ? { outcome: "refused", reason: "unexpected" }
      : sent;
  const write = await inTransaction(pool, async (c) => {
    await c.query(
      "UPDATE project_app_calls SET outcome=$2, ended_at=greatest(clock_timestamp(), started_at) WHERE id=$1",
      [callId, callOutcome(final)],
    );
    if (keyRefused)
      await c.query(
        `UPDATE project_apps SET refused_at=coalesce(refused_at, clock_timestamp())
         WHERE project_id=$1 AND app=$2 AND secret_ciphertext=$3`,
        [projectId, row.app, ciphertext],
      );
    const [sql, values]: [string, unknown[]] = !settled
      ? ["state='unknown'", []]
      : final.outcome === "done"
        ? ["state='done',result=$2", [JSON.stringify(final.result)]]
        : final.outcome === "refused"
          ? ["state='refused',reason=$2", [final.reason]]
          : ["state='unknown'", []];
    const {
      rows: [updated],
    } = await c.query<WriteRow>(
      `UPDATE project_app_writes SET ${sql} WHERE id=$1 AND state='sending' RETURNING *`,
      [row.id, ...values],
    );
    return updated ?? row;
  });
  return { write: writeDto(write) };
}
