import { existsSync } from "node:fs";

/**
 * Loads `.env.local` then `.env` for scripts that run outside Next.js (drizzle-kit, migrate, seed).
 * Next.js loads them itself; never import this from app code. Variables already set win.
 */
export function loadLocalEnv() {
  for (const file of [".env.local", ".env"]) {
    if (existsSync(file)) process.loadEnvFile(file);
  }
}
