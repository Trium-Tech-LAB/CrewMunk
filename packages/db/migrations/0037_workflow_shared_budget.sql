CREATE TABLE "workflow_budget_bindings" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"organization_cap_id" uuid NOT NULL,
	"project_cap_id" uuid NOT NULL,
	"account_cap_id" uuid NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "workflow_budget_binding_distinct_caps" CHECK (
      "workflow_budget_bindings"."organization_cap_id" <> "workflow_budget_bindings"."project_cap_id" and
      "workflow_budget_bindings"."organization_cap_id" <> "workflow_budget_bindings"."account_cap_id" and "workflow_budget_bindings"."project_cap_id" <> "workflow_budget_bindings"."account_cap_id"
    )
);
--> statement-breakpoint
CREATE TABLE "workflow_budget_caps" (
	"id" uuid PRIMARY KEY NOT NULL,
	"scope" text NOT NULL,
	"scope_id" uuid NOT NULL,
	"limit_micros" bigint NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	CONSTRAINT "workflow_budget_cap_kind" CHECK ("workflow_budget_caps"."scope" in ('organization','project','account')),
	CONSTRAINT "workflow_budget_cap_positive" CHECK ("workflow_budget_caps"."limit_micros" >= 0)
);
--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD COLUMN "budget_binding_id" uuid;--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD COLUMN "budget_review_required" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "workflow_budget_bindings" ADD CONSTRAINT "workflow_budget_bindings_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_budget_bindings" ADD CONSTRAINT "workflow_budget_org_cap_fk" FOREIGN KEY ("organization_cap_id") REFERENCES "public"."workflow_budget_caps"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_budget_bindings" ADD CONSTRAINT "workflow_budget_project_cap_fk" FOREIGN KEY ("project_cap_id") REFERENCES "public"."workflow_budget_caps"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_budget_bindings" ADD CONSTRAINT "workflow_budget_account_cap_fk" FOREIGN KEY ("account_cap_id") REFERENCES "public"."workflow_budget_caps"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_budget_active_binding" ON "workflow_budget_bindings" USING btree ("project_id") WHERE "workflow_budget_bindings"."revoked_at" is null;--> statement-breakpoint
CREATE INDEX "workflow_budget_binding_project" ON "workflow_budget_bindings" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "workflow_budget_binding_organization_cap" ON "workflow_budget_bindings" USING btree ("organization_cap_id");--> statement-breakpoint
CREATE INDEX "workflow_budget_binding_project_cap" ON "workflow_budget_bindings" USING btree ("project_cap_id");--> statement-breakpoint
CREATE INDEX "workflow_budget_binding_account_cap" ON "workflow_budget_bindings" USING btree ("account_cap_id");--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_budget_cap_scope" ON "workflow_budget_caps" USING btree ("scope","scope_id");--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_runs_budget_binding_id_workflow_budget_bindings_id_fk" FOREIGN KEY ("budget_binding_id") REFERENCES "public"."workflow_budget_bindings"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "workflow_run_budget_binding" ON "workflow_runs" USING btree ("budget_binding_id");--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_run_scoped_budget_requires_reservation" CHECK ("workflow_runs"."budget_binding_id" is null or "workflow_runs"."budget_reserved_cents" is not null);--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_run_budget_review_is_uncertain" CHECK (not "workflow_runs"."budget_review_required" or ("workflow_runs"."budget_binding_id" is not null and "workflow_runs"."state"='uncertain'));--> statement-breakpoint

CREATE FUNCTION require_workflow_budget_provisioning() RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  drained boolean;
BEGIN
  SELECT draining INTO drained FROM execution_maintenance WHERE singleton FOR SHARE;
  IF drained IS DISTINCT FROM true
     OR EXISTS (SELECT FROM workflow_runs WHERE state IN ('queued','running'))
     OR EXISTS (SELECT FROM workflow_reservations) THEN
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
$$;--> statement-breakpoint

CREATE FUNCTION prevent_workflow_budget_cap_reassignment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM require_workflow_budget_provisioning();
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Workflow budget caps must be disabled, not removed' USING ERRCODE='23514';
  END IF;
  IF ROW(OLD.id,OLD.scope,OLD.scope_id) IS DISTINCT FROM ROW(NEW.id,NEW.scope,NEW.scope_id) THEN
    RAISE EXCEPTION 'Workflow budget cap identity is immutable' USING ERRCODE='23514';
  END IF;
  IF NEW.limit_micros > OLD.limit_micros OR (NEW.enabled AND NOT OLD.enabled) THEN
    PERFORM require_workflow_budget_provisioning();
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER workflow_budget_cap_identity
  BEFORE INSERT OR UPDATE OR DELETE ON workflow_budget_caps
  FOR EACH ROW EXECUTE FUNCTION prevent_workflow_budget_cap_reassignment();--> statement-breakpoint

CREATE FUNCTION validate_workflow_budget_binding() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  organization uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Workflow budget bindings must be revoked, not removed' USING ERRCODE='23514';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF ROW(OLD.id,OLD.project_id,OLD.organization_cap_id,OLD.project_cap_id,OLD.account_cap_id)
         IS DISTINCT FROM ROW(NEW.id,NEW.project_id,NEW.organization_cap_id,NEW.project_cap_id,NEW.account_cap_id)
       OR (OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at) THEN
      RAISE EXCEPTION 'Workflow budget attribution and revocation are immutable' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END IF;

  -- Provisioning and first dispatch are serialized by the existing project lock.
  SELECT organization_id INTO organization FROM projects WHERE id=NEW.project_id FOR UPDATE;
  PERFORM require_workflow_budget_provisioning();
  IF NOT EXISTS (
    SELECT FROM workflow_budget_caps
    WHERE id=NEW.organization_cap_id AND scope='organization' AND scope_id=organization
  ) OR NOT EXISTS (
    SELECT FROM workflow_budget_caps
    WHERE id=NEW.project_cap_id AND scope='project' AND scope_id=NEW.project_id
  ) OR NOT EXISTS (
    SELECT FROM workflow_budget_caps WHERE id=NEW.account_cap_id AND scope='account'
  ) THEN
    RAISE EXCEPTION 'Workflow budget binding has mismatched caps' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER workflow_budget_binding_identity
  BEFORE INSERT OR UPDATE OR DELETE ON workflow_budget_bindings
  FOR EACH ROW EXECUTE FUNCTION validate_workflow_budget_binding();--> statement-breakpoint

CREATE FUNCTION preserve_workflow_budget_commitment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.budget_binding_id IS NOT NULL THEN
      RAISE EXCEPTION 'Attributed workflow budget commitments must be retained' USING ERRCODE='23514';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.budget_binding_id IS NOT NULL THEN
    IF ROW(NEW.id,NEW.budget_binding_id,NEW.request_id,NEW.plan_revision,NEW.task_key,NEW.actor_id,
           NEW.admitted_session_id,NEW.admitted_generation,NEW.request_key,NEW.fingerprint,
           NEW.basis_hash,NEW.business_dependency_hash,NEW.budget_reserved_cents)
         IS DISTINCT FROM ROW(OLD.id,OLD.budget_binding_id,OLD.request_id,OLD.plan_revision,OLD.task_key,
                              OLD.actor_id,OLD.admitted_session_id,OLD.admitted_generation,
                              OLD.request_key,OLD.fingerprint,OLD.basis_hash,OLD.business_dependency_hash,
                              OLD.budget_reserved_cents)
       OR (OLD.budget_spent_cents IS NOT NULL AND NEW.budget_spent_cents IS DISTINCT FROM OLD.budget_spent_cents)
       OR (NEW.budget_spent_cents IS NOT NULL AND NEW.state IN ('queued','running'))
       OR (OLD.budget_review_required AND NOT NEW.budget_review_required) THEN
      RAISE EXCEPTION 'Attributed workflow budget commitments are immutable' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.budget_binding_id IS NOT NULL AND (
    NEW.state <> 'queued' OR NEW.lease_generation <> 0 OR NEW.budget_spent_cents IS NOT NULL
    OR NOT EXISTS (
      SELECT FROM workflow_budget_bindings binding JOIN workflow_requests request
        ON request.project_id=binding.project_id
      WHERE binding.id=NEW.budget_binding_id AND binding.revoked_at IS NULL AND request.id=NEW.request_id
    )
  ) THEN
    RAISE EXCEPTION 'Workflow budget attribution requires a new run in its project' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER workflow_budget_commitment_immutable
  BEFORE INSERT OR UPDATE OR DELETE ON workflow_runs
  FOR EACH ROW EXECUTE FUNCTION preserve_workflow_budget_commitment();
