import "server-only";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { cache } from "react";

import { getDb } from "@/server/db/client";
import { unauthorized } from "@/server/services/errors";

import type { Actor } from "./actor";
import { isAllowedGithubLogin } from "./allowlist";
import { createAuth, type Auth } from "./auth";
import { actorFromHeaders } from "./request-actor";

let instance: Auth | undefined;

/**
 * Where auth runs. Production and local: BETTER_AUTH_URL. A preview answers on its branch URL and
 * its deployment URL (Vercel's system env vars), so the base URL comes from the request host,
 * limited to exactly those two; no wildcard, since anyone can create a project whose vercel.app name
 * matches one. OAuth is proxied through AUTH_PRODUCTION_URL (set in Production and Preview), and
 * the session lands on the branch URL.
 *
 * Previews get the proxy (so sign-in) only with their own database branch
 * (PREVIEW_DATABASE_BRANCHING=1): the proxy secret can forge a preview session, and without a branch
 * the preview would run on production data.
 */
export function authUrls(env: Record<string, string | undefined>) {
  if (env.VERCEL_ENV === "preview") {
    const hosts = [env.VERCEL_BRANCH_URL, env.VERCEL_URL].filter((h): h is string => !!h);
    return {
      baseURL: { allowedHosts: hosts, protocol: "https" as const },
      productionURL: env.PREVIEW_DATABASE_BRANCHING === "1" ? env.AUTH_PRODUCTION_URL : undefined,
      currentURL: hosts[0] && `https://${hosts[0]}`,
    };
  }
  // Production needs the oauth-proxy plugin too: it handles the callback and forwards to the preview.
  return {
    baseURL: env.BETTER_AUTH_URL,
    productionURL: env.AUTH_PRODUCTION_URL,
    currentURL: env.BETTER_AUTH_URL,
  };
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
 * The Actor for the current request: an agent token (`Authorization: Bearer dz_…`) or João's
 * session. Null when the request is anonymous or its token is unknown or revoked (→ 401).
 * Deduplicated per request; never cached across requests, so revoking a token is immediate.
 */
export const getActor = cache(async (): Promise<Actor | null> => {
  // Read the request before the database (Cache Components; see getCurrentUser).
  const requestHeaders = await headers();
  return actorFromHeaders(requestHeaders, { db: getDb, sessionUser: getCurrentUser });
});

/** Like getActor, but throws `unauthorized` (401 through toErrorResponse) when there is none. */
export async function requireActor(): Promise<Actor> {
  const actor = await getActor();
  if (!actor) throw unauthorized();
  return actor;
}
