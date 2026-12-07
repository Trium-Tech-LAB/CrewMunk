-- D33 (deferred from P2): a profile registered before its qualification is marked qualified once,
-- its receipt reference set from null, and the database stamps qualified_at with that moment, so
-- runs admitted before it are never relabelled as qualified. A row registered with its receipt
-- reference is stamped at insert. Neither value is ever given by the caller, changed or cleared;
-- the only other change stays the one disable. No down migration: rollback is the pre-upgrade
-- backup.
ALTER TABLE "execution_profiles" ADD COLUMN "qualified_at" timestamp with time zone;
--> statement-breakpoint
-- Rows registered with a receipt reference under 0064 are stamped now, never earlier: a run
-- admitted before this upgrade is not relabelled as qualified. The guard allows no such update.
ALTER TABLE "execution_profiles" DISABLE TRIGGER execution_profile_disable_only;
--> statement-breakpoint
UPDATE "execution_profiles" SET "qualified_at"=clock_timestamp() WHERE "receipt_ref" IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "execution_profiles" ENABLE TRIGGER execution_profile_disable_only;
--> statement-breakpoint
ALTER TABLE "execution_profiles" ADD CONSTRAINT "execution_profile_qualified" CHECK (("execution_profiles"."receipt_ref" is null)=("execution_profiles"."qualified_at" is null));
--> statement-breakpoint
CREATE OR REPLACE FUNCTION guard_execution_profile() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.qualified_at := CASE WHEN NEW.receipt_ref IS NULL THEN NULL ELSE clock_timestamp() END;
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD.disabled_at IS NULL AND NEW.disabled_at IS NOT NULL
       AND (NEW.profile_sha256, NEW.mode, NEW.harness, NEW.model, NEW.effort, NEW.receipt_ref, NEW.qualified_at)
         IS NOT DISTINCT FROM (OLD.profile_sha256, OLD.mode, OLD.harness, OLD.model, OLD.effort, OLD.receipt_ref, OLD.qualified_at) THEN
      RETURN NEW;
    END IF;
    IF OLD.receipt_ref IS NULL AND NEW.receipt_ref IS NOT NULL
       AND (NEW.profile_sha256, NEW.mode, NEW.harness, NEW.model, NEW.effort, NEW.disabled_at)
         IS NOT DISTINCT FROM (OLD.profile_sha256, OLD.mode, OLD.harness, OLD.model, OLD.effort, OLD.disabled_at) THEN
      NEW.qualified_at := clock_timestamp();
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'An execution profile is only ever qualified once and disabled once' USING ERRCODE='23514';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER execution_profile_stamp_qualified BEFORE INSERT ON execution_profiles
  FOR EACH ROW EXECUTE FUNCTION guard_execution_profile();
