CREATE TABLE "github_publications" (
	"attempt_id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"plan_revision" integer NOT NULL,
	"repository_id" text NOT NULL,
	"actor_id" text NOT NULL,
	"approved_session" text NOT NULL,
	"scope" uuid NOT NULL,
	"audience" text NOT NULL,
	"spec" jsonb NOT NULL,
	"digest" text NOT NULL,
	"status" text DEFAULT 'authorized' NOT NULL,
	"pr_number" integer,
	"approved_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "github_publication_state" CHECK ("github_publications"."status" in ('authorized','pushing','pushed','opening','published')
    and ("github_publications"."status"='published')=("github_publications"."pr_number" is not null) and ("github_publications"."pr_number" is null or "github_publications"."pr_number">0))
);
--> statement-breakpoint
ALTER TABLE "github_publications" ADD CONSTRAINT "github_publications_actor_id_user_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_publications" ADD CONSTRAINT "github_publication_request_fk" FOREIGN KEY ("request_id","project_id") REFERENCES "public"."workflow_requests"("id","project_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_publications" ADD CONSTRAINT "github_publication_plan_fk" FOREIGN KEY ("request_id","plan_revision") REFERENCES "public"."workflow_plans"("request_id","revision") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
DROP TRIGGER github_review_scope_changed ON project_github_repositories;
--> statement-breakpoint
CREATE TRIGGER github_review_scope_changed BEFORE UPDATE ON project_github_repositories
FOR EACH ROW WHEN ((OLD.full_name, OLD.visibility, OLD.access_mode, OLD.branch)
  IS DISTINCT FROM (NEW.full_name, NEW.visibility, NEW.access_mode, NEW.branch))
EXECUTE FUNCTION renew_github_review_scope();
