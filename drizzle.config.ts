import { defineConfig } from "drizzle-kit";

import { databaseUrl, loadLocalEnv } from "./src/server/db/env";

loadLocalEnv();

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/server/db/schema.ts",
  out: "./drizzle",
  dbCredentials: { url: databaseUrl() },
  strict: true,
  verbose: true,
});
