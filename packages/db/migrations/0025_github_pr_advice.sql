CREATE TABLE "github_pr_advice" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"repository_id" text NOT NULL,
	"actor_id" text NOT NULL,
	"scope" uuid NOT NULL,
	"full_name" text NOT NULL,
	"visibility" text NOT NULL,
	"version" jsonb NOT NULL,
	"audience" text,
	"policy" text NOT NULL,
	"body" text NOT NULL,
	"digest" text NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"confirmed_session" text,
	"confirmed_at" timestamp with time zone,
	"comment_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "github_pr_advice_state" CHECK ("github_pr_advice"."status" IN ('draft','confirmed','sending','published') AND
    ("github_pr_advice"."status"='draft')=("github_pr_advice"."confirmed_at" IS NULL) AND ("github_pr_advice"."confirmed_at" IS NULL)=("github_pr_advice"."confirmed_session" IS NULL)
    AND ("github_pr_advice"."status"='published')=("github_pr_advice"."comment_id" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "project_github_repositories" ADD COLUMN "review_scope" uuid DEFAULT gen_random_uuid() NOT NULL;--> statement-breakpoint
ALTER TABLE "github_pr_advice" ADD CONSTRAINT "github_pr_advice_actor_id_user_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_pr_advice" ADD CONSTRAINT "github_pr_advice_request_fk" FOREIGN KEY ("request_id","project_id") REFERENCES "public"."workflow_requests"("id","project_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_pr_advice" ADD CONSTRAINT "github_pr_advice_binding_fk" FOREIGN KEY ("project_id","repository_id") REFERENCES "public"."project_github_repositories"("project_id","repository_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "github_pr_advice_reader" ON "github_pr_advice" USING btree ("request_id","repository_id","actor_id","created_at");
--> statement-breakpoint
CREATE FUNCTION renew_github_review_scope() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.review_scope := gen_random_uuid();
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER github_review_scope_changed BEFORE UPDATE ON project_github_repositories
FOR EACH ROW WHEN ((OLD.full_name, OLD.visibility, OLD.access_mode)
  IS DISTINCT FROM (NEW.full_name, NEW.visibility, NEW.access_mode))
EXECUTE FUNCTION renew_github_review_scope();
