CREATE TABLE "project_iris_models" (
	"project_id" uuid PRIMARY KEY NOT NULL,
	"model_account_id" uuid NOT NULL,
	"model" text NOT NULL,
	"input_micros_per_million" integer NOT NULL,
	"output_micros_per_million" integer NOT NULL,
	"changed_by" text NOT NULL,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_iris_models_model" CHECK ("project_iris_models"."model" ~ '^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$'),
	CONSTRAINT "project_iris_models_price" CHECK ("project_iris_models"."input_micros_per_million" between 1 and 1000000000 AND "project_iris_models"."output_micros_per_million" between 1 and 1000000000)
);
--> statement-breakpoint
ALTER TABLE "outbox_events" DROP CONSTRAINT "outbox_events_allowed_type";--> statement-breakpoint
DROP INDEX "workflow_budget_active_binding";--> statement-breakpoint
ALTER TABLE "workflow_budget_bindings" ADD COLUMN "model_account_id" uuid;--> statement-breakpoint
ALTER TABLE "project_iris_models" ADD CONSTRAINT "project_iris_models_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_iris_models" ADD CONSTRAINT "project_iris_models_model_account_id_model_accounts_id_fk" FOREIGN KEY ("model_account_id") REFERENCES "public"."model_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_iris_models" ADD CONSTRAINT "project_iris_models_changed_by_user_id_fk" FOREIGN KEY ("changed_by") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_budget_active_account_binding" ON "workflow_budget_bindings" USING btree ("project_id","model_account_id") WHERE "workflow_budget_bindings"."revoked_at" is null and "workflow_budget_bindings"."model_account_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_budget_active_binding" ON "workflow_budget_bindings" USING btree ("project_id") WHERE "workflow_budget_bindings"."revoked_at" is null and "workflow_budget_bindings"."model_account_id" is null;--> statement-breakpoint
ALTER TABLE "outbox_events" ADD CONSTRAINT "outbox_events_allowed_type" CHECK ("outbox_events"."type" in ('invitation.created', 'invitation.accepted', 'project.access_revoked', 'project.capability_granted', 'project.capability_revoked', 'project.access_level_set', 'project.member_label_set', 'project.phase_set', 'project.formal_roles_set', 'project.harness_set', 'workflow.request_submitted', 'workflow.request_revised', 'workflow.run_admitted', 'workflow.run_terminal', 'workflow.run_budget_reconciled', 'organization.default_cap_set', 'organization.model_account_set', 'organization.model_account_removed', 'project.iris_model_set'));--> statement-breakpoint
-- D70 lot 5 (Iris through a connected model account). A project's Iris calls through a model
-- account are attributed to an ACCOUNT BINDING: a second active binding of the project with
-- `model_account_id` set, naming the project's own organisation and project caps and that
-- account's cap (scope 'account', scope_id = the model account). Every per-cap sum stays as it is.
-- Runs keep using the project's binding only. No down migration: rollback is the pre-upgrade
-- backup.
CREATE OR REPLACE FUNCTION validate_workflow_budget_binding() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  organization uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Workflow budget bindings must be revoked, not removed' USING ERRCODE='23514';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF ROW(OLD.id,OLD.project_id,OLD.organization_cap_id,OLD.project_cap_id,OLD.account_cap_id,
           OLD.model_account_id)
         IS DISTINCT FROM ROW(NEW.id,NEW.project_id,NEW.organization_cap_id,NEW.project_cap_id,
                              NEW.account_cap_id,NEW.model_account_id)
       OR (OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at) THEN
      RAISE EXCEPTION 'Workflow budget attribution and revocation are immutable' USING ERRCODE='23514';
    END IF;
    IF NEW.revoked_at IS DISTINCT FROM OLD.revoked_at THEN
      PERFORM 1 FROM workflow_budget_caps WHERE id=NEW.account_cap_id FOR UPDATE;
    END IF;
    RETURN NEW;
  END IF;

  -- Provisioning and first dispatch are serialized by the existing project lock.
  SELECT organization_id INTO organization FROM projects WHERE id=NEW.project_id FOR UPDATE;
  PERFORM 1 FROM workflow_budget_caps WHERE id=NEW.account_cap_id FOR UPDATE;
  PERFORM require_workflow_budget_provisioning();
  IF NEW.organization_cap_id IS NULL THEN
    SELECT id INTO NEW.organization_cap_id FROM workflow_budget_caps
      WHERE scope='organization' AND scope_id=organization;
    IF NEW.organization_cap_id IS NULL THEN
      -- Waits for a default change in flight; the next statement reads what it committed.
      PERFORM 1 FROM organizations WHERE id=organization FOR SHARE;
      -- The cap's own trigger rechecks the drain; its scope index refuses a concurrent second.
      INSERT INTO workflow_budget_caps(id,scope,scope_id,limit_micros)
        SELECT gen_random_uuid(),'organization',id,default_cap_cents::bigint*10000
        FROM organizations WHERE id=organization
        RETURNING id INTO NEW.organization_cap_id;
    END IF;
  END IF;
  IF NOT EXISTS (
    SELECT FROM workflow_budget_caps
    WHERE id=NEW.organization_cap_id AND scope='organization' AND scope_id=organization
  ) OR NOT EXISTS (
    SELECT FROM workflow_budget_caps
    WHERE id=NEW.project_cap_id AND scope='project' AND scope_id=NEW.project_id
  ) OR NOT EXISTS (
    SELECT FROM workflow_budget_caps WHERE id=NEW.account_cap_id AND scope='account'
  -- D70 lot 5: an account binding names its organisation's model account and that account's own
  -- cap; the project's binding never names a model account's cap.
  ) OR (NEW.model_account_id IS NOT NULL AND NOT EXISTS (
    SELECT FROM workflow_budget_caps cap JOIN model_accounts account ON account.id=cap.scope_id
    WHERE cap.id=NEW.account_cap_id AND account.id=NEW.model_account_id
      AND account.organization_id=organization
  )) OR (NEW.model_account_id IS NULL AND EXISTS (
    SELECT FROM workflow_budget_caps cap JOIN model_accounts account ON account.id=cap.scope_id
    WHERE cap.id=NEW.account_cap_id
  )) THEN
    RAISE EXCEPTION 'Workflow budget binding has mismatched caps' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION preserve_workflow_budget_commitment() RETURNS trigger LANGUAGE plpgsql AS $$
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
      WHERE binding.id=NEW.budget_binding_id AND binding.revoked_at IS NULL
        AND binding.model_account_id IS NULL AND request.id=NEW.request_id
    )
  ) THEN
    RAISE EXCEPTION 'Workflow budget attribution requires a new run in its project' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
