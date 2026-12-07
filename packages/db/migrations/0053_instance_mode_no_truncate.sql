-- D17 follow-up: TRUNCATE fires no row trigger, so 0052 alone let it remove a team row and solo
-- startup record solo again. A team instance now refuses TRUNCATE too. No down migration:
-- rollback is the pre-upgrade backup.
CREATE FUNCTION instance_mode_no_truncate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF EXISTS (SELECT 1 FROM public.instance_mode WHERE mode='team') THEN
   RAISE EXCEPTION 'The instance stays in team mode' USING ERRCODE='23514';
 END IF;
 RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER instance_mode_no_truncate BEFORE TRUNCATE ON instance_mode FOR EACH STATEMENT EXECUTE FUNCTION instance_mode_no_truncate();
