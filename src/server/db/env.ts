/** Local docker-compose database (not a secret; see docker-compose.yml). */
export const LOCAL_DATABASE_URL = "postgres://doozy:doozy@127.0.0.1:55432/doozy";

export function databaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (url) return url;
  if (process.env.NODE_ENV === "production") throw new Error("DATABASE_URL is not set");
  return LOCAL_DATABASE_URL;
}
