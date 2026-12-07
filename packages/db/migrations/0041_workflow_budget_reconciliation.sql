CREATE TABLE "workflow_run_budget_reconciliations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"budget_binding_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"amount_cents" bigint NOT NULL,
	"evidence_sha256" text NOT NULL,
	"evidence_ref" text NOT NULL,
	"rationale" text,
	"position_hash" text NOT NULL,
	"reconciler_id" text NOT NULL,
	"reconciler_session_id" text NOT NULL,
	"reconciler_generation" bigint NOT NULL,
	"request_key" uuid NOT NULL,
	"fingerprint" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "workflow_run_budget_reconciliation_shape" CHECK ("workflow_run_budget_reconciliations"."kind" in ('observed_cost','liability_accepted')
        and "workflow_run_budget_reconciliations"."amount_cents" between 0 and 9007199254740991
        and "workflow_run_budget_reconciliations"."evidence_sha256" ~ '^[0-9a-f]{64}$' and "workflow_run_budget_reconciliations"."position_hash" ~ '^[0-9a-f]{64}$'
        and "workflow_run_budget_reconciliations"."fingerprint" ~ '^[0-9a-f]{64}$'
        and char_length("workflow_run_budget_reconciliations"."evidence_ref") between 1 and 200
        and ("workflow_run_budget_reconciliations"."rationale" is null or char_length("workflow_run_budget_reconciliations"."rationale") between 1 and 1000)
        and ("workflow_run_budget_reconciliations"."kind" <> 'liability_accepted' or "workflow_run_budget_reconciliations"."rationale" is not null)
        and "workflow_run_budget_reconciliations"."reconciler_generation" >= 0)
);
--> statement-breakpoint
ALTER TABLE "outbox_events" DROP CONSTRAINT "outbox_events_allowed_type";--> statement-breakpoint
ALTER TABLE "organization_memberships" ADD COLUMN "can_reconcile_budget" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "workflow_run_budget_reconciliations" ADD CONSTRAINT "wrbr_run_fk" FOREIGN KEY ("run_id") REFERENCES "public"."workflow_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_run_budget_reconciliations" ADD CONSTRAINT "wrbr_request_fk" FOREIGN KEY ("request_id","project_id") REFERENCES "public"."workflow_requests"("id","project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_run_budget_reconciliations" ADD CONSTRAINT "wrbr_binding_fk" FOREIGN KEY ("budget_binding_id") REFERENCES "public"."workflow_budget_bindings"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_run_budget_reconciliations" ADD CONSTRAINT "wrbr_reconciler_fk" FOREIGN KEY ("reconciler_id") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "wrbr_request_key" ON "workflow_run_budget_reconciliations" USING btree ("run_id","reconciler_id","request_key");--> statement-breakpoint
CREATE UNIQUE INDEX "wrbr_position" ON "workflow_run_budget_reconciliations" USING btree ("run_id","position_hash");--> statement-breakpoint
CREATE INDEX "wrbr_run_kind" ON "workflow_run_budget_reconciliations" USING btree ("run_id","kind");--> statement-breakpoint
ALTER TABLE "outbox_events" ADD CONSTRAINT "outbox_events_allowed_type" CHECK ("outbox_events"."type" in ('invitation.created', 'invitation.accepted', 'project.access_revoked', 'workflow.request_submitted', 'workflow.request_revised', 'workflow.run_admitted', 'workflow.run_terminal', 'workflow.run_budget_reconciled'));--> statement-breakpoint

-- Single source for admission sums, plan budget, the insert guard and projections. A
-- reconciliation only raises or confirms the counted amount; nothing here releases headroom.
CREATE FUNCTION workflow_run_budget_position(target uuid)
RETURNS TABLE(committed_cents bigint, ack_cents bigint, observed_cents bigint, breach boolean,
              open_breach boolean, pending_effects boolean, has_effects boolean, contained boolean,
              needs_reconciliation boolean)
LANGUAGE sql STABLE AS $$
  SELECT
    GREATEST(COALESCE(run.budget_spent_cents::bigint, run.budget_reserved_cents::bigint),
             fx.observed, rec.accepted, rec.attested),
    GREATEST(rec.accepted, rec.attested),
    fx.observed,
    st.breach,
    st.breach AND NOT st.covered,
    fx.pending, fx.has_effects, st.contained,
    run.budget_binding_id IS NOT NULL AND run.state NOT IN ('queued','running')
      AND ((st.breach AND NOT st.covered)
        OR (run.budget_spent_cents IS NULL AND rec.accepted IS NULL AND rec.attested IS NULL))
  FROM public.workflow_runs run
  CROSS JOIN LATERAL (
    SELECT count(*)>0 AS has_effects,
      COALESCE(bool_or(i.state IN ('sending','unknown')
        OR (i.state='observed' AND i.observed_cost_cents IS NULL)),false) AS pending,
      COALESCE(sum(i.observed_cost_cents),0)::bigint AS observed,
      COALESCE(bool_or(i.observed_cost_cents>i.max_cents),false) AS overrun
    FROM public.workflow_effect_intents i WHERE i.run_id=run.id) fx
  CROSS JOIN LATERAL (
    SELECT max(r.amount_cents) FILTER (WHERE r.kind='liability_accepted') AS accepted,
      max(r.amount_cents) FILTER (WHERE r.kind='observed_cost') AS attested
    FROM public.workflow_run_budget_reconciliations r WHERE r.run_id=run.id) rec
  CROSS JOIN LATERAL (
    SELECT run.budget_review_required
        OR COALESCE(run.budget_spent_cents>run.budget_reserved_cents,false) OR fx.overrun AS breach,
      COALESCE(GREATEST(rec.accepted, rec.attested)
        >= GREATEST(COALESCE(run.budget_spent_cents,0)::bigint, fx.observed),false)
        AND NOT fx.pending AS covered,
      run.local_dispatch_generation IS NULL OR run.local_stopped_at IS NOT NULL AS contained) st
  WHERE run.id=target
$$;--> statement-breakpoint

CREATE FUNCTION guard_workflow_run_budget_reconciliation() RETURNS trigger LANGUAGE plpgsql AS $$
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
$$;--> statement-breakpoint
CREATE TRIGGER workflow_run_budget_reconciliation_authority
  BEFORE INSERT OR UPDATE OR DELETE ON workflow_run_budget_reconciliations
  FOR EACH ROW EXECUTE FUNCTION guard_workflow_run_budget_reconciliation();--> statement-breakpoint

CREATE FUNCTION refuse_workflow_run_budget_reconciliation_truncate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Workflow budget reconciliations are append-only' USING ERRCODE='23514';
END;
$$;--> statement-breakpoint
CREATE TRIGGER workflow_run_budget_reconciliation_no_truncate
  BEFORE TRUNCATE ON workflow_run_budget_reconciliations
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_workflow_run_budget_reconciliation_truncate();
