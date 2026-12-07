CREATE TABLE "workflow_plan_invalidations" (
	"request_id" uuid NOT NULL,
	"plan_revision" integer NOT NULL,
	"cause_request_id" uuid NOT NULL,
	"cause_plan_revision" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workflow_plan_invalidations_request_id_plan_revision_cause_request_id_cause_plan_revision_pk" PRIMARY KEY("request_id","plan_revision","cause_request_id","cause_plan_revision")
);
--> statement-breakpoint
ALTER TABLE "workflow_plan_invalidations" ADD CONSTRAINT "workflow_plan_invalidations_request_id_plan_revision_workflow_plans_request_id_revision_fk" FOREIGN KEY ("request_id","plan_revision") REFERENCES "public"."workflow_plans"("request_id","revision") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_plan_invalidations" ADD CONSTRAINT "workflow_plan_invalidations_cause_request_id_cause_plan_revision_workflow_plans_request_id_revision_fk" FOREIGN KEY ("cause_request_id","cause_plan_revision") REFERENCES "public"."workflow_plans"("request_id","revision") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
-- Existing synthetic/local records may predate this guard. Retire only plans whose
-- referenced target changed AFTER their creation; an explicitly chosen historical
-- external reference is not silently remapped or rewritten.
WITH RECURSIVE affected(request_id,plan_revision,cause_request_id,cause_plan_revision) AS (
 SELECT d.request_id,d.plan_revision,target.id,target.plan_revision
 FROM workflow_dependencies d
 JOIN workflow_requests r ON r.id=d.request_id AND r.plan_revision=d.plan_revision
 JOIN workflow_plans p ON p.request_id=d.request_id AND p.revision=d.plan_revision
 JOIN workflow_requests target ON target.id=d.target_request_id AND target.project_id=r.project_id
 JOIN workflow_plans current_target ON current_target.request_id=target.id AND current_target.revision=target.plan_revision
 WHERE d.target_plan_revision<>target.plan_revision AND current_target.created_at>p.created_at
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
WHERE EXISTS(SELECT 1 FROM workflow_plan_invalidations i WHERE i.request_id=r.id AND i.plan_revision=r.plan_revision);
