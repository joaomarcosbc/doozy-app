/**
 * An MCP client (the official SDK's) connected to /api/mcp's handler — the same code as the route
 * file — against a test database, without a server.
 */
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

import { actorFromHeaders } from "@/server/auth/request-actor";
import type { Database } from "@/server/db/client";
import { handleMcp } from "@/server/mcp/server";

export const MCP_URL = "http://doozy.test/api/mcp";

export function mcpFetch(db: () => Database) {
  const deps = {
    db,
    actor: (headers: Headers) => actorFromHeaders(headers, { db, sessionUser: async () => null }),
  };
  return (url: string | URL, init?: RequestInit) => handleMcp(new Request(url, init), deps);
}

export async function mcpClient(db: () => Database, token: string) {
  const client = new Client({ name: "doozy-tests", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(MCP_URL), {
    fetch: mcpFetch(db),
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
