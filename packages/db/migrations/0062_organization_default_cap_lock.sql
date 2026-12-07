-- Review follow-up to 0061 (D41 point 2): a binding that makes the organisation cap from the
-- setting first takes the organisation row FOR SHARE, after the project row, the order in which a
-- default-cap PUT takes its project and then that row (FOR NO KEY UPDATE). A binding thus waits
-- for a PUT in flight and makes the cap from the default that PUT leaves; a PUT that comes after
-- waits for the binding's commit, then sees the cap and lowers it. FOR SHARE leaves two first
-- bindings free together (the second still fails whole on the cap's scope index) and the key-share
-- locks of rows referencing the organisation untouched. An operator transaction binding several
-- projects of one organisation takes this row before the later projects, so a PUT through one of
-- them can deadlock with it (PostgreSQL aborts one of the two whole; an aborted PUT answers
-- CAPACITY_BUSY). Locking the organisation row first in the script deadlocks too. Bind one
-- project per transaction, or lock every target project first:
--   SELECT 1 FROM projects WHERE id = ANY($1) ORDER BY id FOR UPDATE;
-- The E4 launcher cannot hit it: provisionGoPilot binds before the API server starts
-- (quality/e3/run.mjs). No down migration: rollback is the pre-upgrade backup.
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
  ) THEN
    RAISE EXCEPTION 'Workflow budget binding has mismatched caps' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
