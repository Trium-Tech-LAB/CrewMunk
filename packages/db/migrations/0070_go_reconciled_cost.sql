-- D65 (E9_PATH_PLAN.md §1.4, VPS_DEPLOY_RUNBOOK.md §21.7): one tunnel cut must not end E9. A Go
-- call left unknown puts its run under budget review, which no one may clear (0037), and 0041
-- refuses observed_cost for any run with effect intents, so only liability_accepted, at least the
-- run's reservation, reopened the caps: up to EUR 4.50 committed for good on the EUR 4.50 account
-- cap. go-reconcile settles the call at its billed cost (0) and records its audit event; the budget
-- owner may now record that settled cost as observed_cost for a Go pilot run, contained, whose
-- every call is settled (observed with a cost, or not_sent), with go-reconcile's own event and
-- digest as evidence and never below the settled spend. The counted amount stays the settled spend
-- and the caps are untouched. Every other 0041/0042 condition is kept as it was.
CREATE FUNCTION workflow_run_go_cost_settled(target uuid, ref text, digest text)
RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT FROM public.workflow_runs run
    WHERE run.id=target AND run.execution_mode IN ('e4-go-pilot','pi-go-qualification')
      AND (run.local_dispatch_generation IS NULL OR run.local_stopped_at IS NOT NULL)
      AND NOT EXISTS (
        SELECT FROM public.workflow_effect_intents i WHERE i.run_id=run.id
          AND NOT (i.state='not_sent' OR (i.state='observed' AND i.observed_cost_cents IS NOT NULL)))
      -- go-reconcile's audit event for this run (go-bridge.ts), named by the evidence.
      AND EXISTS (
        SELECT FROM public.outbox_events e
        WHERE e.type='workflow.run_budget_reconciled' AND e.payload->>'runId'=run.id::text
          AND e.event_key='workflow.run_budget_reconciled:'||(e.payload->>'intentId')
          AND ref='go-reconcile:'||(e.payload->>'intentId')
          AND digest=e.payload->>'evidenceSha256'))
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
    -- 0070: a run with effects only when it is a Go pilot run go-reconcile settled (above).
    IF NEW.amount_cents < GREATEST(COALESCE(run.budget_spent_cents,0)::bigint, pos.observed_cents)
       OR (pos.has_effects AND NOT public.workflow_run_go_cost_settled(NEW.run_id, NEW.evidence_ref,
                                                                      NEW.evidence_sha256)) THEN
      RAISE EXCEPTION 'Observed run cost requires a run without effect intents, or a Go run go-reconcile settled, and no lower than spend' USING ERRCODE='23514';
    END IF;
  ELSIF NEW.amount_cents < GREATEST(run.budget_reserved_cents::bigint,
                                    COALESCE(run.budget_spent_cents,0)::bigint,
                                    pos.observed_cents, COALESCE(pos.ack_cents,0)) THEN
    RAISE EXCEPTION 'Accepted liability must cover every known amount' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
