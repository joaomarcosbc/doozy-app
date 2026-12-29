import { aiRuntime } from "@/server/ai";
import { getDb } from "@/server/db/client";
import { appBaseUrl, digestMailer } from "@/server/email/mailer";
import { cronSecret } from "@/server/github/config";
import { digestJobResponse } from "@/server/jobs/digests";

/**
 * The weekly digest (T3.3, RF-44). Called by the `weekly-digest` schedule in `vercel.ts` (every 15
 * minutes on Monday morning, São Paulo) with `CRON_SECRET`. Each call works within a time budget
 * and the next one continues, so one call never needs the whole 300 s.
 */
export const maxDuration = 300;

export async function POST(req: Request) {
  return digestJobResponse(req, {
    secret: cronSecret(),
    db: getDb,
    ai: aiRuntime,
    mailer: digestMailer,
    baseUrl: appBaseUrl(),
  });
}
