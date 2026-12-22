CREATE TABLE "repo_commits" (
	"repo" text NOT NULL,
	"sha" text NOT NULL,
	"message" text NOT NULL,
	"author_name" text,
	"author_login" text,
	"url" text NOT NULL,
	"committed_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "repo_commits_repo_sha_pk" PRIMARY KEY("repo","sha")
);
--> statement-breakpoint
CREATE TABLE "repo_deployments" (
	"repo" text NOT NULL,
	"environment" text NOT NULL,
	"deployment_id" bigint NOT NULL,
	"sha" text NOT NULL,
	"ref" text,
	"state" text NOT NULL,
	"description" text,
	"url" text,
	"log_url" text,
	"deployed_at" timestamp with time zone NOT NULL,
	"status_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "repo_deployments_repo_environment_pk" PRIMARY KEY("repo","environment")
);
--> statement-breakpoint
CREATE TABLE "repo_pull_requests" (
	"repo" text NOT NULL,
	"number" integer NOT NULL,
	"title" text NOT NULL,
	"url" text NOT NULL,
	"state" text NOT NULL,
	"draft" boolean DEFAULT false NOT NULL,
	"head_sha" text,
	"head_ref" text,
	"author_login" text,
	"opened_at" timestamp with time zone,
	"closed_at" timestamp with time zone,
	"event_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "repo_pull_requests_repo_number_pk" PRIMARY KEY("repo","number"),
	CONSTRAINT "repo_pull_requests_state" CHECK ("repo_pull_requests"."state" in ('open', 'closed', 'merged'))
);
--> statement-breakpoint
CREATE TABLE "repo_syncs" (
	"repo" text PRIMARY KEY NOT NULL,
	"attempted_at" timestamp with time zone NOT NULL,
	"synced_at" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX "repo_commits_repo_committed_idx" ON "repo_commits" USING btree ("repo","committed_at");--> statement-breakpoint
CREATE INDEX "repo_pull_requests_repo_state_idx" ON "repo_pull_requests" USING btree ("repo","state");