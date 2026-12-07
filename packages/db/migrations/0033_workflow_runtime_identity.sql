CREATE TABLE "workflow_runtime_identity" (
	"singleton" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"instance_id" uuid NOT NULL,
	"state_root_sha256" text NOT NULL,
	CONSTRAINT "workflow_runtime_identity_singleton" CHECK ("workflow_runtime_identity"."singleton"),
	CONSTRAINT "workflow_runtime_identity_path_hash" CHECK ("workflow_runtime_identity"."state_root_sha256" ~ '^[0-9a-f]{64}$')
);
