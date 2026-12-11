-- P3 lot A (ADR-017): the outside Apps a project connected, one row per project and App. The App's
-- key is stored only as AES-256-GCM ciphertext under the host key model keys use (`key_id` names
-- it); the API never returns it. The audit gets its two event types. Nothing is backfilled.
-- No down migration: rollback is the pre-upgrade backup.
CREATE TABLE "project_apps" (
	"project_id" uuid NOT NULL,
	"app" text NOT NULL,
	"account" text NOT NULL,
	"secret_ciphertext" text NOT NULL,
	"key_id" text NOT NULL,
	"hint" text NOT NULL,
	"connected_by" text NOT NULL,
	"connected_at" timestamp with time zone DEFAULT now() NOT NULL,
	"checked_at" timestamp with time zone DEFAULT now() NOT NULL,
	"refused_at" timestamp with time zone,
	CONSTRAINT "project_apps_project_id_app_pk" PRIMARY KEY("project_id","app"),
	CONSTRAINT "project_apps_app" CHECK ("project_apps"."app" ~ '^[a-z][a-z0-9_]{1,39}$'),
	CONSTRAINT "project_apps_account" CHECK (char_length("project_apps"."account") between 1 and 120),
	CONSTRAINT "project_apps_ciphertext" CHECK ("project_apps"."secret_ciphertext" ~ '^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]+$' AND char_length("project_apps"."secret_ciphertext") between 54 and 1000),
	CONSTRAINT "project_apps_key_id" CHECK ("project_apps"."key_id" ~ '^[0-9a-f]{16}$'),
	CONSTRAINT "project_apps_hint" CHECK (char_length("project_apps"."hint") = 4)
);
--> statement-breakpoint
ALTER TABLE "outbox_events" DROP CONSTRAINT "outbox_events_allowed_type";--> statement-breakpoint
ALTER TABLE "project_apps" ADD CONSTRAINT "project_apps_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_apps" ADD CONSTRAINT "project_apps_connected_by_user_id_fk" FOREIGN KEY ("connected_by") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outbox_events" ADD CONSTRAINT "outbox_events_allowed_type" CHECK ("outbox_events"."type" in ('invitation.created', 'invitation.accepted', 'project.access_revoked', 'project.capability_granted', 'project.capability_revoked', 'project.access_level_set', 'project.member_label_set', 'project.phase_set', 'project.formal_roles_set', 'project.harness_set', 'workflow.request_submitted', 'workflow.request_revised', 'workflow.run_admitted', 'workflow.run_terminal', 'workflow.run_budget_reconciled', 'organization.default_cap_set', 'organization.model_account_set', 'organization.model_account_removed', 'project.iris_model_set', 'project.app_connected', 'project.app_removed'));