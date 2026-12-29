import type { AiClient, AiRequest, AiResponse } from "./client";

/**
 * A model that never leaves the machine (tests, T3.1): records every request it gets and answers
 * with `reply` (JSON for structured output, or a function of the request). Nothing here calls the
 * network.
 */
export type FakeAiClient = AiClient & { requests: AiRequest[] };

export function fakeAiClient(
  reply: unknown | ((request: AiRequest) => unknown),
  options: { usage?: Partial<AiResponse["usage"]>; stopReason?: AiResponse["stop_reason"] } = {},
): FakeAiClient {
  const requests: AiRequest[] = [];
  return {
    requests,
    async createMessage(request) {
      requests.push(request);
      const value = typeof reply === "function" ? reply(request) : reply;
      return {
        model: request.model,
        stop_reason: options.stopReason ?? "end_turn",
        content: [
          {
            type: "text",
            text: typeof value === "string" ? value : JSON.stringify(value),
            citations: null,
          },
        ],
        usage: {
          input_tokens: 1_000,
          output_tokens: 200,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
          ...options.usage,
        },
      };
    },
  };
}
