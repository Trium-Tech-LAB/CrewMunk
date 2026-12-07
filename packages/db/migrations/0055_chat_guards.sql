-- D32 review: hold Chat history and ownership in the database, not only in the API. No down
-- migration: rollback is the pre-upgrade backup.
-- TRUNCATE fires no row trigger, so the append-only messages need a statement guard too.
CREATE FUNCTION chat_no_truncate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 RAISE EXCEPTION 'Chat records cannot be truncated' USING ERRCODE='23514';
END $$;
--> statement-breakpoint
CREATE TRIGGER chat_messages_no_truncate BEFORE TRUNCATE ON chat_messages FOR EACH STATEMENT EXECUTE FUNCTION chat_no_truncate();
--> statement-breakpoint
CREATE TRIGGER chat_drafts_no_truncate BEFORE TRUNCATE ON chat_drafts FOR EACH STATEMENT EXECUTE FUNCTION chat_no_truncate();
--> statement-breakpoint
CREATE TRIGGER chat_conversations_no_truncate BEFORE TRUNCATE ON chat_conversations FOR EACH STATEMENT EXECUTE FUNCTION chat_no_truncate();
--> statement-breakpoint
-- A conversation keeps its owner, project, default flag and creation; only title and date move.
CREATE TRIGGER chat_conversations_immutable BEFORE UPDATE ON chat_conversations FOR EACH ROW EXECUTE FUNCTION workshop_guard_immutable('title','updated_at');
--> statement-breakpoint
-- A draft stays in its conversation. Its title, state and date may change; its request link is
-- set at most once, from NULL, when the draft is shared as a request.
CREATE FUNCTION chat_drafts_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF (to_jsonb(NEW) - ARRAY['title','state','request_id','updated_at'])
    IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['title','state','request_id','updated_at'])
    OR (OLD.request_id IS NOT NULL AND NEW.request_id IS DISTINCT FROM OLD.request_id) THEN
  RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Immutable Chat draft metadata';
 END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER chat_drafts_immutable BEFORE UPDATE ON chat_drafts FOR EACH ROW EXECUTE FUNCTION chat_drafts_guard();
