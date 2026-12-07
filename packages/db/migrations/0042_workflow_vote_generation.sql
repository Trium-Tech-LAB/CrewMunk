-- CRV-03: a vote binds its voter's own authority generation instead of a basis that hashes every
-- listed reviewer's. A voter whose generation moved may vote again on the unchanged basis.
DROP INDEX "workflow_decision_actor_basis";--> statement-breakpoint
ALTER TABLE "workflow_decisions" ADD COLUMN "actor_generation" bigint;--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_decision_actor_basis" ON "workflow_decisions" USING btree ("request_id","actor_id","basis_hash","actor_generation");--> statement-breakpoint
-- CRV-04: a handover grant binds request revision, plan, basis and predecessor, not the request
-- version that every sibling task transition advances. The successor run still postdates the grant.
CREATE OR REPLACE FUNCTION preserve_workflow_handover() RETURNS trigger LANGUAGE plpgsql AS $$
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
        AND run.admitted_request_version > NEW.request_version
        AND run.state='queued'
    )
    -- The accepted run follows the latest grant directly: no later grant, no task run in between.
    OR EXISTS (
      SELECT FROM workflow_task_handovers later
      WHERE later.request_id=NEW.request_id AND later.task_key=NEW.task_key
        AND later.request_version>NEW.request_version
    )
    OR EXISTS (
      SELECT FROM workflow_runs run JOIN workflow_runs mid
        ON mid.request_id=run.request_id AND mid.task_key=run.task_key AND mid.id<>run.id
      WHERE run.id=NEW.accepted_run_id
        AND mid.admitted_request_version>NEW.request_version
        AND mid.admitted_request_version<run.admitted_request_version
    ) THEN
    RAISE EXCEPTION 'Workflow handover requires a single matching successor run' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
-- CRV-06: a run first claimed under the dispatch pin protocol never starts its executor before the
-- pin commits, so a null pin proves non-dispatch. Runs claimed before this migration keep their hold.
ALTER TABLE "workflow_runs" ADD COLUMN "dispatch_pin_claim" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE FUNCTION preserve_workflow_dispatch_pin_claim() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (TG_OP = 'INSERT' AND NEW.dispatch_pin_claim)
    OR (TG_OP = 'UPDATE' AND NEW.dispatch_pin_claim IS DISTINCT FROM OLD.dispatch_pin_claim
        AND NOT (NEW.dispatch_pin_claim AND OLD.state = 'queued' AND OLD.lease_generation = 0
                 AND NEW.state = 'running' AND NEW.lease_generation = 1)) THEN
    RAISE EXCEPTION 'Only the first claim may mark the dispatch pin protocol' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER workflow_dispatch_pin_claim_once
  BEFORE INSERT OR UPDATE ON workflow_runs
  FOR EACH ROW EXECUTE FUNCTION preserve_workflow_dispatch_pin_claim();--> statement-breakpoint
-- CRV-07: the 0039 guards recheck in PostgreSQL what the effect ledger checks under the run lock.
-- The lock orders a direct writer behind the ledger before the lease clock is read.
CREATE FUNCTION lock_workflow_effect_run(target uuid, generation bigint) RETURNS boolean
LANGUAGE plpgsql AS $$
BEGIN
  -- The ledger only locks the run row, so a transaction snapshot taken before the lock would
  -- count room without a reservation committed since. SSI does not see a READ COMMITTED writer.
  IF current_setting('transaction_isolation') IN ('repeatable read','serializable') THEN
    RAISE EXCEPTION 'Effect fences require READ COMMITTED isolation' USING ERRCODE='23514';
  END IF;
  PERFORM 1 FROM workflow_runs WHERE id=target FOR UPDATE;
  RETURN EXISTS (
    SELECT FROM workflow_runs run WHERE run.id=target AND run.state='running'
      AND run.lease_generation=COALESCE(generation, run.lease_generation)
      AND run.local_dispatch_generation=run.lease_generation AND run.local_stopped_at IS NULL
      AND run.lease_until>clock_timestamp() AND run.budget_binding_id IS NOT NULL
      AND run.budget_reserved_cents IS NOT NULL AND run.budget_spent_cents IS NULL
  );
END;
$$;--> statement-breakpoint
-- Direct reservations only, as in the ledger: a child's subtree already fits in its own slice.
CREATE FUNCTION workflow_effect_room(target uuid, parent uuid, requested integer) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT COALESCE(
    CASE WHEN parent IS NULL THEN run.budget_reserved_cents::bigint
         ELSE (SELECT max_cents FROM workflow_effect_envelopes WHERE run_id=target AND id=parent) END
    >= requested::bigint
      + COALESCE((SELECT sum(max_cents) FROM workflow_effect_envelopes
                  WHERE run_id=target AND parent_id IS NOT DISTINCT FROM parent),0)
      + COALESCE((SELECT sum(CASE WHEN state='not_sent' THEN 0
                                  ELSE COALESCE(observed_cost_cents,max_cents) END)
                  FROM workflow_effect_intents
                  WHERE run_id=target AND envelope_id IS NOT DISTINCT FROM parent),0),
    false)
  FROM workflow_runs run WHERE run.id=target
$$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION guard_workflow_effect_envelope() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'Workflow effect envelopes are immutable' USING ERRCODE='23514';
  END IF;
  IF NOT lock_workflow_effect_run(NEW.run_id, NULL) OR (NEW.parent_id IS NOT NULL AND NOT EXISTS (
    SELECT FROM workflow_effect_envelopes parent WHERE parent.run_id=NEW.run_id AND parent.id=NEW.parent_id
  )) THEN
    RAISE EXCEPTION 'Effect envelope requires an active scoped run and existing parent' USING ERRCODE='23514';
  END IF;
  IF workflow_effect_room(NEW.run_id, NEW.parent_id, NEW.max_cents) IS NOT TRUE THEN
    RAISE EXCEPTION 'Effect envelope exceeds the remaining parent slice' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
-- Only the original dispatcher attests not_sent: its dispatch generation, before its stop witness.
-- An unknown it can legitimately clear was recorded by an observer, which needs a terminal run;
-- its own unknown carries the same observation hash, so a terminal run is the strongest SQL rule.
CREATE OR REPLACE FUNCTION guard_workflow_effect_intent() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Effect intents and observations are retained' USING ERRCODE='23514';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'prepared' OR NOT lock_workflow_effect_run(NEW.run_id, NEW.lease_generation) THEN
      RAISE EXCEPTION 'Effect intent requires an active scoped run' USING ERRCODE='23514';
    END IF;
    IF workflow_effect_room(NEW.run_id, NEW.envelope_id, NEW.max_cents) IS NOT TRUE THEN
      RAISE EXCEPTION 'Effect intent exceeds the remaining envelope slice' USING ERRCODE='23514';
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
  IF NEW.state='sending' AND OLD.state='prepared'
     AND NOT lock_workflow_effect_run(NEW.run_id, NEW.lease_generation) THEN
    RAISE EXCEPTION 'Effect dispatch requires the live lease of its intent' USING ERRCODE='23514';
  END IF;
  IF NEW.state='not_sent' AND OLD.state<>'not_sent' THEN
    PERFORM 1 FROM workflow_runs WHERE id=NEW.run_id FOR UPDATE;
    IF NOT EXISTS (
      SELECT FROM workflow_runs run WHERE run.id=NEW.run_id
        AND run.local_dispatch_generation=NEW.lease_generation AND run.local_stopped_at IS NULL
        AND (OLD.state<>'unknown' OR run.state NOT IN ('queued','running'))
    ) THEN
      RAISE EXCEPTION 'Only the unstopped original dispatcher may attest not_sent' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
-- CRV-13: adding or revoking an active binding changes the organizations sharing its account cap,
-- which a reconciliation reads under that cap's lock (FOR SHARE in its trigger, FOR NO KEY UPDATE in the API).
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
CREATE OR REPLACE FUNCTION guard_workflow_run_budget_reconciliation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  run record;
  pos record;
  account uuid;
  organizations uuid[];
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'Workflow budget reconciliations are append-only' USING ERRCODE='23514';
  END IF;
  PERFORM 1 FROM public.projects WHERE id=NEW.project_id FOR SHARE;
  SELECT x.*, q.project_id AS request_project INTO run
    FROM public.workflow_runs x JOIN public.workflow_requests q ON q.id=x.request_id
    WHERE x.id=NEW.run_id FOR UPDATE OF x;
  IF NOT FOUND OR run.request_project<>NEW.project_id OR run.request_id<>NEW.request_id
     OR run.budget_binding_id IS NULL OR run.budget_binding_id<>NEW.budget_binding_id
     OR run.state IN ('queued','running') THEN
    RAISE EXCEPTION 'Budget reconciliation requires a terminal scoped run' USING ERRCODE='23514';
  END IF;
  -- Independence: the actor (manual admitter, or plan author for autonomous admission) never reconciles.
  IF NEW.reconciler_id = run.actor_id
     OR NOT EXISTS (SELECT FROM public.workflow_authority_versions v WHERE v.project_id=NEW.project_id
                      AND v.user_id=NEW.reconciler_id AND v.generation=NEW.reconciler_generation)
     OR NOT EXISTS (SELECT FROM public.session s WHERE s.id=NEW.reconciler_session_id
                      AND s.user_id=NEW.reconciler_id AND s.expires_at>clock_timestamp())
     OR NOT EXISTS (SELECT FROM public.project_memberships pm JOIN public.projects p ON p.id=pm.project_id
                      JOIN public.organization_memberships om
                        ON om.organization_id=p.organization_id AND om.user_id=pm.user_id
                    WHERE pm.project_id=NEW.project_id AND pm.user_id=NEW.reconciler_id)
     OR (SELECT count(DISTINCT capability) FROM public.project_capabilities WHERE project_id=NEW.project_id
           AND user_id=NEW.reconciler_id AND capability IN ('project.read','project.manage_workflow'))<>2 THEN
    RAISE EXCEPTION 'Budget reconciliation requires an independent current manager' USING ERRCODE='23514';
  END IF;
  SELECT account_cap_id INTO account FROM public.workflow_budget_bindings WHERE id=run.budget_binding_id;
  -- CRV-13: a binding trigger takes this cap FOR UPDATE, so the sharing set below cannot change
  -- until this reconciliation commits. The API already holds it FOR NO KEY UPDATE.
  PERFORM 1 FROM public.workflow_budget_caps WHERE id=account FOR SHARE;
  SELECT array_agg(DISTINCT p.organization_id) INTO organizations FROM public.projects p
    WHERE p.id=NEW.project_id OR p.id IN (SELECT b.project_id FROM public.workflow_budget_bindings b
                                          WHERE b.revoked_at IS NULL AND b.account_cap_id=account);
  -- A grant change is a flag UPDATE that takes no project lock and bumps no generation, so the
  -- reconciler's membership rows are the serialization point. NOWAIT fails closed (55P03) on a
  -- removal in flight; the API already holds these rows after the cap locks.
  PERFORM 1 FROM public.organization_memberships om
    WHERE om.organization_id=ANY(organizations) AND om.user_id=NEW.reconciler_id
    ORDER BY om.organization_id FOR SHARE NOWAIT;
  IF EXISTS (
    SELECT FROM unnest(organizations) required(id)
    WHERE NOT EXISTS (SELECT FROM public.organization_memberships om WHERE om.organization_id=required.id
                        AND om.user_id=NEW.reconciler_id AND om.can_reconcile_budget)) THEN
    RAISE EXCEPTION 'Budget reconciliation requires the budget owner grant of every sharing organization' USING ERRCODE='23514';
  END IF;
  SELECT * INTO pos FROM public.workflow_run_budget_position(NEW.run_id);
  IF NOT pos.contained OR pos.pending_effects THEN
    RAISE EXCEPTION 'Budget reconciliation requires contained work and settled effects' USING ERRCODE='23514';
  END IF;
  IF NOT pos.needs_reconciliation THEN
    RAISE EXCEPTION 'Nothing to reconcile' USING ERRCODE='23514';
  END IF;
  IF NEW.kind='observed_cost' THEN
    IF pos.has_effects OR NEW.amount_cents < COALESCE(run.budget_spent_cents,0) THEN
      RAISE EXCEPTION 'Observed run cost requires a run without effect intents and no lower than spend' USING ERRCODE='23514';
    END IF;
  ELSIF NEW.amount_cents < GREATEST(run.budget_reserved_cents::bigint,
                                    COALESCE(run.budget_spent_cents,0)::bigint,
                                    pos.observed_cents, COALESCE(pos.ack_cents,0)) THEN
    RAISE EXCEPTION 'Accepted liability must cover every known amount' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
