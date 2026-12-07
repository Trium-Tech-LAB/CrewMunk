-- P2, HAR01: the execution profile registry. Admission refuses a configured profile that is not
-- registered for the server's mode or is disabled. An operator registers a row (the pilot stack
-- registers the profile it qualifies, with no receipt reference; a qualified profile is
-- registered with its receipt reference); afterwards a row can only be disabled, once, and is
-- never changed or removed, so runs and receipts keep the profile they pinned (ADR-016). Nothing
-- is backfilled. No down migration: rollback is the pre-upgrade backup.
CREATE TABLE "execution_profiles" (
	"profile_sha256" text PRIMARY KEY NOT NULL,
	"mode" text NOT NULL,
	"harness" text NOT NULL,
	"model" text NOT NULL,
	"effort" text NOT NULL,
	"receipt_ref" text,
	"disabled_at" timestamp with time zone,
	CONSTRAINT "execution_profile_shape" CHECK ("execution_profiles"."profile_sha256" ~ '^[0-9a-f]{64}$'
        and (("execution_profiles"."mode"='e4-go-pilot' and "execution_profiles"."harness"='opencode')
             or ("execution_profiles"."mode"='pi-go-qualification' and "execution_profiles"."harness"='pi'))
        and "execution_profiles"."model" ~ '^[a-z0-9][a-z0-9._-]{0,63}$'
        and "execution_profiles"."effort" in ('low','max','not_applicable')
        and ("execution_profiles"."receipt_ref" is null or char_length("execution_profiles"."receipt_ref") between 1 and 200))
);
--> statement-breakpoint
CREATE FUNCTION guard_execution_profile() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.disabled_at IS NULL AND NEW.disabled_at IS NOT NULL
       AND (NEW.profile_sha256, NEW.mode, NEW.harness, NEW.model, NEW.effort, NEW.receipt_ref)
         IS NOT DISTINCT FROM (OLD.profile_sha256, OLD.mode, OLD.harness, OLD.model, OLD.effort, OLD.receipt_ref) THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'An execution profile is only ever disabled' USING ERRCODE='23514';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER execution_profile_disable_only BEFORE UPDATE OR DELETE ON execution_profiles
  FOR EACH ROW EXECUTE FUNCTION guard_execution_profile();
--> statement-breakpoint
-- TRUNCATE fires no row trigger (0053).
CREATE TRIGGER execution_profile_no_truncate BEFORE TRUNCATE ON execution_profiles
  FOR EACH STATEMENT EXECUTE FUNCTION guard_execution_profile();
