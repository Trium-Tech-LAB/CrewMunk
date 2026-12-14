// D32 Chat: each person's private conversations with Iris in a project. Only the owner reads,
// lists, searches, appends or deletes; anyone else, managers and access administrators included,
// gets 404. Messages are append-only. M2 lot 2: where the server enables it, Iris replies through
// one metered model call admitted against the shared caps first. M2 lot 3 (D32 long threads): on
// the same path, a summary of older turns as its own record. M2 lot 4 (D32 personal memory): on
// the same path again, notes learned from the person's own typed words, private to that person
// and project, and given to their replies as data.
import { randomUUID } from "node:crypto";
import {
  APP_OPERATIONS,
  AddChatMessageBodySchema,
  type AppCallResult,
  AppWriteParamsSchema,
  AppWriteResponseSchema,
  ChatConversationParamsSchema,
  ChatConversationQuerySchema,
  ChatConversationResponseSchema,
  ChatConversationsResponseSchema,
  ChatDraftParamsSchema,
  ChatDraftsResponseSchema,
  type ChatIrisOutcome,
  type ChatIrisRefusal,
  ChatMemoryNoteDtoSchema,
  ChatMemoryNoteParamsSchema,
  ChatMemoryNoteResponseSchema,
  ChatMemoryResponseSchema,
  ChatMemorySettingsSchema,
  ChatMemorySwitchSchema,
  ChatSearchQuerySchema,
  ChatSearchResponseSchema,
  CreateChatConversationBodySchema,
  CreateChatDraftBodySchema,
  EditChatMemoryNoteBodySchema,
  type ProjectDto,
  ProjectIdParamsSchema,
  canonicalJson,
} from "@crewmunk/contracts";
import type { Pool, PoolClient } from "@crewmunk/db";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { type AccessControl, E1Error } from "./access.js";
import {
  type IrisCall,
  type LearningCall,
  type Row,
  appReadsColumn,
  conversationDto,
  draftDto,
  ensureMain,
  irisDecision,
  irisMode,
  irisOutcome,
  latestSummary,
  messageDto,
  ownedConversation,
  projectFacts,
  reserveCall,
  scheduleDueColumn,
  summaryDto,
  summaryOf,
  sweepLostCalls,
} from "./chat-records.js";
import {
  ACCOUNT_MAX_HOLD_CENTS,
  type IrisRoute,
  callAccount,
  irisRoute,
  sameRoute,
} from "./iris-account.js";
import {
  IRIS_CONTEXT_TURNS,
  IRIS_LEARN_EVERY,
  IRIS_LEARN_PER_DAY,
  IRIS_LEARN_TURNS,
  IRIS_MAX_NOTES,
  IRIS_SUMMARY_TURNS,
  type IrisConfig,
  type IrisPlanRequest,
  type IrisResult,
  afterReads,
  callIris,
  irisAfterReadsBody,
  irisAfterScriptBody,
  irisMemoryBody,
  irisPlanBody,
  irisRequestBody,
  irisSummaryBody,
  irisSummaryDue,
  learnedNotes,
  readRequests,
  scriptName,
  scriptRequest,
  sensitiveNote,
  storableNote,
  storableSummary,
} from "./iris.js";
import { type ModelSecrets, modelSecretsFromEnvironment } from "./model-secrets.js";
import {
  type AppGateway,
  createAppGateway,
  inTransaction,
  readableApps,
} from "./workflow/app-gateway.js";
import {
  APP_WRITE_RIGHT,
  appWriteColumn,
  decideWrite,
  proposeWrite,
} from "./workflow/app-writes.js";
import { type CodeMode, createCodeMode } from "./workflow/codemode.js";
import { authority } from "./workflow/data.js";
import { lockAttributedBudget } from "./workflow/plan-budget.js";
import { hashText, storageText } from "./workshop/data.js";
import { WorkshopError } from "./workshop/errors.js";

const PAGE = 100;
const SEARCH_LIMIT = 50;
const MAX_CONVERSATIONS = 50;
const MAX_DRAFTS = 200;
export const MAX_MESSAGES = 10_000;

// D32 personal memory: a note with the typed message it was learned from.
const NOTES = `SELECT n.*,m.conversation_id AS source_conversation_id,m.sequence AS source_sequence,
    m.text AS source_text,m.created_at AS source_created_at
  FROM chat_memory_notes n JOIN chat_messages m ON m.id=n.source_message_id
  WHERE n.project_id=$1 AND n.owner_id=$2`;
const noteDto = (r: Row) =>
  ChatMemoryNoteDtoSchema.parse({
    id: r.id,
    text: r.text,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
    source: {
      messageId: r.source_message_id,
      conversationId: r.source_conversation_id,
      sequence: r.source_sequence,
      text: r.source_text,
      createdAt: (r.source_created_at as Date).toISOString(),
    },
  });

// The person's memory row in the project, locked, created at first need with its cursor at now:
// their memory starts there, and nothing they typed before is ever read. Its lock orders
// learning, settling and the person's own controls.
async function memoryState(client: PoolClient, projectId: string, ownerId: string) {
  await client.query(
    `INSERT INTO chat_memory_state(project_id,owner_id,learning,read_to,updated_at)
     VALUES($1,$2,true,clock_timestamp(),clock_timestamp()) ON CONFLICT DO NOTHING`,
    [projectId, ownerId],
  );
  return (
    await client.query(
      "SELECT learning FROM chat_memory_state WHERE project_id=$1 AND owner_id=$2 FOR UPDATE",
      [projectId, ownerId],
    )
  ).rows[0] as { learning: boolean };
}

// A forget (`learning` null) or a change of the switch moves the barrier to now: no word written
// before it is ever learned, not even by a learning call already in flight (the database refuses
// its notes). Choosing the value already set moves nothing. A new row starts its cursor at now,
// which already bars every earlier word.
// shortcut: the cursor and the barrier compare clock_timestamp() values, so a backwards clock step
// on the database host could let a word written just before a forget pass it; a global message
// sequence would remove that: add one if the host clock cannot be trusted.
async function moveBarrier(
  client: PoolClient,
  projectId: string,
  ownerId: string,
  learning: boolean | null = null,
) {
  const { rows } = await client.query(
    `INSERT INTO chat_memory_state(project_id,owner_id,learning,read_to,forgot_at,updated_at)
     VALUES($1,$2,coalesce($3::boolean,true),clock_timestamp(),clock_timestamp(),clock_timestamp())
     ON CONFLICT (project_id,owner_id) DO UPDATE
       SET learning=coalesce($3::boolean,chat_memory_state.learning),
           forgot_at=CASE WHEN $3::boolean IS NULL OR $3::boolean<>chat_memory_state.learning
             THEN greatest(clock_timestamp(),chat_memory_state.forgot_at)
             ELSE chat_memory_state.forgot_at END,
           updated_at=clock_timestamp()
     RETURNING learning`,
    [projectId, ownerId, learning],
  );
  return rows[0].learning as boolean;
}

// Under the conversation lock, inside the message's transaction.
async function admitIris(
  client: PoolClient,
  route: IrisRoute,
  project: ProjectDto,
  ownerId: string,
  conversationId: string,
  messageId: string,
  hostKeyId: string | undefined,
  // P3 lot C: Iris reads by script where the Code Mode sandbox runs here.
  script = false,
  // P3 lot F2: a scheduled read never proposes a write.
  writable = true,
): Promise<{ outcome: ChatIrisOutcome } | { call: IrisCall }> {
  await sweepLostCalls(client);
  // P3 lot B: where the project connected an App, the reply may read it first: its hold covers
  // two requests. When the caps leave room for one only, Iris answers without reading.
  const apps = await readableApps(client, project.id, hostKeyId);
  let steps: 1 | 2 =
    apps && (route.via === "host" || route.holdCents * 2 <= ACCOUNT_MAX_HOLD_CENTS) ? 2 : 1;
  let decision = await irisDecision(client, route, project, true, steps);
  if ("refusal" in decision && steps === 2) {
    steps = 1;
    decision = await irisDecision(client, route, project, true, steps);
  }
  if ("refusal" in decision) return { outcome: { status: "refused", reason: decision.refusal } };
  // P3 lot D: by script only, to Linear, for a person who may submit work in the project.
  const writes =
    writable &&
    script &&
    Boolean(apps?.apps.includes("linear")) &&
    (await authority(client, project.id, ownerId, APP_WRITE_RIGHT));
  const reads = steps === 2 && apps ? { ...apps, script, writes } : undefined;
  // Only this person's own thread: no other member's message or draft is ever read here. The
  // latest summary stands in for the turns it covers. D32 personal memory: the person's own notes
  // in this project, never another's and never another project's.
  const summary = await latestSummary(client, conversationId);
  const turns = await client.query(
    // P3 lot F1: the person's own reminders are notes to themselves, not turns Iris answers.
    "SELECT role,text FROM chat_messages WHERE conversation_id=$1 AND sequence>$2 AND role<>'schedule' ORDER BY sequence DESC LIMIT $3",
    [conversationId, summary?.to_sequence ?? 0, IRIS_CONTEXT_TURNS],
  );
  const notes = await client.query(
    "SELECT text FROM chat_memory_notes WHERE project_id=$1 AND owner_id=$2 ORDER BY created_at,id",
    [project.id, ownerId],
  );
  const body = irisRequestBody(
    await projectFacts(client, project),
    turns.rows,
    summaryOf(summary),
    notes.rows.map((row) => row.text),
    reads,
  );
  const id = await reserveCall(
    client,
    route,
    decision.bindingId,
    conversationId,
    "reply",
    messageId,
    null,
    steps,
  );
  return {
    call: {
      id,
      purpose: "reply",
      projectId: project.id,
      conversationId,
      messageId,
      bindingId: decision.bindingId,
      body,
      ...(reads && { reads: { actorId: ownerId, apps: reads.apps, writes: reads.writes } }),
    },
  };
}

// D32 long threads: under the conversation lock, after a reply settled. A summary is due only
// once IRIS_CONTEXT_TURNS turns lie past the last one (irisSummaryDue), and it is one admitted
// call like a reply: a refusal makes none, and the next reply tries again.
async function admitSummary(
  client: PoolClient,
  route: IrisRoute,
  project: ProjectDto,
  conversationId: string,
): Promise<IrisCall | null> {
  const previous = await latestSummary(client, conversationId);
  const coveredTo = (previous?.to_sequence as number | undefined) ?? 0;
  const { last } = (
    await client.query(
      "SELECT coalesce(max(sequence),0) AS last FROM chat_messages WHERE conversation_id=$1",
      [conversationId],
    )
  ).rows[0];
  const cut = irisSummaryDue(last, coveredTo);
  if (cut === null) return null;
  await sweepLostCalls(client);
  const decision = await irisDecision(client, route, project, true);
  if ("refusal" in decision) return null;
  const turns = await client.query(
    // P3 lot F: reminders come too, as places in the range (irisSummaryBody leaves out their
    // words), but only conversation turns count toward the limit: a run of reminders never pushes
    // the range off the last summary's end. Fewer turns than the limit read from just after it.
    `WITH kept AS (
       SELECT sequence FROM chat_messages WHERE conversation_id=$1 AND sequence>$2 AND sequence<=$3
         AND role<>'schedule' ORDER BY sequence DESC LIMIT $4)
     SELECT sequence,role,CASE WHEN role='schedule' THEN '' ELSE text END AS text
     FROM chat_messages WHERE conversation_id=$1 AND sequence<=$3
       AND sequence>=(SELECT CASE WHEN count(*)<$4 THEN $2+1 ELSE min(sequence) END FROM kept)
     ORDER BY sequence DESC`,
    [conversationId, coveredTo, cut, IRIS_SUMMARY_TURNS],
  );
  // Only reminders since the last summary: nothing for Iris to summarize, so no call.
  if (!turns.rows.some((row) => row.role !== "schedule")) return null;
  const { body, ...range } = irisSummaryBody(
    await projectFacts(client, project),
    summaryOf(previous),
    turns.rows,
  );
  const id = await reserveCall(client, route, decision.bindingId, conversationId, "summary");
  return {
    id,
    purpose: "summary",
    projectId: project.id,
    conversationId,
    range,
    bindingId: decision.bindingId,
    body,
  };
}

// D32 personal memory: under the conversation lock, after a reply was answered. Due once
// IRIS_LEARN_EVERY of the person's typed messages lie past the cursor and the barrier, and at most
// IRIS_LEARN_PER_DAY times a day; one admitted call like a reply: a refusal makes none, and the
// next reply asks again.
async function admitMemory(
  client: PoolClient,
  route: IrisRoute,
  project: ProjectDto,
  ownerId: string,
  conversationId: string,
): Promise<LearningCall | null> {
  if (!(await memoryState(client, project.id, ownerId)).learning) return null;
  // The person's own typed messages in this project, any conversation: never Iris's turns, a
  // summary or another member's words. shortcut: scans the person's messages with no created_at
  // index; add one when threads grow.
  const typed = `FROM chat_messages m JOIN chat_conversations c ON c.id=m.conversation_id
    JOIN chat_memory_state s ON s.project_id=c.project_id AND s.owner_id=c.owner_id
    WHERE c.project_id=$1 AND c.owner_id=$2 AND m.role='user'
      AND m.created_at>coalesce(greatest(s.read_to,s.forgot_at),'-infinity')`;
  const mine = [project.id, ownerId];
  const { due } = (
    await client.query(`SELECT count(*)>=$3::int AS due FROM (SELECT 1 ${typed} LIMIT $3::int) x`, [
      ...mine,
      IRIS_LEARN_EVERY,
    ])
  ).rows[0];
  if (!due) return null;
  const { today } = (
    await client.query(
      `SELECT count(*)::int AS today FROM chat_iris_calls call
       JOIN chat_conversations c ON c.id=call.conversation_id
       WHERE c.project_id=$1 AND c.owner_id=$2 AND call.purpose='memory'
         AND call.created_at>clock_timestamp()-interval '1 day'`,
      mine,
    )
  ).rows[0];
  if (today >= IRIS_LEARN_PER_DAY) return null;
  await sweepLostCalls(client);
  const decision = await irisDecision(client, route, project, true);
  if ("refusal" in decision) return null;
  const turns = (
    await client.query(
      `SELECT m.id,m.text ${typed} ORDER BY m.created_at DESC,m.id DESC LIMIT $3`,
      [...mine, IRIS_LEARN_TURNS],
    )
  ).rows;
  // The cursor passes every word read now, whatever the call becomes, so learning never pays twice
  // for the same words. Read in SQL: a JavaScript date would drop the microseconds.
  await client.query(
    `UPDATE chat_memory_state SET updated_at=clock_timestamp(),
       read_to=greatest((SELECT created_at FROM chat_messages WHERE id=$3),read_to)
     WHERE project_id=$1 AND owner_id=$2`,
    [...mine, turns[0].id],
  );
  const learn = irisMemoryBody(turns);
  if (!learn) return null;
  const id = await reserveCall(client, route, decision.bindingId, conversationId, "memory");
  return {
    id,
    purpose: "memory",
    projectId: project.id,
    conversationId,
    ownerId,
    refs: learn.refs,
    bindingId: decision.bindingId,
    body: learn.body,
  };
}

// The notes a learning call brought back, past duplicates and the bound. The database refuses a
// note from words written before the person's last forget or switch, or while learning is off
// (chat_memory_notes_guard): only that note is dropped, under a savepoint; the call stays settled.
async function storeNotes(
  client: PoolClient,
  call: LearningCall,
  notes: { messageId: string; text: string }[],
) {
  const kept = (
    await client.query("SELECT text FROM chat_memory_notes WHERE project_id=$1 AND owner_id=$2", [
      call.projectId,
      call.ownerId,
    ])
  ).rows.map((row) => String(row.text).toLowerCase());
  for (const note of notes) {
    if (kept.length >= IRIS_MAX_NOTES || kept.includes(note.text.toLowerCase())) continue;
    await client.query("SAVEPOINT note");
    try {
      await client.query(
        `INSERT INTO chat_memory_notes(id,project_id,owner_id,source_message_id,iris_call_id,text,
           created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,clock_timestamp(),clock_timestamp())`,
        [randomUUID(), call.projectId, call.ownerId, note.messageId, call.id, note.text],
      );
      await client.query("RELEASE SAVEPOINT note");
      kept.push(note.text.toLowerCase());
    } catch (error) {
      await client.query("ROLLBACK TO SAVEPOINT note");
      if ((error as { code?: string }).code !== "23514") throw error;
    }
  }
}

// Settles whatever the person's access is now: money is recorded even after a removal (D32: a
// re-added member gets the thread back). Lock order: project, conversation, the person's memory
// row for a learning call, then the call row before the caps, as admission takes them.
async function settleIris(pool: Pool, call: IrisCall, result: IrisResult) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT id FROM projects WHERE id=$1 FOR SHARE", [call.projectId]);
    await client.query("SELECT id FROM chat_conversations WHERE id=$1 FOR UPDATE", [
      call.conversationId,
    ]);
    const learning =
      call.purpose === "memory" &&
      (await memoryState(client, call.projectId, call.ownerId)).learning;
    const { state } = (
      await client.query("SELECT state FROM chat_iris_calls WHERE id=$1 FOR UPDATE", [call.id])
    ).rows[0];
    await lockAttributedBudget(client, call.bindingId);
    if (state === "reserved") {
      const settled = !result.sent ? "not_sent" : result.costCents === null ? "unknown" : "settled";
      await client.query(
        `UPDATE chat_iris_calls SET state=$2,spent_cents=$3,prompt_tokens=$4,completion_tokens=$5,
           settled_at=clock_timestamp() WHERE id=$1`,
        [
          call.id,
          settled,
          result.sent ? result.costCents : null,
          result.sent ? result.promptTokens : null,
          result.sent ? result.completionTokens : null,
        ],
      );
      const text = result.sent ? result.reply : null;
      const summary = call.purpose === "summary" ? storableSummary(text) : null;
      // A summary that cannot be stored is dropped, like a reply; its cost stays recorded above.
      if (call.purpose === "summary" && summary)
        await client.query(
          `INSERT INTO chat_summaries(id,conversation_id,iris_call_id,from_sequence,to_sequence,text,
             created_at) VALUES($1,$2,$3,$4,$5,$6,clock_timestamp())`,
          [
            randomUUID(),
            call.conversationId,
            call.id,
            call.range.fromSequence,
            call.range.toSequence,
            summary,
          ],
        );
      // A learning call's notes, only while the person's learning is still on.
      if (call.purpose === "memory" && learning)
        await storeNotes(client, call, learnedNotes(text, call.refs));
      const { next } = (
        await client.query(
          "SELECT coalesce(max(sequence),0)+1 AS next FROM chat_messages WHERE conversation_id=$1",
          [call.conversationId],
        )
      ).rows[0];
      // A reply that cannot be stored is dropped; its cost stays recorded above.
      if (
        call.purpose === "reply" &&
        text &&
        !text.includes("\u0000") &&
        Buffer.byteLength(text) <= 32768 &&
        next <= MAX_MESSAGES
      ) {
        await client.query(
          `INSERT INTO chat_messages(id,conversation_id,sequence,role,text,request_key,
             request_payload_hash,iris_call_id,created_at)
           VALUES($1,$2,$3,'iris',$4,$5,$6,$5,clock_timestamp())`,
          [randomUUID(), call.conversationId, next, text, call.id, hashText(text)],
        );
        await client.query(
          "UPDATE chat_conversations SET updated_at=clock_timestamp() WHERE id=$1",
          [call.conversationId],
        );
      }
    }
    const outcome = call.purpose === "reply" ? await irisOutcome(client, call.messageId) : null;
    await client.query("COMMIT");
    return outcome ?? ({ status: "failed", cost: "unknown" } as const);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

// COLLAB23 (contract 9.2 step 1): a plan draft for a shared request, admitted like a reply (the
// metered right, the shared caps, one Go call's hold, one call at a time on the account) inside the
// plan command's transaction. The call sits in the asker's own default thread, so Usage counts it
// as theirs; it reads the shared request only, never a thread.
export async function admitPlanDraft(
  client: PoolClient,
  iris: IrisConfig,
  project: ProjectDto,
  askerId: string,
  requestId: string,
  request: IrisPlanRequest,
): Promise<{ refusal: ChatIrisRefusal } | { call: IrisCall }> {
  await sweepLostCalls(client);
  // Plan drafts go through the Go host only for now (D70 lot 5 covers Chat).
  const route = { via: "host", config: iris } as const;
  const decision = await irisDecision(client, route, project, true);
  if ("refusal" in decision) return decision;
  const conversationId = String((await ensureMain(client, project.id, askerId, true)).id);
  const body = irisPlanBody(await projectFacts(client, project), request);
  const id = await reserveCall(
    client,
    route,
    decision.bindingId,
    conversationId,
    "plan",
    null,
    requestId,
  );
  return {
    call: {
      id,
      purpose: "plan",
      projectId: project.id,
      conversationId,
      bindingId: decision.bindingId,
      body,
    },
  };
}

/** Sends an admitted plan call and settles it, whatever the draft becomes; returns the draft. */
export async function draftPlan(pool: Pool, iris: IrisConfig, call: IrisCall) {
  const result = await callIris(iris, call, AbortSignal.timeout(iris.timeoutMs));
  await settleIris(pool, call, result);
  return result.sent ? result.reply : null;
}

// Only the timeout ends a call: closing the page must not turn a reply into an unknown cost.
// The call settles anyway, and a replay of the message reports it (pending, then replied).
async function runIris(
  pool: Pool,
  route: IrisRoute,
  call: IrisCall,
  secrets: ModelSecrets | undefined,
  gateway?: AppGateway,
  codeMode?: CodeMode,
) {
  const send = (body: unknown) =>
    route.via === "account"
      ? callAccount(route, secrets, body)
      : callIris(route.config, { id: call.id, body }, AbortSignal.timeout(route.config.timeoutMs));
  let result = await send(call.body);
  // P3 lot B: a reply admitted to read may first ask for reads. The gateway runs each one as the
  // person, checking their rights, the connection and its bounds again; one more request then
  // answers with what was read, under the same call row and hold. P3 lot C: or it asks to run
  // one script, in the sandbox, whose every read goes through the same gateway.
  if (result.sent && call.purpose === "reply" && call.reads && gateway) {
    const context = {
      projectId: call.projectId,
      actorId: call.reads.actorId,
      executionId: call.id,
    };
    const read = (operation: string, input: unknown) =>
      gateway
        .call(context, operation, input)
        .catch((): AppCallResult => ({ ok: false, reason: "unexpected" }));
    const first = call.body as Parameters<typeof irisAfterReadsBody>[0];
    const asked = readRequests(result.reply);
    const script = !asked && codeMode ? scriptRequest(result.reply) : null;
    let second: Parameters<typeof send>[0] | undefined;
    if (asked) {
      const done = [];
      for (const { operation, input } of asked)
        done.push({ operation, result: await read(operation, input) });
      second = irisAfterReadsBody(first, result.reply ?? "", done);
    } else if (script && codeMode) {
      // The script calls an operation by its script name; only the offered ones exist: the
      // connected Apps' reads, and their writes where the person may write (P3 lot D).
      const offered = new Map(
        Object.entries(APP_OPERATIONS)
          .filter(
            ([, operation]) =>
              call.reads?.apps.includes(operation.app) &&
              ((operation.effect as string) === "read" || call.reads.writes),
          )
          .map(([name, operation]) => [scriptName(name), { name, operation }]),
      );
      // The first write proposed ends the script: it waits for the person's card.
      const stop = new AbortController();
      let proposed: { operation: string; input: unknown } | undefined;
      const run = await codeMode.run(
        script,
        [...offered].map(([tool, { operation }]) => ({
          name: tool,
          description: operation.description,
        })),
        async (tool, input): Promise<AppCallResult> => {
          const found = offered.get(tool);
          if (!found) return { ok: false, reason: "unknown_operation" };
          if ((found.operation.effect as string) === "read") return read(found.name, input);
          if (proposed) return { ok: false, reason: "limit_reached" };
          const made = await proposeWrite(pool, secrets, context, found.name, input).catch(
            (): AppCallResult => ({ ok: false, reason: "unexpected" }),
          );
          if (made.ok) {
            // What the card shows: the input as its schema read it.
            proposed = {
              operation: found.name,
              input: found.operation.input.safeParse(input).data,
            };
            stop.abort();
          }
          return made;
        },
        stop.signal,
      );
      second = irisAfterScriptBody(first, result.reply ?? "", run, proposed);
    }
    if (second) result = afterReads(result, await send(second));
  }
  return settleIris(pool, call, result);
}

/** Returns the earlier row for a repeated request key, refusing one reused with another payload. */
async function replayed(client: PoolClient, sql: string, values: unknown[], hash: string) {
  const old = (await client.query(sql, values)).rows[0];
  if (old && (old.create_payload_hash ?? old.request_payload_hash) !== hash)
    throw new WorkshopError("REQUEST_CONFLICT");
  return old as Row | undefined;
}

export function registerChat(
  app: FastifyInstance,
  access: AccessControl,
  pool: Pool,
  iris: IrisConfig | null,
  // D70 lot 5: opens the key of the account Iris answers through, where the budget manager chose one.
  secrets: ModelSecrets | undefined = modelSecretsFromEnvironment(process.env),
  // P3 lot B: where the App gateway sends; tests give a stand-in (E3Options.appFetch).
  appFetch: typeof fetch = fetch,
  // P3 lot C: the Code Mode sandbox, where its package is installed; tests may leave it out.
  // P3 lot E: null turns it off, so R08 can compare direct typed calls with Code Mode.
  sandbox: CodeMode | null | undefined = createCodeMode(),
): ScheduledTurns {
  const codeMode = sandbox ?? undefined;
  const prefix = "/api/chat/projects/:projectId";
  const gateway = createAppGateway(pool, appFetch, secrets);
  // D32 personal memory learns only where the server turns it on, in a project Iris answers in.
  const learns = (projectId: string) =>
    Boolean(iris?.learning && iris.projectIds.includes(projectId));
  // A stopping server waits for the learning calls it started, so none is left reserved, then
  // unknown, which would stop every later call on the account; it starts no new one. Each is held
  // from its admission, before its request ends, so the pool cannot end under it (app.ts ends it
  // in an onClose hook, after this one).
  const inFlight = new Set<Promise<void>>();
  let closing = false;
  app.addHook("preClose", async () => {
    closing = true;
    await Promise.allSettled(inFlight);
  });
  const hold = () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    inFlight.add(held);
    return () => {
      inFlight.delete(held);
      release();
    };
  };
  // D32 long threads: after a reply, typed or scheduled, under the conversation lock. The route
  // is read again: the manager may have stopped or changed the account, or deleted it, while the
  // reply waited for its provider. A summary goes only through the account (or host) the reply
  // used, and only while it is still the project's.
  const summaryAfter = async (
    client: PoolClient,
    ownerId: string,
    project: ProjectDto,
    conversationId: string,
    used: IrisRoute,
  ) => {
    await ownedConversation(client, project.id, ownerId, conversationId, true);
    const now = await irisRoute(client, iris, project.id, secrets?.keyId);
    if (!sameRoute(now, used)) return null;
    const summary = await admitSummary(client, now, project, conversationId);
    return summary && { summary, route: now };
  };
  // project.read is enough for one's own thread; a non-member gets 404 from projectFor. Writes
  // only share-lock the project row, so access changes serialize with them but threads do not.
  const chat = <T>(
    request: FastifyRequest,
    projectId: string,
    action: (client: PoolClient, ownerId: string, project: ProjectDto) => Promise<T>,
    readOnly = false,
  ) => {
    const scoped = async (client: PoolClient) => {
      const ownerId = access.identity(request).user.id;
      const project = await access.projectFor(client, ownerId, projectId);
      return action(client, ownerId, project);
    };
    // Pure reads take one snapshot without the project lock (they hold nothing back).
    return readOnly
      ? access.readTransaction(request, scoped)
      : access.transaction(request, projectId, scoped, "FOR SHARE");
  };

  app.get(`${prefix}/conversations`, { onRequest: access.gate() }, async (request) => {
    const { projectId } = ProjectIdParamsSchema.parse(request.params);
    return chat(request, projectId, async (client, ownerId) => {
      const main = await ensureMain(client, projectId, ownerId);
      const rows = await client.query(
        "SELECT * FROM chat_conversations WHERE project_id=$1 AND owner_id=$2 ORDER BY is_default DESC,updated_at DESC,id",
        [projectId, ownerId],
      );
      return ChatConversationsResponseSchema.parse({
        defaultConversationId: main.id,
        conversations: rows.rows.map(conversationDto),
      });
    });
  });

  app.post(`${prefix}/conversations`, { onRequest: access.gate(true) }, async (request, reply) => {
    const { projectId } = ProjectIdParamsSchema.parse(request.params);
    const body = CreateChatConversationBodySchema.parse(request.body);
    storageText(body.title);
    const hash = hashText(canonicalJson({ title: body.title }));
    const result = await chat(request, projectId, async (client, ownerId) => {
      // Locking Main serializes one person's creations, so a repeated key never races its index.
      await ensureMain(client, projectId, ownerId, true);
      const old = await replayed(
        client,
        "SELECT * FROM chat_conversations WHERE project_id=$1 AND owner_id=$2 AND create_request_key=$3",
        [projectId, ownerId, body.requestKey],
        hash,
      );
      if (old) return { created: false, row: old };
      const { n } = (
        await client.query(
          "SELECT count(*)::int AS n FROM chat_conversations WHERE project_id=$1 AND owner_id=$2",
          [projectId, ownerId],
        )
      ).rows[0];
      if (n >= MAX_CONVERSATIONS) throw new WorkshopError("LIMIT_EXCEEDED");
      const row = (
        await client.query(
          "INSERT INTO chat_conversations(id,project_id,owner_id,title,is_default,create_request_key,create_payload_hash,created_at,updated_at) VALUES($1,$2,$3,$4,false,$5,$6,clock_timestamp(),clock_timestamp()) RETURNING *",
          [randomUUID(), projectId, ownerId, body.title, body.requestKey, hash],
        )
      ).rows[0];
      return { created: true, row };
    });
    return reply
      .code(result.created ? 201 : 200)
      .send({ conversation: conversationDto(result.row) });
  });

  app.get(
    `${prefix}/conversations/:conversationId`,
    { onRequest: access.gate() },
    async (request) => {
      const { projectId, conversationId } = ChatConversationParamsSchema.parse(request.params);
      const { before, after, around } = ChatConversationQuerySchema.parse(request.query);
      // The newest page and `before` read backwards; `after` and a window `around` an older
      // message (M2 lot 3, a search result past the loaded page) read forwards.
      const forwards = after !== undefined || around !== undefined;
      const above = around === undefined ? after : Math.max(0, around - PAGE / 2 - 1);
      return chat(
        request,
        projectId,
        async (client, ownerId, project) => {
          const conversation = await ownedConversation(client, projectId, ownerId, conversationId);
          const rows = (
            await client.query(
              `SELECT m.*, ${appReadsColumn("m.iris_call_id")}, ${appWriteColumn("m.iris_call_id")},
                 ${scheduleDueColumn("m.id")}
               FROM chat_messages m
               WHERE m.conversation_id=$1 AND ($2::int IS NULL OR m.sequence<$2)
                 AND ($3::int IS NULL OR m.sequence>$3) ORDER BY m.sequence ${forwards ? "ASC" : "DESC"} LIMIT $4`,
              [conversationId, before ?? null, above ?? null, PAGE],
            )
          ).rows;
          const page = forwards ? rows : rows.reverse();
          const { first, last } = (
            await client.query(
              "SELECT min(sequence) AS first,max(sequence) AS last FROM chat_messages WHERE conversation_id=$1",
              [conversationId],
            )
          ).rows[0];
          const drafts = await client.query(
            "SELECT * FROM chat_drafts WHERE conversation_id=$1 ORDER BY created_at,id",
            [conversationId],
          );
          return ChatConversationResponseSchema.parse({
            conversation: conversationDto(conversation),
            messages: page.map(messageDto),
            hasEarlier: page.length > 0 && page[0].sequence > first,
            hasLater: page.length > 0 && page[page.length - 1].sequence < last,
            drafts: drafts.rows.map(draftDto),
            iris: await irisMode(client, iris, project, secrets?.keyId),
            summary: summaryDto(await latestSummary(client, conversationId)),
          });
        },
        true,
      );
    },
  );

  app.post(
    `${prefix}/conversations/:conversationId/messages`,
    { onRequest: access.gate(true), bodyLimit: 128 * 1024 },
    async (request, reply) => {
      const { projectId, conversationId } = ChatConversationParamsSchema.parse(request.params);
      const body = AddChatMessageBodySchema.parse(request.body);
      storageText(body.text);
      const hash = hashText(canonicalJson({ text: body.text }));
      const append = async (client: PoolClient) => {
        const { next } = (
          await client.query(
            "SELECT coalesce(max(sequence),0)+1 AS next FROM chat_messages WHERE conversation_id=$1",
            [conversationId],
          )
        ).rows[0];
        if (next > MAX_MESSAGES) throw new WorkshopError("LIMIT_EXCEEDED");
        const row = (
          await client.query(
            "INSERT INTO chat_messages(id,conversation_id,sequence,role,text,request_key,request_payload_hash,created_at) VALUES($1,$2,$3,'user',$4,$5,$6,clock_timestamp()) RETURNING *",
            [randomUUID(), conversationId, next, body.text, body.requestKey, hash],
          )
        ).rows[0];
        await client.query(
          "UPDATE chat_conversations SET updated_at=clock_timestamp() WHERE id=$1",
          [conversationId],
        );
        return row as Row;
      };
      const result = await chat(request, projectId, async (client, ownerId, project) => {
        await ownedConversation(client, projectId, ownerId, conversationId, true);
        const old = await replayed(
          client,
          "SELECT * FROM chat_messages WHERE conversation_id=$1 AND role='user' AND request_key=$2",
          [conversationId, body.requestKey],
          hash,
        );
        const message = old ?? (await append(client));
        const created = !old;
        // D32: words typed where learning cannot run are never read later, once it can. The
        // person's own switch needs nothing here: turning it on moves the barrier past them.
        if (created && !learns(projectId))
          await client.query(
            `UPDATE chat_memory_state SET updated_at=clock_timestamp(),
               read_to=greatest((SELECT created_at FROM chat_messages WHERE id=$3),read_to)
             WHERE project_id=$1 AND owner_id=$2`,
            [projectId, ownerId, message.id],
          );
        const route = await irisRoute(client, iris, projectId, secrets?.keyId);
        if (!route)
          return { created, row: message, iris: { outcome: { status: "simulated" } as const } };
        // A replay reports its call; a message without one (Iris was off or refused) asks again.
        const known = old && (await irisOutcome(client, String(old.id)));
        if (known) return { created, row: message, iris: { outcome: known } };
        return {
          created,
          row: message,
          route,
          iris: await admitIris(
            client,
            route,
            project,
            ownerId,
            conversationId,
            String(message.id),
            secrets?.keyId,
            Boolean(codeMode),
          ),
        };
      });
      const outcome =
        "outcome" in result.iris
          ? result.iris.outcome
          : await runIris(
              pool,
              result.route as IrisRoute,
              result.iris.call,
              secrets,
              gateway,
              codeMode,
            );
      // D32 long threads: after a fresh reply, and only where Iris is on, a summary of the older
      // turns when enough piled up. Before answering, so the account is free for the next message.
      let made: Row | undefined;
      if ("call" in result.iris) {
        try {
          const due = await chat(request, projectId, (client, ownerId, project) =>
            summaryAfter(client, ownerId, project, conversationId, result.route as IrisRoute),
          );
          if (due) {
            const { summary, route: enabled } = due;
            await runIris(pool, enabled, summary, secrets);
            // Its row, if its text could be stored: this request's own call in the owner's thread.
            made = (
              await pool.query("SELECT * FROM chat_summaries WHERE iris_call_id=$1", [summary.id])
            ).rows[0];
          }
        } catch (error) {
          // The reply is stored and settled; a summary that failed is made at a later reply. A call
          // left reserved becomes unknown at the next admission, so nothing is lost.
          request.log.warn({ err: error }, "Iris summary skipped");
        }
      }
      // D32 personal memory: after a fresh answer, a learning call may be due. Its admission is
      // database work only; its call runs once the answer is sent, so the person's reply never
      // waits for it and never fails with it.
      let call: { learning: LearningCall; route: IrisRoute } | null = null;
      let release = () => {};
      if ("call" in result.iris && outcome.status === "replied" && learns(projectId) && !closing) {
        release = hold();
        try {
          call = await chat(request, projectId, async (client, ownerId, project) => {
            await ownedConversation(client, projectId, ownerId, conversationId, true);
            const now = await irisRoute(client, iris, projectId, secrets?.keyId);
            if (!sameRoute(now, result.route)) return null;
            // Sent later with this fresh route, its key included, not the one read before the reply.
            const learning = await admitMemory(client, now, project, ownerId, conversationId);
            return learning && { learning, route: now };
          });
        } catch (error) {
          request.log.warn({ err: error }, "Iris learning skipped");
        }
      }
      try {
        reply.code(result.created ? 201 : 200).send({
          message: messageDto(result.row),
          iris: outcome,
          ...(made && { summary: summaryDto(made) }),
        });
      } finally {
        // A learning call left reserved by a crash becomes unknown at the next admission.
        if (call)
          runIris(pool, call.route, call.learning, secrets)
            .catch((error) => request.log.warn({ err: error }, "Iris learning not settled"))
            .finally(release);
        else release();
      }
      return reply;
    },
  );

  app.post(
    `${prefix}/conversations/:conversationId/drafts`,
    { onRequest: access.gate(true) },
    async (request, reply) => {
      const { projectId, conversationId } = ChatConversationParamsSchema.parse(request.params);
      const body = CreateChatDraftBodySchema.parse(request.body);
      storageText(body.title);
      const hash = hashText(canonicalJson({ title: body.title }));
      const result = await chat(request, projectId, async (client, ownerId) => {
        await ownedConversation(client, projectId, ownerId, conversationId, true);
        const old = await replayed(
          client,
          "SELECT * FROM chat_drafts WHERE conversation_id=$1 AND create_request_key=$2",
          [conversationId, body.requestKey],
          hash,
        );
        if (old) return { created: false, row: old };
        const { n } = (
          await client.query(
            "SELECT count(*)::int AS n FROM chat_drafts WHERE conversation_id=$1",
            [conversationId],
          )
        ).rows[0];
        if (n >= MAX_DRAFTS) throw new WorkshopError("LIMIT_EXCEEDED");
        const row = (
          await client.query(
            "INSERT INTO chat_drafts(id,conversation_id,title,state,create_request_key,create_payload_hash,created_at,updated_at) VALUES($1,$2,$3,'draft',$4,$5,clock_timestamp(),clock_timestamp()) RETURNING *",
            [randomUUID(), conversationId, body.title, body.requestKey, hash],
          )
        ).rows[0];
        return { created: true, row };
      });
      return reply.code(result.created ? 201 : 200).send({ draft: draftDto(result.row) });
    },
  );

  // D32 addendum: the author deletes their own draft while it is not shared; a shared one keeps
  // its request's history. Locking the row orders the delete with sharing.
  app.delete(
    `${prefix}/drafts/:draftId`,
    { onRequest: access.gate(true) },
    async (request, reply) => {
      const { projectId, draftId } = ChatDraftParamsSchema.parse(request.params);
      await chat(request, projectId, async (client, ownerId) => {
        const draft = (
          await client.query(
            `SELECT d.state FROM chat_drafts d JOIN chat_conversations c ON c.id=d.conversation_id
           WHERE d.id=$1 AND c.project_id=$2 AND c.owner_id=$3 FOR UPDATE OF d`,
            [draftId, projectId, ownerId],
          )
        ).rows[0];
        if (!draft) throw new E1Error("NOT_FOUND");
        if (draft.state !== "draft") throw new WorkshopError("CONFLICT");
        await client.query("DELETE FROM chat_drafts WHERE id=$1", [draftId]);
      });
      return reply.code(204).send();
    },
  );

  // D32 addendum: the owner deletes their own empty conversation (no message, no draft, and no
  // Iris call: COLLAB23's plan calls sit in Main, retained). A deleted Main comes back empty on
  // the next list. The conversation lock orders it with appends.
  app.delete(
    `${prefix}/conversations/:conversationId`,
    { onRequest: access.gate(true) },
    async (request, reply) => {
      const { projectId, conversationId } = ChatConversationParamsSchema.parse(request.params);
      await chat(request, projectId, async (client, ownerId) => {
        await ownedConversation(client, projectId, ownerId, conversationId, true);
        const { used } = (
          await client.query(
            `SELECT EXISTS(SELECT 1 FROM chat_messages WHERE conversation_id=$1)
               OR EXISTS(SELECT 1 FROM chat_drafts WHERE conversation_id=$1)
               OR EXISTS(SELECT 1 FROM chat_iris_calls WHERE conversation_id=$1) AS used`,
            [conversationId],
          )
        ).rows[0];
        if (used) throw new WorkshopError("CONFLICT");
        await client.query("DELETE FROM chat_conversations WHERE id=$1", [conversationId]);
      });
      return reply.code(204).send();
    },
  );

  // D32 personal memory (M2 lot 4), for Settings › Memory: the person's own notes in this project.
  // Only they list, edit, forget or switch them. Anyone else, managers and access administrators
  // included, reaches only their own memory, and a note that is not theirs answers 404, as one
  // that does not exist. The routes work whether Iris is on or not.
  app.get(`${prefix}/memory`, { onRequest: access.gate() }, async (request) => {
    const { projectId } = ProjectIdParamsSchema.parse(request.params);
    return chat(
      request,
      projectId,
      async (client, ownerId) => {
        const state = (
          await client.query(
            "SELECT learning FROM chat_memory_state WHERE project_id=$1 AND owner_id=$2",
            [projectId, ownerId],
          )
        ).rows[0];
        const notes = await client.query(`${NOTES} ORDER BY n.created_at,n.id`, [
          projectId,
          ownerId,
        ]);
        // On by default (D32); learning is reported off wherever it cannot run.
        const enabled = state?.learning ?? true;
        return ChatMemoryResponseSchema.parse({
          enabled,
          learning: enabled && learns(projectId),
          notes: notes.rows.map(noteDto),
        });
      },
      true,
    );
  });

  app.put(`${prefix}/memory`, { onRequest: access.gate(true) }, async (request) => {
    const { projectId } = ProjectIdParamsSchema.parse(request.params);
    const { enabled } = ChatMemorySwitchSchema.parse(request.body);
    return chat(request, projectId, async (client, ownerId) => {
      const stored = await moveBarrier(client, projectId, ownerId, enabled);
      return ChatMemorySettingsSchema.parse({
        enabled: stored,
        learning: stored && learns(projectId),
      });
    });
  });

  app.patch(`${prefix}/memory/notes/:noteId`, { onRequest: access.gate(true) }, async (request) => {
    const { projectId, noteId } = ChatMemoryNoteParamsSchema.parse(request.params);
    const { text } = EditChatMemoryNoteBodySchema.parse(request.body);
    // The shapes learning refuses: an edit never stores a secret or an identifier either.
    if (sensitiveNote(text)) throw new WorkshopError("SENSITIVE_CONTENT");
    if (!storableNote(text)) throw new E1Error("VALIDATION_ERROR");
    return chat(request, projectId, async (client, ownerId) => {
      const edited = await client.query(
        `UPDATE chat_memory_notes SET text=$4,updated_at=clock_timestamp()
         WHERE id=$1 AND project_id=$2 AND owner_id=$3`,
        [noteId, projectId, ownerId, text],
      );
      if (!edited.rowCount) throw new E1Error("NOT_FOUND");
      const row = (await client.query(`${NOTES} AND n.id=$3`, [projectId, ownerId, noteId]))
        .rows[0];
      return ChatMemoryNoteResponseSchema.parse({ note: noteDto(row) });
    });
  });

  // Forgetting deletes the note, and the barrier keeps it from coming back from earlier words.
  app.delete(
    `${prefix}/memory/notes/:noteId`,
    { onRequest: access.gate(true) },
    async (request, reply) => {
      const { projectId, noteId } = ChatMemoryNoteParamsSchema.parse(request.params);
      await chat(request, projectId, async (client, ownerId) => {
        await moveBarrier(client, projectId, ownerId);
        const gone = await client.query(
          "DELETE FROM chat_memory_notes WHERE id=$1 AND project_id=$2 AND owner_id=$3",
          [noteId, projectId, ownerId],
        );
        // The barrier rolls back with it: nothing moves for a note that is not the person's.
        if (!gone.rowCount) throw new E1Error("NOT_FOUND");
      });
      return reply.code(204).send();
    },
  );

  app.delete(`${prefix}/memory/notes`, { onRequest: access.gate(true) }, async (request, reply) => {
    const { projectId } = ProjectIdParamsSchema.parse(request.params);
    await chat(request, projectId, async (client, ownerId) => {
      await moveBarrier(client, projectId, ownerId);
      await client.query("DELETE FROM chat_memory_notes WHERE project_id=$1 AND owner_id=$2", [
        projectId,
        ownerId,
      ]);
    });
    return reply.code(204).send();
  });

  app.get(`${prefix}/drafts`, { onRequest: access.gate() }, async (request) => {
    const { projectId } = ProjectIdParamsSchema.parse(request.params);
    return chat(
      request,
      projectId,
      async (client, ownerId) =>
        ChatDraftsResponseSchema.parse({
          drafts: (
            await client.query(
              `SELECT d.* FROM chat_drafts d JOIN chat_conversations c ON c.id=d.conversation_id
             WHERE c.project_id=$1 AND c.owner_id=$2 ORDER BY d.updated_at DESC,d.id`,
              [projectId, ownerId],
            )
          ).rows.map(draftDto),
        }),
      true,
    );
  });

  // shortcut: a substring scan over the owner's rows, no text index; add one when threads grow.
  // casefold under the builtin pg_unicode_fast collation folds Unicode case whatever the database
  // locale (a solo cluster may be C, where lower() folds ASCII only).
  // P3 lot D: the person who asked answers the card of a write Iris proposed. Confirming sends it
  // once (after their rights and the connection are checked again); cancelling drops it.
  for (const [path, confirm] of [
    ["confirm", true],
    ["cancel", false],
  ] as const)
    app.post(
      `${prefix}/writes/:writeId/${path}`,
      { onRequest: access.gate(true) },
      async (request) => {
        const { projectId, writeId } = AppWriteParamsSchema.parse(request.params);
        // Only a member who can read the project reaches its writes.
        const actorId = await chat(request, projectId, async (_client, ownerId) => ownerId, true);
        const decided = await decideWrite(pool, appFetch, secrets, {
          projectId,
          writeId,
          actorId,
          confirm,
        });
        if (decided === null) throw new E1Error("NOT_FOUND");
        return AppWriteResponseSchema.parse(decided);
      },
    );

  app.get(`${prefix}/search`, { onRequest: access.gate() }, async (request) => {
    const { projectId } = ProjectIdParamsSchema.parse(request.params);
    const { q, conversationId, before } = ChatSearchQuerySchema.parse(request.query);
    storageText(q);
    return chat(
      request,
      projectId,
      async (client, ownerId) => {
        const own =
          "JOIN chat_conversations c ON c.id=x.conversation_id WHERE c.project_id=$1 AND c.owner_id=$2";
        const match = (column: string) =>
          `strpos(casefold(x.${column} COLLATE pg_unicode_fast),casefold($3::text COLLATE pg_unicode_fast))>0`;
        // M2 lot 3: the scope and the cursor are the owner's own, or nothing is found.
        if (conversationId) await ownedConversation(client, projectId, ownerId, conversationId);
        if (before) {
          const known = await client.query(`SELECT 1 FROM chat_messages x ${own} AND x.id=$3`, [
            projectId,
            ownerId,
            before,
          ]);
          if (!known.rowCount) throw new E1Error("NOT_FOUND");
        }
        // Keyset pages, newest first: the cursor's own timestamp is read in SQL, at full precision.
        const messages = await client.query(
          `SELECT x.* FROM chat_messages x ${own} AND ${match("text")}
             AND ($4::uuid IS NULL OR x.conversation_id=$4)
             AND ($5::uuid IS NULL OR (x.created_at,x.id) <
                  (SELECT y.created_at,y.id FROM chat_messages y WHERE y.id=$5))
           ORDER BY x.created_at DESC,x.id DESC LIMIT $6`,
          [projectId, ownerId, q, conversationId ?? null, before ?? null, SEARCH_LIMIT + 1],
        );
        // Every matching draft, on the first page only: at most MAX_CONVERSATIONS x MAX_DRAFTS, as
        // GET /drafts lists them. Never narrowed to the scope (D32 addendum).
        const drafts = before
          ? []
          : (
              await client.query(
                `SELECT x.* FROM chat_drafts x ${own} AND ${match("title")} ORDER BY x.updated_at DESC,x.id`,
                [projectId, ownerId, q],
              )
            ).rows;
        return ChatSearchResponseSchema.parse({
          messages: messages.rows.slice(0, SEARCH_LIMIT).map(messageDto),
          drafts: drafts.map(draftDto),
          hasMore: messages.rows.length > SEARCH_LIMIT,
        });
      },
      true,
    );
  });

  // P3 lot F2: Iris answers a scheduled read that the runner posts as the person's own message:
  // the same admission, hold and caps as a typed message, reads with the person's rights read
  // now, never a write. Admission runs in the runner's transaction, the call after its commit.
  return {
    async admit(client, projectId, ownerId, conversationId, messageId) {
      if (!learns(projectId))
        await client.query(
          `UPDATE chat_memory_state SET updated_at=clock_timestamp(),
             read_to=greatest((SELECT created_at FROM chat_messages WHERE id=$3),read_to)
           WHERE project_id=$1 AND owner_id=$2`,
          [projectId, ownerId, messageId],
        );
      const route = await irisRoute(client, iris, projectId, secrets?.keyId);
      if (!route) return { refusal: "IRIS_OFF" };
      const project = await access.projectFor(client, ownerId, projectId);
      const admitted = await admitIris(
        client,
        route,
        project,
        ownerId,
        conversationId,
        messageId,
        secrets?.keyId,
        Boolean(codeMode),
        false,
      );
      if ("call" in admitted) return { route, call: admitted.call, ownerId };
      return admitted.outcome.status === "refused" ? { refusal: admitted.outcome.reason } : null;
    },
    // Not skipped while the server stops: its call is reserved already, and one left reserved
    // would become unknown. The runner's own stop hook waits for this.
    async run(turn) {
      const release = hold();
      try {
        await runIris(pool, turn.route, turn.call, secrets, gateway, codeMode);
        // D32 long threads, as after a typed reply: scheduled exchanges alone also fold older
        // turns into a summary, so none drops out of what Iris reads unsummarized.
        try {
          const { projectId, conversationId } = turn.call;
          const due = await inTransaction(pool, async (client) => {
            await client.query("SELECT id FROM projects WHERE id=$1 FOR SHARE", [projectId]);
            const project = await access.projectFor(client, turn.ownerId, projectId);
            return summaryAfter(client, turn.ownerId, project, conversationId, turn.route);
          });
          if (due) await runIris(pool, due.route, due.summary, secrets);
        } catch (error) {
          // The reply is settled; a summary that failed is made at a later reply.
          app.log.warn({ err: error }, "Iris summary skipped");
        }
      } finally {
        release();
      }
    },
  };
}

/** P3 lot F2: what the schedule runner needs from Chat to have Iris answer a scheduled read. */
export type ScheduledTurn = { route: IrisRoute; call: IrisCall; ownerId: string };
export type ScheduledTurns = {
  admit(
    client: PoolClient,
    projectId: string,
    ownerId: string,
    conversationId: string,
    messageId: string,
    // A turn to run after commit, or why Iris will not answer (IRIS_OFF where Iris is off).
  ): Promise<ScheduledTurn | { refusal: ChatIrisRefusal } | null>;
  run(turn: ScheduledTurn): Promise<void>;
};
