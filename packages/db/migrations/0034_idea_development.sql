CREATE TABLE "project_idea_candidates" (
	"build_id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"basis" text NOT NULL,
	"source_hash" text NOT NULL,
	"bundle" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "project_idea_developments" (
	"project_id" uuid PRIMARY KEY NOT NULL,
	"request_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"basis" text NOT NULL,
	"approver" text NOT NULL,
	"builder" text NOT NULL,
	"approver_generation" bigint NOT NULL,
	"builder_generation" bigint NOT NULL,
	"template" text NOT NULL,
	"base_sha" text NOT NULL,
	"base_bundle" text NOT NULL,
	CONSTRAINT "idea_base_commit" CHECK ("project_idea_developments"."base_sha" ~ '^[0-9a-f]{40}$')
);
--> statement-breakpoint
ALTER TABLE "project_git_builds" DROP CONSTRAINT "project_git_builds_project_id_project_git_origins_project_id_fk";
--> statement-breakpoint
ALTER TABLE "project_idea_candidates" ADD CONSTRAINT "project_idea_candidates_project_id_project_idea_developments_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project_idea_developments"("project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_idea_candidates" ADD CONSTRAINT "project_idea_candidates_build_id_project_id_project_git_builds_id_project_id_fk" FOREIGN KEY ("build_id","project_id") REFERENCES "public"."project_git_builds"("id","project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_idea_candidates" ADD CONSTRAINT "project_idea_candidates_request_id_project_id_workflow_requests_id_project_id_fk" FOREIGN KEY ("request_id","project_id") REFERENCES "public"."workflow_requests"("id","project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_idea_candidates" ADD CONSTRAINT "project_idea_candidates_request_id_revision_workflow_request_revisions_request_id_revision_fk" FOREIGN KEY ("request_id","revision") REFERENCES "public"."workflow_request_revisions"("request_id","revision") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_idea_developments" ADD CONSTRAINT "project_idea_developments_project_id_project_idea_briefs_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project_idea_briefs"("project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_idea_developments" ADD CONSTRAINT "project_idea_developments_approver_user_id_fk" FOREIGN KEY ("approver") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_idea_developments" ADD CONSTRAINT "project_idea_developments_builder_user_id_fk" FOREIGN KEY ("builder") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_idea_developments" ADD CONSTRAINT "project_idea_developments_request_id_project_id_workflow_requests_id_project_id_fk" FOREIGN KEY ("request_id","project_id") REFERENCES "public"."workflow_requests"("id","project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_idea_developments" ADD CONSTRAINT "project_idea_developments_request_id_revision_workflow_request_revisions_request_id_revision_fk" FOREIGN KEY ("request_id","revision") REFERENCES "public"."workflow_request_revisions"("request_id","revision") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_git_builds" ADD CONSTRAINT "project_git_builds_project_id_project_idea_briefs_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project_idea_briefs"("project_id") ON DELETE no action ON UPDATE no action;