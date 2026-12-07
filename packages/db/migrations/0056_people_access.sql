CREATE TABLE "project_member_labels" (
	"project_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"label" text NOT NULL,
	"updated_by" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_member_labels_project_id_user_id_pk" PRIMARY KEY("project_id","user_id"),
	CONSTRAINT "project_member_labels_text" CHECK (char_length("project_member_labels"."label") between 1 and 40 and "project_member_labels"."label"=btrim("project_member_labels"."label") and "project_member_labels"."label" !~ '[\u0001-\u001f\u007f-\u009f\u00ad\u0600-\u0605\u061c\u06dd\u070f\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u206f\ue000-\uf8ff\ufeff\ufff9-\ufffb]')
);
--> statement-breakpoint
ALTER TABLE "outbox_events" DROP CONSTRAINT "outbox_events_allowed_type";--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "phase" text DEFAULT 'mvp' NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "formal_approval_roles" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "formal_approval_roles_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "workflow_plans" ADD COLUMN "phase" text;--> statement-breakpoint
ALTER TABLE "project_member_labels" ADD CONSTRAINT "project_member_labels_updated_by_user_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_member_labels" ADD CONSTRAINT "project_member_labels_project_id_user_id_project_memberships_project_id_user_id_fk" FOREIGN KEY ("project_id","user_id") REFERENCES "public"."project_memberships"("project_id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outbox_events" ADD CONSTRAINT "outbox_events_allowed_type" CHECK ("outbox_events"."type" in ('invitation.created', 'invitation.accepted', 'project.access_revoked', 'project.capability_granted', 'project.capability_revoked', 'project.access_level_set', 'project.member_label_set', 'project.phase_set', 'project.formal_roles_set', 'workflow.request_submitted', 'workflow.request_revised', 'workflow.run_admitted', 'workflow.run_terminal', 'workflow.run_budget_reconciled'));--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_phase" CHECK ("projects"."phase" in ('mvp','production'));--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_formal_roles_revision" CHECK ("projects"."formal_approval_roles_revision" >= 0);--> statement-breakpoint
ALTER TABLE "workflow_plans" ADD CONSTRAINT "workflow_plan_phase" CHECK ("workflow_plans"."phase" in ('mvp','production'));
--> statement-breakpoint
-- D37 upgrade (fail closed): a project that exists before this migration keeps today's role
-- rules for the E6 gallery mandate; only projects created afterwards start with formal roles off.
-- Plan revisions written before it keep a null phase (D33: the phase applies to new revisions
-- only). The four new access-audit event types join the outbox's allowed types. No down
-- migration: rollback is the pre-upgrade backup.
UPDATE "projects" SET "formal_approval_roles"=true;
--> statement-breakpoint
-- D32 addendum: a draft already shared as a request keeps its history. The API refuses its
-- delete, and so does the database, whatever the caller.
CREATE FUNCTION chat_drafts_shared_kept() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.request_id IS NOT NULL THEN
  RAISE EXCEPTION 'A shared Chat draft cannot be deleted' USING ERRCODE='23514';
 END IF;
 RETURN OLD;
END $$;
--> statement-breakpoint
CREATE TRIGGER chat_drafts_shared_kept BEFORE DELETE ON chat_drafts FOR EACH ROW EXECUTE FUNCTION chat_drafts_shared_kept();
