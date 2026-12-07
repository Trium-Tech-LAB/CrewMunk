-- Conservative project-wide invalidation also prevents source status ABA revival.
CREATE FUNCTION workshop_source_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE old_project uuid; new_project uuid; p record;
BEGIN
 IF TG_OP='UPDATE' AND to_jsonb(OLD) IS NOT DISTINCT FROM to_jsonb(NEW) THEN RETURN NULL; END IF;
 IF TG_OP<>'INSERT' THEN old_project:=OLD.project_id; END IF;
 IF TG_OP<>'DELETE' THEN new_project:=NEW.project_id; END IF;
 FOR p IN SELECT DISTINCT v.id FROM (VALUES(old_project),(new_project)) AS v(id) WHERE v.id IS NOT NULL ORDER BY v.id
 LOOP
  PERFORM id FROM projects WHERE id=p.id FOR UPDATE;
  UPDATE workshop_previews AS w SET invalidated_at=clock_timestamp()
  FROM workshop_conversations AS c
  WHERE w.conversation_id=c.id AND c.project_id=p.id AND w.invalidated_at IS NULL;
 END LOOP;
 RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER workshop_source_preview_invalidation AFTER INSERT OR UPDATE OR DELETE ON workshop_source_versions FOR EACH ROW EXECUTE FUNCTION workshop_source_changed();
