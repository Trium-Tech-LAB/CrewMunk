CREATE TABLE "github_pr_analysis_admissions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"admitted_at" timestamp with time zone DEFAULT now() NOT NULL
);
