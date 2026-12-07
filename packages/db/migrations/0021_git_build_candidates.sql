CREATE TABLE "project_git_builds" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"actor_id" text NOT NULL,
	"request_key" uuid NOT NULL,
	"sha" text NOT NULL,
	"status" text NOT NULL,
	"reason" text,
	"exit_code" integer,
	"html" text,
	"sha256" text,
	"correction_request_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_git_build_commit" CHECK ("project_git_builds"."sha" ~ '^[a-f0-9]{40}$'),
	CONSTRAINT "project_git_build_result" CHECK (
      ( "project_git_builds"."status"='running' and "project_git_builds"."html" is null and "project_git_builds"."reason" is null and "project_git_builds"."sha256" is null and "project_git_builds"."correction_request_id" is null )
      or ( "project_git_builds"."status"='ready' and "project_git_builds"."html" is not null and octet_length("project_git_builds"."html") between 1 and 524288 and "project_git_builds"."sha256" is not null and "project_git_builds"."sha256" ~ '^[a-f0-9]{64}$' and "project_git_builds"."reason" is null and "project_git_builds"."correction_request_id" is null )
      or ( "project_git_builds"."status"='failed' and "project_git_builds"."html" is null and "project_git_builds"."sha256" is null and "project_git_builds"."reason" is not null and "project_git_builds"."reason" in ('unsupported_profile','missing_asset','invalid_output','command_failed','limit_exceeded','sandbox_unavailable','source_unavailable','interrupted') )),
	CONSTRAINT "project_git_build_exit" CHECK ("project_git_builds"."exit_code" is null or ("project_git_builds"."status"='failed' and "project_git_builds"."reason"='command_failed' and "project_git_builds"."exit_code" between 1 and 255))
);
--> statement-breakpoint
ALTER TABLE "project_capabilities" DROP CONSTRAINT "project_capabilities_allowed";--> statement-breakpoint
ALTER TABLE "project_git_builds" ADD CONSTRAINT "project_git_builds_project_id_project_git_origins_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project_git_origins"("project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_git_builds" ADD CONSTRAINT "project_git_builds_actor_id_user_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_git_builds" ADD CONSTRAINT "project_git_build_correction_fk" FOREIGN KEY ("correction_request_id","project_id") REFERENCES "public"."workflow_requests"("id","project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "project_git_build_replay" ON "project_git_builds" USING btree ("project_id","actor_id","request_key");--> statement-breakpoint
ALTER TABLE "project_capabilities" ADD CONSTRAINT "project_capabilities_allowed" CHECK ("project_capabilities"."capability" in ('project.read', 'project.manage_access', 'project.use_workshop', 'project.submit_requests', 'project.manage_workflow', 'project.review_plans', 'project.manage_roles', 'project.admit_recipe', 'project.build_candidate', 'project.review_document', 'project.accept_document', 'project.review_candidate', 'project.accept_candidate'));
--> statement-breakpoint
-- Only the original creator who still manages and contributes to this imported project gains this right.
INSERT INTO project_capabilities(project_id,user_id,capability)
SELECT o.project_id,b.created_by,'project.build_candidate'
FROM project_git_origins o JOIN project_idea_briefs b ON b.project_id=o.project_id
JOIN projects p ON p.id=o.project_id
JOIN organization_memberships om ON om.organization_id=p.organization_id AND om.user_id=b.created_by
WHERE (SELECT count(*) FROM project_capabilities c
       WHERE c.project_id=p.id AND c.user_id=b.created_by
         AND c.capability IN ('project.read','project.manage_access','project.submit_requests')) = 3
ON CONFLICT DO NOTHING;
