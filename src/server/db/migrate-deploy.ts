/**
 * Build-time migration step on Vercel (`pnpm db:migrate:deploy`, see vercel.ts).
 * - production: always migrates the production database.
 * - preview: migrates only when the deployment has its own database branch
 *   (`PREVIEW_DATABASE_BRANCHING=1`, set in Preview when Neon branching is on). Without a branch,
 *   a preview would apply a PR's migrations to production before the merge, so it skips.
 * - anything else (local, CI): skips; use `pnpm db:migrate`.
 * A failed migration fails the build, so the deploy never goes live with the wrong schema.
 */
import { databaseUrl } from "./env";
import { isMainModule, runMigrations } from "./migrate";

export function shouldMigrate(env: Record<string, string | undefined>): {
  migrate: boolean;
  reason: string;
} {
  if (env.VERCEL_ENV === "production") return { migrate: true, reason: "production deploy" };
  if (env.VERCEL_ENV === "preview") {
    return env.PREVIEW_DATABASE_BRANCHING === "1"
      ? { migrate: true, reason: "preview deploy with its own database branch" }
      : { migrate: false, reason: "preview without its own database branch" };
  }
  return { migrate: false, reason: "not a Vercel deploy (run pnpm db:migrate)" };
}

if (isMainModule(import.meta.url)) {
  const decision = shouldMigrate(process.env);
  if (!decision.migrate) {
    console.log(`Skipping migrations: ${decision.reason}.`);
  } else {
    const url = process.env.DATABASE_URL_UNPOOLED || databaseUrl();
    console.log(`Applying migrations (${decision.reason}) to ${new URL(url).host}…`);
    runMigrations(url)
      .then(() => console.log("Migrations applied."))
      .catch((error) => {
        console.error("Migration failed:", error);
        process.exit(1);
      });
  }
}
