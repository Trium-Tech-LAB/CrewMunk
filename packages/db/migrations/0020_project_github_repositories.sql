CREATE TABLE "project_github_repositories" (
	"project_id" uuid NOT NULL,
	"repository_id" text NOT NULL,
	"full_name" text NOT NULL,
	"visibility" text NOT NULL,
	"branch" text NOT NULL,
	"usage" text NOT NULL,
	CONSTRAINT "project_github_repositories_project_id_repository_id_pk" PRIMARY KEY("project_id","repository_id"),
	CONSTRAINT "project_github_repository_id" CHECK ("project_github_repositories"."repository_id" ~ '^[1-9][0-9]{0,19}$'),
	CONSTRAINT "project_github_visibility" CHECK ("project_github_repositories"."visibility" IN ('public','private')),
	CONSTRAINT "project_github_branch_length" CHECK (char_length("project_github_repositories"."branch") between 1 and 255),
	CONSTRAINT "project_github_usage_length" CHECK (char_length("project_github_repositories"."usage") <= 120)
);
--> statement-breakpoint
ALTER TABLE "project_github_repositories" ADD CONSTRAINT "project_github_repositories_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;