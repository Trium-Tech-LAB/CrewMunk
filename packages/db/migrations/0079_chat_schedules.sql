-- P3 lot F1 (NOD_FEATURE_GAP §2.2, D39 item 7): a person's own reminders in a project, and one row
-- per occurrence so a due time is posted at most once. A reminder posts a message with the new role
-- 'schedule' into its owner's main thread; Chat messages stay append-only. Nothing is backfilled.
-- No down migration: rollback is the pre-upgrade backup.
CREATE TABLE "chat_schedule_runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"schedule_id" uuid NOT NULL,
	"due_at" timestamp with time zone NOT NULL,
	"outcome" text NOT NULL,
	"reason" text,
	"message_id" uuid,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "chat_schedule_runs_outcome" CHECK (("chat_schedule_runs"."outcome" = 'posted' AND "chat_schedule_runs"."message_id" IS NOT NULL AND "chat_schedule_runs"."reason" IS NULL) OR ("chat_schedule_runs"."outcome" = 'skipped' AND "chat_schedule_runs"."message_id" IS NULL AND "chat_schedule_runs"."reason" in ('access_lost','thread_full')))
);
--> statement-breakpoint
CREATE TABLE "chat_schedules" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"owner_id" text NOT NULL,
	"kind" text NOT NULL,
	"text" text NOT NULL,
	"cadence" jsonb NOT NULL,
	"time_zone" text NOT NULL,
	"state" text NOT NULL,
	"paused_reason" text,
	"next_run_at" timestamp with time zone,
	"last_run_at" timestamp with time zone,
	"create_request_key" uuid NOT NULL,
	"create_payload_hash" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "chat_schedules_kind" CHECK ("chat_schedules"."kind" = 'reminder'),
	CONSTRAINT "chat_schedules_text" CHECK (octet_length("chat_schedules"."text") between 1 and 2000),
	CONSTRAINT "chat_schedules_zone" CHECK (char_length("chat_schedules"."time_zone") between 1 and 64),
	CONSTRAINT "chat_schedules_state" CHECK (("chat_schedules"."state" = 'active' AND "chat_schedules"."next_run_at" IS NOT NULL AND "chat_schedules"."paused_reason" IS NULL) OR ("chat_schedules"."state" = 'paused' AND "chat_schedules"."next_run_at" IS NULL AND ("chat_schedules"."paused_reason" IS NULL OR "chat_schedules"."paused_reason" = 'access_lost')) OR ("chat_schedules"."state" = 'ended' AND "chat_schedules"."next_run_at" IS NULL AND "chat_schedules"."paused_reason" IS NULL)),
	CONSTRAINT "chat_schedules_hash" CHECK ("chat_schedules"."create_payload_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
ALTER TABLE "chat_messages" DROP CONSTRAINT "chat_messages_role";--> statement-breakpoint
ALTER TABLE "chat_schedule_runs" ADD CONSTRAINT "chat_schedule_runs_schedule_id_chat_schedules_id_fk" FOREIGN KEY ("schedule_id") REFERENCES "public"."chat_schedules"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_schedule_runs" ADD CONSTRAINT "chat_schedule_runs_message_id_chat_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."chat_messages"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_schedules" ADD CONSTRAINT "chat_schedules_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_schedules" ADD CONSTRAINT "chat_schedules_owner_id_user_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "chat_schedule_runs_due_unique" ON "chat_schedule_runs" USING btree ("schedule_id","due_at");--> statement-breakpoint
CREATE UNIQUE INDEX "chat_schedule_runs_message_unique" ON "chat_schedule_runs" USING btree ("message_id");--> statement-breakpoint
CREATE INDEX "chat_schedules_owner_idx" ON "chat_schedules" USING btree ("project_id","owner_id","created_at","id");--> statement-breakpoint
CREATE INDEX "chat_schedules_due_idx" ON "chat_schedules" USING btree ("next_run_at") WHERE "chat_schedules"."state" = 'active';--> statement-breakpoint
CREATE UNIQUE INDEX "chat_schedules_request_unique" ON "chat_schedules" USING btree ("project_id","owner_id","create_request_key");--> statement-breakpoint
ALTER TABLE "chat_messages" ADD CONSTRAINT "chat_messages_role" CHECK ("chat_messages"."role" in ('user','iris','schedule'));