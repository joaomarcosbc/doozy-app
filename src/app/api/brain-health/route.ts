import { SYSTEM_ACTOR } from "@/server/auth/actor";
import { getDb } from "@/server/db/client";
import { runDailyBrainHealth } from "@/server/github/brain-health";
import { cronSecret } from "@/server/github/config";
import { isCronAuthorized } from "@/server/github/redeliver";
import { toErrorResponse } from "@/server/http/errors";
import { unauthorized } from "@/server/services/errors";

/** The daily run reads GitHub for several projects; leave it room. */
export const maxDuration = 300;

/**
 * The daily brain health run (T3.2). Called by the `brain-health` schedule in `vercel.ts` with
 * `CRON_SECRET`; answers 503 until the secret is set. Without the GitHub App the rules still run,
 * on what the database has.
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
    return Response.json(await runDailyBrainHealth({ db: getDb(), actor: SYSTEM_ACTOR }));
  } catch (error) {
    return toErrorResponse(error);
  }
}
