CREATE TABLE public."project_live_revisions" (
	"project_id" uuid PRIMARY KEY NOT NULL,
	"revision" bigint NOT NULL,
	CONSTRAINT "project_live_revision_positive" CHECK ("project_live_revisions"."revision" > 0)
);
--> statement-breakpoint
ALTER TABLE public."project_live_revisions" ADD CONSTRAINT "project_live_revisions_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE FUNCTION public.bump_project_live_revision() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
DECLARE
  affected_project uuid;
BEGIN
  -- Les opérations métier gardent leur projet d’origine lors d’une mise à jour.
  IF TG_OP = 'DELETE' THEN
    affected_project := OLD.project_id;
  ELSE
    affected_project := NEW.project_id;
  END IF;

  -- Le verrou aussi utilisé par la lecture du flux protège la cohérence des droits.
  PERFORM 1 FROM public.projects WHERE id = affected_project FOR NO KEY UPDATE;
  IF FOUND THEN
    INSERT INTO public.project_live_revisions AS live (project_id, revision)
      VALUES (affected_project, 1)
      ON CONFLICT (project_id) DO UPDATE SET revision = live.revision + 1;
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER project_live_revision_request
AFTER INSERT OR UPDATE OR DELETE ON public.workflow_requests
FOR EACH ROW EXECUTE FUNCTION public.bump_project_live_revision();
--> statement-breakpoint
CREATE TRIGGER project_live_revision_role
AFTER INSERT OR UPDATE OR DELETE ON public.workflow_role_assignments
FOR EACH ROW EXECUTE FUNCTION public.bump_project_live_revision();
--> statement-breakpoint
CREATE TRIGGER project_live_revision_authority
AFTER INSERT OR UPDATE OR DELETE ON public.workflow_authority_versions
FOR EACH ROW EXECUTE FUNCTION public.bump_project_live_revision();
--> statement-breakpoint
CREATE TRIGGER project_live_revision_capability
AFTER INSERT OR UPDATE OR DELETE ON public.project_capabilities
FOR EACH ROW EXECUTE FUNCTION public.bump_project_live_revision();
