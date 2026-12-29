import Anthropic from "@anthropic-ai/sdk";

/**
 * The one door to the model (T3.1). Services take an `AiClient`, so tests hand them a fake that
 * records the request and answers without the network (`fakeAiClient`). The real one is the
 * Anthropic SDK (`anthropicClient`), built only from `aiRuntime()` with the configured key.
 */
export type AiRequest = Anthropic.MessageCreateParamsNonStreaming;

/** The part of the API's answer Doozy reads. */
export type AiResponse = Pick<Anthropic.Message, "content" | "stop_reason" | "model"> & {
  usage: Pick<
    Anthropic.Usage,
    "input_tokens" | "output_tokens" | "cache_read_input_tokens" | "cache_creation_input_tokens"
  > & { cache_creation?: Anthropic.CacheCreation | null };
};

export type AiClient = { createMessage(request: AiRequest): Promise<AiResponse> };

/** Why a call failed, from the SDK's typed errors. The message never carries the key. */
export class AiCallError extends Error {
  readonly reason: "authentication" | "rate_limited" | "bad_request" | "api_error" | "connection";

  constructor(reason: AiCallError["reason"], message: string) {
    super(message);
    this.name = "AiCallError";
    this.reason = reason;
  }
}

function callError(error: unknown): AiCallError {
  if (error instanceof Anthropic.AuthenticationError) {
    return new AiCallError("authentication", "The API key was refused");
  }
  if (error instanceof Anthropic.RateLimitError) {
    return new AiCallError("rate_limited", "Rate limited by the API");
  }
  if (error instanceof Anthropic.BadRequestError) {
    return new AiCallError("bad_request", `Bad request: ${error.message}`);
  }
  if (error instanceof Anthropic.APIConnectionError) {
    return new AiCallError("connection", "Could not reach the API");
  }
  if (error instanceof Anthropic.APIError) {
    return new AiCallError("api_error", `API error ${error.status ?? ""}`.trim());
  }
  return new AiCallError("api_error", error instanceof Error ? error.message : String(error));
}

export function anthropicClient(apiKey: string): AiClient {
  // The SDK retries what can help (429, 5xx, connection) twice on its own.
  const client = new Anthropic({ apiKey, maxRetries: 2 });
  return {
    async createMessage(request) {
      try {
        return await client.messages.create(request);
      } catch (error) {
        throw callError(error);
      }
    },
  };
}
