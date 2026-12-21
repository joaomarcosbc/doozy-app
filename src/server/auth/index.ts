import "server-only";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { cache } from "react";

import { getDb } from "@/server/db/client";

import { userActor, type Actor } from "./actor";
import { isAllowedGithubLogin } from "./allowlist";
import { createAuth, type Auth } from "./auth";

let instance: Auth | undefined;

/**
 * Where auth runs. Production and local: BETTER_AUTH_URL. Previews have many URLs (per deployment
 * and per branch), so the base URL comes from the request host, limited to AUTH_PREVIEW_HOSTS, and
 * OAuth is proxied through AUTH_PRODUCTION_URL (set in Production and Preview).
 */
export function authUrls(env: Record<string, string | undefined>) {
  if (env.VERCEL_ENV === "preview" && env.AUTH_PREVIEW_HOSTS) {
    return {
      baseURL: {
        allowedHosts: env.AUTH_PREVIEW_HOSTS.split(",")
          .map((h) => h.trim())
          .filter(Boolean),
        protocol: "https" as const,
      },
      productionURL: env.AUTH_PRODUCTION_URL,
    };
  }
  // Production needs the oauth-proxy plugin too: it handles the callback and forwards to the preview.
  return { baseURL: env.BETTER_AUTH_URL, productionURL: env.AUTH_PRODUCTION_URL };
}

/** The app's Better Auth instance (env: BETTER_AUTH_SECRET, BETTER_AUTH_URL, GITHUB_CLIENT_*). */
export function getAuth(): Auth {
  instance ??= createAuth({
    db: getDb(),
    ...authUrls(process.env),
    secret: process.env.BETTER_AUTH_SECRET,
    proxySecret: process.env.AUTH_PROXY_SECRET,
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
