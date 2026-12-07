CREATE TABLE "github_request_pulls" (
	"project_id" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"repository_id" text NOT NULL,
	"pr_number" integer NOT NULL,
	"association_id" uuid NOT NULL,
	"full_name" text NOT NULL,
	"visibility" text NOT NULL,
	"pull_id" text,
	"status" text DEFAULT 'tracked' NOT NULL,
	"approval" jsonb,
	"digest" text,
	"operation_id" uuid,
	"merge_sha" text,
	"approved_at" timestamp with time zone,
	CONSTRAINT "github_request_pulls_request_id_repository_id_pr_number_pk" PRIMARY KEY("request_id","repository_id","pr_number"),
	CONSTRAINT "github_request_pull_state" CHECK ("github_request_pulls"."pr_number">0 and "github_request_pulls"."visibility" in ('public','private')
    and "github_request_pulls"."status" in ('tracked','authorized','sending','merged')
    and ("github_request_pulls"."status"='tracked')=("github_request_pulls"."approval" is null)
    and ("github_request_pulls"."approval" is null)=("github_request_pulls"."digest" is null)
    and ("github_request_pulls"."approval" is null)=("github_request_pulls"."approved_at" is null)
    and ("github_request_pulls"."approval" is null)=("github_request_pulls"."operation_id" is null)
    and ("github_request_pulls"."digest" is null or "github_request_pulls"."digest" ~ '^[a-f0-9]{64}$')
    and ("github_request_pulls"."status"='merged')=("github_request_pulls"."merge_sha" is not null)
    and ("github_request_pulls"."merge_sha" is null or "github_request_pulls"."merge_sha" ~ '^[a-f0-9]{40}$'))
);
--> statement-breakpoint
ALTER TABLE "project_github_repositories" ADD COLUMN "association_id" uuid DEFAULT gen_random_uuid() NOT NULL;--> statement-breakpoint
ALTER TABLE "github_request_pulls" ADD CONSTRAINT "github_request_pull_request_fk" FOREIGN KEY ("request_id","project_id") REFERENCES "public"."workflow_requests"("id","project_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "github_request_pull_operation" ON "github_request_pulls" USING btree ("operation_id");
--> statement-breakpoint
INSERT INTO github_request_pulls(project_id,request_id,repository_id,pr_number,association_id,full_name,visibility)
SELECT p.project_id,p.request_id,p.repository_id,p.pr_number,b.association_id,b.full_name,b.visibility
FROM github_publications p JOIN project_github_repositories b
ON b.project_id=p.project_id AND b.repository_id=p.repository_id AND b.review_scope=p.scope
WHERE p.status='published' ON CONFLICT DO NOTHING;
