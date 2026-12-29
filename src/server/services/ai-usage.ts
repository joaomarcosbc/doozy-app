import { and, desc, eq, gte, lt, sql } from "drizzle-orm";

import { todayISO, zonedMidnight } from "@/lib/dates";
import type { AiPurpose, AiRunStatus } from "@/lib/domain";
import type { DbOrTx } from "@/server/db/client";
import { aiRuns, projects } from "@/server/db/schema";

import type { ServiceContext } from "./context";

/**
 * What the AI cost (RF-50). The month is São Paulo's (`America/Sao_Paulo`): the cap resets at
 * midnight of the 1st there. Spend = the sum of `ai_runs.cost_usd` since then.
 */

export type AiRun = typeof aiRuns.$inferSelect;

/** The month containing `now`: `YYYY-MM`, its first and the next month's first instant. */
export function aiMonth(now: Date = new Date()) {
  const [year, month] = todayISO(now).split("-").map(Number);
  const pad = (n: number) => String(n).padStart(2, "0");
  const next = month === 12 ? `${year + 1}-01` : `${year}-${pad(month + 1)}`;
  return {
    month: `${year}-${pad(month)}`,
    start: zonedMidnight(`${year}-${pad(month)}-01`),
    end: zonedMidnight(`${next}-01`),
  };
}

/** US$ spent on AI calls this month. */
export async function monthSpend(db: DbOrTx, now: Date = new Date()): Promise<number> {
  const { start, end } = aiMonth(now);
  const [row] = await db
    .select({ total: sql<string>`coalesce(sum(${aiRuns.costUsd}), 0)` })
    .from(aiRuns)
    .where(and(gte(aiRuns.createdAt, start), lt(aiRuns.createdAt, end)));
  return Number(row.total);
}

export type AiRunRecord = {
  projectId: string | null;
  projectIds: string[];
  purpose: AiPurpose;
  model: string;
  status: AiRunStatus;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costUsd?: number;
  error?: string | null;
  /** Default: now. */
  createdAt?: Date;
};

/**
 * Writes one call's row. Not an activity entry: it is the ledger the cap is checked against, so it
 * is written for every call (and every refusal), whoever made it.
 */
export async function recordAiRun(svc: ServiceContext, run: AiRunRecord): Promise<AiRun> {
  const [row] = await svc.db
    .insert(aiRuns)
    .values({
      ...run,
      costUsd: (run.costUsd ?? 0).toFixed(6),
      error: run.error?.slice(0, 1_000) ?? null,
      actorType: svc.actor.type,
      actorId: svc.actor.id,
      actorName: svc.actor.name,
    })
    .returning();
  return row;
}

export type AiUsage = {
  /** `YYYY-MM` (São Paulo). */
  month: string;
  spentUsd: number;
  budgetUsd: number;
  /** Spend reached the cap: no call goes out until next month or a higher cap (RF-50). */
  reached: boolean;
  /** Calls the cap refused this month. */
  blocked: number;
  /** Spend per project (null = cross-project) and purpose, highest first. */
  rows: Array<{
    project: { id: string; key: string; name: string } | null;
    purpose: AiPurpose;
    runs: number;
    errors: number;
    inputTokens: number;
    outputTokens: number;
    costUsd: number;
  }>;
  recent: Array<AiRun & { projectKey: string | null }>;
};

/** The usage screen (T3.1): the month's spend by project and purpose, against the cap. */
export async function getAiUsage(
  svc: ServiceContext,
  options: { budgetUsd: number; now?: Date },
): Promise<AiUsage> {
  const { month, start, end } = aiMonth(options.now);
  const inMonth = and(gte(aiRuns.createdAt, start), lt(aiRuns.createdAt, end));
  const grouped = await svc.db
    .select({
      projectId: aiRuns.projectId,
      key: projects.key,
      name: projects.name,
      purpose: aiRuns.purpose,
      runs: sql<number>`count(*) filter (where ${aiRuns.status} <> 'blocked_budget')::int`,
      errors: sql<number>`count(*) filter (where ${aiRuns.status} = 'error')::int`,
      blocked: sql<number>`count(*) filter (where ${aiRuns.status} = 'blocked_budget')::int`,
      inputTokens: sql<number>`coalesce(sum(${aiRuns.inputTokens} + ${aiRuns.cacheReadTokens} + ${aiRuns.cacheWriteTokens}), 0)::int`,
      outputTokens: sql<number>`coalesce(sum(${aiRuns.outputTokens}), 0)::int`,
      cost: sql<string>`coalesce(sum(${aiRuns.costUsd}), 0)`,
    })
    .from(aiRuns)
    .leftJoin(projects, eq(projects.id, aiRuns.projectId))
    .where(inMonth)
    .groupBy(aiRuns.projectId, projects.key, projects.name, aiRuns.purpose);
  const recent = await svc.db
    .select({ run: aiRuns, projectKey: projects.key })
    .from(aiRuns)
    .leftJoin(projects, eq(projects.id, aiRuns.projectId))
    .where(inMonth)
    .orderBy(desc(aiRuns.createdAt))
    .limit(20);

  const spentUsd = grouped.reduce((sum, g) => sum + Number(g.cost), 0);
  return {
    month,
    spentUsd,
    budgetUsd: options.budgetUsd,
    reached: spentUsd >= options.budgetUsd,
    blocked: grouped.reduce((sum, g) => sum + g.blocked, 0),
    rows: grouped
      .filter((g) => g.runs > 0)
      .map((g) => ({
        project:
          g.projectId && g.key ? { id: g.projectId, key: g.key, name: g.name ?? g.key } : null,
        purpose: g.purpose,
        runs: g.runs,
        errors: g.errors,
        inputTokens: g.inputTokens,
        outputTokens: g.outputTokens,
        costUsd: Number(g.cost),
      }))
      .sort((a, b) => b.costUsd - a.costUsd || b.runs - a.runs),
    recent: recent.map(({ run, projectKey }) => ({ ...run, projectKey })),
  };
}
