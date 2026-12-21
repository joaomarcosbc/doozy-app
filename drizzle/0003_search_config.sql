-- Search (T1.7, PRD RF-13): Portuguese full-text search that ignores accents, so "migracao"
-- finds "Migração". `doozy_pt` is the built-in `portuguese` configuration with `unaccent` before
-- the stemmer. The generated `search_vector` columns below use it; they're not in the Drizzle
-- schema (see CLAUDE.md, Database).
CREATE EXTENSION IF NOT EXISTS unaccent;--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_ts_config WHERE cfgname = 'doozy_pt') THEN
    CREATE TEXT SEARCH CONFIGURATION doozy_pt (COPY = pg_catalog.portuguese);
    ALTER TEXT SEARCH CONFIGURATION doozy_pt
      ALTER MAPPING FOR hword, hword_part, word WITH unaccent, portuguese_stem;
  END IF;
END
$$;
--> statement-breakpoint
-- Kept out of the Drizzle schema on purpose: `select()` of a card shouldn't carry its vector into
-- the app, the API or MCP. drizzle-kit diffs against its own snapshot, so it leaves these alone.
-- Title weighs more than the description.
ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "search_vector" tsvector GENERATED ALWAYS AS (
  setweight(to_tsvector('doozy_pt'::regconfig, coalesce("title", '')), 'A') ||
  setweight(to_tsvector('doozy_pt'::regconfig, coalesce("description_md", '')), 'B')
) STORED;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "tasks_search_idx" ON "tasks" USING gin ("search_vector");--> statement-breakpoint
ALTER TABLE "comments" ADD COLUMN IF NOT EXISTS "search_vector" tsvector GENERATED ALWAYS AS (
  to_tsvector('doozy_pt'::regconfig, coalesce("body_md", ''))
) STORED;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "comments_search_idx" ON "comments" USING gin ("search_vector");
