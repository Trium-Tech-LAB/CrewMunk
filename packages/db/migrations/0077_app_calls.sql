-- P3 lot B (ADR-017): one row per App call the gateway admitted, written before the call leaves.
-- It bounds the calls of one execution and feeds Usage. It never holds the key, the input or the
-- answer. Nothing is backfilled. No down migration: rollback is the pre-upgrade backup.
CREATE TABLE "project_app_calls" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"app" text NOT NULL,
	"operation" text NOT NULL,
	"actor_id" text NOT NULL,
	"execution_id" uuid NOT NULL,
	"call_index" integer NOT NULL,
	"started_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"ended_at" timestamp with time zone,
	"outcome" text,
	CONSTRAINT "project_app_calls_execution_index" UNIQUE("execution_id","call_index"),
	CONSTRAINT "project_app_calls_app" CHECK ("project_app_calls"."app" ~ '^[a-z][a-z0-9_]{1,39}$'),
	CONSTRAINT "project_app_calls_operation" CHECK ("project_app_calls"."operation" ~ '^[a-z][a-z0-9_]{1,39}\.[A-Za-z][A-Za-z0-9]{1,59}$' AND split_part("project_app_calls"."operation", '.', 1) = "project_app_calls"."app"),
	CONSTRAINT "project_app_calls_index" CHECK ("project_app_calls"."call_index" between 0 and 99),
	CONSTRAINT "project_app_calls_outcome" CHECK ("project_app_calls"."outcome" IS NULL OR "project_app_calls"."outcome" IN ('ok','not_found','app_refused','limit_reached','unreachable','unexpected')),
	CONSTRAINT "project_app_calls_ended" CHECK (("project_app_calls"."ended_at" IS NULL) = ("project_app_calls"."outcome" IS NULL) AND ("project_app_calls"."ended_at" IS NULL OR "project_app_calls"."ended_at" >= "project_app_calls"."started_at"))
);
--> statement-breakpoint
ALTER TABLE "project_app_calls" ADD CONSTRAINT "project_app_calls_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_app_calls" ADD CONSTRAINT "project_app_calls_actor_id_user_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "project_app_calls_project_idx" ON "project_app_calls" USING btree ("project_id","started_at");