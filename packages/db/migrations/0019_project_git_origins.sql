CREATE TABLE "project_git_origins" (
	"project_id" uuid PRIMARY KEY NOT NULL,
	"origin" jsonb NOT NULL,
	CONSTRAINT "project_git_origin_commit" CHECK (jsonb_typeof("project_git_origins"."origin")='object' AND "project_git_origins"."origin" ? 'sha' AND jsonb_typeof("project_git_origins"."origin"->'sha')='string' AND ("project_git_origins"."origin"->>'sha') ~ '^[a-f0-9]{40}$')
);
--> statement-breakpoint
ALTER TABLE "project_git_origins" ADD CONSTRAINT "project_git_origins_project_id_project_idea_briefs_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project_idea_briefs"("project_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE TRIGGER project_git_origin_immutable BEFORE UPDATE OR DELETE ON project_git_origins FOR EACH ROW EXECUTE FUNCTION workflow_immutable_revision();
