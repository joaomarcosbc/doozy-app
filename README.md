# Doozy

A personal task board (Trello-style) for my projects, operable by coding agents through a REST API and an
MCP server. Built with Next.js, Postgres (Drizzle) and Better Auth.

Single-user by design. Development notes for agents and humans: [`CLAUDE.md`](CLAUDE.md).

## Connecting an agent

Create a token at `/settings/tokens` (`write` to change cards, `read` to only look). The value (`dz_…`)
is shown once.

**MCP** (Claude Code and other MCP clients), Streamable HTTP at `/api/mcp`:

```sh
claude mcp add --transport http doozy https://doozy.joaomarcos.dev/api/mcp \
  --header "Authorization: Bearer dz_…"
```

Tools: `list_projects`, `get_project`, `list_tasks`, `get_task`, `search`, `get_today` and, with a `write`
token, `create_task`, `update_task`, `move_task`, `add_comment`, `update_checklist`. A `read` token only
sees the read tools. Every change shows in the card's history under the token's name.

**REST API** at `/api/v1`, with the same token in `Authorization: Bearer dz_…`. Reference at `/docs/api`;
OpenAPI 3.1 at `/api/v1/openapi.json`.
