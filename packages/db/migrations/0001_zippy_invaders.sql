CREATE TABLE "workshop_access_versions" (
	"project_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"generation" bigint NOT NULL,
	CONSTRAINT "workshop_access_versions_project_id_user_id_pk" PRIMARY KEY("project_id","user_id"),
	CONSTRAINT "workshop_access_generation_positive" CHECK ("workshop_access_versions"."generation" > 0)
);
--> statement-breakpoint
CREATE TABLE "workshop_attachments" (
	"id" uuid PRIMARY KEY NOT NULL,
	"conversation_id" uuid NOT NULL,
	"name" text NOT NULL,
	"media_type" text NOT NULL,
	"byte_length" integer NOT NULL,
	"sha256" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "workshop_attachments_name" CHECK (char_length("workshop_attachments"."name") between 1 and 120),
	CONSTRAINT "workshop_attachments_media" CHECK ("workshop_attachments"."media_type" IN ('text/plain','text/markdown')),
	CONSTRAINT "workshop_attachments_bytes" CHECK ("workshop_attachments"."byte_length" between 1 and 262144),
	CONSTRAINT "workshop_attachments_hash" CHECK ("workshop_attachments"."sha256" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "workshop_attempts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"conversation_id" uuid NOT NULL,
	"request_key" uuid NOT NULL,
	"preview_id" uuid NOT NULL,
	"manifest_hash" text NOT NULL,
	"access_generation" bigint NOT NULL,
	"admitted_session_id" text NOT NULL,
	"state" text NOT NULL,
	"error_code" text,
	"assistant_message_id" uuid,
	"admitted_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "workshop_attempts_hash" CHECK ("workshop_attempts"."manifest_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "workshop_attempts_generation" CHECK ("workshop_attempts"."access_generation" > 0),
	CONSTRAINT "workshop_attempts_outcome" CHECK (("workshop_attempts"."state" = 'running' AND "workshop_attempts"."error_code" IS NULL AND "workshop_attempts"."assistant_message_id" IS NULL AND "workshop_attempts"."finished_at" IS NULL) OR ("workshop_attempts"."state" = 'completed' AND "workshop_attempts"."error_code" IS NULL AND "workshop_attempts"."assistant_message_id" IS NOT NULL AND "workshop_attempts"."finished_at" IS NOT NULL) OR ("workshop_attempts"."state" IN ('cancelled','failed','uncertain') AND "workshop_attempts"."error_code" IS NOT NULL AND "workshop_attempts"."assistant_message_id" IS NULL AND "workshop_attempts"."finished_at" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "workshop_conversations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"owner_id" text NOT NULL,
	"title" text NOT NULL,
	"revision" integer NOT NULL,
	"create_request_key" uuid NOT NULL,
	"create_payload_hash" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "workshop_conversations_title" CHECK (char_length("workshop_conversations"."title") between 1 and 100),
	CONSTRAINT "workshop_conversations_revision" CHECK ("workshop_conversations"."revision" >= 1),
	CONSTRAINT "workshop_conversations_payload_hash" CHECK ("workshop_conversations"."create_payload_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "workshop_drafts" (
	"conversation_id" uuid PRIMARY KEY NOT NULL,
	"revision" integer NOT NULL,
	"objective" text NOT NULL,
	"result" text NOT NULL,
	"criteria" jsonb NOT NULL,
	"impacts" text NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "workshop_drafts_revision" CHECK ("workshop_drafts"."revision" >= 1),
	CONSTRAINT "workshop_drafts_text_bounds" CHECK (octet_length("workshop_drafts"."objective") <= 4096 AND octet_length("workshop_drafts"."result") <= 4096 AND octet_length("workshop_drafts"."impacts") <= 4096),
	CONSTRAINT "workshop_drafts_criteria" CHECK (jsonb_typeof("workshop_drafts"."criteria") = 'array' AND jsonb_array_length("workshop_drafts"."criteria") <= 20)
);
--> statement-breakpoint
CREATE TABLE "workshop_fixture_identity" (
	"instance_id" uuid PRIMARY KEY NOT NULL,
	"fixture_version" integer NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "workshop_fixture_version" CHECK ("workshop_fixture_identity"."fixture_version" = 2)
);
--> statement-breakpoint
CREATE TABLE "workshop_messages" (
	"id" uuid PRIMARY KEY NOT NULL,
	"conversation_id" uuid NOT NULL,
	"sequence" integer NOT NULL,
	"role" text NOT NULL,
	"text" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"request_key" uuid,
	"request_payload_hash" text,
	"attempt_id" uuid,
	"provenance" jsonb,
	CONSTRAINT "workshop_messages_sequence" CHECK ("workshop_messages"."sequence" >= 1),
	CONSTRAINT "workshop_messages_role_fields" CHECK (("workshop_messages"."role" = 'user' AND "workshop_messages"."request_key" IS NOT NULL AND "workshop_messages"."request_payload_hash" ~ '^[0-9a-f]{64}$' AND "workshop_messages"."attempt_id" IS NULL AND "workshop_messages"."provenance" IS NULL AND octet_length("workshop_messages"."text") <= 32768) OR ("workshop_messages"."role" = 'assistant' AND "workshop_messages"."request_key" IS NULL AND "workshop_messages"."request_payload_hash" IS NULL AND "workshop_messages"."attempt_id" IS NOT NULL AND "workshop_messages"."provenance" IS NOT NULL AND jsonb_typeof("workshop_messages"."provenance") = 'object' AND octet_length("workshop_messages"."text") <= 16384))
);
--> statement-breakpoint
CREATE TABLE "workshop_previews" (
	"id" uuid PRIMARY KEY NOT NULL,
	"conversation_id" uuid NOT NULL,
	"purpose" text NOT NULL,
	"canonical_json" text NOT NULL,
	"sha256" text NOT NULL,
	"conversation_revision" integer NOT NULL,
	"draft_revision" integer NOT NULL,
	"access_generation" bigint NOT NULL,
	"prepared_session_id" text NOT NULL,
	"policy_version" text NOT NULL,
	"selection_hash" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"confirmed_at" timestamp with time zone,
	"confirmed_session_id" text,
	"invalidated_at" timestamp with time zone,
	CONSTRAINT "workshop_previews_revisions" CHECK ("workshop_previews"."conversation_revision" >= 1 AND "workshop_previews"."draft_revision" >= 1 AND "workshop_previews"."access_generation" > 0),
	CONSTRAINT "workshop_previews_hashes" CHECK ("workshop_previews"."sha256" ~ '^[0-9a-f]{64}$' AND "workshop_previews"."selection_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "workshop_previews_confirmation" CHECK (("workshop_previews"."confirmed_at" IS NULL) = ("workshop_previews"."confirmed_session_id" IS NULL)),
	CONSTRAINT "workshop_previews_expiry" CHECK ("workshop_previews"."expires_at" > "workshop_previews"."created_at"),
	CONSTRAINT "workshop_previews_purpose_size" CHECK (("workshop_previews"."purpose" = 'inference' AND octet_length("workshop_previews"."canonical_json") <= 65536) OR ("workshop_previews"."purpose" = 'share' AND octet_length("workshop_previews"."canonical_json") <= 2097152))
);
--> statement-breakpoint
CREATE TABLE "workshop_source_versions" (
	"source_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"project_id" uuid NOT NULL,
	"title" text NOT NULL,
	"text" text NOT NULL,
	"sha256" text NOT NULL,
	"status" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "workshop_source_versions_source_id_version_pk" PRIMARY KEY("source_id","version"),
	CONSTRAINT "workshop_sources_version" CHECK ("workshop_source_versions"."version" >= 1),
	CONSTRAINT "workshop_sources_title" CHECK (char_length("workshop_source_versions"."title") between 1 and 100),
	CONSTRAINT "workshop_sources_hash" CHECK ("workshop_source_versions"."sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "workshop_sources_status" CHECK ("workshop_source_versions"."status" IN ('active','superseded','revoked'))
);
--> statement-breakpoint
ALTER TABLE "project_capabilities" DROP CONSTRAINT "project_capabilities_allowed";--> statement-breakpoint
ALTER TABLE "workshop_access_versions" ADD CONSTRAINT "workshop_access_versions_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workshop_access_versions" ADD CONSTRAINT "workshop_access_versions_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workshop_attachments" ADD CONSTRAINT "workshop_attachments_conversation_id_workshop_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."workshop_conversations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workshop_attempts" ADD CONSTRAINT "workshop_attempts_conversation_id_workshop_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."workshop_conversations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workshop_attempts" ADD CONSTRAINT "workshop_attempts_preview_id_workshop_previews_id_fk" FOREIGN KEY ("preview_id") REFERENCES "public"."workshop_previews"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workshop_attempts" ADD CONSTRAINT "workshop_attempts_assistant_message_id_workshop_messages_id_fk" FOREIGN KEY ("assistant_message_id") REFERENCES "public"."workshop_messages"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workshop_conversations" ADD CONSTRAINT "workshop_conversations_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workshop_conversations" ADD CONSTRAINT "workshop_conversations_owner_id_user_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workshop_drafts" ADD CONSTRAINT "workshop_drafts_conversation_id_workshop_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."workshop_conversations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workshop_messages" ADD CONSTRAINT "workshop_messages_conversation_id_workshop_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."workshop_conversations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workshop_messages" ADD CONSTRAINT "workshop_messages_attempt_id_workshop_attempts_id_fk" FOREIGN KEY ("attempt_id") REFERENCES "public"."workshop_attempts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workshop_previews" ADD CONSTRAINT "workshop_previews_conversation_id_workshop_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."workshop_conversations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workshop_source_versions" ADD CONSTRAINT "workshop_source_versions_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "workshop_attempts_request_unique" ON "workshop_attempts" USING btree ("conversation_id","request_key");--> statement-breakpoint
CREATE UNIQUE INDEX "workshop_attempts_preview_unique" ON "workshop_attempts" USING btree ("preview_id");--> statement-breakpoint
CREATE UNIQUE INDEX "workshop_attempts_one_running" ON "workshop_attempts" USING btree ("conversation_id") WHERE "workshop_attempts"."state" = 'running';--> statement-breakpoint
CREATE INDEX "workshop_conversations_owner_idx" ON "workshop_conversations" USING btree ("project_id","owner_id","updated_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "workshop_conversations_request_unique" ON "workshop_conversations" USING btree ("project_id","owner_id","create_request_key");--> statement-breakpoint
CREATE UNIQUE INDEX "workshop_fixture_singleton" ON "workshop_fixture_identity" USING btree ((true));--> statement-breakpoint
CREATE UNIQUE INDEX "workshop_messages_sequence_unique" ON "workshop_messages" USING btree ("conversation_id","sequence");--> statement-breakpoint
CREATE UNIQUE INDEX "workshop_messages_request_unique" ON "workshop_messages" USING btree ("conversation_id","request_key");--> statement-breakpoint
CREATE UNIQUE INDEX "workshop_messages_attempt_unique" ON "workshop_messages" USING btree ("attempt_id");--> statement-breakpoint
CREATE UNIQUE INDEX "workshop_previews_one_current" ON "workshop_previews" USING btree ("conversation_id","purpose") WHERE "workshop_previews"."invalidated_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "workshop_sources_one_active" ON "workshop_source_versions" USING btree ("source_id") WHERE "workshop_source_versions"."status" = 'active';--> statement-breakpoint
ALTER TABLE "project_capabilities" ADD CONSTRAINT "project_capabilities_allowed" CHECK ("project_capabilities"."capability" in ('project.read', 'project.manage_access', 'project.use_workshop'));