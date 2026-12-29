import "server-only";

import { DEFAULT_AI_MODEL } from "./pricing";

/**
 * AI settings (T3.1, `docs/ai.md`), read from the environment here and nowhere else: services get
 * them as arguments. Without `ANTHROPIC_API_KEY` the AI actions are off and the screens say so.
 */
export type AiConfig = {
  apiKey: string | null;
  /** `AI_MODEL`; must be in the price table (`pricing.ts`). */
  model: string;
  /** `AI_MONTHLY_BUDGET_USD` (RF-50): calls stop once the month's spend reaches it. */
  budgetUsd: number;
};

export const DEFAULT_MONTHLY_BUDGET_USD = 10;

export function aiConfig(env: Record<string, string | undefined> = process.env): AiConfig {
  const budget = Number(env.AI_MONTHLY_BUDGET_USD);
  return {
    apiKey: env.ANTHROPIC_API_KEY?.trim() || null,
    model: env.AI_MODEL?.trim() || DEFAULT_AI_MODEL,
    // An unreadable value falls back to the default instead of lifting the cap.
    budgetUsd:
      env.AI_MONTHLY_BUDGET_USD?.trim() && Number.isFinite(budget) && budget >= 0
        ? budget
        : DEFAULT_MONTHLY_BUDGET_USD,
  };
}
