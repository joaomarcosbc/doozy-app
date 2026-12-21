/** Local docker-compose database (not a secret; see docker-compose.yml). */
export const LOCAL_DATABASE_URL = "postgres://doozy:doozy@127.0.0.1:55432/doozy";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export function isLocalDatabase(url: string): boolean {
  const parsed = new URL(url);
  // postgres:///db?host=/var/run/postgresql is a Unix socket: local by definition.
  if (!parsed.hostname) return (parsed.searchParams.get("host") ?? "/").startsWith("/");
  return LOCAL_HOSTS.has(parsed.hostname);
}

/**
 * The app's database URL. In development it must be local: `vercel env pull` writes the Neon URL
 * of the Development environment (the production database) into .env.local, and `next dev`
 * would then run against production. Set ALLOW_REMOTE_DATABASE=1 to do that on purpose.
 */
export function databaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) {
    if (process.env.NODE_ENV === "production") throw new Error("DATABASE_URL is not set");
    return LOCAL_DATABASE_URL;
  }
  if (process.env.NODE_ENV === "development") assertLocalDatabase(url, "next dev");
  return url;
}

/** Throws unless the URL is local or ALLOW_REMOTE_DATABASE=1. For local tools and dev. */
export function assertLocalDatabase(url: string, what: string): void {
  if (isLocalDatabase(url) || process.env.ALLOW_REMOTE_DATABASE === "1") return;
  throw new Error(
    `Refusing to run ${what} against ${new URL(url).hostname}: not a local database. ` +
      "Fix DATABASE_URL in .env.local (see .env.example) or set ALLOW_REMOTE_DATABASE=1.",
  );
}
