-- E10 lot 5 (PROJECT_MEMORY_PLAN.md §5, H2): a project's choice for the private Hindsight index of its
-- register. The index itself is reconciled with the register from Hindsight's own document list.
CREATE TABLE "project_memory_index" (
	"project_id" uuid PRIMARY KEY NOT NULL,
	"enabled" boolean NOT NULL,
	"changed_by" text NOT NULL,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "project_memory_index" ADD CONSTRAINT "project_memory_index_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_memory_index" ADD CONSTRAINT "project_memory_index_changed_by_user_id_fk" FOREIGN KEY ("changed_by") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;