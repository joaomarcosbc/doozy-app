import "server-only";

import type { AiRuntime } from "@/server/services/ai";

import { anthropicClient } from "./client";
import { aiConfig } from "./config";
import { priceOf } from "./pricing";

/**
 * The AI as configured on this server (T3.1): the Anthropic client when `ANTHROPIC_API_KEY` is set,
 * the model and the monthly cap. Built by entry points (Server Actions, routes, schedules) and handed
 * to the AI services (`runAi`), which never read the environment.
 */
export function aiRuntime(): AiRuntime {
  const config = aiConfig();
  return {
    client: config.apiKey ? anthropicClient(config.apiKey) : null,
    model: config.model,
    budgetUsd: config.budgetUsd,
  };
}

/** What the screens show about the setup, without the key. */
export function aiStatus() {
  const config = aiConfig();
  return {
    configured: config.apiKey !== null,
    model: config.model,
    modelPriced: priceOf(config.model) !== null,
    budgetUsd: config.budgetUsd,
  };
}
