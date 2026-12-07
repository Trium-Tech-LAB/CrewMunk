CREATE TABLE "project_pilot_operations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"environment_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"build_id" uuid NOT NULL,
	"sha" text NOT NULL,
	"sha256" text NOT NULL,
	"branch" text NOT NULL,
	"expected_operation_id" uuid,
	"proposed_by" text NOT NULL,
	"proposer_generation" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"approved_by" text,
	"approver_generation" bigint,
	"approved_at" timestamp with time zone,
	"applied_at" timestamp with time zone,
	"status" text DEFAULT 'proposed' NOT NULL,
	CONSTRAINT "pilot_operation_kind" CHECK ("project_pilot_operations"."kind" in ('deploy','rollback')),
	CONSTRAINT "pilot_operation_approval" CHECK ("project_pilot_operations"."status" in ('proposed','authorized','failed','unknown','applied') and
    ("project_pilot_operations"."status"='proposed')=("project_pilot_operations"."approved_by" is null) and ("project_pilot_operations"."approved_at" is null)=("project_pilot_operations"."approved_by" is null) and
    ("project_pilot_operations"."approver_generation" is null)=("project_pilot_operations"."approved_by" is null) and "project_pilot_operations"."approved_by" is distinct from "project_pilot_operations"."proposed_by" and
    ("project_pilot_operations"."status"='applied')=("project_pilot_operations"."applied_at" is not null))
);
--> statement-breakpoint
ALTER TABLE "project_pilot_operations" ADD CONSTRAINT "project_pilot_operations_build_id_project_git_build_recipes_build_id_fk" FOREIGN KEY ("build_id") REFERENCES "public"."project_git_build_recipes"("build_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_pilot_operations" ADD CONSTRAINT "project_pilot_operations_proposed_by_user_id_fk" FOREIGN KEY ("proposed_by") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_pilot_operations" ADD CONSTRAINT "project_pilot_operations_approved_by_user_id_fk" FOREIGN KEY ("approved_by") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_pilot_operations" ADD CONSTRAINT "pilot_build_project" FOREIGN KEY ("build_id","project_id") REFERENCES "public"."project_git_builds"("id","project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "pilot_project_history" ON "project_pilot_operations" USING btree ("project_id","environment_id","created_at");