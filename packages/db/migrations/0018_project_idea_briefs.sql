CREATE TABLE "project_idea_briefs" (
	"project_id" uuid PRIMARY KEY NOT NULL,
	"created_by" text NOT NULL,
	"creation_key" uuid NOT NULL,
	"creation_fingerprint" text NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"content" jsonb NOT NULL,
	"first_request_id" uuid,
	CONSTRAINT "project_idea_revision_positive" CHECK ("project_idea_briefs"."revision">0),
	CONSTRAINT "project_idea_creation_fingerprint" CHECK ("project_idea_briefs"."creation_fingerprint" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
ALTER TABLE "invitations" ADD COLUMN "can_contribute" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "organization_memberships" ADD COLUMN "can_create_projects" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "project_idea_briefs" ADD CONSTRAINT "project_idea_briefs_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_idea_briefs" ADD CONSTRAINT "project_idea_briefs_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_idea_briefs" ADD CONSTRAINT "project_idea_first_request_fk" FOREIGN KEY ("first_request_id","project_id") REFERENCES "public"."workflow_requests"("id","project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "project_idea_creation_key" ON "project_idea_briefs" USING btree ("created_by","creation_key");
--> statement-breakpoint
-- Changing the right to create future projects does not change access to existing ones.
CREATE OR REPLACE FUNCTION workflow_org_authority() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p record;
BEGIN
 IF TG_OP='UPDATE' AND (NEW.organization_id,NEW.user_id) = (OLD.organization_id,OLD.user_id) THEN RETURN NULL; END IF;
 IF TG_OP<>'INSERT' THEN
  FOR p IN SELECT id FROM projects WHERE organization_id=OLD.organization_id ORDER BY id LOOP PERFORM workflow_bump_authority(p.id,OLD.user_id); END LOOP;
 END IF;
 IF TG_OP<>'DELETE' THEN
  FOR p IN SELECT id FROM projects WHERE organization_id=NEW.organization_id ORDER BY id LOOP PERFORM workflow_bump_authority(p.id,NEW.user_id); END LOOP;
 END IF;
 RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TABLE "project_idea_brief_revisions" (
	"project_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"content" jsonb NOT NULL,
	"actor_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_idea_brief_revisions_project_id_revision_pk" PRIMARY KEY("project_id","revision"),
	CONSTRAINT "project_idea_brief_revision_positive" CHECK ("project_idea_brief_revisions"."revision">0)
);
--> statement-breakpoint
ALTER TABLE "project_idea_brief_revisions" ADD CONSTRAINT "project_idea_brief_revisions_project_id_project_idea_briefs_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project_idea_briefs"("project_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_idea_brief_revisions" ADD CONSTRAINT "project_idea_brief_revisions_actor_id_user_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE TRIGGER project_idea_brief_revision_immutable BEFORE UPDATE OR DELETE ON project_idea_brief_revisions FOR EACH ROW EXECUTE FUNCTION workflow_immutable_revision();
