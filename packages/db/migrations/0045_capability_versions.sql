ALTER TABLE "workflow_authority_versions" ADD COLUMN "capability_version" bigint DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "workflow_authority_versions" ADD CONSTRAINT "workflow_capability_version_positive" CHECK ("workflow_authority_versions"."capability_version">0);--> statement-breakpoint
-- CI-04 / contract 2.6: every capability change moves the member's capability version, the E1
-- command's expected version. The authority generation still moves only for the E3 set, so a
-- workshop, document or access right leaves votes, designations and builds eligible.
CREATE OR REPLACE FUNCTION workflow_capability_authority() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
 pids uuid[] := '{}';
 uids text[] := '{}';
 relevant boolean[] := '{}';
 affected record;
 e3 text[] := ARRAY['project.read','project.submit_requests','project.manage_workflow','project.review_plans','project.manage_roles','project.admit_recipe','project.propose_pilot'];
BEGIN
 IF TG_OP='UPDATE' AND NEW IS NOT DISTINCT FROM OLD THEN RETURN NULL; END IF;
 IF TG_OP<>'INSERT' THEN
  pids := array_append(pids,OLD.project_id);
  uids := array_append(uids,OLD.user_id);
  relevant := array_append(relevant,OLD.capability=ANY(e3));
 END IF;
 IF TG_OP<>'DELETE' THEN
  pids := array_append(pids,NEW.project_id);
  uids := array_append(uids,NEW.user_id);
  relevant := array_append(relevant,NEW.capability=ANY(e3));
 END IF;
 FOR affected IN
  SELECT project_id,user_id,bool_or(e3_change) AS e3_change
  FROM unnest(pids,uids,relevant) AS pairs(project_id,user_id,e3_change)
  GROUP BY project_id,user_id ORDER BY project_id,user_id
 LOOP
  -- An E3 change locks the project as workflow_bump_authority does; E1/E2 rights stay off that
  -- lock (0013), and the live-revision trigger (0032) already took the project row before this
  -- one, so the order stays project, then version row. One row update per pair.
  IF affected.e3_change THEN PERFORM id FROM projects WHERE id=affected.project_id FOR UPDATE; END IF;
  INSERT INTO workflow_authority_versions(project_id,user_id,generation,capability_version)
  VALUES(affected.project_id,affected.user_id,1,1)
  ON CONFLICT(project_id,user_id) DO UPDATE SET
   capability_version=workflow_authority_versions.capability_version+1,
   generation=workflow_authority_versions.generation+CASE WHEN affected.e3_change THEN 1 ELSE 0 END;
 END LOOP;
 RETURN NULL;
END $$;
