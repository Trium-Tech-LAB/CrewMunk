CREATE TABLE "chat_iris_calls" (
	"id" uuid PRIMARY KEY NOT NULL,
	"conversation_id" uuid NOT NULL,
	"user_message_id" uuid NOT NULL,
	"budget_binding_id" uuid NOT NULL,
	"model" text NOT NULL,
	"reserved_cents" integer NOT NULL,
	"state" text NOT NULL,
	"spent_cents" integer,
	"prompt_tokens" integer,
	"completion_tokens" integer,
	"committed_cents" bigint GENERATED ALWAYS AS (CASE state WHEN 'settled' THEN spent_cents WHEN 'not_sent' THEN 0 ELSE reserved_cents END) STORED NOT NULL,
	"deadline_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"settled_at" timestamp with time zone,
	CONSTRAINT "chat_iris_calls_model" CHECK (char_length("chat_iris_calls"."model") between 1 and 128),
	CONSTRAINT "chat_iris_calls_hold" CHECK ("chat_iris_calls"."reserved_cents" between 1 and 450),
	CONSTRAINT "chat_iris_calls_state" CHECK (("chat_iris_calls"."state" = 'reserved' AND "chat_iris_calls"."spent_cents" IS NULL AND "chat_iris_calls"."settled_at" IS NULL) OR ("chat_iris_calls"."state" = 'settled' AND "chat_iris_calls"."spent_cents" between 0 and "chat_iris_calls"."reserved_cents" AND "chat_iris_calls"."settled_at" IS NOT NULL) OR ("chat_iris_calls"."state" in ('unknown','not_sent') AND "chat_iris_calls"."spent_cents" IS NULL AND "chat_iris_calls"."settled_at" IS NOT NULL)),
	CONSTRAINT "chat_iris_calls_tokens" CHECK (coalesce("chat_iris_calls"."prompt_tokens",0) >= 0 AND coalesce("chat_iris_calls"."completion_tokens",0) >= 0)
);
--> statement-breakpoint
ALTER TABLE "chat_messages" DROP CONSTRAINT "chat_messages_role";--> statement-breakpoint
ALTER TABLE "chat_messages" ADD COLUMN "iris_call_id" uuid;--> statement-breakpoint
ALTER TABLE "chat_iris_calls" ADD CONSTRAINT "chat_iris_calls_budget_binding_id_workflow_budget_bindings_id_fk" FOREIGN KEY ("budget_binding_id") REFERENCES "public"."workflow_budget_bindings"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
-- A composite key needs its unique target first.
CREATE UNIQUE INDEX "chat_messages_conversation_unique" ON "chat_messages" USING btree ("id","conversation_id");--> statement-breakpoint
ALTER TABLE "chat_iris_calls" ADD CONSTRAINT "chat_iris_calls_message_fk" FOREIGN KEY ("user_message_id","conversation_id") REFERENCES "public"."chat_messages"("id","conversation_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "chat_iris_calls_message_unique" ON "chat_iris_calls" USING btree ("user_message_id");--> statement-breakpoint
CREATE UNIQUE INDEX "chat_iris_calls_conversation_unique" ON "chat_iris_calls" USING btree ("id","conversation_id");--> statement-breakpoint
CREATE INDEX "chat_iris_calls_binding_idx" ON "chat_iris_calls" USING btree ("budget_binding_id");--> statement-breakpoint
CREATE INDEX "chat_iris_calls_conversation_idx" ON "chat_iris_calls" USING btree ("conversation_id","created_at");--> statement-breakpoint
CREATE INDEX "chat_iris_calls_open_idx" ON "chat_iris_calls" USING btree ("deadline_at") WHERE "chat_iris_calls"."state" = 'reserved';--> statement-breakpoint
ALTER TABLE "chat_messages" ADD CONSTRAINT "chat_messages_iris_call_fk" FOREIGN KEY ("iris_call_id","conversation_id") REFERENCES "public"."chat_iris_calls"("id","conversation_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "chat_messages_iris_call_unique" ON "chat_messages" USING btree ("iris_call_id");--> statement-breakpoint
ALTER TABLE "chat_messages" ADD CONSTRAINT "chat_messages_iris_call" CHECK (("chat_messages"."role" = 'iris') = ("chat_messages"."iris_call_id" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "chat_messages" ADD CONSTRAINT "chat_messages_role" CHECK ("chat_messages"."role" in ('user','iris'));--> statement-breakpoint
-- M2 lot 2 guards, held in the database like 0054/0055. A call answers its own conversation's
-- user message, under that project's live binding, and starts reserved; it settles once, from
-- reserved, and nothing else on it ever moves; it is never removed. No down migration: rollback
-- is the pre-upgrade backup.
CREATE FUNCTION chat_iris_calls_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP = 'DELETE' THEN
  RAISE EXCEPTION 'Iris calls are retained' USING ERRCODE='23514';
 END IF;
 IF TG_OP = 'INSERT' THEN
  IF NEW.state <> 'reserved' OR NOT EXISTS (
    SELECT FROM chat_messages m JOIN chat_conversations c ON c.id=m.conversation_id
      JOIN workflow_budget_bindings b ON b.project_id=c.project_id
    WHERE m.id=NEW.user_message_id AND m.conversation_id=NEW.conversation_id AND m.role='user'
      AND b.id=NEW.budget_binding_id AND b.revoked_at IS NULL) THEN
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
CREATE TRIGGER chat_iris_calls_guard BEFORE INSERT OR UPDATE OR DELETE ON chat_iris_calls FOR EACH ROW EXECUTE FUNCTION chat_iris_calls_guard();
--> statement-breakpoint
CREATE TRIGGER chat_iris_calls_no_truncate BEFORE TRUNCATE ON chat_iris_calls FOR EACH STATEMENT EXECUTE FUNCTION chat_no_truncate();
--> statement-breakpoint
-- An Iris turn is the answer of a call that went out: settled, or of unknown cost. A call still
-- reserved, or proven unsent, has no reply.
CREATE FUNCTION chat_messages_iris_reply_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.role = 'iris' AND NOT EXISTS (
   SELECT FROM chat_iris_calls WHERE id=NEW.iris_call_id AND state IN ('settled','unknown')) THEN
  RAISE EXCEPTION 'An Iris reply needs a call that went out' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER chat_messages_iris_reply_guard BEFORE INSERT ON chat_messages FOR EACH ROW EXECUTE FUNCTION chat_messages_iris_reply_guard();
