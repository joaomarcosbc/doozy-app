CREATE TYPE "public"."ci_state" AS ENUM('pending', 'success', 'failure');--> statement-breakpoint
CREATE TYPE "public"."link_kind" AS ENUM('branch', 'pr', 'commit');--> statement-breakpoint
CREATE TABLE "commit_checks" (
	"repo" text NOT NULL,
	"sha" text NOT NULL,
	"key" text NOT NULL,
	"name" text NOT NULL,
	"state" "ci_state" NOT NULL,
	"event_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "commit_checks_repo_sha_key_pk" PRIMARY KEY("repo","sha","key")
);
--> statement-breakpoint
CREATE TABLE "task_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"task_id" uuid NOT NULL,
	"kind" "link_kind" NOT NULL,
	"repo" text NOT NULL,
	"ref" text NOT NULL,
	"url" text NOT NULL,
	"title" text,
	"state" text,
	"head_sha" text,
	"moves_card" boolean DEFAULT false NOT NULL,
	"event_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_links_task_kind_repo_ref_unique" UNIQUE("task_id","kind","repo","ref")
);
--> statement-breakpoint
ALTER TABLE "task_links" ADD CONSTRAINT "task_links_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "commit_checks_updated_idx" ON "commit_checks" USING btree ("updated_at");--> statement-breakpoint
CREATE INDEX "task_links_repo_head_idx" ON "task_links" USING btree ("repo","head_sha");