-- The owner's Pi-on-Go qualification gets its own run mode, never counted or receipted as an E4
-- OpenCode pilot run: same admission, per-call go_pilot_call intents, Go target and account cap
-- as e4-go-pilot (0047), and a completed run's receipt kind is its mode. No down migration:
-- rollback is the pre-upgrade backup.
ALTER TABLE "workflow_runs" DROP CONSTRAINT "workflow_run_execution_mode";--> statement-breakpoint
ALTER TABLE "workflow_runs" DROP CONSTRAINT "workflow_run_outcome";--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_run_execution_mode" CHECK (("workflow_runs"."execution_mode"='simulation' and "workflow_runs"."execution_profile_sha256" is null and "workflow_runs"."git_base_sha" is null)
          or ("workflow_runs"."execution_mode" in ('e4-go-pilot','pi-go-qualification') and "workflow_runs"."execution_profile_sha256" ~ '^[0-9a-f]{64}$'
              and "workflow_runs"."git_base_sha" ~ '^[0-9a-f]{40}$'));--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_run_outcome" CHECK (("workflow_runs"."state"='queued' and "workflow_runs"."started_at" is null and "workflow_runs"."finished_at" is null and "workflow_runs"."reason" is null and "workflow_runs"."receipt" is null) or ("workflow_runs"."state"='running' and "workflow_runs"."started_at" is not null and "workflow_runs"."finished_at" is null and "workflow_runs"."reason" is null and "workflow_runs"."receipt" is null and "workflow_runs"."lease_owner" is not null and "workflow_runs"."lease_until" is not null) or ("workflow_runs"."state"='simulated' and "workflow_runs"."execution_mode"='simulation' and "workflow_runs"."started_at" is not null and "workflow_runs"."finished_at" is not null and "workflow_runs"."reason" is null and "workflow_runs"."receipt" is not null) or ("workflow_runs"."state"='completed' and "workflow_runs"."execution_mode" in ('e4-go-pilot','pi-go-qualification') and "workflow_runs"."started_at" is not null and "workflow_runs"."finished_at" is not null and "workflow_runs"."reason" is null and "workflow_runs"."receipt"->>'kind'="workflow_runs"."execution_mode") or ("workflow_runs"."state" in ('failed','cancelled','uncertain') and "workflow_runs"."finished_at" is not null and "workflow_runs"."reason" is not null and "workflow_runs"."receipt" is null));--> statement-breakpoint
-- 0047 with both Go pilot modes: a Go call belongs to a pilot run only, and a pilot run sends
-- nothing else.
CREATE OR REPLACE FUNCTION guard_workflow_effect_kind() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT FROM workflow_runs run WHERE run.id=NEW.run_id
      AND (run.execution_mode IN ('e4-go-pilot','pi-go-qualification')) = (NEW.kind='go_pilot_call')
  ) THEN
    RAISE EXCEPTION 'Effect kind does not match the run execution mode' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
