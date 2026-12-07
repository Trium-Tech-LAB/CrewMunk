-- A consciously transmitted snapshot remains referenced by its request/revisions.
-- Only its already consumed precommit consent is retired; no rights or shared bytes change.
UPDATE workflow_submission_previews p
SET invalidated_at=COALESCE(p.invalidated_at,clock_timestamp())
WHERE EXISTS(SELECT 1 FROM workflow_requests r WHERE r.source_preview_id=p.id);
