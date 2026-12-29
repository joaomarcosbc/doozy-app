ALTER TABLE "suggestions" DROP CONSTRAINT "suggestions_fingerprint_unique";--> statement-breakpoint
ALTER TABLE "suggestions" DROP CONSTRAINT "suggestions_task_id_tasks_id_fk";
--> statement-breakpoint
ALTER TABLE "suggestions" ADD CONSTRAINT "suggestions_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "suggestions_fingerprint_open_unique" ON "suggestions" USING btree ("fingerprint") WHERE "suggestions"."state" IN ('pending', 'dismissed');