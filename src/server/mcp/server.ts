import { randomUUID } from "node:crypto";

import { createMcpHandler } from "mcp-handler";

import type { ApiDeps } from "@/server/api/handle";
import { NO_REVIEW_DEPS } from "@/server/github/pr-review";
import { aiOf, githubOf, rateLimit } from "@/server/api/handle";
import { toSnake } from "@/server/api/case";
import { serializers } from "@/server/api/serialize";
import type { ServiceContext } from "@/server/services/context";
import { isDomainError, type DomainError } from "@/server/services/errors";
import { describeError, errorBody, HTTP_STATUS } from "@/server/http/errors";

import { TOOLS, type Tool, type ToolContext } from "./tools";

export const MCP_SERVER_INFO = { name: "doozy", version: "1.0.0" };

const INSTRUCTIONS = `Doozy is João's task tracker. Projects have a short uppercase key (e.g. DOOZY) and a board of columns; each column maps to a fixed status: backlog, todo, in_progress (shown as "Fazendo"), review, done. Cards are cited as KEY-N (e.g. DOOZY-12); cards without a project live in the Inbox as INBOX-N. "Blocked" is a flag with a reason, not a status. Everything you change is recorded in the card's history under this token's name. Start with get_today or list_projects when you need context. To work on a project's plan: next_task picks the card, claim_task takes it (before you start), get_task_prompt gives the instructions; cite the card's plan ref (e.g. T2.10) or KEY-N in the branch name and PR title, or link the PR with link_pull_request.`;

type ToolResult = {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

/** A domain error as the tool's answer: validation paths in the tool's (snake_case) names. */
async function errorResult(error: DomainError, tool: Tool, ctx: ToolContext, input: unknown) {
  if (error.code === "validation_failed" && Array.isArray(error.details.issues)) {
    error.details.issues = (error.details.issues as Array<{ path: unknown; message: string }>).map(
      (issue) => {
        const parts = Array.isArray(issue.path) ? issue.path : String(issue.path).split(".");
        const [head = "", ...rest] = parts.map(String);
        return { ...issue, path: [toSnake(head), ...rest].filter(Boolean).join(".") };
      },
    );
  }
  if (error.code === "version_conflict") {
    const ref = (input as { ref?: string }).ref;
    try {
      error.details.current =
        tool.conflictOf?.current && ref
          ? await tool.conflictOf.current({ svc: ctx.svc, params: { ref }, out: ctx.out })
          : undefined;
    } catch {
      error.details.current = undefined;
    }
    if (error.details.current === undefined) delete error.details.current;
  }
  const body = errorBody(error);
  const hint =
    error.code === "version_conflict"
      ? " Someone changed it since you read it: details.current is the card as it is now; check it and retry with its version."
      : "";
  return {
    content: [
      { type: "text" as const, text: `Error ${error.code}: ${error.message}.${hint}` },
      { type: "text" as const, text: JSON.stringify(body) },
    ],
    structuredContent: body as unknown as Record<string, unknown>,
    isError: true,
  };
}

async function runTool(tool: Tool, ctx: ToolContext, input: unknown): Promise<ToolResult> {
  try {
    const { text, data } = await tool.run(ctx, input as never);
    return {
      content: [
        { type: "text", text },
        { type: "text", text: JSON.stringify(data) },
      ],
      structuredContent: data,
    };
  } catch (error) {
    if (isDomainError(error)) return errorResult(error, tool, ctx, input);
    const requestId = randomUUID();
    console.error(
      JSON.stringify({ level: "error", requestId, tool: tool.name, ...describeError(error) }),
    );
    return {
      content: [
        { type: "text", text: `Error internal_error: unexpected error (request ${requestId}).` },
      ],
      isError: true,
    };
  }
}

/** The tools this caller sees: a `read` token only gets the read tools (PRD 5.7). */
export const toolsFor = (scope: "read" | "write") =>
  TOOLS.filter((t) => scope === "write" || t.scope === "read");

const jsonError = (error: DomainError, headers: Record<string, string> = {}) =>
  Response.json(errorBody(error), { status: HTTP_STATUS[error.code], headers });

/**
 * /api/mcp (PRD 5.7): Streamable HTTP, stateless, authenticated by an agent token only (no
 * session cookie: no browser can be made to call it). Each request is counted in the token's rate
 * limit, like the REST API's.
 */
export async function handleMcp(req: Request, deps: ApiDeps): Promise<Response> {
  const headers = req.headers;
  void headers.get("authorization"); // read the request first (Cache Components)
  try {
    const actor = await deps.actor(headers);
    if (!actor || actor.type !== "agent") {
      return Response.json(
        {
          error: {
            code: "unauthorized",
            message: "Send an agent token: Authorization: Bearer dz_…",
            details: {},
          },
        },
        { status: 401, headers: { "www-authenticate": 'Bearer realm="doozy"' } },
      );
    }
    const db = deps.db();
    await rateLimit(db, actor.id);
    const svc: ServiceContext = { db, actor };
    const ctx: ToolContext = {
      svc,
      out: serializers(new URL(req.url).origin),
      ai: aiOf(deps),
      reviewer: deps.reviewer ?? (() => NO_REVIEW_DEPS),
      github: githubOf(deps),
    };
    const handler = createMcpHandler(
      (server) => {
        for (const tool of toolsFor(actor.scope ?? "read")) {
          server.registerTool(
            tool.name,
            {
              title: tool.title,
              description: tool.description,
              inputSchema: tool.input,
              annotations: {
                title: tool.title,
                readOnlyHint: tool.scope === "read",
                destructiveHint: tool.destructive === true,
                openWorldHint: false,
              },
            },
            (input: unknown) => runTool(tool, ctx, input),
          );
        }
      },
      { serverInfo: MCP_SERVER_INFO, instructions: INSTRUCTIONS, telemetry: false },
    );
    return await handler(req);
  } catch (error) {
    if (isDomainError(error)) {
      const retry = error.details.retry_after;
      return jsonError(error, retry ? { "retry-after": String(retry) } : {});
    }
    throw error;
  }
}
