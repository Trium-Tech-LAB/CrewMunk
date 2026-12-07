-- A local edge must refer to its own plan revision. Earlier local qualification
-- could persist a historical self-reference; preserve that history but forbid its reuse.
WITH RECURSIVE affected(request_id,plan_revision,cause_request_id,cause_plan_revision) AS (
 SELECT d.request_id,d.plan_revision,d.request_id,d.plan_revision
 FROM workflow_dependencies d JOIN workflow_requests r ON r.id=d.request_id AND r.plan_revision=d.plan_revision
 WHERE d.request_id=d.target_request_id AND d.plan_revision<>d.target_plan_revision
 UNION
 SELECT d.request_id,d.plan_revision,a.cause_request_id,a.cause_plan_revision
 FROM workflow_dependencies d JOIN workflow_requests r ON r.id=d.request_id AND r.plan_revision=d.plan_revision
 JOIN affected a ON a.request_id=d.target_request_id AND a.plan_revision=d.target_plan_revision
)
INSERT INTO workflow_plan_invalidations(request_id,plan_revision,cause_request_id,cause_plan_revision)
SELECT * FROM affected ON CONFLICT DO NOTHING;
--> statement-breakpoint
UPDATE workflow_decisions d SET invalidated_at=COALESCE(d.invalidated_at,clock_timestamp())
WHERE EXISTS(SELECT 1 FROM workflow_requests r JOIN workflow_plan_invalidations i ON i.request_id=r.id AND i.plan_revision=r.plan_revision WHERE r.id=d.request_id);
--> statement-breakpoint
UPDATE workflow_requests r SET version=version+1,updated_at=clock_timestamp(),state='awaiting_decision'
WHERE EXISTS(SELECT 1 FROM workflow_plan_invalidations i WHERE i.request_id=r.id AND i.plan_revision=r.plan_revision AND i.cause_request_id=r.id);
