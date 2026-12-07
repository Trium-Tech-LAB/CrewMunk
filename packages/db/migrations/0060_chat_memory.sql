CREATE TABLE "chat_memory_notes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"owner_id" text NOT NULL,
	"source_message_id" uuid NOT NULL,
	"iris_call_id" uuid NOT NULL,
	"text" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "chat_memory_notes_text" CHECK (octet_length("chat_memory_notes"."text") between 1 and 280)
);
--> statement-breakpoint
CREATE TABLE "chat_memory_state" (
	"project_id" uuid NOT NULL,
	"owner_id" text NOT NULL,
	"learning" boolean DEFAULT true NOT NULL,
	"read_to" timestamp with time zone,
	"forgot_at" timestamp with time zone,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "chat_memory_state_project_id_owner_id_pk" PRIMARY KEY("project_id","owner_id")
);
--> statement-breakpoint
ALTER TABLE "chat_iris_calls" DROP CONSTRAINT "chat_iris_calls_purpose";--> statement-breakpoint
ALTER TABLE "chat_memory_notes" ADD CONSTRAINT "chat_memory_notes_source_message_id_chat_messages_id_fk" FOREIGN KEY ("source_message_id") REFERENCES "public"."chat_messages"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_memory_notes" ADD CONSTRAINT "chat_memory_notes_iris_call_id_chat_iris_calls_id_fk" FOREIGN KEY ("iris_call_id") REFERENCES "public"."chat_iris_calls"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_memory_notes" ADD CONSTRAINT "chat_memory_notes_state_fk" FOREIGN KEY ("project_id","owner_id") REFERENCES "public"."chat_memory_state"("project_id","owner_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_memory_state" ADD CONSTRAINT "chat_memory_state_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_memory_state" ADD CONSTRAINT "chat_memory_state_owner_id_user_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "chat_memory_notes_owner_idx" ON "chat_memory_notes" USING btree ("project_id","owner_id","created_at","id");--> statement-breakpoint
ALTER TABLE "chat_iris_calls" ADD CONSTRAINT "chat_iris_calls_purpose" CHECK (("chat_iris_calls"."purpose" = 'reply' AND "chat_iris_calls"."user_message_id" IS NOT NULL) OR ("chat_iris_calls"."purpose" in ('summary','memory') AND "chat_iris_calls"."user_message_id" IS NULL));--> statement-breakpoint
-- M2 lot 4 guards (D32 personal memory), held in the database like 0055, 0057 and 0058. A learning
-- call answers no message, like a summary: it is admitted under its conversation's project binding
-- and settles once by the same rules. No down migration: rollback is the pre-upgrade backup.
CREATE OR REPLACE FUNCTION chat_iris_calls_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP = 'DELETE' THEN
  RAISE EXCEPTION 'Iris calls are retained' USING ERRCODE='23514';
 END IF;
 IF TG_OP = 'INSERT' THEN
  IF NEW.state <> 'reserved' OR NOT EXISTS (
    SELECT FROM chat_conversations c JOIN workflow_budget_bindings b ON b.project_id=c.project_id
    WHERE c.id=NEW.conversation_id AND b.id=NEW.budget_binding_id AND b.revoked_at IS NULL
      AND (NEW.purpose IN ('summary','memory') OR EXISTS (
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
-- A person's memory row is never removed, and its cursor and barrier only move forward: words once
-- read or forgotten are never read again. Switching learning moves the barrier, so words typed
-- while it was off are never learned.
CREATE FUNCTION chat_memory_state_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP = 'DELETE' THEN
  RAISE EXCEPTION 'Chat memory state is retained' USING ERRCODE='23514';
 END IF;
 IF NEW.project_id IS DISTINCT FROM OLD.project_id OR NEW.owner_id IS DISTINCT FROM OLD.owner_id
    OR (OLD.read_to IS NOT NULL AND (NEW.read_to IS NULL OR NEW.read_to < OLD.read_to))
    OR (OLD.forgot_at IS NOT NULL AND (NEW.forgot_at IS NULL OR NEW.forgot_at < OLD.forgot_at))
    OR (NEW.learning IS DISTINCT FROM OLD.learning
        AND NEW.forgot_at IS NOT DISTINCT FROM OLD.forgot_at) THEN
  RAISE EXCEPTION 'Chat memory state only moves forward' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER chat_memory_state_guard BEFORE UPDATE OR DELETE ON chat_memory_state FOR EACH ROW EXECUTE FUNCTION chat_memory_state_guard();
--> statement-breakpoint
CREATE TRIGGER chat_memory_state_no_truncate BEFORE TRUNCATE ON chat_memory_state FOR EACH STATEMENT EXECUTE FUNCTION chat_no_truncate();
--> statement-breakpoint
-- A note comes from a learning call of its owner that went out, while their learning is on, and
-- from one of their own typed messages in the project written after their last forget or switch;
-- 20 at most per person and project, counted under their memory row's lock. Only its text and
-- date change; forgetting deletes it.
CREATE FUNCTION chat_memory_notes_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP = 'UPDATE' THEN
  IF (to_jsonb(NEW) - ARRAY['text','updated_at']) IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['text','updated_at']) THEN
   RAISE EXCEPTION 'Immutable Chat memory note metadata' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
 END IF;
 PERFORM 1 FROM chat_memory_state WHERE project_id=NEW.project_id AND owner_id=NEW.owner_id FOR UPDATE;
 IF NOT EXISTS (
   SELECT FROM chat_memory_state s
     JOIN chat_iris_calls call ON call.id=NEW.iris_call_id AND call.purpose='memory'
       AND call.state IN ('settled','unknown')
     JOIN chat_conversations cc ON cc.id=call.conversation_id
       AND cc.project_id=s.project_id AND cc.owner_id=s.owner_id
     JOIN chat_messages m ON m.id=NEW.source_message_id AND m.role='user'
     JOIN chat_conversations mc ON mc.id=m.conversation_id
       AND mc.project_id=s.project_id AND mc.owner_id=s.owner_id
   WHERE s.project_id=NEW.project_id AND s.owner_id=NEW.owner_id AND s.learning
     AND m.created_at <= s.read_to
     AND (s.forgot_at IS NULL OR m.created_at > s.forgot_at))
    OR (SELECT count(*) FROM chat_memory_notes
        WHERE project_id=NEW.project_id AND owner_id=NEW.owner_id) >= 20
    OR (SELECT count(*) FROM chat_memory_notes
        WHERE project_id=NEW.project_id AND owner_id=NEW.owner_id
          AND iris_call_id=NEW.iris_call_id) >= 3 THEN
  RAISE EXCEPTION 'A Chat memory note needs its owner''s own typed words and a learning call' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER chat_memory_notes_guard BEFORE INSERT OR UPDATE ON chat_memory_notes FOR EACH ROW EXECUTE FUNCTION chat_memory_notes_guard();
--> statement-breakpoint
CREATE TRIGGER chat_memory_notes_no_truncate BEFORE TRUNCATE ON chat_memory_notes FOR EACH STATEMENT EXECUTE FUNCTION chat_no_truncate();