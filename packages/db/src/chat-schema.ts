import { sql } from "drizzle-orm";
import {
  // The two Chat tables key each other: a typed callback breaks the inference cycle.
  type PgTableExtraConfigValue,
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { user } from "./auth-schema.js";
import { projects } from "./schema.js";
import { workflowBudgetBindings, workflowRequests } from "./workflow-schema.js";

const time = (name: string) => timestamp(name, { withTimezone: true }).notNull();

// D32: private Chat threads, one owner each. Distinct from the E2 workshop tables, which keep
// their simulation-only contract, `project.use_workshop` gate and one draft per conversation.
export const chatConversations = pgTable(
  "chat_conversations",
  {
    id: uuid("id").primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "restrict" }),
    ownerId: text("owner_id")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    title: text("title").notNull(),
    isDefault: boolean("is_default").notNull(),
    createRequestKey: uuid("create_request_key"),
    createPayloadHash: text("create_payload_hash"),
    createdAt: time("created_at"),
    updatedAt: time("updated_at"),
  },
  (t) => [
    index("chat_conversations_owner_idx").on(t.projectId, t.ownerId, t.updatedAt, t.id),
    uniqueIndex("chat_conversations_one_default")
      .on(t.projectId, t.ownerId)
      .where(sql`${t.isDefault}`),
    uniqueIndex("chat_conversations_request_unique").on(t.projectId, t.ownerId, t.createRequestKey),
    check("chat_conversations_title", sql`char_length(${t.title}) between 1 and 100`),
    // Main is created lazily without a request key; every other conversation has one.
    check(
      "chat_conversations_origin",
      sql`(${t.isDefault} AND ${t.createRequestKey} IS NULL AND ${t.createPayloadHash} IS NULL) OR (NOT ${t.isDefault} AND ${t.createRequestKey} IS NOT NULL AND ${t.createPayloadHash} ~ '^[0-9a-f]{64}$')`,
    ),
  ],
);

export const chatMessages = pgTable(
  "chat_messages",
  {
    id: uuid("id").primaryKey(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => chatConversations.id, { onDelete: "restrict" }),
    sequence: integer("sequence").notNull(),
    role: text("role").notNull(),
    text: text("text").notNull(),
    requestKey: uuid("request_key").notNull(),
    requestPayloadHash: text("request_payload_hash").notNull(),
    // M2 lot 2: an Iris turn is the reply of exactly one metered call in the same conversation.
    irisCallId: uuid("iris_call_id"),
    createdAt: time("created_at"),
  },
  (t): PgTableExtraConfigValue[] => [
    uniqueIndex("chat_messages_sequence_unique").on(t.conversationId, t.sequence),
    uniqueIndex("chat_messages_request_unique").on(t.conversationId, t.requestKey),
    // The target of an Iris call's composite key: a call answers a message of its conversation.
    uniqueIndex("chat_messages_conversation_unique").on(t.id, t.conversationId),
    uniqueIndex("chat_messages_iris_call_unique").on(t.irisCallId),
    foreignKey({
      name: "chat_messages_iris_call_fk",
      columns: [t.irisCallId, t.conversationId],
      foreignColumns: [chatIrisCalls.id, chatIrisCalls.conversationId],
    }).onDelete("restrict"),
    check("chat_messages_sequence", sql`${t.sequence} >= 1`),
    check("chat_messages_role", sql`${t.role} in ('user','iris','schedule')`),
    check("chat_messages_iris_call", sql`(${t.role} = 'iris') = (${t.irisCallId} IS NOT NULL)`),
    check("chat_messages_text", sql`octet_length(${t.text}) between 1 and 32768`),
    check("chat_messages_hash", sql`${t.requestPayloadHash} ~ '^[0-9a-f]{64}$'`),
  ],
);

export const chatDrafts = pgTable(
  "chat_drafts",
  {
    id: uuid("id").primaryKey(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => chatConversations.id, { onDelete: "restrict" }),
    title: text("title").notNull(),
    state: text("state").notNull(),
    // Set once the draft is shared as a request through the sharing preview (D30 guards).
    requestId: uuid("request_id").references(() => workflowRequests.id, { onDelete: "restrict" }),
    createRequestKey: uuid("create_request_key").notNull(),
    createPayloadHash: text("create_payload_hash").notNull(),
    createdAt: time("created_at"),
    updatedAt: time("updated_at"),
  },
  (t) => [
    index("chat_drafts_conversation_idx").on(t.conversationId, t.createdAt, t.id),
    uniqueIndex("chat_drafts_request_unique").on(t.conversationId, t.createRequestKey),
    check("chat_drafts_title", sql`char_length(${t.title}) between 1 and 100`),
    check(
      "chat_drafts_state",
      sql`(${t.state} = 'draft' AND ${t.requestId} IS NULL) OR (${t.state} = 'shared' AND ${t.requestId} IS NOT NULL)`,
    ),
    check("chat_drafts_hash", sql`${t.createPayloadHash} ~ '^[0-9a-f]{64}$'`),
  ],
);

// M2 lot 2: one metered Iris reply per user message, a ledger row of the shared caps (contract
// 2.9). The hold counts while reserved or unknown, the settled amount once settled, nothing once
// proven unsent; `committed_cents` is that amount for every reader (admission, Usage). M2 lot 3:
// a "summary" call answers no message; it writes one chat_summaries row of its conversation.
// M2 lot 4: a "memory" (learning) call answers no message either; it writes chat_memory_notes.
// COLLAB23: a "plan" call answers no message: it drafts a plan revision (workflow_plans) that its
// asker, the thread's owner, authors.
export const chatIrisCalls = pgTable(
  "chat_iris_calls",
  {
    id: uuid("id").primaryKey(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => chatConversations.id, { onDelete: "restrict" }),
    purpose: text("purpose").notNull().default("reply"),
    userMessageId: uuid("user_message_id"),
    // COLLAB23: the shared request a plan call drafts for; 0069 keeps it in the call's project.
    requestId: uuid("request_id").references(() => workflowRequests.id, { onDelete: "restrict" }),
    budgetBindingId: uuid("budget_binding_id")
      .notNull()
      .references(() => workflowBudgetBindings.id, { onDelete: "restrict" }),
    model: text("model").notNull(),
    reservedCents: integer("reserved_cents").notNull(),
    state: text("state").notNull(),
    spentCents: integer("spent_cents"),
    promptTokens: integer("prompt_tokens"),
    completionTokens: integer("completion_tokens"),
    committedCents: bigint("committed_cents", { mode: "number" })
      .notNull()
      .generatedAlwaysAs(
        sql`CASE state WHEN 'settled' THEN spent_cents WHEN 'not_sent' THEN 0 ELSE reserved_cents END`,
      ),
    deadlineAt: time("deadline_at"),
    createdAt: time("created_at"),
    settledAt: timestamp("settled_at", { withTimezone: true }),
  },
  (t): PgTableExtraConfigValue[] => [
    uniqueIndex("chat_iris_calls_message_unique").on(t.userMessageId),
    uniqueIndex("chat_iris_calls_conversation_unique").on(t.id, t.conversationId),
    index("chat_iris_calls_binding_idx").on(t.budgetBindingId),
    index("chat_iris_calls_conversation_idx").on(t.conversationId, t.createdAt),
    index("chat_iris_calls_open_idx").on(t.deadlineAt).where(sql`${t.state} = 'reserved'`),
    foreignKey({
      name: "chat_iris_calls_message_fk",
      columns: [t.userMessageId, t.conversationId],
      foreignColumns: [chatMessages.id, chatMessages.conversationId],
    }).onDelete("restrict"),
    check("chat_iris_calls_model", sql`char_length(${t.model}) between 1 and 128`),
    check(
      "chat_iris_calls_purpose",
      sql`(${t.purpose} = 'reply' AND ${t.userMessageId} IS NOT NULL AND ${t.requestId} IS NULL) OR (${t.purpose} in ('summary','memory') AND ${t.userMessageId} IS NULL AND ${t.requestId} IS NULL) OR (${t.purpose} = 'plan' AND ${t.userMessageId} IS NULL AND ${t.requestId} IS NOT NULL)`,
    ),
    check("chat_iris_calls_hold", sql`${t.reservedCents} between 1 and 450`),
    // A settled amount never exceeds its hold, so a Chat call never leaves an uncovered breach.
    check(
      "chat_iris_calls_state",
      sql`(${t.state} = 'reserved' AND ${t.spentCents} IS NULL AND ${t.settledAt} IS NULL) OR (${t.state} = 'settled' AND ${t.spentCents} between 0 and ${t.reservedCents} AND ${t.settledAt} IS NOT NULL) OR (${t.state} in ('unknown','not_sent') AND ${t.spentCents} IS NULL AND ${t.settledAt} IS NOT NULL)`,
    ),
    check(
      "chat_iris_calls_tokens",
      sql`coalesce(${t.promptTokens},0) >= 0 AND coalesce(${t.completionTokens},0) >= 0`,
    ),
  ],
);

// M2 lot 3 (D32 long threads): Iris's summary of a thread's older turns, written by one summary
// call. Its own record, never a message: stored messages stay whole and append-only. The newest by
// range is the one a reply's context uses instead of the turns it covers.
export const chatSummaries = pgTable(
  "chat_summaries",
  {
    id: uuid("id").primaryKey(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => chatConversations.id, { onDelete: "restrict" }),
    irisCallId: uuid("iris_call_id").notNull(),
    fromSequence: integer("from_sequence").notNull(),
    toSequence: integer("to_sequence").notNull(),
    text: text("text").notNull(),
    createdAt: time("created_at"),
  },
  (t) => [
    uniqueIndex("chat_summaries_call_unique").on(t.irisCallId),
    index("chat_summaries_conversation_idx").on(t.conversationId, t.toSequence),
    foreignKey({
      name: "chat_summaries_call_fk",
      columns: [t.irisCallId, t.conversationId],
      foreignColumns: [chatIrisCalls.id, chatIrisCalls.conversationId],
    }).onDelete("restrict"),
    check(
      "chat_summaries_range",
      sql`${t.fromSequence} >= 1 AND ${t.toSequence} >= ${t.fromSequence}`,
    ),
    check("chat_summaries_text", sql`octet_length(${t.text}) between 1 and 8192`),
  ],
);

// M2 lot 4 (D32 personal memory): one row per person and project, created at first need. The
// learning switch, the read cursor (typed words at or before it are never read again) and the
// forget barrier (no word written at or before it is ever learned). Never removed.
export const chatMemoryState = pgTable(
  "chat_memory_state",
  {
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "restrict" }),
    ownerId: text("owner_id")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    learning: boolean("learning").notNull().default(true),
    readTo: timestamp("read_to", { withTimezone: true }),
    forgotAt: timestamp("forgot_at", { withTimezone: true }),
    updatedAt: time("updated_at"),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.ownerId] })],
);

// The notes Iris learned about one person in one project, each from one of their own typed
// messages by one learning call. Private to that person; hard-deleted when forgotten.
export const chatMemoryNotes = pgTable(
  "chat_memory_notes",
  {
    id: uuid("id").primaryKey(),
    projectId: uuid("project_id").notNull(),
    ownerId: text("owner_id").notNull(),
    sourceMessageId: uuid("source_message_id")
      .notNull()
      .references(() => chatMessages.id, { onDelete: "restrict" }),
    irisCallId: uuid("iris_call_id")
      .notNull()
      .references(() => chatIrisCalls.id, { onDelete: "restrict" }),
    text: text("text").notNull(),
    createdAt: time("created_at"),
    updatedAt: time("updated_at"),
  },
  (t) => [
    index("chat_memory_notes_owner_idx").on(t.projectId, t.ownerId, t.createdAt, t.id),
    foreignKey({
      name: "chat_memory_notes_state_fk",
      columns: [t.projectId, t.ownerId],
      foreignColumns: [chatMemoryState.projectId, chatMemoryState.ownerId],
    }).onDelete("restrict"),
    check("chat_memory_notes_text", sql`octet_length(${t.text}) between 1 and 280`),
  ],
);

// P3 lot F1: a person's own reminders in a project, posted into their main thread at the chosen
// time. The cadence is local to the person's zone; `next_run_at` is its next occurrence in UTC.
export const chatSchedules = pgTable(
  "chat_schedules",
  {
    id: uuid("id").primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "restrict" }),
    ownerId: text("owner_id")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    kind: text("kind").notNull(),
    text: text("text").notNull(),
    cadence: jsonb("cadence").notNull(),
    timeZone: text("time_zone").notNull(),
    state: text("state").notNull(),
    pausedReason: text("paused_reason"),
    nextRunAt: timestamp("next_run_at", { withTimezone: true }),
    lastRunAt: timestamp("last_run_at", { withTimezone: true }),
    createRequestKey: uuid("create_request_key").notNull(),
    createPayloadHash: text("create_payload_hash").notNull(),
    createdAt: time("created_at"),
    updatedAt: time("updated_at"),
  },
  (t) => [
    index("chat_schedules_owner_idx").on(t.projectId, t.ownerId, t.createdAt, t.id),
    index("chat_schedules_due_idx").on(t.nextRunAt).where(sql`${t.state} = 'active'`),
    uniqueIndex("chat_schedules_request_unique").on(t.projectId, t.ownerId, t.createRequestKey),
    check("chat_schedules_kind", sql`${t.kind} in ('reminder', 'read')`),
    check("chat_schedules_text", sql`octet_length(${t.text}) between 1 and 2000`),
    check("chat_schedules_zone", sql`char_length(${t.timeZone}) between 1 and 64`),
    check(
      "chat_schedules_state",
      sql`(${t.state} = 'active' AND ${t.nextRunAt} IS NOT NULL AND ${t.pausedReason} IS NULL) OR (${t.state} = 'paused' AND ${t.nextRunAt} IS NULL AND (${t.pausedReason} IS NULL OR ${t.pausedReason} = 'access_lost')) OR (${t.state} = 'ended' AND ${t.nextRunAt} IS NULL AND ${t.pausedReason} IS NULL)`,
    ),
    check("chat_schedules_hash", sql`${t.createPayloadHash} ~ '^[0-9a-f]{64}$'`),
  ],
);

// One row per occurrence of a schedule: a due time is run at most once, whatever the restarts.
export const chatScheduleRuns = pgTable(
  "chat_schedule_runs",
  {
    id: uuid("id").primaryKey(),
    scheduleId: uuid("schedule_id")
      .notNull()
      .references(() => chatSchedules.id, { onDelete: "restrict" }),
    dueAt: timestamp("due_at", { withTimezone: true }).notNull(),
    outcome: text("outcome").notNull(),
    reason: text("reason"),
    messageId: uuid("message_id").references(() => chatMessages.id, { onDelete: "restrict" }),
    // P3 lot F2: why Iris did not answer a scheduled read it posted (a Chat refusal code).
    irisRefusal: text("iris_refusal"),
    createdAt: time("created_at"),
  },
  (t) => [
    uniqueIndex("chat_schedule_runs_due_unique").on(t.scheduleId, t.dueAt),
    check(
      "chat_schedule_runs_refusal",
      sql`${t.irisRefusal} IS NULL OR (${t.outcome} = 'posted' AND ${t.irisRefusal} ~ '^[A-Z_]{1,32}$')`,
    ),
    uniqueIndex("chat_schedule_runs_message_unique").on(t.messageId),
    check(
      "chat_schedule_runs_outcome",
      sql`(${t.outcome} = 'posted' AND ${t.messageId} IS NOT NULL AND ${t.reason} IS NULL) OR (${t.outcome} = 'skipped' AND ${t.messageId} IS NULL AND ${t.reason} in ('access_lost','thread_full'))`,
    ),
  ],
);
