import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";

import { test as base } from "@playwright/test";
import { Client } from "pg";

import { assertLocalDatabase } from "../../../src/server/db/env";

// Signed-in E2E tests: a session row for João written straight into the app's database, and the
// cookie Better Auth would set (`<token>.<HMAC-SHA256(token, BETTER_AUTH_SECRET) in base64>`).
// The real GitHub round trip is covered by tests/integration/auth*.test.ts.

if (existsSync(".env.local")) process.loadEnvFile(".env.local");
// `||`, not `??`: an empty DATABASE_URL= (copied from .env.example) means "use the local default",
// as it does for the app.
const DATABASE_URL = process.env.DATABASE_URL || "postgres://doozy:doozy@127.0.0.1:55432/doozy";
// Never write test sessions into a remote (production) database, even with CI=1 locally, where
// the app runs in production mode and its own dev guard is off.
assertLocalDatabase(DATABASE_URL, "the E2E session fixture");
const E2E_USER_ID = "e2e-joao";
const LOGIN = process.env.ALLOWED_GITHUB_LOGIN || "joaomarcosbc";

async function createSession(): Promise<string> {
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret) throw new Error("BETTER_AUTH_SECRET is needed to sign the E2E session cookie");
  const client = new Client({ connectionString: DATABASE_URL });
  await client.connect();
  try {
    // Reuse whoever holds the allowed login (e.g. a real local GitHub sign-in); otherwise create
    // the E2E user. The login column is unique, so a fixed-id upsert alone would collide.
    const existing = await client.query<{ id: string }>(
      "select id from users where lower(github_login) = lower($1)",
      [LOGIN],
    );
    let userId = existing.rows[0]?.id;
    if (!userId) {
      const inserted = await client.query<{ id: string }>(
        `insert into users (id, github_login, name, email, email_verified)
         values ($1, $2, 'João (E2E)', $3, true)
         on conflict (id) do update set github_login = excluded.github_login
         returning id`,
        [E2E_USER_ID, LOGIN, "e2e@example.com"],
      );
      userId = inserted.rows[0].id;
    }
    // With ALLOWED_GITHUB_ID set, a session also needs the user's GitHub account row (the
    // per-request allowlist check reads its id). A real sign-in has one; the E2E user gets one.
    const githubId = process.env.ALLOWED_GITHUB_ID?.trim();
    if (githubId) {
      await client.query(
        `insert into accounts (id, user_id, account_id, provider_id)
         select $1, $2, $3, 'github'
          where not exists (select 1 from accounts where user_id = $2 and provider_id = 'github')
         on conflict do nothing`,
        [`e2e-${githubId}`, userId, githubId],
      );
    }
    const token = randomBytes(24).toString("base64url");
    await client.query(
      `insert into sessions (id, token, user_id, expires_at)
       values ($1, $2, $3, now() + interval '1 hour')`,
      [randomUUID(), token, userId],
    );
    const signature = createHmac("sha256", secret).update(token).digest("base64");
    return encodeURIComponent(`${token}.${signature}`);
  } finally {
    await client.end();
  }
}

/** Runs `fn` with a client on the app's (local, guarded) database, for assertions. */
export async function withAppDb<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: DATABASE_URL });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

/** `test` whose page is signed in as João. */
export const test = base.extend({
  // Playwright's fixture callback is conventionally `use`; renamed so React's hook lint leaves it be.
  context: async ({ context, baseURL }, provide) => {
    await context.addCookies([
      { name: "better-auth.session_token", value: await createSession(), url: baseURL! },
    ]);
    await provide(context);
  },
});

export { expect } from "@playwright/test";

/** A project key nobody else in this database uses (2–6 letters). */
export function uniqueKey(): string {
  const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  return Array.from(randomBytes(6), (b) => letters[b % 26]).join("");
}
