import { APIError, betterAuth, type BetterAuthOptions, type BetterAuthPlugin } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { nextCookies } from "better-auth/next-js";
import { oAuthProxy } from "better-auth/plugins";
import { and, eq } from "drizzle-orm";

import type { Database } from "@/server/db/client";
import * as schema from "@/server/db/schema";

import {
  ACCESS_RESTRICTED,
  allowedGithub,
  isAllowedGithubIdentity,
  type GithubAllowlist,
} from "./allowlist";

export type AuthConfig = {
  db: Database;
  baseURL?: BetterAuthOptions["baseURL"];
  /**
   * Set in Production and Preview: GitHub only knows the production callback, so a preview's OAuth
   * round trip goes through production and comes back (Better Auth's oauth-proxy plugin, which both
   * sides need). The preview still runs validateUserInfo and the session gate on the forwarded
   * profile. Requests on the production URL itself aren't proxied.
   */
  productionURL?: string;
  /**
   * This deployment's own origin, for the proxy. Required with productionURL: sign-in runs in a
   * Server Action (no request URL), and the plugin would otherwise fall back to VERCEL_URL, which is
   * the deployment URL, not the custom domain, and proxy production through itself.
   */
  currentURL?: string;
  /** Shared by Production and Preview for the proxy payloads only (not BETTER_AUTH_SECRET). */
  proxySecret?: string;
  secret?: string;
  github: { clientId: string; clientSecret: string };
  allowed?: GithubAllowlist;
};

/** Login checked by validateUserInfo, per request context, for the user.create hook. */
const verifiedLogins = new WeakMap<object, string>();

/**
 * Production never completes a proxied sign-in (it only forwards GitHub's callback to previews).
 * Its completion endpoints would accept any profile encrypted with the proxy secret, which every
 * preview holds, and sign João in without GitHub. disabledPaths covers GitHub's path; this covers
 * every provider id, case and encoding, so a second provider later can't reopen it.
 */
const noProxyCompletion = {
  id: "no-oauth-proxy-completion",
  onRequest: async (request: Request) => {
    let path = new URL(request.url).pathname;
    try {
      path = decodeURIComponent(path);
    } catch {
      // Malformed encoding: match the raw path.
    }
    if (/\/(callback\/[^/]+\/oauth-proxy|oauth-proxy-callback)(\/|;|$)/i.test(path)) {
      return { response: Response.json({ code: "NOT_FOUND" }, { status: 404 }) };
    }
  },
} satisfies BetterAuthPlugin;

function restricted(): never {
  throw new APIError("FORBIDDEN", { code: ACCESS_RESTRICTED, message: "Acesso restrito" });
}

/**
 * Better Auth with GitHub as the only provider and a one-account allowlist.
 * - `user.validateUserInfo` checks the *fresh* GitHub profile before a user is created and on every
 *   sign-in, and redirects refused accounts to /login?error=access_restricted. Nothing is written.
 * - `databaseHooks.session.create.before` is a second gate: no session for a user whose stored
 *   login isn't the allowed one.
 * Factory, so tests can build one per database.
 */
export function createAuth(config: AuthConfig) {
  const allowed = config.allowed ?? allowedGithub();
  if (config.productionURL && !config.currentURL) {
    throw new Error("createAuth: currentURL is required with productionURL");
  }
  // See noProxyCompletion.
  const isProduction =
    !!config.productionURL &&
    new URL(config.productionURL).origin === new URL(config.currentURL!).origin;

  const options = {
    appName: "Doozy",
    baseURL: config.baseURL,
    secret: config.secret,
    telemetry: { enabled: false },
    database: drizzleAdapter(config.db, {
      provider: "pg",
      usePlural: true,
      schema: {
        users: schema.users,
        sessions: schema.sessions,
        accounts: schema.accounts,
        verifications: schema.verifications,
      },
    }),
    user: {
      fields: { image: "avatarUrl" },
      // Checks the raw, fresh GitHub profile. mapProfileToUser below stores the same `login`;
      // keep the two in sync.
      validateUserInfo: ({ source }, context) => {
        const profile = source.oauth?.providerId === "github" ? source.oauth.profile : undefined;
        if (
          !profile ||
          !isAllowedGithubIdentity({ login: profile.login, id: profile.id }, allowed)
        ) {
          return { error: ACCESS_RESTRICTED, errorDescription: "Acesso restrito" };
        }
        // Remember the verified login for the user row created in this same request: the
        // oauth-proxy flow (previews) doesn't run mapProfileToUser.
        if (typeof profile.login === "string") verifiedLogins.set(context, profile.login);
      },
      additionalFields: {
        // `input: true` so mapProfileToUser can set it (Better Auth drops provider input for
        // `input: false` fields). Users can't change it: /update-user is disabled below.
        githubLogin: { type: "string", required: false, input: true },
      },
    },
    account: {
      // One provider, one account: never attach another GitHub identity to João's user by email.
      accountLinking: { enabled: false },
      encryptOAuthTokens: true,
    },
    socialProviders: {
      github: {
        clientId: config.github.clientId,
        clientSecret: config.github.clientSecret,
        mapProfileToUser: (profile) => ({ githubLogin: profile.login }),
      },
    },
    // Only GitHub sign-in: no email/password, and no self-service profile changes.
    emailAndPassword: { enabled: false },
    disabledPaths: [
      "/update-user",
      "/change-email",
      "/delete-user",
      "/link-social",
      "/unlink-account",
      ...(isProduction ? ["/callback/github/oauth-proxy", "/oauth-proxy-callback"] : []),
    ],
    onAPIError: { errorURL: "/login" },
    databaseHooks: {
      user: {
        create: {
          before: async (user, context) => {
            const login = context ? verifiedLogins.get(context) : undefined;
            if (!user.githubLogin && login) return { data: { ...user, githubLogin: login } };
          },
        },
      },
      session: {
        create: {
          before: async (session) => {
            const [owner] = await config.db
              .select({ login: schema.users.githubLogin, githubId: schema.accounts.accountId })
              .from(schema.users)
              .leftJoin(
                schema.accounts,
                and(
                  eq(schema.accounts.userId, schema.users.id),
                  eq(schema.accounts.providerId, "github"),
                ),
              )
              .where(eq(schema.users.id, session.userId));
            if (
              !owner ||
              !isAllowedGithubIdentity({ login: owner.login, id: owner.githubId }, allowed)
            ) {
              restricted();
            }
          },
        },
      },
    },
    plugins: [
      ...(config.productionURL
        ? [
            oAuthProxy({
              productionURL: config.productionURL,
              currentURL: config.currentURL,
              secret: config.proxySecret,
            }),
          ]
        : []),
      ...(isProduction ? [noProxyCompletion] : []),
      // Must be last: lets Server Actions set auth cookies.
      nextCookies(),
    ],
  } satisfies BetterAuthOptions;

  return betterAuth(options);
}

export type Auth = ReturnType<typeof createAuth>;
