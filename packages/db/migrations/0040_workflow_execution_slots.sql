DO $$
BEGIN
  IF NOT pg_try_advisory_xact_lock(hashtext('crewmunk-e3-worker-v1')) THEN
    RAISE EXCEPTION 'Workflow slot migration requires the exclusive worker lease' USING ERRCODE='55006';
  END IF;
  IF EXISTS (
    SELECT FROM public.workflow_runs run WHERE run.state IN ('queued','running')
      AND NOT EXISTS (SELECT FROM public.workflow_reservations held WHERE held.run_id=run.id)
  ) THEN
    RAISE EXCEPTION 'Workflow slot migration requires reservations for queued and running runs' USING ERRCODE='55006';
  END IF;
END;
$$;
--> statement-breakpoint
CREATE TABLE "workflow_execution_slots" (
	"resource" text PRIMARY KEY NOT NULL,
	CONSTRAINT "workflow_execution_slot_resource" CHECK ("workflow_execution_slots"."resource" in ('local-simulation','local-simulation-2'))
);
--> statement-breakpoint
INSERT INTO "workflow_execution_slots" ("resource") VALUES ('local-simulation');
--> statement-breakpoint
ALTER TABLE "workflow_reservations" DROP CONSTRAINT "workflow_resource_only";--> statement-breakpoint
ALTER TABLE "workflow_reservations" ADD CONSTRAINT "workflow_reservation_execution_slot_fk" FOREIGN KEY ("resource") REFERENCES "public"."workflow_execution_slots"("resource") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_reservations" ADD CONSTRAINT "workflow_reservation_lease_generation" CHECK ("workflow_reservations"."lease_generation">0);--> statement-breakpoint

CREATE OR REPLACE FUNCTION hold_workflow_capacity_until_contained() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF ROW(NEW.resource, NEW.run_id) IS DISTINCT FROM ROW(OLD.resource, OLD.run_id) THEN
      RAISE EXCEPTION 'Workflow reservation identity is immutable' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END IF;
  IF EXISTS (
    SELECT FROM public.workflow_runs WHERE id=OLD.run_id
      AND local_dispatch_generation IS NOT NULL AND local_stopped_at IS NULL
  ) THEN
    RAISE EXCEPTION 'Local work has no stop witness' USING ERRCODE='23514';
  END IF;
  RETURN OLD;
END;
$$;--> statement-breakpoint
DROP TRIGGER workflow_capacity_requires_containment ON workflow_reservations;--> statement-breakpoint
CREATE TRIGGER workflow_capacity_requires_containment
  BEFORE DELETE OR UPDATE OF resource, run_id ON workflow_reservations
  FOR EACH ROW EXECUTE FUNCTION hold_workflow_capacity_until_contained();--> statement-breakpoint

CREATE FUNCTION guard_workflow_execution_slot() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  drained boolean;
BEGIN
  IF TG_OP='UPDATE'
     OR (CASE WHEN TG_OP='DELETE' THEN OLD.resource ELSE NEW.resource END)
       IS DISTINCT FROM 'local-simulation-2' THEN
    RAISE EXCEPTION 'Only the optional workflow slot may be added or removed' USING ERRCODE='23514';
  END IF;

  IF NOT pg_try_advisory_xact_lock(hashtext('crewmunk-e3-worker-v1')) THEN
    RAISE EXCEPTION 'Workflow slot provisioning requires the exclusive worker lease' USING ERRCODE='55006';
  END IF;
  SELECT draining INTO drained FROM public.execution_maintenance WHERE singleton FOR SHARE;
  IF drained IS DISTINCT FROM true
     OR EXISTS (SELECT FROM public.workflow_reservations)
     OR EXISTS (SELECT FROM public.workflow_runs WHERE state IN ('queued','running'))
     OR public.workflow_effects_pending() THEN
    RAISE EXCEPTION 'Workflow slot provisioning requires drained execution' USING ERRCODE='23514';
  END IF;
  IF to_regclass('crewmunk_e3_jobs.job') IS NOT NULL THEN
    IF EXISTS (
      SELECT FROM crewmunk_e3_jobs.job
      WHERE name='e3-local-recipe-v1' AND state IN ('created','retry','active')
    ) THEN
      RAISE EXCEPTION 'Workflow slot provisioning requires a drained queue' USING ERRCODE='23514';
    END IF;
  END IF;
  IF TG_OP='DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER workflow_execution_slot_provisioning
  BEFORE INSERT OR UPDATE OR DELETE ON workflow_execution_slots
  FOR EACH ROW EXECUTE FUNCTION guard_workflow_execution_slot();
