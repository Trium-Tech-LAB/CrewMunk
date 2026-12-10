-- D70 (M3, model connectors): an organisation's accounts at model providers. The provider key is
-- stored only as AES-256-GCM ciphertext under a key the host holds outside the database (`key_id`
-- names it); the API never returns it. The audit gets its two event types. Nothing is backfilled.
-- No down migration: rollback is the pre-upgrade backup.
CREATE TABLE "model_accounts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"base_url" text,
	"label" text NOT NULL,
	"secret_ciphertext" text NOT NULL,
	"key_id" text NOT NULL,
	"hint" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "model_accounts_one_per_provider" UNIQUE NULLS NOT DISTINCT("organization_id","provider","base_url"),
	CONSTRAINT "model_accounts_provider" CHECK ("model_accounts"."provider" ~ '^[a-z][a-z0-9_]{1,39}$'),
	CONSTRAINT "model_accounts_base_url" CHECK ("model_accounts"."base_url" IS NULL OR ("model_accounts"."base_url" ~ '^https?://[^\s]+$' AND char_length("model_accounts"."base_url") <= 300)),
	CONSTRAINT "model_accounts_label" CHECK (char_length("model_accounts"."label") between 1 and 60),
	CONSTRAINT "model_accounts_ciphertext" CHECK ("model_accounts"."secret_ciphertext" ~ '^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]+$' AND char_length("model_accounts"."secret_ciphertext") between 54 and 5505),
	CONSTRAINT "model_accounts_key_id" CHECK ("model_accounts"."key_id" ~ '^[0-9a-f]{16}$'),
	CONSTRAINT "model_accounts_hint" CHECK (char_length("model_accounts"."hint") = 4)
);
--> statement-breakpoint
ALTER TABLE "outbox_events" DROP CONSTRAINT "outbox_events_allowed_type";--> statement-breakpoint
ALTER TABLE "model_accounts" ADD CONSTRAINT "model_accounts_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_accounts" ADD CONSTRAINT "model_accounts_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_accounts" ADD CONSTRAINT "model_accounts_updated_by_user_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outbox_events" ADD CONSTRAINT "outbox_events_allowed_type" CHECK ("outbox_events"."type" in ('invitation.created', 'invitation.accepted', 'project.access_revoked', 'project.capability_granted', 'project.capability_revoked', 'project.access_level_set', 'project.member_label_set', 'project.phase_set', 'project.formal_roles_set', 'project.harness_set', 'workflow.request_submitted', 'workflow.request_revised', 'workflow.run_admitted', 'workflow.run_terminal', 'workflow.run_budget_reconciled', 'organization.default_cap_set', 'organization.model_account_set', 'organization.model_account_removed'));