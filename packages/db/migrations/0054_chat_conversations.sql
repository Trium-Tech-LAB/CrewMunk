CREATE TABLE "chat_conversations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"owner_id" text NOT NULL,
	"title" text NOT NULL,
	"is_default" boolean NOT NULL,
	"create_request_key" uuid,
	"create_payload_hash" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "chat_conversations_title" CHECK (char_length("chat_conversations"."title") between 1 and 100),
	CONSTRAINT "chat_conversations_origin" CHECK (("chat_conversations"."is_default" AND "chat_conversations"."create_request_key" IS NULL AND "chat_conversations"."create_payload_hash" IS NULL) OR (NOT "chat_conversations"."is_default" AND "chat_conversations"."create_request_key" IS NOT NULL AND "chat_conversations"."create_payload_hash" ~ '^[0-9a-f]{64}$'))
);
--> statement-breakpoint
CREATE TABLE "chat_drafts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"conversation_id" uuid NOT NULL,
	"title" text NOT NULL,
	"state" text NOT NULL,
	"request_id" uuid,
	"create_request_key" uuid NOT NULL,
	"create_payload_hash" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "chat_drafts_title" CHECK (char_length("chat_drafts"."title") between 1 and 100),
	CONSTRAINT "chat_drafts_state" CHECK (("chat_drafts"."state" = 'draft' AND "chat_drafts"."request_id" IS NULL) OR ("chat_drafts"."state" = 'shared' AND "chat_drafts"."request_id" IS NOT NULL)),
	CONSTRAINT "chat_drafts_hash" CHECK ("chat_drafts"."create_payload_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "chat_messages" (
	"id" uuid PRIMARY KEY NOT NULL,
	"conversation_id" uuid NOT NULL,
	"sequence" integer NOT NULL,
	"role" text NOT NULL,
	"text" text NOT NULL,
	"request_key" uuid NOT NULL,
	"request_payload_hash" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "chat_messages_sequence" CHECK ("chat_messages"."sequence" >= 1),
	CONSTRAINT "chat_messages_role" CHECK ("chat_messages"."role" = 'user'),
	CONSTRAINT "chat_messages_text" CHECK (octet_length("chat_messages"."text") between 1 and 32768),
	CONSTRAINT "chat_messages_hash" CHECK ("chat_messages"."request_payload_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
ALTER TABLE "chat_conversations" ADD CONSTRAINT "chat_conversations_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_conversations" ADD CONSTRAINT "chat_conversations_owner_id_user_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_drafts" ADD CONSTRAINT "chat_drafts_conversation_id_chat_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."chat_conversations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_drafts" ADD CONSTRAINT "chat_drafts_request_id_workflow_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."workflow_requests"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_messages" ADD CONSTRAINT "chat_messages_conversation_id_chat_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."chat_conversations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "chat_conversations_owner_idx" ON "chat_conversations" USING btree ("project_id","owner_id","updated_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "chat_conversations_one_default" ON "chat_conversations" USING btree ("project_id","owner_id") WHERE "chat_conversations"."is_default";--> statement-breakpoint
CREATE UNIQUE INDEX "chat_conversations_request_unique" ON "chat_conversations" USING btree ("project_id","owner_id","create_request_key");--> statement-breakpoint
CREATE INDEX "chat_drafts_conversation_idx" ON "chat_drafts" USING btree ("conversation_id","created_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "chat_drafts_request_unique" ON "chat_drafts" USING btree ("conversation_id","create_request_key");--> statement-breakpoint
CREATE UNIQUE INDEX "chat_messages_sequence_unique" ON "chat_messages" USING btree ("conversation_id","sequence");--> statement-breakpoint
CREATE UNIQUE INDEX "chat_messages_request_unique" ON "chat_messages" USING btree ("conversation_id","request_key");--> statement-breakpoint
-- D32: a stored Chat message is never edited or removed, whatever the caller. No down migration:
-- rollback is the pre-upgrade backup.
CREATE FUNCTION chat_messages_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 RAISE EXCEPTION 'Chat messages are append-only' USING ERRCODE='23514';
END $$;
--> statement-breakpoint
CREATE TRIGGER chat_messages_append_only BEFORE UPDATE OR DELETE ON chat_messages FOR EACH ROW EXECUTE FUNCTION chat_messages_append_only();
