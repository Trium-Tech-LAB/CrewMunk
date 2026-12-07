-- The host maintenance command (apps/api/src/execution-maintenance-cli.ts) audits its drain and
-- its reopen of admissions, with the operator's actor, in the table the restore reconciliation
-- already audits into. They belong to no backup: backup_id may now be null, and only these two
-- types leave it so (a restore step still names its backup).
ALTER TABLE "restore_audit_events" DROP CONSTRAINT "restore_audit_event_type";--> statement-breakpoint
ALTER TABLE "restore_audit_events" ALTER COLUMN "backup_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "restore_audit_events" ADD CONSTRAINT "restore_audit_event_type" CHECK ("restore_audit_events"."type" in ('quarantine_entered','member_kept','member_removed','effect_observed','effect_not_sent','spend_acknowledged','resumed','admissions_drained','admissions_reopened'));--> statement-breakpoint
ALTER TABLE "restore_audit_events" ADD CONSTRAINT "restore_audit_event_backup" CHECK ("restore_audit_events"."backup_id" is not null or "restore_audit_events"."type" in ('admissions_drained','admissions_reopened'));
