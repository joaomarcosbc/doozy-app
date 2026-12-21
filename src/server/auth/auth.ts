import { APIError, betterAuth, type BetterAuthOptions } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { nextCookies } from "better-auth/next-js";
import { eq } from "drizzle-orm";

import type { Database } from "@/server/db/client";
import * as schema from "@/server/db/schema";

import { ACCESS_RESTRICTED, allowedGithubLogin, isAllowedGithubLogin } from "./allowlist";

export type AuthConfig = {
  db: Database;
  baseURL?: string;
  secret?: string;
  github: { clientId: string; clientSecret: string };
  allowedLogin?: string;
};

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
  const allowed = config.allowedLogin ?? allowedGithubLogin();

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
      validateUserInfo: ({ source }) => {
        const login =
          source.oauth?.providerId === "github" ? source.oauth.profile?.login : undefined;
        if (!isAllowedGithubLogin(login, allowed)) {
          return { error: ACCESS_RESTRICTED, errorDescription: "Acesso restrito" };
        }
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
    ],
    onAPIError: { errorURL: "/login" },
    databaseHooks: {
      session: {
        create: {
          before: async (session) => {
            const [owner] = await config.db
              .select({ githubLogin: schema.users.githubLogin })
              .from(schema.users)
              .where(eq(schema.users.id, session.userId));
            if (!isAllowedGithubLogin(owner?.githubLogin, allowed)) restricted();
          },
        },
      },
    },
    // Must be last: lets Server Actions set auth cookies.
    plugins: [nextCookies()],
  } satisfies BetterAuthOptions;

  return betterAuth(options);
}

export type Auth = ReturnType<typeof createAuth>;
