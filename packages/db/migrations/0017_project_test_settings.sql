CREATE TABLE "project_test_setting_revisions" (
	"project_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"mode" text NOT NULL,
	"actor_user_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_test_setting_revisions_project_id_revision_pk" PRIMARY KEY("project_id","revision"),
	CONSTRAINT "project_test_setting_revision_changed" CHECK ("project_test_setting_revisions"."revision" >= 2),
	CONSTRAINT "project_test_setting_mode_allowed" CHECK ("project_test_setting_revisions"."mode" in ('propose','auto_within_budget'))
);
--> statement-breakpoint
ALTER TABLE "project_test_setting_revisions" ADD CONSTRAINT "project_test_setting_revisions_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_test_setting_revisions" ADD CONSTRAINT "project_test_setting_revisions_actor_user_id_user_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE TRIGGER project_test_setting_revision_immutable BEFORE UPDATE OR DELETE ON project_test_setting_revisions FOR EACH ROW EXECUTE FUNCTION workflow_immutable_revision();
