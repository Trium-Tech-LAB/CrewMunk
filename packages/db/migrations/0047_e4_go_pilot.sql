ALTER TABLE "project_capabilities" DROP CONSTRAINT "project_capabilities_allowed";--> statement-breakpoint
ALTER TABLE "workflow_effect_intents" DROP CONSTRAINT "workflow_effect_intent_scope";--> statement-breakpoint
ALTER TABLE "workflow_requests" DROP CONSTRAINT "workflow_request_state";--> statement-breakpoint
ALTER TABLE "workflow_runs" DROP CONSTRAINT "workflow_run_state";--> statement-breakpoint
ALTER TABLE "workflow_runs" DROP CONSTRAINT "workflow_run_outcome";--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD COLUMN "execution_mode" text DEFAULT 'simulation' NOT NULL;--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD COLUMN "execution_profile_sha256" text;--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD COLUMN "git_base_sha" text;--> statement-breakpoint
ALTER TABLE "project_capabilities" ADD CONSTRAINT "project_capabilities_allowed" CHECK ("project_capabilities"."capability" in ('project.read', 'project.manage_access', 'project.use_workshop', 'project.submit_requests', 'project.manage_workflow', 'project.review_plans', 'project.manage_roles', 'project.admit_recipe', 'project.build_candidate', 'project.review_document', 'project.accept_document', 'project.review_candidate', 'project.accept_candidate', 'project.propose_pilot', 'project.admit_metered_run'));--> statement-breakpoint
ALTER TABLE "workflow_effect_intents" ADD CONSTRAINT "workflow_effect_intent_scope" CHECK ("workflow_effect_intents"."max_cents">0 and "workflow_effect_intents"."lease_generation">0 and "workflow_effect_intents"."kind" in ('append_fixture_marker','go_pilot_call')
          and "workflow_effect_intents"."effect_key" ~ '^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,79}$'
          and "workflow_effect_intents"."target_hash" ~ '^[0-9a-f]{64}$' and "workflow_effect_intents"."scope_hash" ~ '^[0-9a-f]{64}$'
          and "workflow_effect_intents"."input_hash" ~ '^[0-9a-f]{64}$');--> statement-breakpoint
ALTER TABLE "workflow_requests" ADD CONSTRAINT "workflow_request_state" CHECK ("workflow_requests"."state" in ('triage','planning','awaiting_decision','ready','queued','running','simulated','completed','failed','cancelled','uncertain'));--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_run_execution_mode" CHECK (("workflow_runs"."execution_mode"='simulation' and "workflow_runs"."execution_profile_sha256" is null and "workflow_runs"."git_base_sha" is null)
          or ("workflow_runs"."execution_mode"='e4-go-pilot' and "workflow_runs"."execution_profile_sha256" ~ '^[0-9a-f]{64}$'
              and "workflow_runs"."git_base_sha" ~ '^[0-9a-f]{40}$'));--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_run_state" CHECK ("workflow_runs"."state" in ('queued','running','simulated','completed','failed','cancelled','uncertain'));--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_run_outcome" CHECK (("workflow_runs"."state"='queued' and "workflow_runs"."started_at" is null and "workflow_runs"."finished_at" is null and "workflow_runs"."reason" is null and "workflow_runs"."receipt" is null) or ("workflow_runs"."state"='running' and "workflow_runs"."started_at" is not null and "workflow_runs"."finished_at" is null and "workflow_runs"."reason" is null and "workflow_runs"."receipt" is null and "workflow_runs"."lease_owner" is not null and "workflow_runs"."lease_until" is not null) or ("workflow_runs"."state"='simulated' and "workflow_runs"."execution_mode"='simulation' and "workflow_runs"."started_at" is not null and "workflow_runs"."finished_at" is not null and "workflow_runs"."reason" is null and "workflow_runs"."receipt" is not null) or ("workflow_runs"."state"='completed' and "workflow_runs"."execution_mode"='e4-go-pilot' and "workflow_runs"."started_at" is not null and "workflow_runs"."finished_at" is not null and "workflow_runs"."reason" is null and "workflow_runs"."receipt"->>'kind'='e4-go-pilot') or ("workflow_runs"."state" in ('failed','cancelled','uncertain') and "workflow_runs"."finished_at" is not null and "workflow_runs"."reason" is not null and "workflow_runs"."receipt" is null));--> statement-breakpoint
-- E4 pilot: the admission INSERT pins the mode, profile and Git base; nothing changes them later.
-- A completed run cannot hide a call whose outcome or cost is still pending.
CREATE FUNCTION guard_workflow_execution_mode() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.execution_mode, NEW.execution_profile_sha256, NEW.git_base_sha)
     IS DISTINCT FROM (OLD.execution_mode, OLD.execution_profile_sha256, OLD.git_base_sha) THEN
    RAISE EXCEPTION 'Workflow execution mode and pins are immutable' USING ERRCODE='23514';
  END IF;
  IF NEW.state='completed' AND OLD.state<>'completed' AND EXISTS (
    SELECT FROM workflow_effect_intents intent WHERE intent.run_id=NEW.id
      AND (intent.state IN ('sending','unknown')
           OR (intent.state='observed' AND intent.observed_cost_cents IS NULL))
  ) THEN
    RAISE EXCEPTION 'A completed run requires every effect outcome' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER workflow_run_execution_mode BEFORE UPDATE ON workflow_runs
  FOR EACH ROW EXECUTE FUNCTION guard_workflow_execution_mode();--> statement-breakpoint
-- A Go call belongs to a pilot run only, and a pilot run sends nothing else.
CREATE FUNCTION guard_workflow_effect_kind() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT FROM workflow_runs run WHERE run.id=NEW.run_id
      AND (run.execution_mode='e4-go-pilot') = (NEW.kind='go_pilot_call')
  ) THEN
    RAISE EXCEPTION 'Effect kind does not match the run execution mode' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER workflow_effect_intent_kind BEFORE INSERT ON workflow_effect_intents
  FOR EACH ROW EXECUTE FUNCTION guard_workflow_effect_kind();--> statement-breakpoint
-- 0046 with the metered right in the E3 set only: granting or revoking it moves the generation
-- that fences pilot admission and claim, never the plan author's or a voter's, so plan votes
-- stay valid (DECISIONS, review round).
CREATE OR REPLACE FUNCTION workflow_capability_authority() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
 pids uuid[] := '{}';
 uids text[] := '{}';
 caps text[] := '{}';
 affected record;
 e3 text[] := ARRAY['project.read','project.submit_requests','project.manage_workflow','project.review_plans','project.manage_roles','project.admit_recipe','project.propose_pilot','project.admit_metered_run'];
BEGIN
 IF TG_OP='UPDATE' AND NEW IS NOT DISTINCT FROM OLD THEN RETURN NULL; END IF;
 IF TG_OP<>'INSERT' THEN
  pids := array_append(pids,OLD.project_id);
  uids := array_append(uids,OLD.user_id);
  caps := array_append(caps,OLD.capability);
 END IF;
 IF TG_OP<>'DELETE' THEN
  pids := array_append(pids,NEW.project_id);
  uids := array_append(uids,NEW.user_id);
  caps := array_append(caps,NEW.capability);
 END IF;
 FOR affected IN
  SELECT project_id,user_id,bool_or(capability=ANY(e3)) AS e3_change,
   bool_or(capability IN ('project.read','project.manage_workflow')) AS author_change,
   bool_or(capability IN ('project.read','project.review_plans')) AS reviewer_change
  FROM unnest(pids,uids,caps) AS pairs(project_id,user_id,capability)
  GROUP BY project_id,user_id ORDER BY project_id,user_id
 LOOP
  -- Same lock order as 0045: an E3 change takes the project row before the version row.
  IF affected.e3_change THEN PERFORM id FROM projects WHERE id=affected.project_id FOR UPDATE; END IF;
  INSERT INTO workflow_authority_versions(project_id,user_id,generation,capability_version)
  VALUES(affected.project_id,affected.user_id,1,1)
  ON CONFLICT(project_id,user_id) DO UPDATE SET
   capability_version=workflow_authority_versions.capability_version+1,
   generation=workflow_authority_versions.generation+CASE WHEN affected.e3_change THEN 1 ELSE 0 END,
   plan_author_generation=workflow_authority_versions.plan_author_generation+CASE WHEN affected.author_change THEN 1 ELSE 0 END,
   reviewer_generation=workflow_authority_versions.reviewer_generation+CASE WHEN affected.reviewer_change THEN 1 ELSE 0 END;
 END LOOP;
 RETURN NULL;
END $$;
