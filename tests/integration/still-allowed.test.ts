import { describe, expect, it } from "vitest";

import { isStillAllowed } from "@/server/auth/still-allowed";
import { accounts, users } from "@/server/db/schema";

import { setupTestDb } from "../helpers/db";

const testDb = setupTestDb();

describe("isStillAllowed: a session's user against the current allowlist", () => {
  it("checks the login, and the GitHub id only when the allowlist has one", async () => {
    const [user] = await testDb.db
      .insert(users)
      .values({ id: "u-1", name: "João", email: "joao@example.test", githubLogin: "joaomarcosbc" })
      .returning();
    await testDb.db
      .insert(accounts)
      .values({ id: "a-1", userId: user.id, accountId: "1234", providerId: "github" });

    const login = { login: "JoaoMarcosBC" };
    expect(await isStillAllowed(testDb.db, user, login)).toBe(true);
    expect(await isStillAllowed(testDb.db, user, { login: "outra" })).toBe(false);
    expect(await isStillAllowed(testDb.db, user, { ...login, id: "1234" })).toBe(true);
    // ALLOWED_GITHUB_ID set (or changed) later: the old session ends.
    expect(await isStillAllowed(testDb.db, user, { ...login, id: "9999" })).toBe(false);
    expect(
      await isStillAllowed(
        testDb.db,
        { id: "u-none", githubLogin: "joaomarcosbc" },
        { ...login, id: "1234" },
      ),
    ).toBe(false);
  });
});
