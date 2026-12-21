import { existsSync } from "node:fs";

/** Local docker-compose database (not a secret; see docker-compose.yml). */
export const LOCAL_DATABASE_URL = "postgres://doozy:doozy@127.0.0.1:55432/doozy";

/**
 * Loads `.env.local` then `.env` for scripts that run outside Next.js (drizzle-kit, migrate, seed).
 * Next.js loads them itself. Variables already set in the environment win.
 */
export function loadLocalEnv() {
  for (const file of [".env.local", ".env"]) {
    if (existsSync(file)) process.loadEnvFile(file);
  }
}

export function databaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (url) return url;
  if (process.env.NODE_ENV === "production") throw new Error("DATABASE_URL is not set");
  return LOCAL_DATABASE_URL;
}
