CREATE TABLE "execution_maintenance" (
	"singleton" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"draining" boolean DEFAULT false NOT NULL,
	CONSTRAINT "execution_maintenance_singleton" CHECK ("execution_maintenance"."singleton")
);

--> statement-breakpoint
INSERT INTO "execution_maintenance" DEFAULT VALUES;
