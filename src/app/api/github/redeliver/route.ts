import { getDb } from "@/server/db/client";
import { githubClientFromEnv } from "@/server/github/client";
import { cronSecret } from "@/server/github/config";
import { isCronAuthorized, redeliverFailed } from "@/server/github/redeliver";
import { toErrorResponse } from "@/server/http/errors";
import { unauthorized } from "@/server/services/errors";

/**
 * Redelivers failed GitHub webhooks (T2.8). Called by the `github-redeliver` schedule in
 * `vercel.ts` with `CRON_SECRET`; answers 503 until both the secret and the App are configured.
 */
export async function POST(req: Request) {
  const secret = cronSecret();
  const client = githubClientFromEnv();
  if (!secret || !client) {
    return Response.json(
      {
        error: {
          code: "not_configured",
          message: "CRON_SECRET or the GitHub App is not configured",
          details: {},
        },
      },
      { status: 503 },
    );
  }
  if (!isCronAuthorized(req.headers.get("authorization"), secret)) {
    return toErrorResponse(unauthorized("Invalid or missing scheduler credentials"));
  }
  try {
    return Response.json(await redeliverFailed(getDb(), client));
  } catch (error) {
    return toErrorResponse(error);
  }
}
