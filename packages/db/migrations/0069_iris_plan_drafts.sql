ALTER TABLE "chat_iris_calls" DROP CONSTRAINT "chat_iris_calls_purpose";--> statement-breakpoint
ALTER TABLE "workflow_mutations" ADD COLUMN "refusal" jsonb;--> statement-breakpoint
ALTER TABLE "workflow_plans" ADD COLUMN "iris_call_id" uuid;--> statement-breakpoint
ALTER TABLE "chat_iris_calls" ADD COLUMN "request_id" uuid;--> statement-breakpoint
ALTER TABLE "workflow_plans" ADD CONSTRAINT "workflow_plans_iris_call_id_chat_iris_calls_id_fk" FOREIGN KEY ("iris_call_id") REFERENCES "public"."chat_iris_calls"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_iris_calls" ADD CONSTRAINT "chat_iris_calls_request_id_workflow_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."workflow_requests"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_plans_iris_call_unique" ON "workflow_plans" USING btree ("iris_call_id");--> statement-breakpoint
ALTER TABLE "chat_iris_calls" ADD CONSTRAINT "chat_iris_calls_purpose" CHECK (("chat_iris_calls"."purpose" = 'reply' AND "chat_iris_calls"."user_message_id" IS NOT NULL AND "chat_iris_calls"."request_id" IS NULL) OR ("chat_iris_calls"."purpose" in ('summary','memory') AND "chat_iris_calls"."user_message_id" IS NULL AND "chat_iris_calls"."request_id" IS NULL) OR ("chat_iris_calls"."purpose" = 'plan' AND "chat_iris_calls"."user_message_id" IS NULL AND "chat_iris_calls"."request_id" IS NOT NULL));--> statement-breakpoint
-- COLLAB23 guards (contract 9.2 step 1, CR-01), held in the database like 0057, 0058 and 0060. A
-- plan call answers no message, like a summary: it is admitted under its conversation's project
-- binding and settles once by the same rules; it names the shared request it drafts for, one of
-- its own project. A replayed key answers the refusal its paid call ended in (workflow_mutations).
-- No down migration: rollback is the pre-upgrade backup.
CREATE OR REPLACE FUNCTION chat_iris_calls_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP = 'DELETE' THEN
  RAISE EXCEPTION 'Iris calls are retained' USING ERRCODE='23514';
 END IF;
 IF TG_OP = 'INSERT' THEN
  IF NEW.state <> 'reserved' OR NOT EXISTS (
    SELECT FROM chat_conversations c JOIN workflow_budget_bindings b ON b.project_id=c.project_id
    WHERE c.id=NEW.conversation_id AND b.id=NEW.budget_binding_id AND b.revoked_at IS NULL
      AND (NEW.purpose IN ('summary','memory','plan') OR EXISTS (
        SELECT FROM chat_messages m WHERE m.id=NEW.user_message_id
          AND m.conversation_id=NEW.conversation_id AND m.role='user'))
      AND (NEW.request_id IS NULL OR EXISTS (
        SELECT FROM workflow_requests r WHERE r.id=NEW.request_id AND r.project_id=c.project_id))) THEN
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
-- A plan revision Iris drafted names one plan call that went out (settled, or of unknown cost) for
-- the revision's own request, from the thread of its author, the person who asked; the unique index
-- keeps one revision per call. Model output chooses no money and no profile (CR-01, D33): the draft
-- holds no plan budget, task cost or harness, and no delegation. The revision is immutable (0051).
CREATE FUNCTION workflow_plans_iris_draft_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.iris_call_id IS NOT NULL AND (
    NEW.delegated_session_id IS NOT NULL OR NEW.payload ? 'budgetEur'
    OR EXISTS (SELECT FROM jsonb_array_elements(NEW.payload->'tasks') t
               WHERE t ? 'maxCostEur' OR t ? 'harness')
    OR NOT EXISTS (
      SELECT FROM chat_iris_calls call JOIN chat_conversations c ON c.id=call.conversation_id
      WHERE call.id=NEW.iris_call_id AND call.purpose='plan' AND call.state IN ('settled','unknown')
        AND c.owner_id=NEW.author_id AND call.request_id=NEW.request_id)) THEN
  RAISE EXCEPTION 'An Iris draft needs its author''s plan call that went out, and no budget, cost or harness' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER workflow_plans_iris_draft_guard BEFORE INSERT ON workflow_plans FOR EACH ROW EXECUTE FUNCTION workflow_plans_iris_draft_guard();
