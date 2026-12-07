-- D17 (fail closed): `solo:to-team` takes solo status from every undecided plan revision. A plan
-- revision stays immutable except for that one change, true to false; every other column, now or
-- added later, is still compared. No down migration: rollback is the pre-upgrade backup.
CREATE FUNCTION workflow_plan_immutable_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW IS DISTINCT FROM OLD AND NOT (
   OLD.solo_decision AND NOT NEW.solo_decision
   AND to_jsonb(NEW) - 'solo_decision' = to_jsonb(OLD) - 'solo_decision'
 ) THEN RAISE EXCEPTION 'Immutable workflow revision' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
DROP TRIGGER workflow_plan_immutable ON workflow_plans;
--> statement-breakpoint
CREATE TRIGGER workflow_plan_immutable BEFORE UPDATE ON workflow_plans FOR EACH ROW EXECUTE FUNCTION workflow_plan_immutable_revision();
