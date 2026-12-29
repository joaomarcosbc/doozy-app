import "server-only";

import { aiRuntime } from "@/server/ai";
import { getCurrentUser } from "@/server/auth";
import { actorFromHeaders } from "@/server/auth/request-actor";
import { getDb } from "@/server/db/client";
import { reviewDepsFromEnv } from "@/server/review/runtime";
import { githubClientFromEnv } from "@/server/github/client";

import type { ApiDeps } from "./handle";
import { routeHandlers } from "./router";

/** Production dependencies: the app's database, agent tokens, then João's session cookie. */
const deps = (): ApiDeps => ({
  db: getDb,
  actor: (headers) => actorFromHeaders(headers, { db: getDb, sessionUser: getCurrentUser }),
  ai: aiRuntime,
  reviewer: reviewDepsFromEnv,
  github: githubClientFromEnv,
});

/** For route files under src/app/api/v1. */
export const apiRoute = (path: string) => routeHandlers(path, deps);
