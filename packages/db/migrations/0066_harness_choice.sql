-- D34 (ADR-016, D56 answer 3): the project's default harness and the harnesses a plan task may
-- name, set with project.manage_access among qualified profiles only (the API checks them), and
-- the default in force when each plan revision is written. Existing projects start with no
-- default (the product's: Pi once qualified) and no harness allowed per task; existing revisions
-- keep a null harness and run the instance's own profile, as they did. The audit gets its event
-- type. Nothing is backfilled. No down migration: rollback is the pre-upgrade backup.
ALTER TABLE "outbox_events" DROP CONSTRAINT "outbox_events_allowed_type";--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "harness_default" text;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "harness_allowed" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "workflow_plans" ADD COLUMN "harness" text;--> statement-breakpoint
ALTER TABLE "outbox_events" ADD CONSTRAINT "outbox_events_allowed_type" CHECK ("outbox_events"."type" in ('invitation.created', 'invitation.accepted', 'project.access_revoked', 'project.capability_granted', 'project.capability_revoked', 'project.access_level_set', 'project.member_label_set', 'project.phase_set', 'project.formal_roles_set', 'project.harness_set', 'workflow.request_submitted', 'workflow.request_revised', 'workflow.run_admitted', 'workflow.run_terminal', 'workflow.run_budget_reconciled', 'organization.default_cap_set'));--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_harness_default" CHECK ("projects"."harness_default" in ('opencode','pi'));--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_harness_allowed" CHECK ("projects"."harness_allowed" <@ array['opencode','pi']::text[]);--> statement-breakpoint
ALTER TABLE "workflow_plans" ADD CONSTRAINT "workflow_plan_harness" CHECK ("workflow_plans"."harness" in ('opencode','pi'));
