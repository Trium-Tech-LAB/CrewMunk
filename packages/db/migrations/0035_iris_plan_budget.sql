ALTER TABLE "workflow_plans" ADD COLUMN "delegated_session_id" text;--> statement-breakpoint
ALTER TABLE "workflow_plans" ADD COLUMN "delegated_generation" bigint;--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD COLUMN "budget_reserved_cents" integer;--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD COLUMN "budget_spent_cents" integer;--> statement-breakpoint
ALTER TABLE "workflow_plans" ADD CONSTRAINT "workflow_plan_delegation" CHECK (("workflow_plans"."delegated_session_id" is null)=("workflow_plans"."delegated_generation" is null) and "workflow_plans"."delegated_generation">=0);--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_run_budget" CHECK ("workflow_runs"."budget_reserved_cents">=0 and "workflow_runs"."budget_spent_cents">=0 and ("workflow_runs"."budget_spent_cents" is null or "workflow_runs"."budget_reserved_cents" is not null));