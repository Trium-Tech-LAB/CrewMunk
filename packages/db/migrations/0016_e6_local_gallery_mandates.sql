CREATE TABLE "e6_local_gallery_mandates" (
	"project_id" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"actor_id" text NOT NULL,
	"request_key" uuid NOT NULL,
	"payload_hash" text NOT NULL,
	"reviewer_id" text,
	"decider_id" text,
	"previous_reviewer_id" text,
	"previous_decider_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "e6_local_gallery_mandates_request_id_revision_pk" PRIMARY KEY("request_id","revision"),
	CONSTRAINT "e6_local_gallery_mandate_revision" CHECK ("e6_local_gallery_mandates"."revision">0),
	CONSTRAINT "e6_local_gallery_mandate_hash" CHECK ("e6_local_gallery_mandates"."payload_hash" ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "e6_local_gallery_mandate_distinct" CHECK ("e6_local_gallery_mandates"."reviewer_id"<>"e6_local_gallery_mandates"."decider_id")
);
--> statement-breakpoint
ALTER TABLE "project_capabilities" DROP CONSTRAINT "project_document_grant";--> statement-breakpoint
ALTER TABLE "project_capabilities" DROP CONSTRAINT "project_capabilities_allowed";--> statement-breakpoint
ALTER TABLE "e6_local_gallery_mandates" ADD CONSTRAINT "e6_local_gallery_mandates_actor_id_user_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "e6_local_gallery_mandates" ADD CONSTRAINT "e6_local_gallery_mandates_reviewer_id_user_id_fk" FOREIGN KEY ("reviewer_id") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "e6_local_gallery_mandates" ADD CONSTRAINT "e6_local_gallery_mandates_decider_id_user_id_fk" FOREIGN KEY ("decider_id") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "e6_local_gallery_mandates" ADD CONSTRAINT "e6_local_gallery_mandates_request_id_project_id_workflow_requests_id_project_id_fk" FOREIGN KEY ("request_id","project_id") REFERENCES "public"."workflow_requests"("id","project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "e6_local_gallery_mandate_key" ON "e6_local_gallery_mandates" USING btree ("request_id","actor_id","request_key");--> statement-breakpoint
ALTER TABLE "project_capabilities" ADD CONSTRAINT "project_sensitive_grant" CHECK (("project_capabilities"."capability" in ('project.review_document','project.accept_document','project.review_candidate','project.accept_candidate')) = ("project_capabilities"."grant_id" is not null));--> statement-breakpoint
ALTER TABLE "project_capabilities" ADD CONSTRAINT "project_capabilities_allowed" CHECK ("project_capabilities"."capability" in ('project.read', 'project.manage_access', 'project.use_workshop', 'project.submit_requests', 'project.manage_workflow', 'project.review_plans', 'project.manage_roles', 'project.admit_recipe', 'project.review_document', 'project.accept_document', 'project.review_candidate', 'project.accept_candidate'));
--> statement-breakpoint
CREATE OR REPLACE FUNCTION workflow_document_grant_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
 old_project uuid; new_project uuid;
 sensitive text[] := ARRAY['project.review_document','project.accept_document','project.review_candidate','project.accept_candidate'];
BEGIN
 IF TG_OP<>'INSERT' AND OLD.capability=ANY(sensitive) THEN
  old_project:=OLD.project_id;
 END IF;
 IF TG_OP<>'DELETE' AND NEW.capability=ANY(sensitive) THEN
  new_project:=NEW.project_id;
  IF TG_OP='UPDATE' AND (NEW.project_id,NEW.user_id,NEW.capability) IS NOT DISTINCT FROM
     (OLD.project_id,OLD.user_id,OLD.capability) THEN
   NEW.grant_id:=OLD.grant_id;
  ELSE
   NEW.grant_id:=gen_random_uuid();
  END IF;
 ELSIF TG_OP<>'DELETE' THEN
  NEW.grant_id:=NULL;
 END IF;
 PERFORM id FROM projects WHERE id IN (old_project,new_project) ORDER BY id FOR UPDATE;
 IF TG_OP='DELETE' THEN RETURN OLD; END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER e6_local_gallery_mandate_immutable BEFORE UPDATE ON e6_local_gallery_mandates FOR EACH ROW EXECUTE FUNCTION workflow_immutable_revision();
