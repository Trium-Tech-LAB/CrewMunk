ALTER TABLE "workflow_authority_versions" ADD COLUMN "plan_author_generation" bigint DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "workflow_authority_versions" ADD COLUMN "reviewer_generation" bigint DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "workflow_authority_versions" ADD CONSTRAINT "workflow_plan_author_generation_positive" CHECK ("workflow_authority_versions"."plan_author_generation">0);--> statement-breakpoint
ALTER TABLE "workflow_authority_versions" ADD CONSTRAINT "workflow_reviewer_generation_positive" CHECK ("workflow_authority_versions"."reviewer_generation">0);--> statement-breakpoint
-- CI-04: the authority generation moves for every E3 right, so a grant of an unrelated right
-- (project.propose_pilot) voided every vote of a plan whose author received it. A plan decision
-- now binds per-role generations: the author's moves only with project.manage_workflow, a voter's
-- or question recipient's only with project.review_plans, both with project.read and with any
-- project or organization membership change. Existing rows start at their current generation, so
-- recorded votes and approval bases stay valid across the migration.
UPDATE "workflow_authority_versions" SET plan_author_generation=generation,reviewer_generation=generation;--> statement-breakpoint
CREATE OR REPLACE FUNCTION workflow_bump_authority(p uuid,u text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
 PERFORM id FROM projects WHERE id=p FOR UPDATE;
 INSERT INTO workflow_authority_versions(project_id,user_id,generation) VALUES(p,u,1)
 ON CONFLICT(project_id,user_id) DO UPDATE SET generation=workflow_authority_versions.generation+1,
  plan_author_generation=workflow_authority_versions.plan_author_generation+1,
  reviewer_generation=workflow_authority_versions.reviewer_generation+1;
END $$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION workflow_capability_authority() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
 pids uuid[] := '{}';
 uids text[] := '{}';
 caps text[] := '{}';
 affected record;
 e3 text[] := ARRAY['project.read','project.submit_requests','project.manage_workflow','project.review_plans','project.manage_roles','project.admit_recipe','project.propose_pilot'];
BEGIN
 IF TG_OP='UPDATE' AND NEW IS NOT DISTINCT FROM OLD THEN RETURN NULL; END IF;
 IF TG_OP<>'INSERT' THEN
  pids := array_append(pids,OLD.project_id);
  uids := array_append(uids,OLD.user_id);
  caps := array_append(caps,OLD.capability);
 END IF;
 IF TG_OP<>'DELETE' THEN
  pids := array_append(pids,NEW.project_id);
  uids := array_append(uids,NEW.user_id);
  caps := array_append(caps,NEW.capability);
 END IF;
 FOR affected IN
  SELECT project_id,user_id,bool_or(capability=ANY(e3)) AS e3_change,
   bool_or(capability IN ('project.read','project.manage_workflow')) AS author_change,
   bool_or(capability IN ('project.read','project.review_plans')) AS reviewer_change
  FROM unnest(pids,uids,caps) AS pairs(project_id,user_id,capability)
  GROUP BY project_id,user_id ORDER BY project_id,user_id
 LOOP
  -- Same lock order as 0045: an E3 change takes the project row before the version row.
  IF affected.e3_change THEN PERFORM id FROM projects WHERE id=affected.project_id FOR UPDATE; END IF;
  INSERT INTO workflow_authority_versions(project_id,user_id,generation,capability_version)
  VALUES(affected.project_id,affected.user_id,1,1)
  ON CONFLICT(project_id,user_id) DO UPDATE SET
   capability_version=workflow_authority_versions.capability_version+1,
   generation=workflow_authority_versions.generation+CASE WHEN affected.e3_change THEN 1 ELSE 0 END,
   plan_author_generation=workflow_authority_versions.plan_author_generation+CASE WHEN affected.author_change THEN 1 ELSE 0 END,
   reviewer_generation=workflow_authority_versions.reviewer_generation+CASE WHEN affected.reviewer_change THEN 1 ELSE 0 END;
 END LOOP;
 RETURN NULL;
END $$;
