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

/**
 * Per-call limits. `timeoutMs` bounds the call (the caller also aborts through `signal` when it
 * runs out); `maxRetries` overrides the client's default.
 */
export type AiCallOptions = { timeoutMs?: number; maxRetries?: number; signal?: AbortSignal };

export type AiClient = {
  createMessage(request: AiRequest, options?: AiCallOptions): Promise<AiResponse>;
};

/** Why a call failed, from the SDK's typed errors. The message never carries the key. */
export class AiCallError extends Error {
  readonly reason:
    "authentication" | "rate_limited" | "bad_request" | "api_error" | "connection" | "timeout";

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
  if (
    error instanceof Anthropic.APIConnectionTimeoutError ||
    error instanceof Anthropic.APIUserAbortError
  ) {
    return new AiCallError("timeout", "The API call took too long");
  }
  if (error instanceof Anthropic.APIConnectionError) {
    return new AiCallError("connection", "Could not reach the API");
  }
  if (error instanceof Anthropic.APIError) {
    return new AiCallError("api_error", `API error ${error.status ?? ""}`.trim());
  }
  return new AiCallError("api_error", error instanceof Error ? error.message : String(error));
}

/**
 * The SDK's per-request options with only the keys that are set: an explicit `undefined` would
 * replace the client's default (the SDK then refuses a non-integer `timeout`).
 */
export function requestOptions(options: AiCallOptions = {}): Anthropic.RequestOptions {
  const out: Anthropic.RequestOptions = {};
  if (options.timeoutMs !== undefined) out.timeout = Math.max(1, Math.floor(options.timeoutMs));
  if (options.maxRetries !== undefined) out.maxRetries = options.maxRetries;
  if (options.signal !== undefined) out.signal = options.signal;
  return out;
}

/** `fetch` is for tests only (a stub instead of the network). */
export function anthropicClient(apiKey: string, config: { fetch?: typeof fetch } = {}): AiClient {
  // The SDK retries what can help (429, 5xx, connection) twice on its own.
  const client = new Anthropic({
    apiKey,
    maxRetries: 2,
    ...(config.fetch ? { fetch: config.fetch } : {}),
  });
  return {
    async createMessage(request, options) {
      try {
        return await client.messages.create(request, requestOptions(options));
      } catch (error) {
        throw callError(error);
      }
    },
  };
}
