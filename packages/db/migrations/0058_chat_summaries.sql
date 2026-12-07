CREATE TABLE "chat_summaries" (
	"id" uuid PRIMARY KEY NOT NULL,
	"conversation_id" uuid NOT NULL,
	"iris_call_id" uuid NOT NULL,
	"from_sequence" integer NOT NULL,
	"to_sequence" integer NOT NULL,
	"text" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "chat_summaries_range" CHECK ("chat_summaries"."from_sequence" >= 1 AND "chat_summaries"."to_sequence" >= "chat_summaries"."from_sequence"),
	CONSTRAINT "chat_summaries_text" CHECK (octet_length("chat_summaries"."text") between 1 and 8192)
);
--> statement-breakpoint
ALTER TABLE "chat_iris_calls" ALTER COLUMN "user_message_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "chat_iris_calls" ADD COLUMN "purpose" text DEFAULT 'reply' NOT NULL;--> statement-breakpoint
ALTER TABLE "chat_summaries" ADD CONSTRAINT "chat_summaries_conversation_id_chat_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."chat_conversations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_summaries" ADD CONSTRAINT "chat_summaries_call_fk" FOREIGN KEY ("iris_call_id","conversation_id") REFERENCES "public"."chat_iris_calls"("id","conversation_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "chat_summaries_call_unique" ON "chat_summaries" USING btree ("iris_call_id");--> statement-breakpoint
CREATE INDEX "chat_summaries_conversation_idx" ON "chat_summaries" USING btree ("conversation_id","to_sequence");--> statement-breakpoint
ALTER TABLE "chat_iris_calls" ADD CONSTRAINT "chat_iris_calls_conversation_id_chat_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."chat_conversations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_iris_calls" ADD CONSTRAINT "chat_iris_calls_purpose" CHECK (("chat_iris_calls"."purpose" = 'reply' AND "chat_iris_calls"."user_message_id" IS NOT NULL) OR ("chat_iris_calls"."purpose" = 'summary' AND "chat_iris_calls"."user_message_id" IS NULL));--> statement-breakpoint
-- M2 lot 3 guards (D32 long threads), held in the database like 0055 and 0057. A summary call
-- answers no message: it is admitted under its conversation's project binding like a reply, and
-- settles once by the same rules. Only a reply call can carry an Iris turn. No down migration:
-- rollback is the pre-upgrade backup.
CREATE OR REPLACE FUNCTION chat_iris_calls_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP = 'DELETE' THEN
  RAISE EXCEPTION 'Iris calls are retained' USING ERRCODE='23514';
 END IF;
 IF TG_OP = 'INSERT' THEN
  IF NEW.state <> 'reserved' OR NOT EXISTS (
    SELECT FROM chat_conversations c JOIN workflow_budget_bindings b ON b.project_id=c.project_id
    WHERE c.id=NEW.conversation_id AND b.id=NEW.budget_binding_id AND b.revoked_at IS NULL
      AND (NEW.purpose='summary' OR EXISTS (
        SELECT FROM chat_messages m WHERE m.id=NEW.user_message_id
          AND m.conversation_id=NEW.conversation_id AND m.role='user'))) THEN
   RAISE EXCEPTION 'An Iris call needs a user message and its project''s live binding' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
 END IF;
 -- An update settles the call: it leaves reserved, and only then, once.
 IF OLD.state <> 'reserved' OR NEW.state = 'reserved'
    OR (to_jsonb(NEW) - ARRAY['state','spent_cents','prompt_tokens','completion_tokens','settled_at','committed_cents'])
       IS DISTINCT FROM
       (to_jsonb(OLD) - ARRAY['state','spent_cents','prompt_tokens','completion_tokens','settled_at','committed_cents']) THEN
  RAISE EXCEPTION 'An Iris call settles once' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION chat_messages_iris_reply_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.role = 'iris' AND NOT EXISTS (
   SELECT FROM chat_iris_calls WHERE id=NEW.iris_call_id AND purpose='reply'
     AND state IN ('settled','unknown')) THEN
  RAISE EXCEPTION 'An Iris reply needs a call that went out' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
-- A summary is the answer of a summary call that went out, over turns its thread already holds.
-- It is never changed or removed: a newer summary is a new row.
CREATE FUNCTION chat_summaries_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP <> 'INSERT' THEN
  RAISE EXCEPTION 'Iris summaries are append-only' USING ERRCODE='23514';
 END IF;
 IF NOT EXISTS (
   SELECT FROM chat_iris_calls WHERE id=NEW.iris_call_id AND conversation_id=NEW.conversation_id
     AND purpose='summary' AND state IN ('settled','unknown'))
    OR NEW.to_sequence > (SELECT coalesce(max(sequence),0) FROM chat_messages
                          WHERE conversation_id=NEW.conversation_id) THEN
  RAISE EXCEPTION 'An Iris summary needs a summary call that went out' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER chat_summaries_guard BEFORE INSERT OR UPDATE OR DELETE ON chat_summaries FOR EACH ROW EXECUTE FUNCTION chat_summaries_guard();
--> statement-breakpoint
CREATE TRIGGER chat_summaries_no_truncate BEFORE TRUNCATE ON chat_summaries FOR EACH STATEMENT EXECUTE FUNCTION chat_no_truncate();
