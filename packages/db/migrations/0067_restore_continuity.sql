CREATE TABLE "restore_audit_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"backup_id" uuid NOT NULL,
	"type" text NOT NULL,
	"actor_id" text,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "restore_audit_event_type" CHECK ("restore_audit_events"."type" in ('quarantine_entered','member_kept','member_removed','effect_observed','effect_not_sent','spend_acknowledged','resumed'))
);
--> statement-breakpoint
CREATE TABLE "restore_backup_sessions" (
	"backup_id" uuid PRIMARY KEY NOT NULL,
	"begin_xid" bigint NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "restore_continuity" (
	"singleton" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"backup_in_progress" uuid,
	"backup_started_at" timestamp with time zone,
	"backup_origin" text,
	"quarantined" boolean DEFAULT false NOT NULL,
	"quarantined_at" timestamp with time zone,
	"quarantine_backup_id" uuid,
	"quarantine_backup_at" timestamp with time zone,
	"quarantine_cause" text,
	"spend_cents" bigint,
	"spend_evidence" text,
	"spend_acknowledged_at" timestamp with time zone,
	"spend_inert_covered_cents" bigint,
	"resumed_at" timestamp with time zone,
	CONSTRAINT "restore_continuity_singleton" CHECK ("restore_continuity"."singleton"),
	CONSTRAINT "restore_continuity_cause" CHECK ("restore_continuity"."quarantine_cause" is null or "restore_continuity"."quarantine_cause" in ('restored_copy','interrupted_backup')),
	CONSTRAINT "restore_continuity_quarantine" CHECK (not "restore_continuity"."quarantined" or ("restore_continuity"."quarantined_at" is not null and "restore_continuity"."quarantine_backup_id" is not null)),
	CONSTRAINT "restore_continuity_spend" CHECK (("restore_continuity"."spend_cents" is null and "restore_continuity"."spend_evidence" is null and "restore_continuity"."spend_acknowledged_at" is null)
        or ("restore_continuity"."spend_cents" >= 0 and char_length("restore_continuity"."spend_evidence") between 1 and 200 and "restore_continuity"."spend_acknowledged_at" is not null))
);
--> statement-breakpoint
CREATE TABLE "restore_reauthorizations" (
	"user_id" text PRIMARY KEY NOT NULL,
	"quarantine_backup_id" uuid NOT NULL,
	"required_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decision" text,
	"decided_by" text,
	"decided_at" timestamp with time zone,
	CONSTRAINT "restore_reauthorization_decision" CHECK (("restore_reauthorizations"."decision" is null and "restore_reauthorizations"."decided_by" is null and "restore_reauthorizations"."decided_at" is null)
        or ("restore_reauthorizations"."decision" in ('keep','remove') and "restore_reauthorizations"."decided_by" is not null and "restore_reauthorizations"."decided_at" is not null))
);
--> statement-breakpoint
ALTER TABLE "restore_reauthorizations" ADD CONSTRAINT "restore_reauthorizations_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- COLLAB19, D67 (contract 2.11, CR-09): a restored copy is detected from its own data. A backup
-- holds an advisory lock in its own session for the whole dump and commits its id here first, so
-- the dump carries a marker that nobody holds once it is restored. The first check that finds
-- one enters a quarantine: admissions closed, every member pending a fresh decision, every
-- session gone. Only the operator's reconciliation (restore-reconcile.js) ends it. A live backup
-- that crashed leaves the same marker and lands in quarantine too: fail closed. No down
-- migration: rollback is the pre-upgrade backup.
INSERT INTO "restore_continuity" ("singleton") VALUES (true);--> statement-breakpoint
-- Only a backup session takes the key (77219, 67), the two-integer form (objsubid 2) in the
-- project's namespace (git builds hold 77219, 20). Every reader looks it up in pg_locks and never
-- takes it, so no guard can make the lock look held. Advisory locks are per database: a copy
-- restored next to its source finds its own key free.
CREATE FUNCTION restore_backup_held() RETURNS boolean LANGUAGE sql VOLATILE AS $$
  SELECT EXISTS (
    SELECT FROM pg_locks WHERE locktype='advisory' AND granted AND classid=77219 AND objid=67
      AND objsubid=2 AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
  )
$$;--> statement-breakpoint
-- The cluster and the database a backup was taken from. With restore_backup_sessions (whose data
-- both marked tools leave out of their dumps), it tells a marker left by an interrupted backup of
-- this database from one carried by a restored dump, an in-place restore included.
CREATE FUNCTION restore_database_origin() RETURNS text LANGUAGE sql STABLE AS $$
  SELECT (pg_control_system()).system_identifier::text || ':'
    || (SELECT oid FROM pg_database WHERE datname=current_database())::text
$$;--> statement-breakpoint
-- Called by the session that will stay open until pg_dump has read everything; false when another
-- backup holds the lock. The id is committed with this statement, before the dump's snapshot.
-- A marker left by an interrupted backup is first turned into a quarantine, as anywhere else.
CREATE FUNCTION restore_backup_begin(backup uuid) RETURNS boolean LANGUAGE plpgsql AS $$
BEGIN
  IF backup IS NULL THEN
    RAISE EXCEPTION 'A backup needs its id' USING ERRCODE='22004';
  END IF;
  PERFORM enter_restore_quarantine_if_restored();
  IF NOT pg_try_advisory_lock(77219, 67) THEN
    RETURN false;
  END IF;
  INSERT INTO restore_backup_sessions(backup_id, begin_xid) VALUES (backup, txid_current());
  UPDATE restore_continuity SET backup_in_progress=backup, backup_started_at=clock_timestamp(),
    backup_origin=restore_database_origin() WHERE singleton;
  RETURN true;
END;
$$;--> statement-breakpoint
-- After the dump, in the same session: commit the cleared marker first, then release the lock
-- (restore_backup_release), so no reader finds the lock free while the marker is still set.
CREATE FUNCTION restore_backup_end(backup uuid) RETURNS boolean LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM restore_backup_sessions WHERE backup_id=backup;
  UPDATE restore_continuity SET backup_in_progress=NULL WHERE singleton AND backup_in_progress=backup;
  RETURN FOUND;
END;
$$;--> statement-breakpoint
CREATE FUNCTION restore_backup_release() RETURNS boolean LANGUAGE sql AS $$
  SELECT pg_advisory_unlock(77219, 67)
$$;--> statement-breakpoint
-- Fail-closed and idempotent; true while the copy is quarantined. Entry serialises on the
-- continuity row: a backup's end waits for it, so the lock looked up under the row lock is
-- current, and a marker read without the row lock is read again under it.
CREATE FUNCTION enter_restore_quarantine_if_restored() RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE
  state restore_continuity%ROWTYPE;
  members integer;
  sessions integer;
  cause text;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'Restore quarantine entry runs under READ COMMITTED' USING ERRCODE='25001';
  END IF;
  SELECT * INTO state FROM restore_continuity WHERE singleton;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Restore continuity row missing' USING ERRCODE='23514';
  END IF;
  IF state.backup_in_progress IS NULL THEN
    RETURN state.quarantined;
  END IF;
  SELECT * INTO state FROM restore_continuity WHERE singleton FOR UPDATE;
  IF state.backup_in_progress IS NULL OR restore_backup_held() THEN
    RETURN state.quarantined;
  END IF;
  -- Interrupted here only if this very database still holds the backup's own session row, the
  -- marker row is still the one its begin wrote (a dump restored in place rewrites it), and this
  -- server was already running at the begin (a disk-level copy starts after it). A restart after
  -- an interruption also reads restored_copy: the safe direction.
  cause := CASE WHEN state.backup_origin = restore_database_origin()
      AND pg_postmaster_start_time() < state.backup_started_at
      AND EXISTS (SELECT FROM restore_backup_sessions s WHERE s.backup_id=state.backup_in_progress
        AND (s.begin_xid % 4294967296)::text
          = (SELECT xmin::text FROM restore_continuity WHERE singleton))
    THEN 'interrupted_backup' ELSE 'restored_copy' END;
  DELETE FROM restore_backup_sessions WHERE backup_id=state.backup_in_progress;
  UPDATE restore_continuity SET quarantined=true, quarantined_at=clock_timestamp(),
    quarantine_backup_id=state.backup_in_progress, quarantine_backup_at=state.backup_started_at,
    quarantine_cause=cause, backup_in_progress=NULL, spend_cents=NULL, spend_evidence=NULL,
    spend_acknowledged_at=NULL, spend_inert_covered_cents=NULL
  WHERE singleton;
  UPDATE execution_maintenance SET draining=true WHERE singleton;
  -- Owners included: nobody keeps a right the backup cannot prove is still current.
  DELETE FROM restore_reauthorizations;
  INSERT INTO restore_reauthorizations(user_id, quarantine_backup_id)
    SELECT user_id, state.backup_in_progress FROM organization_memberships
    UNION SELECT user_id, state.backup_in_progress FROM project_memberships;
  GET DIAGNOSTICS members = ROW_COUNT;
  DELETE FROM session;
  GET DIAGNOSTICS sessions = ROW_COUNT;
  INSERT INTO restore_audit_events(backup_id, type, payload)
    VALUES (state.backup_in_progress, 'quarantine_entered',
      jsonb_build_object('members', members, 'sessions', sessions, 'cause', cause));
  RETURN true;
END;
$$;--> statement-breakpoint
-- The guards' read: quarantined, or restored and not entered yet. It takes no lock and writes
-- nothing, so a refused transaction still refuses; under REPEATABLE READ a backup ending
-- meanwhile may refuse once more (fail closed).
CREATE FUNCTION restore_quarantined() RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE
  state record;
BEGIN
  SELECT quarantined, backup_in_progress INTO state FROM restore_continuity WHERE singleton;
  IF NOT FOUND OR state.quarantined THEN
    RETURN true;
  END IF;
  RETURN state.backup_in_progress IS NOT NULL AND NOT restore_backup_held();
END;
$$;--> statement-breakpoint
CREATE FUNCTION refuse_while_restore_quarantined() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF restore_quarantined() THEN
    RAISE EXCEPTION 'Restore quarantine: % refused until the operator reconciles', TG_TABLE_NAME
      USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
-- Admission, local dispatch, an effect intent and its send, budget provisioning, a paid Iris call.
-- The leading underscore fires each before the table's other BEFORE triggers (alphabetical
-- order), so a refused write names the quarantine.
CREATE TRIGGER _restore_quarantine_admission BEFORE INSERT ON workflow_runs
  FOR EACH ROW EXECUTE FUNCTION refuse_while_restore_quarantined();--> statement-breakpoint
CREATE TRIGGER _restore_quarantine_dispatch BEFORE UPDATE OF local_dispatch_generation ON workflow_runs
  FOR EACH ROW WHEN (NEW.local_dispatch_generation IS NOT NULL
    AND NEW.local_dispatch_generation IS DISTINCT FROM OLD.local_dispatch_generation)
  EXECUTE FUNCTION refuse_while_restore_quarantined();--> statement-breakpoint
CREATE TRIGGER _restore_quarantine_effect_intent BEFORE INSERT ON workflow_effect_intents
  FOR EACH ROW EXECUTE FUNCTION refuse_while_restore_quarantined();--> statement-breakpoint
CREATE TRIGGER _restore_quarantine_effect_send BEFORE UPDATE OF state ON workflow_effect_intents
  FOR EACH ROW WHEN (NEW.state = 'sending' AND OLD.state <> 'sending')
  EXECUTE FUNCTION refuse_while_restore_quarantined();--> statement-breakpoint
CREATE TRIGGER _restore_quarantine_budget_cap BEFORE INSERT ON workflow_budget_caps
  FOR EACH ROW EXECUTE FUNCTION refuse_while_restore_quarantined();--> statement-breakpoint
CREATE TRIGGER _restore_quarantine_budget_binding BEFORE INSERT ON workflow_budget_bindings
  FOR EACH ROW EXECUTE FUNCTION refuse_while_restore_quarantined();--> statement-breakpoint
CREATE TRIGGER _restore_quarantine_iris_call BEFORE INSERT ON chat_iris_calls
  FOR EACH ROW EXECUTE FUNCTION refuse_while_restore_quarantined();--> statement-breakpoint
-- Admissions reopen through the maintenance command only once the operator has resumed.
CREATE TRIGGER _restore_quarantine_reopen BEFORE UPDATE OF draining ON execution_maintenance
  FOR EACH ROW WHEN (OLD.draining AND NOT NEW.draining)
  EXECUTE FUNCTION refuse_while_restore_quarantined();
