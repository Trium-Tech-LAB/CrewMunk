CREATE TABLE "workflow_document_events" (
	"request_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"actor_id" text NOT NULL,
	"request_key" uuid NOT NULL,
	"fingerprint" text NOT NULL,
	"data" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workflow_document_events_request_id_version_pk" PRIMARY KEY("request_id","version"),
	CONSTRAINT "workflow_document_event_version" CHECK ("workflow_document_events"."version" between 1 and 50),
	CONSTRAINT "workflow_document_event_fingerprint" CHECK ("workflow_document_events"."fingerprint" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "workflow_document_event_data" CHECK (octet_length("workflow_document_events"."data"::text) <= 98304)
);
--> statement-breakpoint
ALTER TABLE "project_capabilities" DROP CONSTRAINT "project_capabilities_allowed";--> statement-breakpoint
ALTER TABLE "project_capabilities" ADD COLUMN "grant_id" uuid;--> statement-breakpoint
ALTER TABLE "workflow_document_events" ADD CONSTRAINT "workflow_document_events_actor_id_user_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_document_events" ADD CONSTRAINT "workflow_document_events_request_id_project_id_workflow_requests_id_project_id_fk" FOREIGN KEY ("request_id","project_id") REFERENCES "public"."workflow_requests"("id","project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_document_event_key" ON "workflow_document_events" USING btree ("request_id","actor_id","request_key");--> statement-breakpoint
ALTER TABLE "project_capabilities" ADD CONSTRAINT "project_document_grant" CHECK (("project_capabilities"."capability" in ('project.review_document','project.accept_document')) = ("project_capabilities"."grant_id" is not null));--> statement-breakpoint
ALTER TABLE "project_capabilities" ADD CONSTRAINT "project_capabilities_allowed" CHECK ("project_capabilities"."capability" in ('project.read', 'project.manage_access', 'project.use_workshop', 'project.submit_requests', 'project.manage_workflow', 'project.review_plans', 'project.manage_roles', 'project.admit_recipe', 'project.review_document', 'project.accept_document'));

--> statement-breakpoint
CREATE FUNCTION workflow_document_grant_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE old_project uuid; new_project uuid;
BEGIN
 IF TG_OP<>'INSERT' AND OLD.capability IN ('project.review_document','project.accept_document') THEN
  old_project:=OLD.project_id;
 END IF;
 IF TG_OP<>'DELETE' AND NEW.capability IN ('project.review_document','project.accept_document') THEN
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
CREATE TRIGGER workflow_document_grant_changed BEFORE INSERT OR UPDATE OR DELETE ON project_capabilities FOR EACH ROW EXECUTE FUNCTION workflow_document_grant_changed();
--> statement-breakpoint
CREATE TRIGGER workflow_document_event_immutable BEFORE UPDATE ON workflow_document_events FOR EACH ROW EXECUTE FUNCTION workflow_immutable_revision();
