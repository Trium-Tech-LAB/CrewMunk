-- D17. Upgrade: no `instance_mode` row means team, and every existing plan keeps
-- `solo_decision` false (fail closed), so D16 still governs it. Solo startup inserts `solo` on its
-- own database only. No down migration: rollback is the pre-upgrade backup.
CREATE TABLE "instance_mode" (
	"singleton" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"mode" text NOT NULL,
	CONSTRAINT "instance_mode_singleton" CHECK ("instance_mode"."singleton"),
	CONSTRAINT "instance_mode_value" CHECK ("instance_mode"."mode" in ('solo','team'))
);
--> statement-breakpoint
ALTER TABLE "workflow_plans" ADD COLUMN "solo_decision" boolean DEFAULT false NOT NULL;