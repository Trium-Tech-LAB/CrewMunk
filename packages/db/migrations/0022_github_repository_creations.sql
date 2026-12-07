CREATE TABLE "github_repository_creations" (
	"owner_id" text NOT NULL,
	"name" text NOT NULL,
	"owner" text NOT NULL,
	"operation_id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"actor_id" text NOT NULL,
	"repository_id" text,
	CONSTRAINT "github_repository_creations_owner_id_name_pk" PRIMARY KEY("owner_id","name"),
	CONSTRAINT "github_repository_creations_operation_id_unique" UNIQUE("operation_id"),
	CONSTRAINT "github_creation_canonical_name" CHECK ("github_repository_creations"."name" = lower("github_repository_creations"."name"))
);
--> statement-breakpoint
ALTER TABLE "github_repository_creations" ADD CONSTRAINT "github_repository_creations_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_repository_creations" ADD CONSTRAINT "github_repository_creations_actor_id_user_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "github_creation_project_actor_idx" ON "github_repository_creations" USING btree ("project_id","actor_id");