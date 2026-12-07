CREATE TABLE "workflow_mutations" (
	"request_id" uuid NOT NULL,
	"actor_id" text NOT NULL,
	"request_key" uuid NOT NULL,
	"fingerprint" text NOT NULL,
	CONSTRAINT "workflow_mutations_request_id_actor_id_request_key_pk" PRIMARY KEY("request_id","actor_id","request_key")
);
--> statement-breakpoint
ALTER TABLE "workflow_mutations" ADD CONSTRAINT "workflow_mutations_request_id_workflow_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."workflow_requests"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_mutations" ADD CONSTRAINT "workflow_mutations_actor_id_user_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;