CREATE TYPE "public"."question_state" AS ENUM('open', 'partial', 'answered');--> statement-breakpoint
CREATE TABLE "decisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"decided_on" date,
	"date_text" text NOT NULL,
	"decision_md" text NOT NULL,
	"adr_md" text,
	"adr_links" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"position" integer NOT NULL,
	"line" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "questions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"ref" text NOT NULL,
	"number" integer NOT NULL,
	"group_title" text,
	"question_md" text NOT NULL,
	"who" text NOT NULL,
	"waiting_on" text[] DEFAULT '{}'::text[] NOT NULL,
	"context_md" text,
	"answer_md" text,
	"state" "question_state" NOT NULL,
	"position" integer NOT NULL,
	"line" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "questions_project_ref_key" UNIQUE("project_id","ref"),
	CONSTRAINT "questions_ref_format" CHECK ("questions"."ref" ~ '^P[0-9]+$')
);
--> statement-breakpoint
ALTER TABLE "plan_imports" ADD COLUMN "questions_path" text;--> statement-breakpoint
ALTER TABLE "plan_imports" ADD COLUMN "question_count" integer;--> statement-breakpoint
ALTER TABLE "plan_imports" ADD COLUMN "decisions_path" text;--> statement-breakpoint
ALTER TABLE "plan_imports" ADD COLUMN "decision_count" integer;--> statement-breakpoint
ALTER TABLE "decisions" ADD CONSTRAINT "decisions_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "questions" ADD CONSTRAINT "questions_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "decisions_project_position_idx" ON "decisions" USING btree ("project_id","position");--> statement-breakpoint
CREATE INDEX "questions_project_position_idx" ON "questions" USING btree ("project_id","position");