CREATE TYPE "public"."ai_purpose" AS ENUM('digest', 'gap_analysis', 'next_task', 'split', 'review');--> statement-breakpoint
CREATE TYPE "public"."ai_run_status" AS ENUM('ok', 'error', 'blocked_budget');--> statement-breakpoint
CREATE TYPE "public"."suggestion_kind" AS ENUM('create_task', 'update_task', 'move_task', 'add_criteria', 'split_task', 'note');--> statement-breakpoint
CREATE TYPE "public"."suggestion_origin" AS ENUM('digest', 'gap_analysis', 'next_task', 'split', 'review', 'brain_health');--> statement-breakpoint
CREATE TYPE "public"."suggestion_state" AS ENUM('pending', 'accepted', 'edited', 'dismissed');--> statement-breakpoint
CREATE TABLE "ai_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid,
	"purpose" "ai_purpose" NOT NULL,
	"model" text NOT NULL,
	"status" "ai_run_status" NOT NULL,
	"input_tokens" integer DEFAULT 0 NOT NULL,
	"output_tokens" integer DEFAULT 0 NOT NULL,
	"cache_read_tokens" integer DEFAULT 0 NOT NULL,
	"cache_write_tokens" integer DEFAULT 0 NOT NULL,
	"cost_usd" numeric(12, 6) DEFAULT '0' NOT NULL,
	"error" text,
	"project_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"actor_type" "actor_type" NOT NULL,
	"actor_id" text NOT NULL,
	"actor_name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_runs_cost_not_negative" CHECK ("ai_runs"."cost_usd" >= 0)
);
--> statement-breakpoint
CREATE TABLE "suggestions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid,
	"task_id" uuid,
	"task_version" integer,
	"kind" "suggestion_kind" NOT NULL,
	"origin" "suggestion_origin" NOT NULL,
	"rationale" text NOT NULL,
	"action" jsonb NOT NULL,
	"fingerprint" text NOT NULL,
	"state" "suggestion_state" DEFAULT 'pending' NOT NULL,
	"applied_action" jsonb,
	"result" jsonb,
	"ai_run_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	CONSTRAINT "suggestions_fingerprint_unique" UNIQUE("fingerprint"),
	CONSTRAINT "suggestions_resolved_at" CHECK (("suggestions"."state" = 'pending') = ("suggestions"."resolved_at" IS NULL)),
	CONSTRAINT "suggestions_task_version" CHECK ("suggestions"."task_id" IS NULL OR "suggestions"."task_version" IS NOT NULL)
);
--> statement-breakpoint
ALTER TABLE "activity" ADD COLUMN "suggestion_id" uuid;--> statement-breakpoint
ALTER TABLE "ai_runs" ADD CONSTRAINT "ai_runs_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "suggestions" ADD CONSTRAINT "suggestions_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "suggestions" ADD CONSTRAINT "suggestions_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "suggestions" ADD CONSTRAINT "suggestions_ai_run_id_ai_runs_id_fk" FOREIGN KEY ("ai_run_id") REFERENCES "public"."ai_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ai_runs_created_idx" ON "ai_runs" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "suggestions_state_created_idx" ON "suggestions" USING btree ("state","created_at");--> statement-breakpoint
CREATE INDEX "suggestions_project_state_idx" ON "suggestions" USING btree ("project_id","state");--> statement-breakpoint
CREATE INDEX "suggestions_task_idx" ON "suggestions" USING btree ("task_id");--> statement-breakpoint
ALTER TABLE "activity" ADD CONSTRAINT "activity_suggestion_id_suggestions_id_fk" FOREIGN KEY ("suggestion_id") REFERENCES "public"."suggestions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "activity_suggestion_idx" ON "activity" USING btree ("suggestion_id");