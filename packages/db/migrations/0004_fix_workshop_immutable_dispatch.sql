-- FND02: access table-specific fields only after dispatch; immutable rules unchanged.
CREATE OR REPLACE FUNCTION workshop_guard_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF (to_jsonb(NEW) - TG_ARGV) IS DISTINCT FROM (to_jsonb(OLD) - TG_ARGV) THEN
  RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Immutable workshop metadata';
 END IF;
 IF TG_TABLE_NAME='workshop_attachments' THEN
  IF OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at THEN
   RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Revocation is irreversible';
  END IF;
 END IF;
 RETURN NEW;
END $$;
