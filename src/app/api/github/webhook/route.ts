import { after } from "next/server";

import { getDb } from "@/server/db/client";
import { githubWebhookSecret } from "@/server/github/config";
import { handleGitHubWebhook } from "@/server/github/webhook";
import { reviewDepsFromEnv } from "@/server/review/runtime";

/** A ready PR's criteria review (T3.6) runs after the answer, within this limit. */
export const maxDuration = 300;

export const POST = (req: Request) =>
  handleGitHubWebhook(req, {
    db: getDb,
    secret: githubWebhookSecret,
    afterResponse: (task) => after(task),
    reviews: reviewDepsFromEnv,
  });
