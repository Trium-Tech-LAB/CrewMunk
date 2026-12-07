ALTER TABLE "outbox_events" DROP CONSTRAINT "outbox_events_allowed_type";--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "default_cap_cents" integer DEFAULT 20000 NOT NULL;--> statement-breakpoint
ALTER TABLE "organizations" ADD CONSTRAINT "organizations_default_cap_cents" CHECK ("organizations"."default_cap_cents" >= 0);--> statement-breakpoint
ALTER TABLE "outbox_events" ADD CONSTRAINT "outbox_events_allowed_type" CHECK ("outbox_events"."type" in ('invitation.created', 'invitation.accepted', 'project.access_revoked', 'project.capability_granted', 'project.capability_revoked', 'project.access_level_set', 'project.member_label_set', 'project.phase_set', 'project.formal_roles_set', 'workflow.request_submitted', 'workflow.request_revised', 'workflow.run_admitted', 'workflow.run_terminal', 'workflow.run_budget_reconciled', 'organization.default_cap_set'));--> statement-breakpoint
-- D41 point 2, D25: every organization, existing ones included, stores the EUR 200 default as a
-- setting; no cap row is made here, since an organization cap without a binding refuses every
-- unbound project's runs. An operator provisioning a binding (under drain, 0037/0039) may now
-- leave organization_cap_id out: the binding takes the organization's cap, created from the
-- setting the first time. A named organization cap is kept as before. The project and account
-- caps (the pinned Go cap among them, EUR 4.50, D14) are never filled: a binding without them is
-- refused as mismatched. No down migration: rollback is the pre-upgrade backup.
CREATE OR REPLACE FUNCTION validate_workflow_budget_binding() RETURNS trigger LANGUAGE plpgsql AS $$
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
  ) THEN
    RAISE EXCEPTION 'Workflow budget binding has mismatched caps' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
