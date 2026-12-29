import "server-only";

import { aiRuntime } from "@/server/ai";
import { actorFromHeaders } from "@/server/auth/request-actor";
import { getDb } from "@/server/db/client";
import { reviewDepsFromEnv } from "@/server/review/runtime";
import { githubClientFromEnv } from "@/server/github/client";

import { handleMcp } from "./server";

/** Production dependencies: the app's database and agent tokens; never the session cookie. */
export const mcpRoute = (req: Request) =>
  handleMcp(req, {
    db: getDb,
    actor: (headers) => actorFromHeaders(headers, { db: getDb, sessionUser: async () => null }),
    ai: aiRuntime,
    reviewer: reviewDepsFromEnv,
    github: githubClientFromEnv,
  });
