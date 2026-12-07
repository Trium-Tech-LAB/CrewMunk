CREATE TABLE "workflow_task_handovers" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"request_version" integer NOT NULL,
	"request_revision" integer NOT NULL,
	"plan_revision" integer NOT NULL,
	"task_key" text NOT NULL,
	"predecessor_run_id" uuid NOT NULL,
	"manager_id" text NOT NULL,
	"manager_generation" bigint NOT NULL,
	"successor_id" text NOT NULL,
	"successor_generation" bigint NOT NULL,
	"request_key" uuid NOT NULL,
	"fingerprint" text NOT NULL,
	"basis_hash" text NOT NULL,
	"business_dependency_hash" text,
	"profile_id" text NOT NULL,
	"max_cost_cents" integer,
	"budget_binding_id" uuid,
	"accepted_run_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workflow_handover_exact_local_scope" CHECK ("workflow_task_handovers"."profile_id"='e3-local-simulation-v1' and "workflow_task_handovers"."manager_id"<>"workflow_task_handovers"."successor_id" and
        "workflow_task_handovers"."task_key" ~ '^[a-z][a-z0-9-]{0,39}$' and "workflow_task_handovers"."request_version">0 and
        "workflow_task_handovers"."manager_generation">=0 and "workflow_task_handovers"."successor_generation">=0 and
        "workflow_task_handovers"."fingerprint" ~ '^[0-9a-f]{64}$' and "workflow_task_handovers"."basis_hash" ~ '^[0-9a-f]{64}$' and
        ("workflow_task_handovers"."business_dependency_hash" is null or "workflow_task_handovers"."business_dependency_hash" ~ '^[0-9a-f]{64}$') and
        ("workflow_task_handovers"."max_cost_cents" is null or "workflow_task_handovers"."max_cost_cents">=0) and
        ("workflow_task_handovers"."budget_binding_id" is null or "workflow_task_handovers"."max_cost_cents" is not null) and
        ("workflow_task_handovers"."accepted_run_id" is null or "workflow_task_handovers"."accepted_run_id"<>"workflow_task_handovers"."predecessor_run_id"))
);
--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD COLUMN "local_dispatch_generation" bigint;--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD COLUMN "local_stopped_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD COLUMN "admitted_request_version" integer;--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_run_admitted_request_version_positive" CHECK ("workflow_runs"."admitted_request_version" is null or "workflow_runs"."admitted_request_version">0);--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_run_admitted_request_version" ON "workflow_runs" USING btree ("request_id","admitted_request_version");--> statement-breakpoint
ALTER TABLE "workflow_runs" DROP CONSTRAINT "workflow_run_budget_review_is_uncertain";--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_run_budget_review_is_terminal" CHECK (not "workflow_runs"."budget_review_required" or ("workflow_runs"."budget_binding_id" is not null and "workflow_runs"."state" in ('failed','cancelled','uncertain')));--> statement-breakpoint
ALTER TABLE "workflow_task_handovers" ADD CONSTRAINT "workflow_task_handovers_predecessor_run_id_workflow_runs_id_fk" FOREIGN KEY ("predecessor_run_id") REFERENCES "public"."workflow_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_task_handovers" ADD CONSTRAINT "workflow_task_handovers_manager_id_user_id_fk" FOREIGN KEY ("manager_id") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_task_handovers" ADD CONSTRAINT "workflow_task_handovers_successor_id_user_id_fk" FOREIGN KEY ("successor_id") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_task_handovers" ADD CONSTRAINT "workflow_task_handovers_budget_binding_id_workflow_budget_bindings_id_fk" FOREIGN KEY ("budget_binding_id") REFERENCES "public"."workflow_budget_bindings"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_task_handovers" ADD CONSTRAINT "workflow_task_handovers_accepted_run_id_workflow_runs_id_fk" FOREIGN KEY ("accepted_run_id") REFERENCES "public"."workflow_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_task_handovers" ADD CONSTRAINT "workflow_handover_request_fk" FOREIGN KEY ("request_id","project_id") REFERENCES "public"."workflow_requests"("id","project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_task_handovers" ADD CONSTRAINT "workflow_handover_revision_fk" FOREIGN KEY ("request_id","request_revision") REFERENCES "public"."workflow_request_revisions"("request_id","revision") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_task_handovers" ADD CONSTRAINT "workflow_handover_plan_fk" FOREIGN KEY ("request_id","plan_revision") REFERENCES "public"."workflow_plans"("request_id","revision") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_handover_request_key" ON "workflow_task_handovers" USING btree ("request_id","manager_id","request_key");--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_handover_request_version" ON "workflow_task_handovers" USING btree ("request_id","request_version");--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_handover_one_successor_per_predecessor" ON "workflow_task_handovers" USING btree ("predecessor_run_id") WHERE "workflow_task_handovers"."accepted_run_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_handover_distinct_accepted_run" ON "workflow_task_handovers" USING btree ("accepted_run_id");--> statement-breakpoint
CREATE INDEX "workflow_handover_task_version" ON "workflow_task_handovers" USING btree ("request_id","task_key","request_version");--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_run_local_dispatch" CHECK (("workflow_runs"."local_dispatch_generation" is null and "workflow_runs"."local_stopped_at" is null) or
          ("workflow_runs"."local_dispatch_generation" > 0 and "workflow_runs"."local_dispatch_generation" is not null
           and "workflow_runs"."local_dispatch_generation" <= "workflow_runs"."lease_generation" and "workflow_runs"."started_at" is not null
           and ("workflow_runs"."local_stopped_at" is null or "workflow_runs"."local_stopped_at" >= "workflow_runs"."started_at")));
--> statement-breakpoint
CREATE FUNCTION preserve_workflow_local_dispatch() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.local_dispatch_generation IS NOT NULL OR NEW.local_stopped_at IS NOT NULL THEN
      RAISE EXCEPTION 'Local dispatch requires an existing claimed run' USING ERRCODE='23514';
    END IF;
    IF NEW.admitted_request_version IS NOT NULL AND NOT EXISTS (
      SELECT FROM workflow_requests WHERE id=NEW.request_id
        AND version=NEW.admitted_request_version-1
    ) THEN
      RAISE EXCEPTION 'Workflow admission requires the next request version' USING ERRCODE='23514';
    END IF;
  ELSIF OLD.local_dispatch_generation IS NULL AND NEW.local_dispatch_generation IS NOT NULL THEN
    IF OLD.state <> 'running' OR NEW.state <> 'running'
      OR NEW.local_dispatch_generation <> OLD.lease_generation
      OR NEW.lease_generation <> OLD.lease_generation
      OR NEW.lease_owner IS DISTINCT FROM OLD.lease_owner OR NEW.local_stopped_at IS NOT NULL THEN
      RAISE EXCEPTION 'Local dispatch must pin the current claim' USING ERRCODE='23514';
    END IF;
  ELSIF OLD.local_dispatch_generation IS NOT NULL AND (
    NEW.local_dispatch_generation IS DISTINCT FROM OLD.local_dispatch_generation
    OR (OLD.local_stopped_at IS NOT NULL AND NEW.local_stopped_at IS DISTINCT FROM OLD.local_stopped_at)
  ) THEN
    RAISE EXCEPTION 'Local dispatch and stop witnesses are immutable' USING ERRCODE='23514';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.admitted_request_version IS DISTINCT FROM OLD.admitted_request_version THEN
      RAISE EXCEPTION 'Workflow admission order is immutable' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER workflow_local_dispatch_immutable
  BEFORE INSERT OR UPDATE ON workflow_runs
  FOR EACH ROW EXECUTE FUNCTION preserve_workflow_local_dispatch();--> statement-breakpoint

CREATE FUNCTION hold_workflow_capacity_until_contained() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.run_id = OLD.run_id THEN
      RETURN NEW;
    END IF;
  END IF;
  IF EXISTS (
    SELECT FROM workflow_runs WHERE id=OLD.run_id
      AND local_dispatch_generation IS NOT NULL AND local_stopped_at IS NULL
  ) THEN
    RAISE EXCEPTION 'Local work has no stop witness' USING ERRCODE='23514';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER workflow_capacity_requires_containment
  BEFORE DELETE OR UPDATE OF run_id ON workflow_reservations
  FOR EACH ROW EXECUTE FUNCTION hold_workflow_capacity_until_contained();--> statement-breakpoint

CREATE FUNCTION preserve_workflow_handover() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Workflow handovers are retained' USING ERRCODE='23514';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.accepted_run_id IS NOT NULL OR NOT EXISTS (
      SELECT FROM workflow_runs run WHERE run.id=NEW.predecessor_run_id
        AND run.request_id=NEW.request_id AND run.task_key=NEW.task_key
        AND run.actor_id<>NEW.successor_id AND run.actor_id<>NEW.manager_id
        AND run.reason='AUTHORIZATION_CHANGED' AND run.state NOT IN ('queued','running')
        AND (run.local_stopped_at IS NOT NULL
             OR (run.started_at IS NULL AND run.local_dispatch_generation IS NULL))
    ) THEN
      RAISE EXCEPTION 'Workflow handover requires a stopped predecessor in its task' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.accepted_run_id IS NOT NULL OR NEW.accepted_run_id IS NULL
    OR (to_jsonb(NEW) - 'accepted_run_id') IS DISTINCT FROM (to_jsonb(OLD) - 'accepted_run_id')
    OR NOT EXISTS (
      SELECT FROM workflow_runs run WHERE run.id=NEW.accepted_run_id
        AND run.request_id=NEW.request_id AND run.plan_revision=NEW.plan_revision
        AND run.task_key=NEW.task_key AND run.actor_id=NEW.successor_id
        AND run.admitted_generation=NEW.successor_generation AND run.basis_hash=NEW.basis_hash
        AND run.business_dependency_hash IS NOT DISTINCT FROM NEW.business_dependency_hash
        AND run.budget_binding_id IS NOT DISTINCT FROM NEW.budget_binding_id
        AND run.budget_reserved_cents IS NOT DISTINCT FROM NEW.max_cost_cents
        AND run.admitted_request_version = NEW.request_version+1
        AND run.state='queued'
    ) THEN
    RAISE EXCEPTION 'Workflow handover requires a single matching successor run' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER workflow_task_handover_immutable
  BEFORE INSERT OR UPDATE OR DELETE ON workflow_task_handovers
  FOR EACH ROW EXECUTE FUNCTION preserve_workflow_handover();
