import { and, eq } from "drizzle-orm";

import type { DbOrTx } from "@/server/db/client";
import { accounts } from "@/server/db/schema";

import { allowedGithub, isAllowedGithubLogin, type GithubAllowlist } from "./allowlist";

/**
 * Whether a signed-in user still passes the allowlist (sessions outlive allowlist changes). The
 * same rule as sign-in: the login, and the numeric GitHub id when ALLOWED_GITHUB_ID is set (read
 * from the user's GitHub account row only then).
 */
export async function isStillAllowed(
  db: DbOrTx,
  user: { id: string; githubLogin?: unknown },
  allowed: GithubAllowlist = allowedGithub(),
): Promise<boolean> {
  if (!isAllowedGithubLogin(user.githubLogin, allowed.login)) return false;
  if (allowed.id === undefined) return true;
  const [account] = await db
    .select({ githubId: accounts.accountId })
    .from(accounts)
    .where(and(eq(accounts.userId, user.id), eq(accounts.providerId, "github")));
  return account?.githubId === allowed.id;
}
