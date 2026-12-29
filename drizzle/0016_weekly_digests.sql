CREATE TYPE "public"."digest_email_status" AS ENUM('pending', 'sent', 'failed', 'not_configured');--> statement-breakpoint
CREATE TYPE "public"."digest_status" AS ENUM('running', 'ok', 'error', 'blocked_budget', 'skipped');--> statement-breakpoint
CREATE TABLE "digests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid,
	"period_start" date NOT NULL,
	"status" "digest_status" NOT NULL,
	"content" jsonb,
	"stalled" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"stats" jsonb,
	"suggestions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"ai_run_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"cost_usd" numeric(12, 6) DEFAULT '0' NOT NULL,
	"error" text,
	"email_status" "digest_email_status",
	"emailed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "digests_project_period_unique" UNIQUE NULLS NOT DISTINCT("project_id","period_start"),
	CONSTRAINT "digests_period_monday" CHECK (extract(isodow from "digests"."period_start") = 1),
	CONSTRAINT "digests_cost_not_negative" CHECK ("digests"."cost_usd" >= 0)
);
--> statement-breakpoint
ALTER TABLE "digests" ADD CONSTRAINT "digests_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "digests_period_idx" ON "digests" USING btree ("period_start");