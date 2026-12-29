import type { Client } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { Actor } from "@/server/auth/actor";
import { listTaskActivity } from "@/server/services/activity";
import { createAgentToken, revokeAgentToken } from "@/server/services/tokens";

import { apiClient } from "../helpers/api";
import { setupTestDb } from "../helpers/db";
import { callTool, MCP_URL, mcpClient, mcpFetch } from "../helpers/mcp";

const testDb = setupTestDb();
const db = () => testDb.db;
const api = apiClient(db);
const JOAO: Actor = { type: "user", id: "u-joao", name: "João" };

const READ_TOOLS = [
  "get_digest",
  "get_project",
  "get_task",
  "get_task_prompt",
  "get_today",
  "list_projects",
  "list_questions",
  "list_suggestions",
  "list_tasks",
  "next_task",
  "search",
];
const WRITE_TOOLS = [
  "add_comment",
  "claim_task",
  "create_task",
  "link_pull_request",
  "move_task",
  "review_pull_request",
  "suggest_criteria",
  "suggest_gaps",
  "suggest_next_task",
  "suggest_split",
  "update_checklist",
  "update_task",
];

let WRITE = "";
let READ = "";
let REVOKED = "";
let agent: Client;
let reader: Client;

beforeAll(async () => {
  const svc = { db: testDb.db, actor: JOAO };
  WRITE = (await createAgentToken(svc, { name: "claude-code", scope: "write" })).value;
  READ = (await createAgentToken(svc, { name: "leitor", scope: "read" })).value;
  const r = await createAgentToken(svc, { name: "velho", scope: "write" });
  REVOKED = r.value;
  await revokeAgentToken(svc, r.token.id);
  agent = await mcpClient(db, WRITE);
  reader = await mcpClient(db, READ);
  expect(
    (
      await api.call("POST", "/projects", {
        token: WRITE,
        body: { key: "MCP", name: "Projeto MCP" },
      })
    ).status,
  ).toBe(201);
});

afterAll(async () => {
  await agent?.close();
  await reader?.close();
});

describe("connection and tools", () => {
  it("a write token sees every tool; a read token only the read tools", async () => {
    const all = (await agent.listTools()).tools.map((t) => t.name).sort();
    expect(all).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    const read = (await reader.listTools()).tools;
    expect(read.map((t) => t.name).sort()).toEqual(READ_TOOLS);
    expect(read.every((t) => t.annotations?.readOnlyHint === true)).toBe(true);
    // Input schemas are the API's (snake_case).
    const create = (await agent.listTools()).tools.find((t) => t.name === "create_task")!;
    expect(Object.keys(create.inputSchema.properties ?? {})).toEqual(
      expect.arrayContaining(["project", "title", "description_md", "due_date", "column_id"]),
    );
  });

  it("a read token can't call a write tool", async () => {
    // For a read token the tool doesn't exist.
    await expect(
      reader.callTool({ name: "create_task", arguments: { project: "MCP", title: "nope" } }),
    ).rejects.toThrow(/not found/);
    const { data } = await callTool(reader, "list_tasks", { project: "MCP", q: "nope" });
    expect(data.data).toEqual([]);
  });

  it("no token, an unknown, a revoked token or a session cookie: 401", async () => {
    const fetch = mcpFetch(db);
    const init = (auth?: string, extra: Record<string, string> = {}) => ({
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(auth ? { authorization: auth } : {}),
        ...extra,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    for (const auth of [undefined, "Bearer dz_nope", `Bearer ${REVOKED}`]) {
      const res = await fetch(MCP_URL, init(auth));
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toMatch(/^Bearer/);
    }
    const cookie = await fetch(MCP_URL, init(undefined, { cookie: "better-auth.session_token=x" }));
    expect(cookie.status).toBe(401);
  });
});

describe("each tool through the MCP client", () => {
  it("create_task, get_task, update_task, move_task, add_comment, update_checklist", async () => {
    const created = await callTool(agent, "create_task", {
      project: "MCP",
      title: "Cartão X",
      priority: "high",
      labels: ["mcp"],
    });
    expect(created.isError).toBe(false);
    expect(created.text).toMatch(/^Created MCP-1: Cartão X/);
    expect(created.data).toMatchObject({ ref: "MCP-1", priority: "high", status: "backlog" });

    const moved = await callTool(agent, "move_task", { ref: "MCP-1", status: "in_progress" });
    expect(moved.isError).toBe(false);
    expect(moved.data).toMatchObject({
      status: "in_progress",
      column: { name: expect.any(String) },
    });

    const updated = await callTool(agent, "update_task", {
      ref: "MCP-1",
      blocked: true,
      blocked_reason: "Esperando o João",
      due_date: "2027-01-10",
      expected_version: moved.data.version,
    });
    expect(updated.isError).toBe(false);
    expect(updated.text).toContain("Blocked: Esperando o João");

    const checklist = await callTool(agent, "update_checklist", {
      ref: "MCP-1",
      add: ["um", "dois", "três"],
    });
    expect(checklist.data.checklist.map((i: { text: string }) => i.text)).toEqual([
      "um",
      "dois",
      "três",
    ]);
    const [um, dois] = checklist.data.checklist;
    const ticked = await callTool(agent, "update_checklist", {
      ref: "MCP-1",
      update: [{ id: um.id, done: true }],
      remove: [dois.id],
      add: ["quatro"],
    });
    expect(ticked.text).toContain("[x] um");
    expect(ticked.data.checklist.map((i: { text: string }) => i.text)).toEqual([
      "um",
      "três",
      "quatro",
    ]);

    const comment = await callTool(agent, "add_comment", { ref: "MCP-1", body_md: "Começando." });
    expect(comment.isError).toBe(false);
    expect(comment.data).toMatchObject({ body_md: "Começando.", author: { name: "claude-code" } });

    const task = await callTool(reader, "get_task", { ref: "MCP-1" });
    expect(task.text).toContain("MCP-1: Cartão X");
    expect(task.text).toContain("Checklist: 1/3 done");
    expect(task.data).toMatchObject({
      ref: "MCP-1",
      blocked: true,
      due_date: "2027-01-10",
      comment_count: 1,
      recent_comments: [{ body_md: "Começando." }],
    });

    // The history shows the token's name on every change.
    const history = await listTaskActivity({ db: testDb.db, actor: JOAO }, task.data.id);
    expect(history.items.length).toBeGreaterThan(4);
    expect(new Set(history.items.map((a) => a.actor.name))).toEqual(new Set(["claude-code"]));
  });

  it("list_projects, get_project, list_tasks, search, get_today", async () => {
    await callTool(agent, "create_task", { project: "MCP", title: "Outro cartão", status: "todo" });
    await callTool(agent, "create_task", { title: "Ideia solta" });

    const projects = await callTool(reader, "list_projects");
    expect(projects.text).toMatch(/MCP — Projeto MCP: backlog \d+, todo \d+/);
    expect(projects.data.data.some((p: { key: string }) => p.key === "MCP")).toBe(true);

    const board = await callTool(reader, "get_project", { key: "MCP" });
    expect(board.data.project.key).toBe("MCP");
    const todo = board.data.columns.find((c: { status: string }) => c.status === "todo");
    expect(todo.cards.map((t: { title: string }) => t.title)).toContain("Outro cartão");

    const list = await callTool(reader, "list_tasks", { project: "MCP", status: "todo" });
    expect(list.data.data.map((t: { title: string }) => t.title)).toEqual(["Outro cartão"]);
    const inbox = await callTool(reader, "list_tasks", { inbox: true });
    expect(inbox.text).toMatch(/INBOX-\d+ \[backlog\] Ideia solta/);
    const page = await callTool(reader, "list_tasks", { project: "MCP", limit: 1 });
    expect(page.data.next_cursor).toEqual(expect.any(String));
    const next = await callTool(reader, "list_tasks", {
      project: "MCP",
      limit: 1,
      cursor: page.data.next_cursor,
    });
    expect(next.data.data[0].id).not.toBe(page.data.data[0].id);

    const found = await callTool(reader, "search", { q: "cartao" });
    expect(found.data.data.map((r: { ref: string }) => r.ref)).toEqual(
      expect.arrayContaining(["MCP-1", "MCP-2"]),
    );
    expect((await callTool(reader, "search", { q: "MCP-2" })).data.data[0]).toMatchObject({
      ref: "MCP-2",
      exact: true,
    });

    const today = await callTool(reader, "get_today");
    expect(today.text).toMatch(/^Hoje \d{4}-\d{2}-\d{2}: 1 in progress, 1 blocked/);
    expect(today.text).toContain("MCP-1");
    expect(today.data.counts.inbox).toBeGreaterThan(0);
  });
});

describe("list_questions (T2.7)", () => {
  it("lists the brain's open questions; waiting_on J is João's queue", async () => {
    const questions = [
      "## Fecham o escopo",
      "",
      "| # | Pergunta | Quem | Resposta |",
      "|---|---|---|---|",
      "| P1 | Só para **mim**? | J | |",
      "| P2 | Qual domínio? | J | **18/12/2026:** o próprio |",
      "| P3 | Quem publica? | M | |",
    ].join("\n");
    const plan =
      "## FASE 0 — Base\n\n### T0.1 — Uma\n**Prompt:**\n> Faça.\n\n> ⚠️ **PENDÊNCIA:** P1.\n";
    const sync = await api.call("POST", "/projects/MCP/brain-sync", {
      token: WRITE,
      body: { plan, questions },
    });
    expect(sync.status).toBe(200);

    const mine = await callTool(reader, "list_questions", { project: "MCP", waiting_on: "J" });
    expect(mine.isError).toBe(false);
    expect(mine.data.data.map((q: { ref: string }) => q.ref)).toEqual(["P1"]);
    expect(mine.text).toMatch(/^1 question:\nMCP P1 \[open, J\] Só para mim\? — cited by MCP-\d+$/);

    const all = await callTool(reader, "list_questions", { project: "MCP", state: "all" });
    expect(all.data.data).toHaveLength(3);
    const bad = await callTool(reader, "list_questions", { project: "NOPE" });
    expect(bad.isError).toBe(true);
  });
});

describe("errors", () => {
  it("version_conflict carries the current card; validation names the tool's fields", async () => {
    const created = await callTool(agent, "create_task", { project: "MCP", title: "v1" });
    await callTool(agent, "update_task", { ref: created.data.ref, title: "v2" });
    const stale = await callTool(agent, "update_task", {
      ref: created.data.ref,
      title: "v3",
      expected_version: created.data.version,
    });
    expect(stale.isError).toBe(true);
    expect(stale.text).toMatch(/^Error version_conflict/);
    expect(stale.data.error.details.current).toMatchObject({ ref: created.data.ref, title: "v2" });

    const blocked = await callTool(agent, "update_task", { ref: created.data.ref, blocked: true });
    expect(blocked.isError).toBe(true);
    expect(blocked.data.error.details.issues[0].path).toBe("blocked_reason");

    const both = await callTool(agent, "move_task", {
      ref: created.data.ref,
      status: "todo",
      column_id: created.data.column_id,
    });
    expect(both.isError).toBe(true);
    expect(both.data.error.code).toBe("validation_failed");

    const missing = await callTool(agent, "get_task", { ref: "MCP-999" });
    expect(missing.isError).toBe(true);
    expect(missing.data.error.code).toBe("not_found");
  });

  it("update_checklist is all or nothing", async () => {
    const created = await callTool(agent, "create_task", { project: "MCP", title: "lista" });
    const res = await callTool(agent, "update_checklist", {
      ref: created.data.ref,
      add: ["entra?"],
      remove: ["00000000-0000-4000-8000-000000000000"],
    });
    expect(res.isError).toBe(true);
    expect((await callTool(agent, "get_task", { ref: created.data.ref })).data.checklist).toEqual(
      [],
    );
  });
});
