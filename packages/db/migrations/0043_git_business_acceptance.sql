-- CLR-B1: a manager other than the builder designates the Git business validator, who must hold a
-- grant-bound project.accept_candidate. Proposing a pilot deployment gets its own capability.
CREATE TABLE "project_git_validator_designations" (
	"project_id" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"validator_id" text NOT NULL,
	"validator_grant_id" uuid NOT NULL,
	"validator_generation" bigint NOT NULL,
	"designated_by" text NOT NULL,
	"designator_generation" bigint NOT NULL,
	"request_key" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_git_validator_designations_request_id_revision_pk" PRIMARY KEY("request_id","revision"),
	CONSTRAINT "git_validator_designation_revision" CHECK ("project_git_validator_designations"."revision">0)
);
--> statement-breakpoint
ALTER TABLE "project_capabilities" DROP CONSTRAINT "project_capabilities_allowed";--> statement-breakpoint
ALTER TABLE "project_git_build_recipes" ADD COLUMN "designation_revision" integer;--> statement-breakpoint
ALTER TABLE "project_git_build_recipes" ADD COLUMN "validator_grant_id" uuid;--> statement-breakpoint
ALTER TABLE "project_git_validator_designations" ADD CONSTRAINT "project_git_validator_designations_validator_id_user_id_fk" FOREIGN KEY ("validator_id") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_git_validator_designations" ADD CONSTRAINT "project_git_validator_designations_designated_by_user_id_fk" FOREIGN KEY ("designated_by") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_git_validator_designations" ADD CONSTRAINT "git_validator_designation_request_fk" FOREIGN KEY ("request_id","project_id") REFERENCES "public"."workflow_requests"("id","project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "git_validator_designation_key" ON "project_git_validator_designations" USING btree ("request_id","designated_by","request_key");--> statement-breakpoint
ALTER TABLE "project_git_build_recipes" ADD CONSTRAINT "git_recipe_designation_fk" FOREIGN KEY ("request_id","designation_revision") REFERENCES "public"."project_git_validator_designations"("request_id","revision") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_capabilities" ADD CONSTRAINT "project_capabilities_allowed" CHECK ("project_capabilities"."capability" in ('project.read', 'project.manage_access', 'project.use_workshop', 'project.submit_requests', 'project.manage_workflow', 'project.review_plans', 'project.manage_roles', 'project.admit_recipe', 'project.build_candidate', 'project.review_document', 'project.accept_document', 'project.review_candidate', 'project.accept_candidate', 'project.propose_pilot'));--> statement-breakpoint
ALTER TABLE "project_git_build_recipes" ADD CONSTRAINT "git_recipe_designation_grant" CHECK (("project_git_build_recipes"."designation_revision" IS NULL)=("project_git_build_recipes"."validator_grant_id" IS NULL));--> statement-breakpoint
CREATE TRIGGER git_validator_designation_immutable BEFORE UPDATE ON project_git_validator_designations FOR EACH ROW EXECUTE FUNCTION workflow_immutable_revision();
--> statement-breakpoint
-- A pilot proposer's authority generation also moves when project.propose_pilot changes.
CREATE OR REPLACE FUNCTION workflow_capability_authority() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
 projects uuid[] := '{}';
 users text[] := '{}';
 affected record;
 relevant text[] := ARRAY['project.read','project.submit_requests','project.manage_workflow','project.review_plans','project.manage_roles','project.admit_recipe','project.propose_pilot'];
BEGIN
 IF TG_OP='UPDATE' AND NEW IS NOT DISTINCT FROM OLD THEN RETURN NULL; END IF;
 IF TG_OP<>'INSERT' THEN
  IF OLD.capability=ANY(relevant) THEN
   projects := array_append(projects,OLD.project_id);
   users := array_append(users,OLD.user_id);
  END IF;
 END IF;
 IF TG_OP<>'DELETE' THEN
  IF NEW.capability=ANY(relevant) THEN
   projects := array_append(projects,NEW.project_id);
   users := array_append(users,NEW.user_id);
  END IF;
 END IF;
 FOR affected IN
  SELECT DISTINCT project_id,user_id FROM unnest(projects,users) AS pairs(project_id,user_id)
  ORDER BY project_id,user_id
 LOOP
  PERFORM workflow_bump_authority(affected.project_id,affected.user_id);
 END LOOP;
 RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TABLE "github_request_pull_attempts" (
	"operation_id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"repository_id" text NOT NULL,
	"pr_number" integer NOT NULL,
	"actor_id" text,
	"digest" text NOT NULL,
	"approval" jsonb NOT NULL,
	"supersedes" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "github_pull_attempt_digest" CHECK ("github_request_pull_attempts"."digest" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
CREATE TABLE "github_request_pull_rejections" (
	"operation_id" uuid NOT NULL,
	"rejected_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "github_request_pull_rejections_operation_id_rejected_at_pk" PRIMARY KEY("operation_id","rejected_at")
);
--> statement-breakpoint
ALTER TABLE "github_request_pull_attempts" ADD CONSTRAINT "github_pull_attempt_supersedes_fk" FOREIGN KEY ("supersedes") REFERENCES "public"."github_request_pull_attempts"("operation_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_request_pull_rejections" ADD CONSTRAINT "github_pull_rejection_attempt_fk" FOREIGN KEY ("operation_id") REFERENCES "public"."github_request_pull_attempts"("operation_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
-- CLR-B4: github_request_pulls stays the current pointer. Every new operation it points to is
-- appended with the operation it supersedes, and a send the forge rejected stays on record.
INSERT INTO github_request_pull_attempts(operation_id,project_id,request_id,repository_id,pr_number,actor_id,digest,approval,created_at)
SELECT operation_id,project_id,request_id,repository_id,pr_number,approval->>'actor',digest,approval,approved_at
FROM github_request_pulls WHERE operation_id IS NOT NULL;
--> statement-breakpoint
CREATE FUNCTION github_request_pull_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.operation_id IS NOT NULL AND (TG_OP='INSERT' OR NEW.operation_id IS DISTINCT FROM OLD.operation_id) THEN
  INSERT INTO github_request_pull_attempts(operation_id,project_id,request_id,repository_id,pr_number,actor_id,digest,approval,supersedes)
  VALUES(NEW.operation_id,NEW.project_id,NEW.request_id,NEW.repository_id,NEW.pr_number,NEW.approval->>'actor',NEW.digest,NEW.approval,
   CASE WHEN TG_OP='UPDATE' THEN OLD.operation_id END);
 ELSIF TG_OP='UPDATE' AND NEW.operation_id IS NOT NULL
   AND (NEW.digest IS DISTINCT FROM OLD.digest OR NEW.approval IS DISTINCT FROM OLD.approval) THEN
  RAISE EXCEPTION 'A merge authorization changes only with a new operation' USING ERRCODE='23514';
 END IF;
 IF TG_OP='UPDATE' AND OLD.status='sending' AND NEW.status IN ('tracked','authorized') THEN
  INSERT INTO github_request_pull_rejections(operation_id) VALUES(OLD.operation_id);
 END IF;
 RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER github_request_pull_history AFTER INSERT OR UPDATE ON github_request_pulls FOR EACH ROW EXECUTE FUNCTION github_request_pull_history();
--> statement-breakpoint
CREATE TRIGGER github_pull_attempt_immutable BEFORE UPDATE OR DELETE ON github_request_pull_attempts FOR EACH ROW EXECUTE FUNCTION workflow_immutable_revision();
--> statement-breakpoint
CREATE TRIGGER github_pull_rejection_immutable BEFORE UPDATE OR DELETE ON github_request_pull_rejections FOR EACH ROW EXECUTE FUNCTION workflow_immutable_revision();
--> statement-breakpoint
-- CLR-B5: a stop records whether the trusted dispatcher called the executor, so a proven
-- non-send stays distinct from a stopped in-flight dispatch without relying on its cost.
ALTER TABLE "workflow_runs" ADD COLUMN "local_executor_called" boolean;--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_run_local_executor_call" CHECK ("workflow_runs"."local_executor_called" is null or "workflow_runs"."local_stopped_at" is not null);--> statement-breakpoint
-- CLR-B7: the executor's own cost is recorded with the stop, so a run with effect intents settles
-- once, after the stop witness, at the observed effect costs plus that cost.
ALTER TABLE "workflow_runs" ADD COLUMN "local_executor_cost_cents" integer;--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_run_local_executor_cost" CHECK ("workflow_runs"."local_executor_cost_cents" is null or ("workflow_runs"."local_stopped_at" is not null and "workflow_runs"."local_executor_cost_cents" >= 0));
--> statement-breakpoint
-- The executor call and cost are written only by the stop witness's own UPDATE and are frozen
-- after it: settlement reads the cost later, when the last pending intent is observed.
CREATE OR REPLACE FUNCTION preserve_workflow_local_dispatch() RETURNS trigger LANGUAGE plpgsql AS $$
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
    OR (OLD.local_stopped_at IS NOT NULL AND (
      NEW.local_stopped_at IS DISTINCT FROM OLD.local_stopped_at
      OR NEW.local_executor_called IS DISTINCT FROM OLD.local_executor_called
      OR NEW.local_executor_cost_cents IS DISTINCT FROM OLD.local_executor_cost_cents))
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
$$;
--> statement-breakpoint
-- CLR-B11: an admitted attempt's mandate and lineage are immutable. A restart resumes the same
-- attempt under its own actor, session, generation, plan and basis; only a new admission (a new
-- run) takes another mandate. Budget pins are set once, after the admission insert.
CREATE OR REPLACE FUNCTION preserve_workflow_local_dispatch() RETURNS trigger LANGUAGE plpgsql AS $$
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
    OR (OLD.local_stopped_at IS NOT NULL AND (
      NEW.local_stopped_at IS DISTINCT FROM OLD.local_stopped_at
      OR NEW.local_executor_called IS DISTINCT FROM OLD.local_executor_called
      OR NEW.local_executor_cost_cents IS DISTINCT FROM OLD.local_executor_cost_cents))
  ) THEN
    RAISE EXCEPTION 'Local dispatch and stop witnesses are immutable' USING ERRCODE='23514';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.admitted_request_version IS DISTINCT FROM OLD.admitted_request_version THEN
      RAISE EXCEPTION 'Workflow admission order is immutable' USING ERRCODE='23514';
    END IF;
    IF (NEW.request_id, NEW.plan_revision, NEW.task_key, NEW.actor_id, NEW.admitted_session_id,
        NEW.admitted_generation, NEW.request_key, NEW.fingerprint, NEW.basis_hash,
        NEW.business_dependency_hash)
       IS DISTINCT FROM
       (OLD.request_id, OLD.plan_revision, OLD.task_key, OLD.actor_id, OLD.admitted_session_id,
        OLD.admitted_generation, OLD.request_key, OLD.fingerprint, OLD.basis_hash,
        OLD.business_dependency_hash)
      OR (OLD.budget_binding_id IS NOT NULL AND NEW.budget_binding_id IS DISTINCT FROM OLD.budget_binding_id)
      OR (OLD.budget_reserved_cents IS NOT NULL
          AND NEW.budget_reserved_cents IS DISTINCT FROM OLD.budget_reserved_cents) THEN
      RAISE EXCEPTION 'Workflow attempt lineage is immutable' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

--> statement-breakpoint
CREATE TABLE "project_pilot_approval_reverts" (
	"operation_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"approved_by" text NOT NULL,
	"approver_generation" bigint NOT NULL,
	"approved_at" timestamp with time zone NOT NULL,
	"reverted_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_pilot_approval_reverts_operation_id_approved_at_pk" PRIMARY KEY("operation_id","approved_at")
);
--> statement-breakpoint
CREATE TABLE "project_pilot_handoffs" (
	"operation_id" uuid PRIMARY KEY NOT NULL,
	"invoked_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "project_pilot_approval_reverts" ADD CONSTRAINT "project_pilot_approval_reverts_operation_id_project_pilot_operations_id_fk" FOREIGN KEY ("operation_id") REFERENCES "public"."project_pilot_operations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_pilot_approval_reverts" ADD CONSTRAINT "project_pilot_approval_reverts_approved_by_user_id_fk" FOREIGN KEY ("approved_by") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
-- CRV-17: every approval an older writer left in flight may have been sent, so it keeps a marker.
INSERT INTO project_pilot_handoffs(operation_id,invoked_at)
SELECT id,approved_at FROM project_pilot_operations WHERE approved_by IS NOT NULL;
--> statement-breakpoint
-- B9a (contract 2.6): reverting an unsent claim keeps the operator's approval on record.
CREATE FUNCTION project_pilot_approval_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.approved_by IS NOT NULL AND NEW.approved_by IS NULL THEN
  IF EXISTS (SELECT 1 FROM project_pilot_handoffs WHERE operation_id=OLD.id) THEN
   RAISE EXCEPTION 'A pilot approval handed to the transport cannot be reverted' USING ERRCODE='23514';
  END IF;
  INSERT INTO project_pilot_approval_reverts(operation_id,project_id,approved_by,approver_generation,approved_at)
  VALUES(OLD.id,OLD.project_id,OLD.approved_by,OLD.approver_generation,OLD.approved_at);
 END IF;
 RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER project_pilot_approval_history AFTER UPDATE ON project_pilot_operations FOR EACH ROW EXECUTE FUNCTION project_pilot_approval_history();
--> statement-breakpoint
CREATE TRIGGER project_pilot_handoff_immutable BEFORE UPDATE OR DELETE ON project_pilot_handoffs FOR EACH ROW EXECUTE FUNCTION workflow_immutable_revision();
--> statement-breakpoint
CREATE TRIGGER project_pilot_approval_revert_immutable BEFORE UPDATE OR DELETE ON project_pilot_approval_reverts FOR EACH ROW EXECUTE FUNCTION workflow_immutable_revision();
