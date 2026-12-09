-- E10 lot 4 (PROJECT_MEMORY_PLAN.md §4): the extra checks an agent suggests for its task's
-- candidate, each decided once by the scheduler; an admitted one runs as its own workflow run.
CREATE TABLE "workflow_extra_checks" (
	"id" uuid PRIMARY KEY NOT NULL,
	"parent_run_id" uuid NOT NULL,
	"ordinal" integer NOT NULL,
	"family" text NOT NULL,
	"title" text NOT NULL,
	"source" jsonb,
	"test_sha256" text,
	"proposed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decision" text,
	"reason" text,
	"settings_revision" integer,
	"decided_at" timestamp with time zone,
	CONSTRAINT "workflow_extra_check_shape" CHECK ("workflow_extra_checks"."ordinal" between 1 and 10
        and "workflow_extra_checks"."family" in ('unit','integration','browser','accessibility')
        and octet_length("workflow_extra_checks"."title") between 1 and 200
        and ("workflow_extra_checks"."test_sha256" is null or "workflow_extra_checks"."test_sha256" ~ '^[0-9a-f]{64}$')),
	CONSTRAINT "workflow_extra_check_decision" CHECK (("workflow_extra_checks"."decision" is null and "workflow_extra_checks"."reason" is null and "workflow_extra_checks"."settings_revision" is null and "workflow_extra_checks"."decided_at" is null)
        or ("workflow_extra_checks"."decision"='admitted' and "workflow_extra_checks"."reason" is null and "workflow_extra_checks"."settings_revision">0 and "workflow_extra_checks"."decided_at" is not null)
        or ("workflow_extra_checks"."decision"='proposed' and "workflow_extra_checks"."reason" ~ '^[A-Z_]{1,40}$' and "workflow_extra_checks"."settings_revision">0 and "workflow_extra_checks"."decided_at" is not null))
);
--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD COLUMN "extra_check_id" uuid;--> statement-breakpoint
ALTER TABLE "workflow_extra_checks" ADD CONSTRAINT "workflow_extra_checks_parent_run_id_workflow_runs_id_fk" FOREIGN KEY ("parent_run_id") REFERENCES "public"."workflow_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_extra_check_key" ON "workflow_extra_checks" USING btree ("parent_run_id","ordinal");--> statement-breakpoint
CREATE INDEX "workflow_extra_check_pending" ON "workflow_extra_checks" USING btree ("proposed_at") WHERE "workflow_extra_checks"."decision" is null;--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_runs_extra_check_id_workflow_extra_checks_id_fk" FOREIGN KEY ("extra_check_id") REFERENCES "public"."workflow_extra_checks"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_run_extra_check" ON "workflow_runs" USING btree ("extra_check_id");--> statement-breakpoint
-- A decision is made once and kept: a proposal is never re-armed, an admission never undone.
CREATE FUNCTION guard_workflow_extra_check() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' OR OLD.decision IS NOT NULL
     OR (NEW.id,NEW.parent_run_id,NEW.ordinal,NEW.family,NEW.title,NEW.source,NEW.test_sha256,NEW.proposed_at)
        IS DISTINCT FROM
        (OLD.id,OLD.parent_run_id,OLD.ordinal,OLD.family,OLD.title,OLD.source,OLD.test_sha256,OLD.proposed_at) THEN
    RAISE EXCEPTION 'A workflow extra check is decided once' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER workflow_extra_check_decided_once BEFORE UPDATE OR DELETE ON workflow_extra_checks
  FOR EACH ROW EXECUTE FUNCTION guard_workflow_extra_check();--> statement-breakpoint
CREATE FUNCTION guard_workflow_run_extra_check() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.extra_check_id IS DISTINCT FROM OLD.extra_check_id THEN
    RAISE EXCEPTION 'A run''s extra check is immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER workflow_run_extra_check BEFORE UPDATE ON workflow_runs
  FOR EACH ROW EXECUTE FUNCTION guard_workflow_run_extra_check();
