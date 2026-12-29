/**
 * What a call costs (RF-50). US$ per million tokens, Anthropic first-party API rates, as listed by
 * the `claude-api` skill on 03/11/2026 (check https://platform.claude.com/docs/en/about-claude/pricing
 * before changing a model). Cache writes are the 5-minute ones (1.25× input); 1-hour writes cost 2×
 * input. Haiku 5.5's cache read isn't listed there: 0.1× input, the general rule. A model missing
 * here can't be used: the cost of a call must always be known.
 */
export type ModelPrice = {
  input: number;
  output: number;
  cacheRead: number;
  /** Prices above `longContext.threshold` input tokens (the whole prompt), when the model has them. */
  longContext?: { threshold: number; input: number; output: number; cacheRead: number };
};

export const MODEL_PRICES: Readonly<Record<string, ModelPrice>> = {
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1 },
  "claude-haiku-5-5": {
    input: 0.1,
    output: 0.5,
    cacheRead: 0.01,
    longContext: { threshold: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05 },
  },
  "claude-fable-5-2": { input: 8, output: 40, cacheRead: 0.2 },
};

export const DEFAULT_AI_MODEL = "claude-opus-5-5";

export function priceOf(model: string): ModelPrice | null {
  return Object.hasOwn(MODEL_PRICES, model) ? MODEL_PRICES[model] : null;
}

/** A call's tokens, as the API's `usage` reports them. */
export type TokenUsage = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  /** 5-minute cache writes. */
  cacheWrite5mTokens: number;
  /** 1-hour cache writes. */
  cacheWrite1hTokens: number;
};

/** The call's cost in US$, rounded to the cent's ten-thousandth (`numeric(12, 6)`). */
export function costOf(usage: TokenUsage, price: ModelPrice): number {
  const prompt =
    usage.inputTokens + usage.cacheReadTokens + usage.cacheWrite5mTokens + usage.cacheWrite1hTokens;
  const rates =
    price.longContext && prompt > price.longContext.threshold ? price.longContext : price;
  const usd =
    (usage.inputTokens * rates.input +
      usage.outputTokens * rates.output +
      usage.cacheReadTokens * rates.cacheRead +
      usage.cacheWrite5mTokens * rates.input * 1.25 +
      usage.cacheWrite1hTokens * rates.input * 2) /
    1_000_000;
  return Math.round(usd * 1_000_000) / 1_000_000;
}
