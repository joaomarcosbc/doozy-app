import type { VercelConfig } from "@vercel/config/v1";

// Migrations run in the build step (src/server/db/migrate-deploy.ts decides when it's safe), so a
// deploy never ships code ahead of its schema and there's no manual step to forget.
export const config: VercelConfig = {
  framework: "nextjs",
  installCommand: "pnpm install --frozen-lockfile",
  buildCommand: "pnpm db:migrate:deploy && pnpm build",
  // GitHub doesn't retry failed webhook deliveries; this asks it to (T2.8). A `path` target with
  // CRON_SECRET: a private `function` target needs the build output path of a Next.js route, which
  // we can't confirm without building on Vercel. Every 15 minutes works on every plan.
  schedules: {
    "github-redeliver": { schedule: "*/15 * * * *", path: "/api/github/redeliver" },
    // Brain health (T3.2), once a day before João's morning; same `path` + CRON_SECRET pattern.
    "brain-health": {
      schedule: "0 6 * * *",
      timezone: "America/Sao_Paulo",
      path: "/api/brain-health",
    },
    // The criteria reviewer's queue (T3.6): what the webhook's `after()` didn't finish.
    "pr-reviews": { schedule: "*/15 * * * *", path: "/api/reviews/run" },
    // The weekly digest (T3.3, RF-44): Monday from 08:00 in São Paulo, every 15 minutes until
    // 10:45. The first call makes the digests; each later one finishes what a time budget or a
    // dead run left, then e-mails the week once, and is a no-op after that. Same `path` +
    // CRON_SECRET pattern as above.
    "weekly-digest": {
      schedule: "*/15 8-10 * * 1",
      timezone: "America/Sao_Paulo",
      path: "/api/digests/run",
    },
  },
};
