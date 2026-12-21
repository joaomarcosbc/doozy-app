import { createHmac, randomBytes, randomUUID } from "node:crypto";

import type { BrowserContext } from "@playwright/test";
import { Client } from "pg";

/**
 * Signs João in without GitHub: writes a session row for the allowed user straight into the app's
 * database and sets Better Auth's signed session cookie (`<token>.<base64 HMAC-SHA256>`, the
 * format of better-call's signCookieValue). Needs the same DATABASE_URL and BETTER_AUTH_SECRET as
 * the server under test; tests skip themselves when the secret isn't set.
 */
export const SESSION_SECRET = process.env.BETTER_AUTH_SECRET;
const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://doozy:doozy@127.0.0.1:55432/doozy";
const LOGIN = process.env.ALLOWED_GITHUB_LOGIN || "joaomarcosbc";

export async function withAppDb<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: DATABASE_URL });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

export async function signIn(
  context: BrowserContext,
  baseURL: string,
): Promise<() => Promise<void>> {
  if (!SESSION_SECRET) throw new Error("BETTER_AUTH_SECRET is required for signed-in E2E tests");
  const token = randomBytes(24).toString("base64url");
  const sessionId = await withAppDb(async (db) => {
    const existing = await db.query<{ id: string }>(
      "SELECT id FROM users WHERE lower(github_login) = lower($1)",
      [LOGIN],
    );
    let userId = existing.rows[0]?.id;
    if (!userId) {
      userId = `e2e-${randomUUID()}`;
      await db.query(
        "INSERT INTO users (id, github_login, name, email, email_verified) VALUES ($1, $2, $3, $4, true)",
        [userId, LOGIN, "João (E2E)", `${userId}@example.com`],
      );
    }
    const id = `e2e-${randomUUID()}`;
    await db.query(
      "INSERT INTO sessions (id, token, user_id, expires_at) VALUES ($1, $2, $3, now() + interval '1 hour')",
      [id, token, userId],
    );
    return id;
  });

  const signature = createHmac("sha256", SESSION_SECRET).update(token).digest("base64");
  await context.addCookies([
    {
      name: "better-auth.session_token",
      value: encodeURIComponent(`${token}.${signature}`),
      url: baseURL,
      httpOnly: true,
      sameSite: "Lax",
    },
  ]);
  return () =>
    withAppDb((db) => db.query("DELETE FROM sessions WHERE id = $1", [sessionId])).then();
}
