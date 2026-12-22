import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

import { expect, test, uniqueKey } from "./fixtures/auth";
import { withToken } from "./fixtures/tokens";

async function connect(baseURL: string, token: string) {
  const client = new Client({ name: "doozy-e2e", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/api/mcp", baseURL), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  return client;
}

const json = (result: Awaited<ReturnType<Client["callTool"]>>) => {
  expect(result.isError ?? false).toBe(false);
  return result.structuredContent as Record<string, unknown>;
};

test("MCP through the real server: create, move, and the token in the card's history", async ({
  page,
  playwright,
  baseURL,
}) => {
  await withToken(
    async (token) => {
      const key = uniqueKey();
      const api = await playwright.request.newContext({
        baseURL,
        extraHTTPHeaders: { authorization: `Bearer ${token}` },
      });
      expect(
        (await api.post("/api/v1/projects", { data: { key, name: `MCP ${key}` } })).status(),
      ).toBe(201);
      await api.dispose();

      const client = await connect(baseURL!, token);
      try {
        const created = json(
          await client.callTool({
            name: "create_task",
            arguments: { project: key, title: "Cartão X", priority: "high" },
          }),
        );
        expect(created).toMatchObject({ ref: `${key}-1`, priority: "high" });
        const moved = json(
          await client.callTool({
            name: "move_task",
            arguments: { ref: `${key}-1`, status: "in_progress" },
          }),
        );
        expect(moved).toMatchObject({ status: "in_progress" });
      } finally {
        await client.close();
      }

      await page.goto(`/projects/${key}/tasks/1`);
      const history = page.getByRole("list", { name: "Histórico do cartão" });
      await expect(history.locator("[data-actor=agent]").first()).toContainText("e2e-mcp");
    },
    { name: "e2e-mcp" },
  );
});

test("MCP: a read token lists only read tools; no token is 401", async ({ baseURL, request }) => {
  await withToken(
    async (token) => {
      const client = await connect(baseURL!, token);
      try {
        const names = (await client.listTools()).tools.map((t) => t.name).sort();
        expect(names).toEqual([
          "get_project",
          "get_task",
          "get_today",
          "list_projects",
          "list_questions",
          "list_tasks",
          "search",
        ]);
      } finally {
        await client.close();
      }
    },
    { name: "e2e-mcp-read", scope: "read" },
  );
  const anonymous = await request.post("/api/mcp", {
    headers: { accept: "application/json, text/event-stream" },
    data: { jsonrpc: "2.0", id: 1, method: "tools/list" },
  });
  expect(anonymous.status()).toBe(401);
});
