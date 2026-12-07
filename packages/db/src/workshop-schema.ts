import { sql } from "drizzle-orm";
import {
  bigint,
  check,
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
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { user } from "./auth-schema.js";
import { projects } from "./schema.js";

const time = (name: string) => timestamp(name, { withTimezone: true });
const generation = (name: string) => bigint(name, { mode: "bigint" });

export const workshopAccessVersions = pgTable(
  "workshop_access_versions",
  {
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "restrict" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    generation: generation("generation").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.userId] }),
    check("workshop_access_generation_positive", sql`${t.generation} > 0`),
  ],
);

export const workshopConversations = pgTable(
  "workshop_conversations",
  {
    id: uuid("id").primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "restrict" }),
    ownerId: text("owner_id")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    title: text("title").notNull(),
    revision: integer("revision").notNull(),
    createRequestKey: uuid("create_request_key").notNull(),
    createPayloadHash: text("create_payload_hash").notNull(),
    createdAt: time("created_at").notNull(),
    updatedAt: time("updated_at").notNull(),
  },
  (t) => [
    index("workshop_conversations_owner_idx").on(t.projectId, t.ownerId, t.updatedAt, t.id),
    uniqueIndex("workshop_conversations_request_unique").on(
      t.projectId,
      t.ownerId,
      t.createRequestKey,
    ),
    check("workshop_conversations_title", sql`char_length(${t.title}) between 1 and 100`),
    check("workshop_conversations_revision", sql`${t.revision} >= 1`),
    check("workshop_conversations_payload_hash", sql`${t.createPayloadHash} ~ '^[0-9a-f]{64}$'`),
  ],
);

export const workshopMessages = pgTable(
  "workshop_messages",
  {
    id: uuid("id").primaryKey(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => workshopConversations.id, { onDelete: "restrict" }),
    sequence: integer("sequence").notNull(),
    role: text("role").notNull(),
    text: text("text").notNull(),
    createdAt: time("created_at").notNull(),
    requestKey: uuid("request_key"),
    requestPayloadHash: text("request_payload_hash"),
    attemptId: uuid("attempt_id").references((): AnyPgColumn => workshopAttempts.id, {
      onDelete: "restrict",
    }),
    provenance: jsonb("provenance"),
  },
  (t) => [
    uniqueIndex("workshop_messages_sequence_unique").on(t.conversationId, t.sequence),
    uniqueIndex("workshop_messages_request_unique").on(t.conversationId, t.requestKey),
    uniqueIndex("workshop_messages_attempt_unique").on(t.attemptId),
    check("workshop_messages_sequence", sql`${t.sequence} >= 1`),
    check(
      "workshop_messages_role_fields",
      sql`(${t.role} = 'user' AND ${t.requestKey} IS NOT NULL AND ${t.requestPayloadHash} IS NOT NULL AND ${t.requestPayloadHash} ~ '^[0-9a-f]{64}$' AND ${t.attemptId} IS NULL AND ${t.provenance} IS NULL AND octet_length(${t.text}) <= 32768) OR (${t.role} = 'assistant' AND ${t.requestKey} IS NULL AND ${t.requestPayloadHash} IS NULL AND ${t.attemptId} IS NOT NULL AND ${t.provenance} IS NOT NULL AND jsonb_typeof(${t.provenance}) = 'object' AND octet_length(${t.text}) <= 16384)`,
    ),
  ],
);

export const workshopAttachments = pgTable(
  "workshop_attachments",
  {
    id: uuid("id").primaryKey(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => workshopConversations.id, { onDelete: "restrict" }),
    name: text("name").notNull(),
    mediaType: text("media_type").notNull(),
    byteLength: integer("byte_length").notNull(),
    sha256: text("sha256").notNull(),
    createdAt: time("created_at").notNull(),
    revokedAt: time("revoked_at"),
  },
  (t) => [
    check("workshop_attachments_name", sql`char_length(${t.name}) between 1 and 120`),
    check("workshop_attachments_media", sql`${t.mediaType} IN ('text/plain','text/markdown')`),
    check("workshop_attachments_bytes", sql`${t.byteLength} between 1 and 262144`),
    check("workshop_attachments_hash", sql`${t.sha256} ~ '^[0-9a-f]{64}$'`),
  ],
);

export const workshopSourceVersions = pgTable(
  "workshop_source_versions",
  {
    sourceId: uuid("source_id").notNull(),
    version: integer("version").notNull(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "restrict" }),
    title: text("title").notNull(),
    text: text("text").notNull(),
    sha256: text("sha256").notNull(),
    status: text("status").notNull(),
    createdAt: time("created_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.sourceId, t.version] }),
    uniqueIndex("workshop_sources_one_active").on(t.sourceId).where(sql`${t.status} = 'active'`),
    check("workshop_sources_version", sql`${t.version} >= 1`),
    check("workshop_sources_title", sql`char_length(${t.title}) between 1 and 100`),
    check("workshop_sources_hash", sql`${t.sha256} ~ '^[0-9a-f]{64}$'`),
    check("workshop_sources_status", sql`${t.status} IN ('active','superseded','revoked')`),
  ],
);

export const workshopDrafts = pgTable(
  "workshop_drafts",
  {
    conversationId: uuid("conversation_id")
      .primaryKey()
      .references(() => workshopConversations.id, { onDelete: "restrict" }),
    revision: integer("revision").notNull(),
    objective: text("objective").notNull(),
    result: text("result").notNull(),
    criteria: jsonb("criteria").$type<string[]>().notNull(),
    impacts: text("impacts").notNull(),
    updatedAt: time("updated_at").notNull(),
  },
  (t) => [
    check("workshop_drafts_revision", sql`${t.revision} >= 1`),
    check(
      "workshop_drafts_text_bounds",
      sql`octet_length(${t.objective}) <= 4096 AND octet_length(${t.result}) <= 4096 AND octet_length(${t.impacts}) <= 4096`,
    ),
    check(
      "workshop_drafts_criteria",
      sql`jsonb_typeof(${t.criteria}) = 'array' AND jsonb_array_length(${t.criteria}) <= 20`,
    ),
  ],
);

export const workshopPreviews = pgTable(
  "workshop_previews",
  {
    id: uuid("id").primaryKey(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => workshopConversations.id, { onDelete: "restrict" }),
    purpose: text("purpose").notNull(),
    canonicalJson: text("canonical_json").notNull(),
    sha256: text("sha256").notNull(),
    conversationRevision: integer("conversation_revision").notNull(),
    draftRevision: integer("draft_revision").notNull(),
    accessGeneration: generation("access_generation").notNull(),
    preparedSessionId: text("prepared_session_id").notNull(),
    policyVersion: text("policy_version").notNull(),
    selectionHash: text("selection_hash").notNull(),
    createdAt: time("created_at").notNull(),
    expiresAt: time("expires_at").notNull(),
    confirmedAt: time("confirmed_at"),
    confirmedSessionId: text("confirmed_session_id"),
    invalidatedAt: time("invalidated_at"),
  },
  (t) => [
    uniqueIndex("workshop_previews_one_current")
      .on(t.conversationId, t.purpose)
      .where(sql`${t.invalidatedAt} IS NULL`),
    check(
      "workshop_previews_revisions",
      sql`${t.conversationRevision} >= 1 AND ${t.draftRevision} >= 1 AND ${t.accessGeneration} > 0`,
    ),
    check(
      "workshop_previews_hashes",
      sql`${t.sha256} ~ '^[0-9a-f]{64}$' AND ${t.selectionHash} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      "workshop_previews_confirmation",
      sql`(${t.confirmedAt} IS NULL) = (${t.confirmedSessionId} IS NULL)`,
    ),
    check("workshop_previews_expiry", sql`${t.expiresAt} > ${t.createdAt}`),
    check(
      "workshop_previews_purpose_size",
      sql`(${t.purpose} = 'inference' AND octet_length(${t.canonicalJson}) <= 65536) OR (${t.purpose} = 'share' AND octet_length(${t.canonicalJson}) <= 2097152)`,
    ),
  ],
);

export const workshopAttempts = pgTable(
  "workshop_attempts",
  {
    id: uuid("id").primaryKey(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => workshopConversations.id, { onDelete: "restrict" }),
    requestKey: uuid("request_key").notNull(),
    previewId: uuid("preview_id")
      .notNull()
      .references(() => workshopPreviews.id, { onDelete: "restrict" }),
    manifestHash: text("manifest_hash").notNull(),
    accessGeneration: generation("access_generation").notNull(),
    admittedSessionId: text("admitted_session_id").notNull(),
    state: text("state").notNull(),
    errorCode: text("error_code"),
    assistantMessageId: uuid("assistant_message_id").references(
      (): AnyPgColumn => workshopMessages.id,
      { onDelete: "restrict" },
    ),
    admittedAt: time("admitted_at").notNull(),
    finishedAt: time("finished_at"),
  },
  (t) => [
    uniqueIndex("workshop_attempts_request_unique").on(t.conversationId, t.requestKey),
    uniqueIndex("workshop_attempts_preview_unique").on(t.previewId),
    uniqueIndex("workshop_attempts_one_running")
      .on(t.conversationId)
      .where(sql`${t.state} = 'running'`),
    check("workshop_attempts_hash", sql`${t.manifestHash} ~ '^[0-9a-f]{64}$'`),
    check("workshop_attempts_generation", sql`${t.accessGeneration} > 0`),
    check(
      "workshop_attempts_outcome",
      sql`(${t.state} = 'running' AND ${t.errorCode} IS NULL AND ${t.assistantMessageId} IS NULL AND ${t.finishedAt} IS NULL) OR (${t.state} = 'completed' AND ${t.errorCode} IS NULL AND ${t.assistantMessageId} IS NOT NULL AND ${t.finishedAt} IS NOT NULL) OR (${t.state} = 'cancelled' AND ${t.errorCode} IS NULL AND ${t.assistantMessageId} IS NULL AND ${t.finishedAt} IS NOT NULL) OR (${t.state} IN ('failed','uncertain') AND ${t.errorCode} IS NOT NULL AND ${t.assistantMessageId} IS NULL AND ${t.finishedAt} IS NOT NULL)`,
    ),
  ],
);

export const workshopFixtureIdentity = pgTable(
  "workshop_fixture_identity",
  {
    instanceId: uuid("instance_id").primaryKey(),
    fixtureVersion: integer("fixture_version").notNull(),
    createdAt: time("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("workshop_fixture_singleton").on(sql`(true)`),
    check("workshop_fixture_version", sql`${t.fixtureVersion} = 2`),
  ],
);
