// D32 Chat records shared by Chat's routes and its Iris calls: the DTOs, the person's own
// conversations (404 for anyone else), the spending decision before a reply, and the call row
// that holds the reply's cost. Personal memory stays in chat.ts alone (MEM-SCOPE-01).
import { randomUUID } from "node:crypto";
import {
  ChatConversationDtoSchema,
  ChatDraftDtoSchema,
  type ChatIrisMode,
  type ChatIrisOutcome,
  type ChatIrisRefusal,
  ChatMessageDtoSchema,
  ChatSummaryDtoSchema,
  type ProjectApp,
  type ProjectDto,
} from "@crewmunk/contracts";
import type { PoolClient } from "@crewmunk/db";
import { E1Error } from "./access.js";
import { type IrisRoute, irisRoute } from "./iris-account.js";
import {
  IRIS_MODEL,
  IRIS_READS_PER_TURN,
  IRIS_SETTLE_MARGIN_SECONDS,
  type IrisConfig,
} from "./iris.js";
import { APP_CALL_TIMEOUT_MS } from "./workflow/app-gateway.js";
import { appWriteColumn, writeDto } from "./workflow/app-writes.js";
import { GO_PILOT_ACCOUNT_CAP_MICROS, GO_PILOT_CALL_CENTS } from "./workflow/go-pilot.js";
import { MODEL_CHAT_TIMEOUT_MS } from "./workflow/model-chat.js";
import { accountChatAdmission, chatBudgetAdmission } from "./workflow/plan-budget.js";

export type Row = Record<string, unknown> & { created_at: Date; updated_at: Date };
export const conversationDto = (r: Row) =>
  ChatConversationDtoSchema.parse({
    id: r.id,
    projectId: r.project_id,
    title: r.title,
    isDefault: r.is_default,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  });
export const messageDto = (r: Row) =>
  ChatMessageDtoSchema.parse({
    id: r.id,
    conversationId: r.conversation_id,
    sequence: r.sequence,
    role: r.role,
    text: r.text,
    createdAt: r.created_at.toISOString(),
    ...(Array.isArray(r.app_reads) && r.app_reads.length > 0 && { reads: r.app_reads }),
    // P3 lot D: the write this reply proposed, as its card.
    ...(r.role === "iris" && r.app_write
      ? { write: writeDto(r.app_write as Parameters<typeof writeDto>[0]) }
      : {}),
    // P3 lot F1: when the reminder was due, as `due_at` (scheduleDueColumn). P3 lot F2: a
    // scheduled read is the person's own message, posted by its schedule.
    ...(r.role !== "iris" && r.due_at instanceof Date && { dueAt: r.due_at.toISOString() }),
    ...(r.role === "user" &&
      typeof r.schedule_refusal === "string" && { scheduleRefusal: r.schedule_refusal }),
  });
// P3 lot F1: the due time of the schedule run that posted a message, as `due_at`, and (lot F2)
// why Iris did not answer it, as `schedule_refusal`, for messageDto.
export const scheduleDueColumn = (message: string) =>
  `(SELECT r.due_at FROM chat_schedule_runs r WHERE r.message_id=${message}) AS due_at,
   (SELECT r.iris_refusal FROM chat_schedule_runs r WHERE r.message_id=${message}) AS schedule_refusal`;
// P3 lot C: the App calls a reply's Iris call made (its execution), settled ones only, as
// `app_reads` for messageDto. `call` is an expression naming the Iris call's id.
export const appReadsColumn = (call: string) =>
  `(SELECT json_agg(json_build_object('operation',a.operation,'outcome',a.outcome) ORDER BY a.call_index)
    FROM project_app_calls a WHERE a.execution_id=${call} AND a.outcome IS NOT NULL) AS app_reads`;
export const summaryDto = (r: Row | undefined) =>
  r
    ? ChatSummaryDtoSchema.parse({
        id: r.id,
        conversationId: r.conversation_id,
        fromSequence: r.from_sequence,
        toSequence: r.to_sequence,
        text: r.text,
        createdAt: r.created_at.toISOString(),
      })
    : null;
// The newest summary by range: the one a reply's context uses.
export async function latestSummary(client: PoolClient, conversationId: string) {
  return (
    await client.query(
      "SELECT * FROM chat_summaries WHERE conversation_id=$1 ORDER BY to_sequence DESC,created_at DESC,id LIMIT 1",
      [conversationId],
    )
  ).rows[0] as Row | undefined;
}
export const summaryOf = (r: Row | undefined) =>
  r
    ? {
        fromSequence: r.from_sequence as number,
        toSequence: r.to_sequence as number,
        text: r.text as string,
      }
    : null;

export const draftDto = (r: Row) =>
  ChatDraftDtoSchema.parse({
    id: r.id,
    conversationId: r.conversation_id,
    title: r.title,
    state: r.state,
    requestId: r.request_id,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  });

export async function ensureMain(
  client: PoolClient,
  projectId: string,
  ownerId: string,
  lock = false,
) {
  await client.query(
    `INSERT INTO chat_conversations(id,project_id,owner_id,title,is_default,created_at,updated_at)
     VALUES($1,$2,$3,'Main',true,clock_timestamp(),clock_timestamp())
     ON CONFLICT (project_id,owner_id) WHERE is_default DO NOTHING`,
    [randomUUID(), projectId, ownerId],
  );
  return (
    await client.query(
      `SELECT * FROM chat_conversations WHERE project_id=$1 AND owner_id=$2 AND is_default${lock ? " FOR UPDATE" : ""}`,
      [projectId, ownerId],
    )
  ).rows[0] as Row;
}

export async function ownedConversation(
  client: PoolClient,
  projectId: string,
  ownerId: string,
  id: string,
  lock = false,
) {
  const row = (
    await client.query(
      `SELECT * FROM chat_conversations WHERE id=$1 AND project_id=$2 AND owner_id=$3${lock ? " FOR UPDATE" : ""}`,
      [id, projectId, ownerId],
    )
  ).rows[0];
  if (!row) throw new E1Error("NOT_FOUND");
  return row as Row;
}

export const refusalOf = {
  COST_UNKNOWN: "NO_CAP",
  SHARED_BUDGET_EXHAUSTED: "CAP_REACHED",
  SHARED_BUDGET_FROZEN: "BUDGET_FROZEN",
  SHARED_ACCOUNT_BUSY: "ACCOUNT_BUSY",
  SHARED_ACCOUNT_UNKNOWN: "UNKNOWN_COST",
} as const;

// Spending needs the metered right (D15, D37 "Spending"); then the shared caps decide, without
// their locks for the screen and under them for a send (chatBudgetAdmission).
export async function irisDecision(
  client: PoolClient,
  route: IrisRoute,
  project: ProjectDto,
  lock: boolean,
  // P3 lot B: a reply that may read Apps holds two requests (reserveCall).
  steps: 1 | 2 = 1,
): Promise<{ refusal: ChatIrisRefusal } | { bindingId: string }> {
  if (!project.capabilities.includes("project.admit_metered_run"))
    return { refusal: "NO_SPENDING_RIGHT" };
  // D70 lot 5: through a connected account, the project's and the account's caps decide.
  if (route.via === "account") {
    const admission = await accountChatAdmission(
      client,
      project.id,
      route.accountId,
      route.holdCents * steps,
      lock,
    );
    return "refusal" in admission ? { refusal: refusalOf[admission.refusal] } : admission;
  }
  const iris = route.config;
  // Every reply holds one Go call's EUR 0.25, the E4 relay's hold under the same limits.
  const account = { capId: iris.accountCapId, maxMicros: GO_PILOT_ACCOUNT_CAP_MICROS };
  const admission = await chatBudgetAdmission(
    client,
    project.id,
    GO_PILOT_CALL_CENTS * steps,
    account,
    lock,
  );
  return "refusal" in admission ? { refusal: refusalOf[admission.refusal] } : admission;
}

export async function irisMode(
  client: PoolClient,
  iris: IrisConfig | null,
  project: ProjectDto,
  hostKeyId: string | undefined,
): Promise<ChatIrisMode> {
  const route = await irisRoute(client, iris, project.id, hostKeyId);
  if (!route) return { mode: "simulated" };
  const decision = await irisDecision(client, route, project, false);
  return {
    mode: "model",
    model: route.via === "account" ? route.model : IRIS_MODEL,
    refusal: "refusal" in decision ? decision.refusal : null,
  };
}

/** What became of a message's Iris call, or null when it has none. */
export async function irisOutcome(
  client: PoolClient,
  messageId: string,
): Promise<ChatIrisOutcome | null> {
  const row = (
    await client.query(
      `SELECT call.state AS call_state, reply.*, ${appReadsColumn("reply.iris_call_id")},
         ${appWriteColumn("reply.iris_call_id")}
       FROM chat_iris_calls call
       LEFT JOIN chat_messages reply ON reply.iris_call_id=call.id WHERE call.user_message_id=$1`,
      [messageId],
    )
  ).rows[0];
  if (!row) return null;
  if (row.call_state === "reserved") return { status: "pending" };
  if (row.id) return { status: "replied", reply: messageDto(row) };
  return { status: "failed", cost: row.call_state };
}

export type IrisCall = {
  id: string;
  projectId: string;
  conversationId: string;
  bindingId: string;
  body: unknown;
} & (
  | {
      purpose: "reply";
      messageId: string;
      // P3 lot B: set when the reply may read the project's Apps first, as this person.
      reads?: { actorId: string; apps: ProjectApp[]; writes?: boolean };
    }
  // M2 lot 3: a summary call answers no message; it stores the range it covers.
  | { purpose: "summary"; range: { fromSequence: number; toSequence: number } }
  // M2 lot 4: a learning call answers no message; each reference maps a line to its message.
  | { purpose: "memory"; ownerId: string; refs: Record<string, string> }
  // COLLAB23: a plan call answers no message; its draft goes back to the plan command.
  | { purpose: "plan" }
);
export type LearningCall = Extract<IrisCall, { purpose: "memory" }>;

// A call still reserved past its deadline crashed between send and settlement: unknown.
export const sweepLostCalls = (client: PoolClient) =>
  client.query(
    `UPDATE chat_iris_calls SET state='unknown',settled_at=clock_timestamp() WHERE id IN (
       SELECT id FROM chat_iris_calls WHERE state='reserved' AND deadline_at<clock_timestamp()
       FOR UPDATE SKIP LOCKED)`,
  );

// The stored phase: the project DTO here carries it only in its settings representation.
export async function projectFacts(client: PoolClient, project: ProjectDto) {
  const { phase } = (await client.query("SELECT phase FROM projects WHERE id=$1", [project.id]))
    .rows[0];
  return { name: project.name, organization: project.organization.name, phase: phase ?? null };
}

/** One request's hold on this route. */
export const callHoldCents = (route: IrisRoute) =>
  route.via === "account" ? route.holdCents : GO_PILOT_CALL_CENTS;

// The hold is committed with the call row before any byte leaves, so a crash after sending keeps
// it counted.
export async function reserveCall(
  client: PoolClient,
  route: IrisRoute,
  bindingId: string,
  conversationId: string,
  purpose: IrisCall["purpose"],
  messageId: string | null = null,
  // COLLAB23: the shared request a plan call drafts for.
  requestId: string | null = null,
  // P3 lot B: a reply that may read the project's Apps first sends up to two requests; its hold
  // and its deadline cover both, and the reads between them.
  steps: 1 | 2 = 1,
) {
  const id = randomUUID();
  const timeoutMs = route.via === "account" ? MODEL_CHAT_TIMEOUT_MS : route.config.timeoutMs;
  await client.query(
    `INSERT INTO chat_iris_calls(id,conversation_id,purpose,user_message_id,budget_binding_id,model,
       reserved_cents,state,deadline_at,created_at,request_id)
     VALUES($1,$2,$3,$4,$5,$6,$7,'reserved',clock_timestamp()+make_interval(secs=>$8),clock_timestamp(),
       $9)`,
    [
      id,
      conversationId,
      purpose,
      messageId,
      bindingId,
      route.via === "account" ? route.model : IRIS_MODEL,
      callHoldCents(route) * steps,
      Math.ceil(
        (timeoutMs * steps + (steps > 1 ? IRIS_READS_PER_TURN * APP_CALL_TIMEOUT_MS : 0)) / 1000,
      ) + IRIS_SETTLE_MARGIN_SECONDS,
      requestId,
    ],
  );
  return id;
}
