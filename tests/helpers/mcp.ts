/**
 * An MCP client (the official SDK's) connected to /api/mcp's handler — the same code as the route
 * file — against a test database, without a server.
 */
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

import { actorFromHeaders } from "@/server/auth/request-actor";
import type { Database } from "@/server/db/client";
import type { ReviewDeps } from "@/server/github/pr-review";
import { handleMcp } from "@/server/mcp/server";
import type { AiRuntime } from "@/server/services/ai";
import type { GapReader } from "@/server/services/gap-analysis";

export const MCP_URL = "http://doozy.test/api/mcp";

/**
 * `ai`: the AI the tools get (a fake client in tests); absent, AI is off. `reviewer`: the criteria
 * reviewer's model and GitHub (T3.6); absent, not configured. `github`: the GitHub App's reads
 * for "O que está faltando" (T3.4); absent, no GitHub.
 */
export type McpOptions = {
  ai?: () => AiRuntime;
  reviewer?: () => ReviewDeps;
  github?: () => GapReader | null;
};

export function mcpFetch(db: () => Database, options: McpOptions = {}) {
  const deps = {
    db,
    actor: (headers: Headers) => actorFromHeaders(headers, { db, sessionUser: async () => null }),
    ai: options.ai,
    reviewer: options.reviewer,
    github: options.github,
  };
  return (url: string | URL, init?: RequestInit) => handleMcp(new Request(url, init), deps);
}

export async function mcpClient(db: () => Database, token: string, options: McpOptions = {}) {
  const client = new Client({ name: "doozy-tests", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(MCP_URL), {
    fetch: mcpFetch(db, options),
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return client;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- tests read tool results loosely
export type ToolOutcome = { text: string; data: any; isError: boolean };

/** Calls a tool; `text` is its summary, `data` the JSON (structuredContent). */
export async function callTool(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<ToolOutcome> {
  const result = await client.callTool({ name, arguments: args });
  const content = result.content as Array<{ type: string; text?: string }>;
  return {
    text: content[0]?.text ?? "",
    data: result.structuredContent,
    isError: result.isError === true,
  };
}
