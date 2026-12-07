-- E3 authority is independent of E1 access administration and E2 workshop consent.
CREATE OR REPLACE FUNCTION workflow_capability_authority() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
 projects uuid[] := '{}';
 users text[] := '{}';
 affected record;
 relevant text[] := ARRAY['project.read','project.submit_requests','project.manage_workflow','project.review_plans','project.manage_roles','project.admit_recipe'];
BEGIN
 IF TG_OP='UPDATE' AND NEW IS NOT DISTINCT FROM OLD THEN RETURN NULL; END IF;
 IF TG_OP<>'INSERT' THEN
  IF OLD.capability=ANY(relevant) THEN
   projects := array_append(projects,OLD.project_id);
   users := array_append(users,OLD.user_id);
  END IF;
 END IF;
 IF TG_OP<>'DELETE' THEN
  IF NEW.capability=ANY(relevant) THEN
   projects := array_append(projects,NEW.project_id);
   users := array_append(users,NEW.user_id);
  END IF;
 END IF;
 FOR affected IN
  SELECT DISTINCT project_id,user_id FROM unnest(projects,users) AS pairs(project_id,user_id)
  ORDER BY project_id,user_id
 LOOP
  PERFORM workflow_bump_authority(affected.project_id,affected.user_id);
 END LOOP;
 RETURN NULL;
END $$;
