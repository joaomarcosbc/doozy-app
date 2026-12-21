DROP INDEX "tasks_column_rank_idx";--> statement-breakpoint
CREATE UNIQUE INDEX "tasks_column_rank_idx" ON "tasks" USING btree ("column_id","rank");