import { SYSTEM_ACTOR } from "@/server/auth/actor";
import type { DbOrTx } from "@/server/db/client";
import type { DigestMailer } from "@/server/email/mailer";
import { isCronAuthorized } from "@/server/github/redeliver";
import { toErrorResponse } from "@/server/http/errors";
import type { AiRuntime } from "@/server/services/ai";
import { runWeeklyDigests } from "@/server/services/digests";
import { unauthorized } from "@/server/services/errors";

export type DigestJobDeps = {
  /** `CRON_SECRET`, or null when unset (or shorter than 16 characters). */
  secret: string | null;
  db: () => DbOrTx;
  ai: () => AiRuntime;
  mailer: () => DigestMailer;
  baseUrl: string;
  now?: Date;
};

/**
 * The `weekly-digest` schedule's request (T3.3): `Authorization: Bearer <CRON_SECRET>`, checked
 * in constant time before anything is read; 503 while the secret isn't set. Runs as the `system`
 * actor. Nothing is touched (database, AI) before the check passes.
 */
export async function digestJobResponse(req: Request, deps: DigestJobDeps): Promise<Response> {
  if (!deps.secret) {
    return Response.json(
      {
        error: {
          code: "not_configured",
          message: "CRON_SECRET is not configured",
          details: {},
        },
      },
      { status: 503 },
    );
  }
  if (!isCronAuthorized(req.headers.get("authorization"), deps.secret)) {
    return toErrorResponse(unauthorized("Invalid or missing scheduler credentials"));
  }
  try {
    return Response.json(
      await runWeeklyDigests({ db: deps.db(), actor: SYSTEM_ACTOR }, deps.ai(), deps.mailer(), {
        baseUrl: deps.baseUrl,
        now: deps.now,
      }),
    );
  } catch (error) {
    return toErrorResponse(error);
  }
}
