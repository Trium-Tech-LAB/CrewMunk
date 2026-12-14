-- P3 lot F2: a schedule may also be a scheduled read: its words are posted as its owner's own
-- message and Iris answers them; a run keeps why Iris did not answer. Nothing is backfilled.
-- No down migration: rollback is the pre-upgrade backup.
ALTER TABLE "chat_schedules" DROP CONSTRAINT "chat_schedules_kind";--> statement-breakpoint
ALTER TABLE "chat_schedule_runs" ADD COLUMN "iris_refusal" text;--> statement-breakpoint
ALTER TABLE "chat_schedule_runs" ADD CONSTRAINT "chat_schedule_runs_refusal" CHECK ("chat_schedule_runs"."iris_refusal" IS NULL OR ("chat_schedule_runs"."outcome" = 'posted' AND "chat_schedule_runs"."iris_refusal" ~ '^[A-Z_]{1,32}$'));--> statement-breakpoint
ALTER TABLE "chat_schedules" ADD CONSTRAINT "chat_schedules_kind" CHECK ("chat_schedules"."kind" in ('reminder', 'read'));
