import { getDb } from "@/server/db/client";
import { githubWebhookSecret } from "@/server/github/config";
import { handleGitHubWebhook } from "@/server/github/webhook";

export const POST = (req: Request) =>
  handleGitHubWebhook(req, { db: getDb, secret: githubWebhookSecret });
