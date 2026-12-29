CREATE TABLE "brain_health_inputs" (
	"project_id" uuid PRIMARY KEY NOT NULL,
	"files" jsonb,
	"adrs" jsonb,
	"adr_dir" text,
	"files_source" "brain_source",
	"files_repo" text,
	"files_checked_at" timestamp with time zone,
	"branches_repo" text,
	"default_branch" text,
	"branches" jsonb,
	"branches_complete" boolean DEFAULT true NOT NULL,
	"branches_checked_at" timestamp with time zone,
	"attempted_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "brain_health_runs" (
	"project_id" uuid PRIMARY KEY NOT NULL,
	"trigger" text NOT NULL,
	"results" jsonb NOT NULL,
	"errors" integer NOT NULL,
	"warnings" integer NOT NULL,
	"suggestions_created" integer NOT NULL,
	"ran_at" timestamp with time zone NOT NULL,
	CONSTRAINT "brain_health_runs_trigger" CHECK ("brain_health_runs"."trigger" in ('import', 'schedule', 'manual'))
);
--> statement-breakpoint
ALTER TABLE "brain_health_inputs" ADD CONSTRAINT "brain_health_inputs_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "brain_health_runs" ADD CONSTRAINT "brain_health_runs_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;