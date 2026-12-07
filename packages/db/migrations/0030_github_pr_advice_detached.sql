CREATE TABLE "github_pr_advice_detached" (
	"id" uuid PRIMARY KEY NOT NULL,
	"repository_id" text NOT NULL,
	"pull_id" text,
	"pull_number" text,
	"head_sha" text,
	"body_sha256" text NOT NULL,
	"sending_author_id" text,
	"detached_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reconciled_at" timestamp with time zone,
	"review_id" text,
	"receipt_sha256" text,
	"operator_id" text,
	CONSTRAINT "github_pr_advice_detached_reconciliation" CHECK (("github_pr_advice_detached"."reconciled_at" IS NULL)=("github_pr_advice_detached"."review_id" IS NULL)
    AND ("github_pr_advice_detached"."reconciled_at" IS NULL)=("github_pr_advice_detached"."receipt_sha256" IS NULL)
    AND ("github_pr_advice_detached"."reconciled_at" IS NULL)=("github_pr_advice_detached"."operator_id" IS NULL)),
	CONSTRAINT "github_pr_advice_detached_operator_id_length" CHECK ("github_pr_advice_detached"."operator_id" IS NULL OR char_length("github_pr_advice_detached"."operator_id") BETWEEN 1 AND 128)
);
--> statement-breakpoint
ALTER TABLE "github_pr_advice" ADD COLUMN "sending_author_id" text;--> statement-breakpoint
ALTER TABLE "github_pr_advice" ADD CONSTRAINT "github_pr_advice_sending_author_id_numeric" CHECK ("github_pr_advice"."sending_author_id" IS NULL OR "github_pr_advice"."sending_author_id" ~ '^[1-9][0-9]{0,19}$');
--> statement-breakpoint
CREATE FUNCTION public.detach_sending_github_pr_advice() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  INSERT INTO public.github_pr_advice_detached (
    id, repository_id, pull_id, pull_number, head_sha, body_sha256, sending_author_id
  ) VALUES (
    OLD.id,
    OLD.repository_id,
    OLD.version ->> 'pullId',
    OLD.version ->> 'number',
    OLD.version ->> 'headSha',
    encode(sha256(convert_to(OLD.body,'UTF8')),'hex'),
    OLD.sending_author_id
  ) ON CONFLICT (id) DO NOTHING;
  RETURN OLD;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER github_pr_advice_detach_sending BEFORE DELETE ON public.github_pr_advice
FOR EACH ROW WHEN (OLD.status = 'sending')
EXECUTE FUNCTION public.detach_sending_github_pr_advice();
