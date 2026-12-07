-- D10 review (M2, M3). Upgrade: sessions opened before 0049 carry no second-factor proof, so an
-- MFA instance refuses them; existing accounts enrol only with an operator code (staging:accounts
-- reset-2fa). No down migration: rollback is the pre-upgrade backup.
CREATE TABLE "second_factor_enrolments" (
	"user_id" text PRIMARY KEY NOT NULL,
	"token_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"redeemed_session_id" text
);
--> statement-breakpoint
ALTER TABLE "session" ADD COLUMN "second_factor_at" timestamp;--> statement-breakpoint
ALTER TABLE "second_factor_enrolments" ADD CONSTRAINT "second_factor_enrolments_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;