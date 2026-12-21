import type { VercelConfig } from "@vercel/config/v1";

// Migrations run in the build step (src/server/db/migrate-deploy.ts decides when it's safe), so a
// deploy never ships code ahead of its schema and there's no manual step to forget.
export const config: VercelConfig = {
  framework: "nextjs",
  installCommand: "pnpm install --frozen-lockfile",
  buildCommand: "pnpm db:migrate:deploy && pnpm build",
};
