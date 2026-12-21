import "server-only";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { cache } from "react";

import { getDb } from "@/server/db/client";

import { userActor, type Actor } from "./actor";
import { isAllowedGithubLogin } from "./allowlist";
import { createAuth, type Auth } from "./auth";

let instance: Auth | undefined;

/** The app's Better Auth instance (env: BETTER_AUTH_SECRET, BETTER_AUTH_URL, GITHUB_CLIENT_*). */
export function getAuth(): Auth {
  instance ??= createAuth({
    db: getDb(),
    baseURL: process.env.BETTER_AUTH_URL,
    secret: process.env.BETTER_AUTH_SECRET,
    github: {
      clientId: process.env.GITHUB_CLIENT_ID ?? "",
      clientSecret: process.env.GITHUB_CLIENT_SECRET ?? "",
    },
  });
  return instance;
}

export type CurrentUser = {
  id: string;
  name: string;
  githubLogin: string | null;
  avatarUrl: string | null;
};

/** The signed-in user for this request, or null. Deduplicated per request. */
export const getCurrentUser = cache(async (): Promise<CurrentUser | null> => {
  // Read the request first: under Cache Components this marks the render as dynamic before any
  // database access, so prerendering never opens a connection.
  const requestHeaders = await headers();
  const session = await getAuth().api.getSession({ headers: requestHeaders });
  if (!session) return null;
  const { user } = session;
  // Sessions outlive allowlist changes; re-check on every request.
  if (!isAllowedGithubLogin(user.githubLogin)) return null;
  return {
    id: user.id,
    name: user.name,
    githubLogin: (user.githubLogin as string | null | undefined) ?? null,
    avatarUrl: user.image ?? null,
  };
});

/** Like getCurrentUser, but sends anonymous (or no longer allowed) requests to /login. */
export async function requireUser(): Promise<CurrentUser> {
  const user = await getCurrentUser();
  if (!user) redirect("/login");
  return user;
}

/**
 * The Actor for the current request: João's session for now; agent tokens join in T1.9.
 * Null when the request is anonymous.
 */
export async function getActor(): Promise<Actor | null> {
  const user = await getCurrentUser();
  return user ? userActor(user) : null;
}
