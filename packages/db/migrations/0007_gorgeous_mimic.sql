CREATE TABLE "workflow_answers" (
	"id" uuid PRIMARY KEY NOT NULL,
	"question_id" uuid NOT NULL,
	"question_revision" integer NOT NULL,
	"actor_id" text NOT NULL,
	"request_key" uuid NOT NULL,
	"fingerprint" text NOT NULL,
	"context_hash" text NOT NULL,
	"text" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"invalidated_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "workflow_authority_versions" (
	"project_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"generation" bigint DEFAULT 1 NOT NULL,
	CONSTRAINT "workflow_authority_versions_project_id_user_id_pk" PRIMARY KEY("project_id","user_id"),
	CONSTRAINT "workflow_authority_positive" CHECK ("workflow_authority_versions"."generation">0)
);
--> statement-breakpoint
CREATE TABLE "workflow_decision_rules" (
	"request_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"actor_id" text NOT NULL,
	"rule" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workflow_decision_rules_request_id_revision_pk" PRIMARY KEY("request_id","revision")
);
--> statement-breakpoint
CREATE TABLE "workflow_decisions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"request_id" uuid NOT NULL,
	"rule_revision" integer NOT NULL,
	"actor_id" text NOT NULL,
	"request_key" uuid NOT NULL,
	"fingerprint" text NOT NULL,
	"basis_hash" text NOT NULL,
	"choice" text NOT NULL,
	"comment" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"invalidated_at" timestamp with time zone,
	CONSTRAINT "workflow_decision_choice" CHECK ("workflow_decisions"."choice" in ('approve','reject'))
);
--> statement-breakpoint
CREATE TABLE "workflow_dependencies" (
	"id" uuid PRIMARY KEY NOT NULL,
	"request_id" uuid NOT NULL,
	"plan_revision" integer NOT NULL,
	"task_key" text NOT NULL,
	"target_request_id" uuid NOT NULL,
	"target_plan_revision" integer NOT NULL,
	"target_task_key" text NOT NULL,
	"milestone" text NOT NULL,
	CONSTRAINT "workflow_dependency_milestone" CHECK ("workflow_dependencies"."milestone" in ('simulation_completed','business_accepted'))
);
--> statement-breakpoint
CREATE TABLE "workflow_fixture_identity" (
	"instance_id" uuid PRIMARY KEY NOT NULL,
	"fixture_version" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workflow_fixture_version" CHECK ("workflow_fixture_identity"."fixture_version"=3)
);
--> statement-breakpoint
CREATE TABLE "workflow_plans" (
	"request_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"request_revision" integer NOT NULL,
	"author_id" text NOT NULL,
	"payload" jsonb NOT NULL,
	"sha256" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workflow_plans_request_id_revision_pk" PRIMARY KEY("request_id","revision"),
	CONSTRAINT "workflow_plan_hash" CHECK ("workflow_plans"."sha256" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
CREATE TABLE "workflow_questions" (
	"id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"request_id" uuid NOT NULL,
	"actor_id" text NOT NULL,
	"recipient_id" text NOT NULL,
	"text" text NOT NULL,
	"blocking" boolean NOT NULL,
	"task_keys" jsonb NOT NULL,
	"context_hash" text NOT NULL,
	"request_key" uuid NOT NULL,
	"fingerprint" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"invalidated_at" timestamp with time zone,
	CONSTRAINT "workflow_questions_id_revision_pk" PRIMARY KEY("id","revision")
);
--> statement-breakpoint
CREATE TABLE "workflow_request_revisions" (
	"request_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"author_id" text NOT NULL,
	"title" text NOT NULL,
	"content" jsonb NOT NULL,
	"file_id" uuid NOT NULL,
	"file_hash" text NOT NULL,
	"file_bytes" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workflow_request_revisions_request_id_revision_pk" PRIMARY KEY("request_id","revision"),
	CONSTRAINT "workflow_revision_positive" CHECK ("workflow_request_revisions"."revision">0 and char_length("workflow_request_revisions"."title") between 1 and 100),
	CONSTRAINT "workflow_revision_content" CHECK (jsonb_typeof("workflow_request_revisions"."content")='object')
);
--> statement-breakpoint
CREATE TABLE "workflow_requests" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"author_id" text NOT NULL,
	"source_preview_id" uuid NOT NULL,
	"request_key" uuid NOT NULL,
	"fingerprint" text NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"plan_revision" integer DEFAULT 0 NOT NULL,
	"rule_revision" integer DEFAULT 0 NOT NULL,
	"state" text DEFAULT 'triage' NOT NULL,
	"channel" text DEFAULT 'triage' NOT NULL,
	"risk" text DEFAULT 'low' NOT NULL,
	"priority" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"cancelled_at" timestamp with time zone,
	CONSTRAINT "workflow_request_versions" CHECK ("workflow_requests"."revision">0 and "workflow_requests"."version">0 and "workflow_requests"."plan_revision">=0 and "workflow_requests"."rule_revision">=0),
	CONSTRAINT "workflow_request_priority" CHECK ("workflow_requests"."priority" between 0 and 10),
	CONSTRAINT "workflow_request_state" CHECK ("workflow_requests"."state" in ('triage','planning','awaiting_decision','ready','queued','running','simulated','failed','cancelled','uncertain')),
	CONSTRAINT "workflow_request_channel" CHECK ("workflow_requests"."channel" in ('application','design','marketing','architecture','documentation','research','operations','triage')),
	CONSTRAINT "workflow_request_risk" CHECK ("workflow_requests"."risk" in ('low','medium','high','critical'))
);
--> statement-breakpoint
CREATE TABLE "workflow_reservations" (
	"resource" text PRIMARY KEY NOT NULL,
	"run_id" uuid NOT NULL,
	"lease_generation" bigint NOT NULL,
	"lease_owner" uuid NOT NULL,
	"lease_until" timestamp with time zone NOT NULL,
	CONSTRAINT "workflow_resource_only" CHECK ("workflow_reservations"."resource"='local-simulation' and "workflow_reservations"."lease_generation">0)
);
--> statement-breakpoint
CREATE TABLE "workflow_role_assignments" (
	"project_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"role" text NOT NULL,
	"granted_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workflow_role_assignments_project_id_user_id_role_pk" PRIMARY KEY("project_id","user_id","role"),
	CONSTRAINT "workflow_role_allowed" CHECK ("workflow_role_assignments"."role" in ('product','business','design','engineering','quality'))
);
--> statement-breakpoint
CREATE TABLE "workflow_role_history" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"actor_id" text NOT NULL,
	"target_id" text NOT NULL,
	"role" text NOT NULL,
	"action" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workflow_role_history_action" CHECK ("workflow_role_history"."action" in ('assigned','removed'))
);
--> statement-breakpoint
CREATE TABLE "workflow_runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"request_id" uuid NOT NULL,
	"plan_revision" integer NOT NULL,
	"task_key" text NOT NULL,
	"actor_id" text NOT NULL,
	"admitted_session_id" text NOT NULL,
	"request_key" uuid NOT NULL,
	"fingerprint" text NOT NULL,
	"basis_hash" text NOT NULL,
	"state" text DEFAULT 'queued' NOT NULL,
	"reason" text,
	"receipt" jsonb,
	"queued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"lease_generation" bigint DEFAULT 0 NOT NULL,
	"lease_owner" uuid,
	"lease_until" timestamp with time zone,
	CONSTRAINT "workflow_run_state" CHECK ("workflow_runs"."state" in ('queued','running','simulated','failed','cancelled','uncertain')),
	CONSTRAINT "workflow_run_outcome" CHECK (("workflow_runs"."state"='queued' and "workflow_runs"."started_at" is null and "workflow_runs"."finished_at" is null and "workflow_runs"."reason" is null and "workflow_runs"."receipt" is null) or ("workflow_runs"."state"='running' and "workflow_runs"."started_at" is not null and "workflow_runs"."finished_at" is null and "workflow_runs"."reason" is null and "workflow_runs"."receipt" is null and "workflow_runs"."lease_owner" is not null and "workflow_runs"."lease_until" is not null) or ("workflow_runs"."state"='simulated' and "workflow_runs"."started_at" is not null and "workflow_runs"."finished_at" is not null and "workflow_runs"."reason" is null and "workflow_runs"."receipt" is not null) or ("workflow_runs"."state" in ('failed','cancelled','uncertain') and "workflow_runs"."finished_at" is not null and "workflow_runs"."reason" is not null and "workflow_runs"."receipt" is null))
);
--> statement-breakpoint
CREATE TABLE "workflow_submission_previews" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"owner_id" text NOT NULL,
	"request_key" uuid NOT NULL,
	"fingerprint" text NOT NULL,
	"source" jsonb NOT NULL,
	"source_kind" text NOT NULL,
	"file_id" uuid NOT NULL,
	"sha256" text NOT NULL,
	"byte_length" integer NOT NULL,
	"prepared_session_id" text NOT NULL,
	"generation" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"confirmed_at" timestamp with time zone,
	"confirmed_session_id" text,
	"invalidated_at" timestamp with time zone,
	CONSTRAINT "workflow_submission_bytes" CHECK ("workflow_submission_previews"."byte_length">0 and "workflow_submission_previews"."byte_length"<=2097152),
	CONSTRAINT "workflow_submission_hash" CHECK ("workflow_submission_previews"."sha256" ~ '^[a-f0-9]{64}$' and "workflow_submission_previews"."fingerprint" ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "workflow_submission_kind" CHECK ("workflow_submission_previews"."source_kind" in ('direct','workshop')),
	CONSTRAINT "workflow_submission_confirmation" CHECK (("workflow_submission_previews"."confirmed_at" is null)=("workflow_submission_previews"."confirmed_session_id" is null))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_submission_identity" ON "workflow_submission_previews" USING btree ("id","project_id","owner_id");--> statement-breakpoint
ALTER TABLE "workflow_answers" ADD CONSTRAINT "workflow_answers_actor_id_user_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_answers" ADD CONSTRAINT "workflow_answers_question_id_question_revision_workflow_questions_id_revision_fk" FOREIGN KEY ("question_id","question_revision") REFERENCES "public"."workflow_questions"("id","revision") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_authority_versions" ADD CONSTRAINT "workflow_authority_versions_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_decision_rules" ADD CONSTRAINT "workflow_decision_rules_request_id_workflow_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."workflow_requests"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_decision_rules" ADD CONSTRAINT "workflow_decision_rules_actor_id_user_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_decisions" ADD CONSTRAINT "workflow_decisions_actor_id_user_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_decisions" ADD CONSTRAINT "workflow_decisions_request_id_rule_revision_workflow_decision_rules_request_id_revision_fk" FOREIGN KEY ("request_id","rule_revision") REFERENCES "public"."workflow_decision_rules"("request_id","revision") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_dependencies" ADD CONSTRAINT "workflow_dependencies_request_id_plan_revision_workflow_plans_request_id_revision_fk" FOREIGN KEY ("request_id","plan_revision") REFERENCES "public"."workflow_plans"("request_id","revision") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_dependencies" ADD CONSTRAINT "workflow_dependencies_target_request_id_target_plan_revision_workflow_plans_request_id_revision_fk" FOREIGN KEY ("target_request_id","target_plan_revision") REFERENCES "public"."workflow_plans"("request_id","revision") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_plans" ADD CONSTRAINT "workflow_plans_request_id_workflow_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."workflow_requests"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_plans" ADD CONSTRAINT "workflow_plans_author_id_user_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_plans" ADD CONSTRAINT "workflow_plans_request_id_request_revision_workflow_request_revisions_request_id_revision_fk" FOREIGN KEY ("request_id","request_revision") REFERENCES "public"."workflow_request_revisions"("request_id","revision") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_questions" ADD CONSTRAINT "workflow_questions_request_id_workflow_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."workflow_requests"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_questions" ADD CONSTRAINT "workflow_questions_actor_id_user_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_questions" ADD CONSTRAINT "workflow_questions_recipient_id_user_id_fk" FOREIGN KEY ("recipient_id") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_request_revisions" ADD CONSTRAINT "workflow_request_revisions_request_id_workflow_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."workflow_requests"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_request_revisions" ADD CONSTRAINT "workflow_request_revisions_author_id_user_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_requests" ADD CONSTRAINT "workflow_requests_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_requests" ADD CONSTRAINT "workflow_requests_author_id_user_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_requests" ADD CONSTRAINT "workflow_requests_source_preview_id_project_id_author_id_workflow_submission_previews_id_project_id_owner_id_fk" FOREIGN KEY ("source_preview_id","project_id","author_id") REFERENCES "public"."workflow_submission_previews"("id","project_id","owner_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_reservations" ADD CONSTRAINT "workflow_reservations_run_id_workflow_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."workflow_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_role_assignments" ADD CONSTRAINT "workflow_role_assignments_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_role_assignments" ADD CONSTRAINT "workflow_role_assignments_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_role_assignments" ADD CONSTRAINT "workflow_role_assignments_granted_by_user_id_fk" FOREIGN KEY ("granted_by") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_role_assignments" ADD CONSTRAINT "workflow_role_assignments_project_id_user_id_project_memberships_project_id_user_id_fk" FOREIGN KEY ("project_id","user_id") REFERENCES "public"."project_memberships"("project_id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_role_history" ADD CONSTRAINT "workflow_role_history_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_role_history" ADD CONSTRAINT "workflow_role_history_actor_id_user_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_role_history" ADD CONSTRAINT "workflow_role_history_target_id_user_id_fk" FOREIGN KEY ("target_id") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_runs_actor_id_user_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_runs_request_id_plan_revision_workflow_plans_request_id_revision_fk" FOREIGN KEY ("request_id","plan_revision") REFERENCES "public"."workflow_plans"("request_id","revision") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_submission_previews" ADD CONSTRAINT "workflow_submission_previews_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_submission_previews" ADD CONSTRAINT "workflow_submission_previews_owner_id_user_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_answer_one" ON "workflow_answers" USING btree ("question_id","question_revision");--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_answer_key" ON "workflow_answers" USING btree ("question_id","actor_id","request_key");--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_decision_request_key" ON "workflow_decisions" USING btree ("request_id","actor_id","request_key");--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_decision_actor_basis" ON "workflow_decisions" USING btree ("request_id","actor_id","basis_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_dependency_unique" ON "workflow_dependencies" USING btree ("request_id","plan_revision","task_key","target_request_id","target_plan_revision","target_task_key","milestone");--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_question_key" ON "workflow_questions" USING btree ("request_id","actor_id","request_key");--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_request_key" ON "workflow_requests" USING btree ("project_id","author_id","request_key");--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_request_preview" ON "workflow_requests" USING btree ("source_preview_id");--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_request_project" ON "workflow_requests" USING btree ("id","project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_reservation_run" ON "workflow_reservations" USING btree ("run_id");--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_run_key" ON "workflow_runs" USING btree ("request_id","actor_id","request_key");--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_run_active_task" ON "workflow_runs" USING btree ("request_id","plan_revision","task_key") WHERE "workflow_runs"."state" in ('queued','running');--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_submission_key" ON "workflow_submission_previews" USING btree ("project_id","owner_id","request_key");--> statement-breakpoint
CREATE FUNCTION workflow_bump_authority(p uuid,u text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
 PERFORM id FROM projects WHERE id=p FOR UPDATE;
 INSERT INTO workflow_authority_versions(project_id,user_id,generation) VALUES(p,u,1)
 ON CONFLICT(project_id,user_id) DO UPDATE SET generation=workflow_authority_versions.generation+1;
END $$;
--> statement-breakpoint
CREATE FUNCTION workflow_member_authority() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='UPDATE' AND NEW IS NOT DISTINCT FROM OLD THEN RETURN NEW; END IF;
 IF TG_OP<>'INSERT' THEN PERFORM workflow_bump_authority(OLD.project_id,OLD.user_id); END IF;
 IF TG_OP<>'DELETE' AND (TG_OP='INSERT' OR (NEW.project_id,NEW.user_id) IS DISTINCT FROM (OLD.project_id,OLD.user_id)) THEN PERFORM workflow_bump_authority(NEW.project_id,NEW.user_id); END IF;
 RETURN NULL;
END $$;
--> statement-breakpoint
CREATE FUNCTION workflow_capability_authority() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='UPDATE' AND NEW IS NOT DISTINCT FROM OLD THEN RETURN NEW; END IF;
 IF TG_OP<>'INSERT' THEN PERFORM workflow_bump_authority(OLD.project_id,OLD.user_id); END IF;
 IF TG_OP<>'DELETE' THEN PERFORM workflow_bump_authority(NEW.project_id,NEW.user_id); END IF;
 RETURN NULL;
END $$;
--> statement-breakpoint
CREATE FUNCTION workflow_org_authority() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p record;
BEGIN
 IF TG_OP='UPDATE' AND NEW IS NOT DISTINCT FROM OLD THEN RETURN NEW; END IF;
 IF TG_OP<>'INSERT' THEN
  FOR p IN SELECT id FROM projects WHERE organization_id=OLD.organization_id ORDER BY id LOOP PERFORM workflow_bump_authority(p.id,OLD.user_id); END LOOP;
 END IF;
 IF TG_OP<>'DELETE' THEN
  FOR p IN SELECT id FROM projects WHERE organization_id=NEW.organization_id ORDER BY id LOOP PERFORM workflow_bump_authority(p.id,NEW.user_id); END LOOP;
 END IF;
 RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER workflow_member_authority AFTER INSERT OR UPDATE OR DELETE ON project_memberships FOR EACH ROW EXECUTE FUNCTION workflow_member_authority();
--> statement-breakpoint
CREATE TRIGGER workflow_capability_authority AFTER INSERT OR UPDATE OR DELETE ON project_capabilities FOR EACH ROW EXECUTE FUNCTION workflow_capability_authority();
--> statement-breakpoint
CREATE TRIGGER workflow_org_authority AFTER INSERT OR UPDATE OR DELETE ON organization_memberships FOR EACH ROW EXECUTE FUNCTION workflow_org_authority();
--> statement-breakpoint
INSERT INTO workflow_authority_versions(project_id,user_id,generation) SELECT project_id,user_id,1 FROM project_memberships ON CONFLICT DO NOTHING;
--> statement-breakpoint
CREATE FUNCTION workflow_immutable_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW IS DISTINCT FROM OLD THEN RAISE EXCEPTION 'Immutable workflow revision' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER workflow_request_revision_immutable BEFORE UPDATE ON workflow_request_revisions FOR EACH ROW EXECUTE FUNCTION workflow_immutable_revision();
--> statement-breakpoint
CREATE TRIGGER workflow_plan_immutable BEFORE UPDATE ON workflow_plans FOR EACH ROW EXECUTE FUNCTION workflow_immutable_revision();
--> statement-breakpoint
CREATE TRIGGER workflow_rule_immutable BEFORE UPDATE ON workflow_decision_rules FOR EACH ROW EXECUTE FUNCTION workflow_immutable_revision();
