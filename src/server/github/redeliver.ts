import "server-only";

import { timingSafeEqual } from "node:crypto";

import { inArray } from "drizzle-orm";

import type { DbOrTx } from "@/server/db/client";
import { githubDeliveries } from "@/server/db/schema";

import type { GitHubAppClient } from "./client";

/** GitHub keeps deliveries for redelivery about 3 days; look a bit less back. */
const WINDOW_MS = 2 * 24 * 60 * 60 * 1000;
/** Attempts per delivery (the original one included) before giving up on it. */
export const MAX_ATTEMPTS = 4;
/** Redeliveries per run, so a long outage drains over a few runs instead of a burst. */
const PER_RUN = 25;

export type RedeliveryReport = {
  failed: number;
  redelivered: string[];
  gaveUp: string[];
};

/**
 * GitHub doesn't retry a failed webhook delivery (T2.1). This job, run on a schedule, asks it to:
 * every failed delivery of the last two days that Doozy hasn't processed since (no row in
 * `github_deliveries`) is redelivered once per run, up to `MAX_ATTEMPTS` attempts. A redelivery
 * reaches the same webhook route, so it's verified and deduplicated like any delivery.
 */
export async function redeliverFailed(
  db: DbOrTx,
  client: Pick<GitHubAppClient, "listFailedDeliveries" | "redeliver">,
  now: Date = new Date(),
): Promise<RedeliveryReport> {
  const failures = await client.listFailedDeliveries(new Date(now.getTime() - WINDOW_MS));
  const byGuid = new Map<string, typeof failures>();
  for (const f of failures) byGuid.set(f.guid, [...(byGuid.get(f.guid) ?? []), f]);

  const guids = [...byGuid.keys()];
  const processed = new Set(
    guids.length === 0
      ? []
      : (
          await db
            .select({ id: githubDeliveries.deliveryId })
            .from(githubDeliveries)
            .where(inArray(githubDeliveries.deliveryId, guids))
        ).map((r) => r.id),
  );

  const report: RedeliveryReport = { failed: guids.length, redelivered: [], gaveUp: [] };
  for (const [guid, attempts] of byGuid) {
    if (processed.has(guid)) continue;
    if (attempts.length >= MAX_ATTEMPTS) {
      report.gaveUp.push(guid);
      continue;
    }
    if (report.redelivered.length >= PER_RUN) break;
    const latest = attempts.reduce((a, b) => (a.deliveredAt > b.deliveredAt ? a : b));
    await client.redeliver(latest.id);
    report.redelivered.push(guid);
  }
  return report;
}

/** `Authorization: Bearer <CRON_SECRET>`, compared in constant time. */
export function isCronAuthorized(header: string | null, secret: string): boolean {
  const expected = Buffer.from(`Bearer ${secret}`);
  const given = Buffer.from(header ?? "");
  return given.length === expected.length && timingSafeEqual(given, expected);
}
