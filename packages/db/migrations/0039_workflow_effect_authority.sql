CREATE TABLE "workflow_effect_envelopes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"run_id" uuid NOT NULL,
	"parent_id" uuid,
	"envelope_key" text NOT NULL,
	"max_cents" integer NOT NULL,
	CONSTRAINT "workflow_effect_envelope_scope" CHECK ("workflow_effect_envelopes"."max_cents">0 and "workflow_effect_envelopes"."envelope_key" ~ '^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,79}$'
        and "workflow_effect_envelopes"."parent_id" is distinct from "workflow_effect_envelopes"."id")
);
--> statement-breakpoint
CREATE TABLE "workflow_effect_intents" (
	"id" uuid PRIMARY KEY NOT NULL,
	"run_id" uuid NOT NULL,
	"envelope_id" uuid,
	"effect_key" text NOT NULL,
	"kind" text NOT NULL,
	"target_hash" text NOT NULL,
	"scope_hash" text NOT NULL,
	"input_hash" text NOT NULL,
	"max_cents" integer NOT NULL,
	"lease_generation" bigint NOT NULL,
	"state" text DEFAULT 'prepared' NOT NULL,
	"observed_cost_cents" integer,
	"observation_hash" text,
	CONSTRAINT "workflow_effect_intent_scope" CHECK ("workflow_effect_intents"."max_cents">0 and "workflow_effect_intents"."lease_generation">0 and "workflow_effect_intents"."kind"='append_fixture_marker'
          and "workflow_effect_intents"."effect_key" ~ '^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,79}$'
          and "workflow_effect_intents"."target_hash" ~ '^[0-9a-f]{64}$' and "workflow_effect_intents"."scope_hash" ~ '^[0-9a-f]{64}$'
          and "workflow_effect_intents"."input_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "workflow_effect_intent_outcome" CHECK ((("workflow_effect_intents"."state" in ('prepared','sending') and "workflow_effect_intents"."observation_hash" is null
             and "workflow_effect_intents"."observed_cost_cents" is null)
         or ("workflow_effect_intents"."state" in ('unknown','not_sent','observed') and "workflow_effect_intents"."observation_hash" is not null
             and "workflow_effect_intents"."observation_hash" ~ '^[0-9a-f]{64}$'
             and ("workflow_effect_intents"."observed_cost_cents" is null or
                  ("workflow_effect_intents"."state"='observed' and "workflow_effect_intents"."observed_cost_cents">=0)
                  or ("workflow_effect_intents"."state"='not_sent' and "workflow_effect_intents"."observed_cost_cents"=0)))))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_effect_envelope_run_id" ON "workflow_effect_envelopes" USING btree ("run_id","id");--> statement-breakpoint
ALTER TABLE "workflow_effect_envelopes" ADD CONSTRAINT "workflow_effect_envelopes_run_id_workflow_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."workflow_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_effect_envelopes" ADD CONSTRAINT "workflow_effect_envelope_parent_fk" FOREIGN KEY ("run_id","parent_id") REFERENCES "public"."workflow_effect_envelopes"("run_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_effect_intents" ADD CONSTRAINT "workflow_effect_intents_run_id_workflow_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."workflow_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_effect_intents" ADD CONSTRAINT "workflow_effect_intent_envelope_fk" FOREIGN KEY ("run_id","envelope_id") REFERENCES "public"."workflow_effect_envelopes"("run_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_effect_envelope_key" ON "workflow_effect_envelopes" USING btree ("run_id","envelope_key");--> statement-breakpoint
CREATE INDEX "workflow_effect_envelope_parent" ON "workflow_effect_envelopes" USING btree ("run_id","parent_id");--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_effect_intent_key" ON "workflow_effect_intents" USING btree ("run_id","effect_key");--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_effect_intents_active_target" ON "workflow_effect_intents" USING btree ("target_hash") WHERE "workflow_effect_intents"."state" in ('sending','unknown');--> statement-breakpoint
CREATE INDEX "workflow_effect_intent_envelope" ON "workflow_effect_intents" USING btree ("run_id","envelope_id");
--> statement-breakpoint
CREATE FUNCTION guard_workflow_effect_envelope() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'Workflow effect envelopes are immutable' USING ERRCODE='23514';
  END IF;
  IF NOT EXISTS (
    SELECT FROM workflow_runs run WHERE run.id=NEW.run_id AND run.state='running'
      AND run.local_dispatch_generation=run.lease_generation
      AND run.budget_binding_id IS NOT NULL AND run.budget_reserved_cents IS NOT NULL
      AND run.budget_spent_cents IS NULL
  ) OR (NEW.parent_id IS NOT NULL AND NOT EXISTS (
    SELECT FROM workflow_effect_envelopes parent WHERE parent.run_id=NEW.run_id AND parent.id=NEW.parent_id
  )) THEN
    RAISE EXCEPTION 'Effect envelope requires an active scoped run and existing parent' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER workflow_effect_envelope_authority
  BEFORE INSERT OR UPDATE OR DELETE ON workflow_effect_envelopes
  FOR EACH ROW EXECUTE FUNCTION guard_workflow_effect_envelope();--> statement-breakpoint

CREATE FUNCTION guard_workflow_effect_intent() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Effect intents and observations are retained' USING ERRCODE='23514';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'prepared' OR NOT EXISTS (
      SELECT FROM workflow_runs run WHERE run.id=NEW.run_id AND run.state='running'
        AND run.local_dispatch_generation=NEW.lease_generation
        AND run.lease_generation=NEW.lease_generation AND run.budget_binding_id IS NOT NULL
        AND run.budget_reserved_cents IS NOT NULL AND run.budget_spent_cents IS NULL
    ) THEN
      RAISE EXCEPTION 'Effect intent requires an active scoped run' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END IF;
  IF ROW(NEW.id,NEW.run_id,NEW.envelope_id,NEW.effect_key,NEW.kind,NEW.target_hash,
         NEW.scope_hash,NEW.input_hash,NEW.max_cents,NEW.lease_generation)
       IS DISTINCT FROM ROW(OLD.id,OLD.run_id,OLD.envelope_id,OLD.effect_key,OLD.kind,OLD.target_hash,
                            OLD.scope_hash,OLD.input_hash,OLD.max_cents,OLD.lease_generation)
     OR NOT (
       (OLD.state='prepared' AND NEW.state IN ('sending','not_sent'))
       OR (OLD.state='sending' AND NEW.state IN ('unknown','observed','not_sent'))
       OR (OLD.state='unknown' AND NEW.state IN ('observed','not_sent'))
       OR (OLD.state='observed' AND NEW.state='observed'
           AND NEW.observation_hash=OLD.observation_hash
           AND OLD.observed_cost_cents IS NULL AND NEW.observed_cost_cents IS NOT NULL)
     ) THEN
    RAISE EXCEPTION 'Effect intent or observation transition is invalid' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER workflow_effect_intent_authority
  BEFORE INSERT OR UPDATE OR DELETE ON workflow_effect_intents
  FOR EACH ROW EXECUTE FUNCTION guard_workflow_effect_intent();--> statement-breakpoint

CREATE FUNCTION workflow_effects_pending() RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT FROM workflow_effect_intents
    WHERE state IN ('sending','unknown') OR (state='observed' AND observed_cost_cents IS NULL)
  ) OR EXISTS (
    SELECT FROM workflow_runs run
    WHERE run.budget_review_required AND run.budget_spent_cents IS NULL
      AND EXISTS (SELECT FROM workflow_effect_intents intent WHERE intent.run_id=run.id)
  );
$$;--> statement-breakpoint

CREATE OR REPLACE FUNCTION require_workflow_budget_provisioning() RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  drained boolean;
BEGIN
  SELECT draining INTO drained FROM execution_maintenance WHERE singleton FOR SHARE;
  IF drained IS DISTINCT FROM true
     OR EXISTS (SELECT FROM workflow_runs WHERE state IN ('queued','running'))
     OR EXISTS (SELECT FROM workflow_reservations)
     OR workflow_effects_pending() THEN
    RAISE EXCEPTION 'Workflow budget provisioning requires a drained worker' USING ERRCODE='23514';
  END IF;
  IF to_regclass('crewmunk_e3_jobs.job') IS NOT NULL THEN
    IF EXISTS (
      SELECT FROM crewmunk_e3_jobs.job
      WHERE name='e3-local-recipe-v1' AND state IN ('created','retry','active')
    ) THEN
      RAISE EXCEPTION 'Workflow budget provisioning requires a drained queue' USING ERRCODE='23514';
    END IF;
  END IF;
END;
$$;
