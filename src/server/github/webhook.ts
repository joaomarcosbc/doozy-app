import { verify } from "@octokit/webhooks-methods";

import { GITHUB_ACTOR } from "@/server/auth/actor";
import type { DbOrTx } from "@/server/db/client";
import { toErrorResponse } from "@/server/http/errors";
import { isDeliveryProcessed, receiveGitHubWebhook } from "@/server/services/github";

import { readPushedPlans } from "./brain-import";
import { githubClientFromEnv, type GitHubAppClient } from "./client";
import { unauthorized, validationFailed } from "@/server/services/errors";

export type WebhookDeps = {
  db: () => DbOrTx;
  secret: () => string | null;
  /** The App's API client, for reads a delivery needs before its transaction (a pushed plan). */
  client?: () => Pick<GitHubAppClient, "headCommit" | "readFile"> | null;
};

/**
 * `POST /api/github/webhook` (T2.1). Checks `X-Hub-Signature-256` against the raw body before
 * anything else, so an unsigned or forged request has no effect, then hands the delivery to the
 * service, which processes each `X-GitHub-Delivery` once.
 */
export async function handleGitHubWebhook(req: Request, deps: WebhookDeps): Promise<Response> {
  const secret = deps.secret();
  if (!secret) {
    return Response.json(
      {
        error: {
          code: "not_configured",
          message: "GitHub App webhooks are not configured",
          details: {},
        },
      },
      { status: 503 },
    );
  }
  const signature = req.headers.get("x-hub-signature-256");
  const event = req.headers.get("x-github-event");
  const deliveryId = req.headers.get("x-github-delivery");
  const body = await req.text();

  if (!signature || !(await isValidSignature(secret, body, signature))) {
    return toErrorResponse(unauthorized("Invalid or missing X-Hub-Signature-256"));
  }
  if (!event || !deliveryId) {
    return toErrorResponse(
      validationFailed([
        { path: ["headers"], message: "X-GitHub-Event and X-GitHub-Delivery are required" },
      ]),
    );
  }
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    return toErrorResponse(validationFailed([{ path: ["body"], message: "Body is not JSON" }]));
  }

  try {
    const svc = { db: deps.db(), actor: GITHUB_ACTOR };
    // GitHub reads happen here, before the delivery's transaction; if one fails, nothing is
    // recorded and the delivery can be redelivered.
    // A redelivery of a processed push is skipped without asking GitHub (the service checks again).
    const prefetch =
      event === "push" && !(await isDeliveryProcessed(svc, deliveryId))
        ? { plans: await readPushedPlans(svc, payload, (deps.client ?? githubClientFromEnv)()) }
        : {};
    const result = await receiveGitHubWebhook(
      svc,
      { deliveryId, event, payload: payload as Record<string, unknown> },
      prefetch,
    );
    return Response.json(result);
  } catch (error) {
    return toErrorResponse(error);
  }
}

async function isValidSignature(secret: string, body: string, signature: string) {
  try {
    return await verify(secret, body, signature);
  } catch {
    return false; // malformed header
  }
}
