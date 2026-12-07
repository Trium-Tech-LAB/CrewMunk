ALTER TABLE "workshop_messages" DROP CONSTRAINT "workshop_messages_role_fields";--> statement-breakpoint
ALTER TABLE "workshop_messages" ADD CONSTRAINT "workshop_messages_role_fields" CHECK (("workshop_messages"."role" = 'user' AND "workshop_messages"."request_key" IS NOT NULL AND "workshop_messages"."request_payload_hash" IS NOT NULL AND "workshop_messages"."request_payload_hash" ~ '^[0-9a-f]{64}$' AND "workshop_messages"."attempt_id" IS NULL AND "workshop_messages"."provenance" IS NULL AND octet_length("workshop_messages"."text") <= 32768) OR ("workshop_messages"."role" = 'assistant' AND "workshop_messages"."request_key" IS NULL AND "workshop_messages"."request_payload_hash" IS NULL AND "workshop_messages"."attempt_id" IS NOT NULL AND "workshop_messages"."provenance" IS NOT NULL AND jsonb_typeof("workshop_messages"."provenance") = 'object' AND octet_length("workshop_messages"."text") <= 16384));--> statement-breakpoint
-- Custom forward SQL: immutable snapshots and content metadata; no E1 history rewrite.
CREATE FUNCTION workshop_guard_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF (to_jsonb(NEW) - TG_ARGV) IS DISTINCT FROM (to_jsonb(OLD) - TG_ARGV) THEN
  RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Immutable workshop metadata';
 END IF;
 IF TG_TABLE_NAME='workshop_attachments' AND OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at THEN
  RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Revocation is irreversible';
 END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER workshop_conversations_immutable BEFORE UPDATE ON workshop_conversations FOR EACH ROW EXECUTE FUNCTION workshop_guard_immutable('title','revision','updated_at');
--> statement-breakpoint
CREATE TRIGGER workshop_attachments_immutable BEFORE UPDATE ON workshop_attachments FOR EACH ROW EXECUTE FUNCTION workshop_guard_immutable('revoked_at');
--> statement-breakpoint
CREATE TRIGGER workshop_sources_immutable BEFORE UPDATE ON workshop_source_versions FOR EACH ROW EXECUTE FUNCTION workshop_guard_immutable('status');
--> statement-breakpoint
CREATE TRIGGER workshop_previews_immutable BEFORE UPDATE ON workshop_previews FOR EACH ROW EXECUTE FUNCTION workshop_guard_immutable('confirmed_at','confirmed_session_id','invalidated_at');
--> statement-breakpoint
CREATE FUNCTION workshop_guard_criteria() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF jsonb_typeof(NEW.criteria) <> 'array' OR jsonb_array_length(NEW.criteria)>20 THEN
  RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Invalid workshop criteria';
 END IF;
 IF EXISTS (SELECT 1 FROM jsonb_array_elements(NEW.criteria) AS e(value) WHERE jsonb_typeof(value)<>'string' OR octet_length(value #>> '{}') NOT BETWEEN 1 AND 1024) THEN
  RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Invalid workshop criterion';
 END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER workshop_drafts_criteria_guard BEFORE INSERT OR UPDATE ON workshop_drafts FOR EACH ROW EXECUTE FUNCTION workshop_guard_criteria();
--> statement-breakpoint
-- Generation rows deliberately have no FK to removable memberships.
CREATE FUNCTION workshop_bump_access(p uuid,u text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
 PERFORM id FROM projects WHERE id=p FOR UPDATE;
 INSERT INTO workshop_access_versions(project_id,user_id,generation) VALUES(p,u,1)
 ON CONFLICT(project_id,user_id) DO UPDATE SET generation=workshop_access_versions.generation+1;
END $$;
--> statement-breakpoint
CREATE FUNCTION workshop_access_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE old_p uuid; new_p uuid; old_u text; new_u text; old_org uuid; new_org uuid; pair record;
BEGIN
 IF TG_OP='UPDATE' AND to_jsonb(OLD) IS NOT DISTINCT FROM to_jsonb(NEW) THEN RETURN NULL; END IF;
 IF TG_TABLE_NAME='organization_memberships' THEN
  IF TG_OP<>'INSERT' THEN old_org:=OLD.organization_id; old_u:=OLD.user_id; END IF;
  IF TG_OP<>'DELETE' THEN new_org:=NEW.organization_id; new_u:=NEW.user_id; END IF;
  IF TG_OP='UPDATE' AND old_org=new_org AND old_u=new_u THEN RETURN NULL; END IF;
  -- Acquire all affected project locks in a stable order before changing any generation.
  FOR pair IN SELECT DISTINCT p.id AS p,pm.user_id AS u FROM projects p JOIN project_memberships pm ON pm.project_id=p.id
   WHERE (p.organization_id=old_org AND pm.user_id=old_u) OR (p.organization_id=new_org AND pm.user_id=new_u) ORDER BY p.id,pm.user_id
  LOOP PERFORM id FROM projects WHERE id=pair.p FOR UPDATE; END LOOP;
  FOR pair IN SELECT DISTINCT p.id AS p,pm.user_id AS u FROM projects p JOIN project_memberships pm ON pm.project_id=p.id
   WHERE (p.organization_id=old_org AND pm.user_id=old_u) OR (p.organization_id=new_org AND pm.user_id=new_u) ORDER BY p.id,pm.user_id
  LOOP PERFORM workshop_bump_access(pair.p,pair.u); END LOOP;
 ELSE
  IF TG_OP<>'INSERT' THEN old_p:=OLD.project_id; old_u:=OLD.user_id; END IF;
  IF TG_OP<>'DELETE' THEN new_p:=NEW.project_id; new_u:=NEW.user_id; END IF;
  IF TG_TABLE_NAME='project_capabilities' THEN
   IF TG_OP<>'INSERT' AND OLD.capability NOT IN ('project.read','project.use_workshop') THEN old_p:=NULL; END IF;
   IF TG_OP<>'DELETE' AND NEW.capability NOT IN ('project.read','project.use_workshop') THEN new_p:=NULL; END IF;
   IF TG_OP='UPDATE' AND OLD.capability=NEW.capability AND OLD.project_id=NEW.project_id AND OLD.user_id=NEW.user_id THEN RETURN NULL; END IF;
  ELSIF TG_OP='UPDATE' AND old_p=new_p AND old_u=new_u THEN RETURN NULL;
  END IF;
  FOR pair IN SELECT DISTINCT v.p,v.u FROM (VALUES(old_p,old_u),(new_p,new_u)) AS v(p,u) WHERE v.p IS NOT NULL ORDER BY v.p,v.u
  LOOP PERFORM workshop_bump_access(pair.p,pair.u); END LOOP;
 END IF;
 RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER workshop_project_membership_generation AFTER INSERT OR UPDATE OR DELETE ON project_memberships FOR EACH ROW EXECUTE FUNCTION workshop_access_changed();
--> statement-breakpoint
CREATE TRIGGER workshop_project_capability_generation AFTER INSERT OR UPDATE OR DELETE ON project_capabilities FOR EACH ROW EXECUTE FUNCTION workshop_access_changed();
--> statement-breakpoint
CREATE TRIGGER workshop_organization_membership_generation AFTER INSERT OR UPDATE OR DELETE ON organization_memberships FOR EACH ROW EXECUTE FUNCTION workshop_access_changed();
--> statement-breakpoint
INSERT INTO workshop_access_versions(project_id,user_id,generation)
SELECT project_id,user_id,1 FROM project_memberships ON CONFLICT DO NOTHING;
