import { getDb } from "@/server/db/client";
import { cronSecret } from "@/server/github/config";
import { processPendingReviews } from "@/server/github/pr-review";
import { isCronAuthorized } from "@/server/github/redeliver";
import { toErrorResponse } from "@/server/http/errors";
import { reviewDepsFromEnv } from "@/server/review/runtime";
import { unauthorized } from "@/server/services/errors";

/** A few reviews, each up to a model call: room for them. */
export const maxDuration = 300;

/**
 * Works on the criteria reviewer's queue (T3.6): reviews the webhook's `after()` didn't finish
 * (or that failed on GitHub and may work now). Called by the `pr-reviews` schedule in `vercel.ts`
 * with `CRON_SECRET`; answers 503 without it.
 */
export async function POST(req: Request) {
  const secret = cronSecret();
  if (!secret) {
    return Response.json(
      {
        error: { code: "not_configured", message: "CRON_SECRET is not configured", details: {} },
      },
      { status: 503 },
    );
  }
  if (!isCronAuthorized(req.headers.get("authorization"), secret)) {
    return toErrorResponse(unauthorized("Invalid or missing scheduler credentials"));
  }
  try {
    return Response.json(await processPendingReviews(getDb(), reviewDepsFromEnv()));
  } catch (error) {
    return toErrorResponse(error);
  }
}
