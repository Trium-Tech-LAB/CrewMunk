-- D17: `solo:to-team` is one way. Once the instance is a team one, its mode row can neither go
-- back to solo nor be removed (no row would let solo startup record solo again). No down
-- migration: rollback is the pre-upgrade backup.
CREATE FUNCTION instance_mode_one_way() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.mode='team' AND (TG_OP='DELETE' OR NEW.mode<>'team') THEN
   RAISE EXCEPTION 'The instance stays in team mode' USING ERRCODE='23514';
 END IF;
 RETURN CASE WHEN TG_OP='DELETE' THEN OLD ELSE NEW END;
END $$;
--> statement-breakpoint
CREATE TRIGGER instance_mode_one_way BEFORE UPDATE OR DELETE ON instance_mode FOR EACH ROW EXECUTE FUNCTION instance_mode_one_way();
