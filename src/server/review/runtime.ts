import "server-only";

import { aiRuntime } from "@/server/ai";
import { githubClientFromEnv } from "@/server/github/client";
import type { ReviewDeps } from "@/server/github/pr-review";

/** The reviewer's model and GitHub client as configured on this server (T3.6). */
export const reviewDepsFromEnv = (): ReviewDeps => ({
  ai: aiRuntime(),
  github: githubClientFromEnv(),
});
