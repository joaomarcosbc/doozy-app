import { describe, expect, it } from "vitest";

import { AiCallError, anthropicClient, requestOptions, type AiRequest } from "@/server/ai/client";

// The real SDK client (T3.1, T3.3) with a stubbed `fetch`: nothing reaches the network.

const REQUEST: AiRequest = {
  model: "claude-opus-5-5",
  max_tokens: 100,
  messages: [{ role: "user", content: "Olá" }],
};

const MESSAGE = {
  id: "msg_test",
  type: "message",
  role: "assistant",
  model: "claude-opus-5-5",
  content: [{ type: "text", text: "{}", citations: null }],
  stop_reason: "end_turn",
  stop_sequence: null,
  usage: { input_tokens: 10, output_tokens: 2 },
};

/** A `fetch` that answers `status` (the message on 200) and counts the calls. */
function stubFetch(status = 200) {
  const calls: Array<{ url: string; signal: AbortSignal | null | undefined }> = [];
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), signal: init?.signal });
    const body =
      status === 200 ? MESSAGE : { type: "error", error: { type: "api_error", message: "x" } };
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

describe("anthropicClient", () => {
  it("works without options (the T3.1/T3.5/T3.6 calls) and with every option", async () => {
    const { fetch, calls } = stubFetch();
    const client = anthropicClient("sk-test", { fetch });
    await expect(client.createMessage(REQUEST)).resolves.toMatchObject({ stop_reason: "end_turn" });
    await expect(client.createMessage(REQUEST, {})).resolves.toMatchObject({
      model: "claude-opus-5-5",
    });
    await expect(
      client.createMessage(REQUEST, { maxRetries: undefined, timeoutMs: undefined }),
    ).resolves.toBeDefined();
    const controller = new AbortController();
    await expect(
      client.createMessage(REQUEST, {
        timeoutMs: 1_500.7,
        maxRetries: 1,
        signal: controller.signal,
      }),
    ).resolves.toBeDefined();
    expect(calls).toHaveLength(4);
    expect(calls[0].url).toContain("/v1/messages");
  });

  it("maxRetries bounds the retries", async () => {
    const { fetch, calls } = stubFetch(500);
    const client = anthropicClient("sk-test", { fetch });
    const error = await client.createMessage(REQUEST, { maxRetries: 0 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AiCallError);
    expect((error as AiCallError).reason).toBe("api_error");
    expect(calls).toHaveLength(1);
  });

  it("a call past its timeout fails as timeout", async () => {
    const fetch = ((_: RequestInfo | URL, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError")),
        );
      })) as typeof globalThis.fetch;
    const client = anthropicClient("sk-test", { fetch });
    const error = await client
      .createMessage(REQUEST, { timeoutMs: 50, maxRetries: 0 })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AiCallError);
    expect((error as AiCallError).reason).toBe("timeout");
  });

  it("requestOptions keeps only the keys that are set", () => {
    expect(requestOptions()).toEqual({});
    expect(requestOptions({ timeoutMs: undefined, maxRetries: undefined })).toEqual({});
    expect(requestOptions({ timeoutMs: 99.9, maxRetries: 1 })).toEqual({
      timeout: 99,
      maxRetries: 1,
    });
  });
});
