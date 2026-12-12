-- P3 lot D (ADR-017, D39): one row per write Iris proposed in a reply, shown as a card to the person
-- who asked; one write per reply. Its id is the id the App's object gets, so a confirmed write is
-- sent at most once and an unclear outcome is settled by reading that id back. It holds the exact
-- input the card shows, never the key. Nothing is backfilled. No down migration: rollback is the
-- pre-upgrade backup.
CREATE TABLE "project_app_writes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"app" text NOT NULL,
	"operation" text NOT NULL,
	"input" jsonb NOT NULL,
	"proposed_by" text NOT NULL,
	"iris_call_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"state" text DEFAULT 'proposed' NOT NULL,
	"decided_at" timestamp with time zone,
	"reason" text,
	"result" jsonb,
	"sends" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "project_app_writes_iris_call" UNIQUE("iris_call_id"),
	CONSTRAINT "project_app_writes_sends" CHECK ("project_app_writes"."sends" between 0 and 5),
	CONSTRAINT "project_app_writes_app" CHECK ("project_app_writes"."app" ~ '^[a-z][a-z0-9_]{1,39}$'),
	CONSTRAINT "project_app_writes_operation" CHECK ("project_app_writes"."operation" ~ '^[a-z][a-z0-9_]{1,39}\.[A-Za-z][A-Za-z0-9]{1,59}$' AND split_part("project_app_writes"."operation", '.', 1) = "project_app_writes"."app"),
	CONSTRAINT "project_app_writes_input" CHECK (jsonb_typeof("project_app_writes"."input") = 'object' AND octet_length("project_app_writes"."input"::text) <= 32768),
	CONSTRAINT "project_app_writes_state" CHECK ("project_app_writes"."state" IN ('proposed','sending','done','unknown','cancelled','refused','expired')),
	CONSTRAINT "project_app_writes_decided" CHECK (("project_app_writes"."decided_at" IS NULL) = ("project_app_writes"."state" IN ('proposed','expired')) AND ("project_app_writes"."decided_at" IS NULL OR "project_app_writes"."decided_at" >= "project_app_writes"."created_at")),
	CONSTRAINT "project_app_writes_outcome" CHECK (("project_app_writes"."state" = 'done') = ("project_app_writes"."result" IS NOT NULL) AND ("project_app_writes"."state" = 'refused') = ("project_app_writes"."reason" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "project_app_writes" ADD CONSTRAINT "project_app_writes_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_app_writes" ADD CONSTRAINT "project_app_writes_proposed_by_user_id_fk" FOREIGN KEY ("proposed_by") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "project_app_writes_project_idx" ON "project_app_writes" USING btree ("project_id","created_at");