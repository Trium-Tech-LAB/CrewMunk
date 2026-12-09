-- E10 lot 2 (PROJECT_MEMORY_PLAN.md §2): the reference search and the conventions register read
-- one project's document events; without this index each search scanned every project's events.
CREATE INDEX "workflow_document_event_project" ON "workflow_document_events" USING btree ("project_id","request_id","version");
