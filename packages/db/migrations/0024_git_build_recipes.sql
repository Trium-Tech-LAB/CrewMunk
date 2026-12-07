CREATE UNIQUE INDEX "project_git_build_project" ON "project_git_builds" USING btree ("id","project_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "project_git_build_parent_request" ON "project_git_builds" USING btree ("id","project_id","correction_request_id");
--> statement-breakpoint
CREATE TABLE "project_git_build_recipes" (
	"build_id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"parent_build_id" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"request_revision" integer NOT NULL,
	"branch" text NOT NULL,
	"validator_id" text NOT NULL,
	"builder_generation" bigint NOT NULL,
	"validator_generation" bigint NOT NULL,
	"tested_at" timestamp with time zone,
	"test_note" text,
	"accepted_at" timestamp with time zone,
	"accept_note" text,
	CONSTRAINT "git_recipe_distinct_builds" CHECK ("project_git_build_recipes"."build_id"<>"project_git_build_recipes"."parent_build_id"),
	CONSTRAINT "git_recipe_observations" CHECK (("project_git_build_recipes"."tested_at" IS NULL)=("project_git_build_recipes"."test_note" IS NULL) AND ("project_git_build_recipes"."accepted_at" IS NULL)=("project_git_build_recipes"."accept_note" IS NULL) AND ("project_git_build_recipes"."accepted_at" IS NULL OR "project_git_build_recipes"."tested_at" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "project_git_build_trials" (
	"build_id" uuid NOT NULL,
	"session_id" text NOT NULL,
	CONSTRAINT "project_git_build_trials_build_id_session_id_pk" PRIMARY KEY("build_id","session_id")
);
--> statement-breakpoint
ALTER TABLE "project_git_build_recipes" ADD CONSTRAINT "project_git_build_recipes_validator_id_user_id_fk" FOREIGN KEY ("validator_id") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "project_git_build_recipes" ADD CONSTRAINT "git_recipe_build_fk" FOREIGN KEY ("build_id","project_id") REFERENCES "public"."project_git_builds"("id","project_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "project_git_build_recipes" ADD CONSTRAINT "git_recipe_parent_request_fk" FOREIGN KEY ("parent_build_id","project_id","request_id") REFERENCES "public"."project_git_builds"("id","project_id","correction_request_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "project_git_build_recipes" ADD CONSTRAINT "git_recipe_revision_fk" FOREIGN KEY ("request_id","request_revision") REFERENCES "public"."workflow_request_revisions"("request_id","revision") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "project_git_build_trials" ADD CONSTRAINT "project_git_build_trials_build_id_project_git_build_recipes_build_id_fk" FOREIGN KEY ("build_id") REFERENCES "public"."project_git_build_recipes"("build_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "project_git_build_trials" ADD CONSTRAINT "project_git_build_trials_session_id_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."session"("id") ON DELETE cascade ON UPDATE no action;
