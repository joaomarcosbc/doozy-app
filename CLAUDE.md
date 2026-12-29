@AGENTS.md

# CLAUDE.md — Doozy app

How to build Doozy. **What** to build and **why** live in the brain, at `~/dev/doozy/brain` (private).
**The brain wins**: if this file disagrees with the brain, the brain is right. Fix this file.

Before any task, read, in this order:

1. `~/dev/doozy/brain/AGENTS.md`
2. `~/dev/doozy/brain/arquitetura/project-context.md` (critical rules)
3. `~/dev/doozy/brain/produto/PRD-Doozy.md`
4. The task in `~/dev/doozy/brain/produto/Plano-Implementacao.md`
5. `~/dev/doozy/brain/arquitetura/adr/` and `~/dev/doozy/brain/decisoes.md`

Always reference the brain by absolute path (`~/dev/doozy/brain`). Worktrees live elsewhere, so `../brain` breaks.

## This repo is public

`joaomarcosbc/doozy-app` is **public**. Never commit `.env*` (only `.env.example`, without values), tokens,
secrets, or anything from other projects' brains, not even in fixtures, tests or snapshots.
Test fixtures are synthetic (`tests/fixtures/`). Tests that read real brains under `~/dev/*/brain` skip
themselves when the folder doesn't exist (CI).

## Commands

Node 24 (`.nvmrc`, run `nvm use`), pnpm (version pinned in `packageManager`).

| Command                                    | What it does                                                                                         |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| `pnpm dev`                                 | Dev server on http://localhost:3000                                                                  |
| `pnpm build` / `pnpm start`                | Production build / serve it                                                                          |
| `pnpm lint`                                | ESLint (`eslint-config-next` + Prettier compat)                                                      |
| `pnpm format` / `pnpm format:check`        | Prettier (with the Tailwind class sorter)                                                            |
| `pnpm typecheck`                           | `next typegen && tsc --noEmit` (route types need `typegen` first)                                    |
| `pnpm test`                                | Vitest, all projects: unit and integration (integration needs `pnpm db:up`)                          |
| `pnpm test:unit` / `pnpm test:integration` | One Vitest project                                                                                   |
| `pnpm test:watch`                          | Vitest in watch mode                                                                                 |
| `pnpm test:e2e`                            | Playwright. Locally against `next dev` on port 3100; with `CI=1`, against `next build && next start` |
| `pnpm db:up`                               | Starts Postgres 17 (docker compose, `127.0.0.1:55432`)                                               |
| `pnpm db:generate`                         | Generates a SQL migration in `drizzle/` from `src/server/db/schema.ts`                               |
| `pnpm db:migrate`                          | Applies migrations (`src/server/db/migrate.ts`)                                                      |
| `pnpm db:seed`                             | Replaces the example project `EX`                                                                    |
| `pnpm db:studio`                           | Drizzle Studio                                                                                       |
| `pnpm doozy …`                             | The `doozy` CLI from source (see CLI below)                                                          |

First E2E run on a machine: `pnpm exec playwright install chromium`.

CI (`.github/workflows/ci.yml`) runs lint, format check, typecheck, unit tests and E2E on every PR.

## Versions

Next.js 16.5 (App Router, Turbopack, **Cache Components on**), React 19.3, TypeScript strict, Tailwind 4,
shadcn/ui (`base-nova` style, on Base UI, not Radix), Vitest 5, Playwright 1.66. Exact versions: `package.json`.

**Do not code Next.js from memory.** Read `node_modules/next/dist/docs/` for the installed version first
(see `AGENTS.md`). Same for every other library: read the README/docs in the installed package.

## Layout

```
src/
  app/
    (auth)/login/          GitHub login
    (app)/                 Authenticated screens: hoje, inbox, projects/[key], settings
    api/v1/                REST API
    api/mcp/               MCP server
    api/github/webhook/    Webhooks (phase 2)
  server/
    db/                    Drizzle schema, client
    services/              Business rules (the only layer that touches the DB)
    auth/                  Session, agent tokens, Actor
    brain/                 Plan, questions and decisions parsers (phase 2)
    github/                GitHub App (phase 2)
    ai/                    Anthropic client, context, suggestions (phase 3)
  lib/                     Shared zod schemas, utilities (client-safe)
  components/              UI (shadcn/ui in components/ui)
packages/cli/              `doozy` CLI (T2.12)
tests/                     unit/, integration/, e2e/, fixtures/ (synthetic only)
drizzle/                   Generated SQL migrations
```

## Database

- Drizzle ORM 0.45 with `pg` (node-postgres) in every environment: Docker locally and in CI, Neon in
  production (pooled `DATABASE_URL`; `attachDatabasePool` on Vercel). Same driver everywhere, TCP on Fluid
  Compute, interactive transactions. See ADR-0006 in the brain.
- Schema: `src/server/db/schema.ts`. Shared enums and constants: `src/lib/domain.ts`.
- `src/server/db/env.ts` is safe for app code; `load-env.ts` (reads `.env*` files) is for scripts only:
  importing filesystem code into the app makes Turbopack trace the whole project.
- **Migrations are SQL files in `drizzle/`, generated and committed. Never `drizzle-kit push`.** Change the
  schema, run `pnpm db:generate`, read the SQL, commit both. Don't edit an applied migration; add a new one.
  After rebasing onto a branch that added a migration, regenerate yours: the migrator skips migrations whose
  journal timestamp is older than the last applied one (`tests/unit/migrations.test.ts` checks the order).
- `pnpm db:migrate` uses Drizzle's programmatic migrator under a Postgres advisory lock, over
  `DATABASE_URL_UNPOOLED` when set. Not `drizzle-kit migrate`, which can fail silently.
- Table constraints referenced by foreign keys must be `unique()` constraints, not `uniqueIndex()`:
  drizzle-kit creates indexes after foreign keys.
- `tasks.rank` is `text COLLATE "C"`: fractional-index keys compare byte-wise.
- Search (`0003_search_config`): `tasks.search_vector` and `comments.search_vector` are stored generated
  `tsvector` columns in the `doozy_pt` configuration (`portuguese` + `unaccent`), **not in the Drizzle schema**.
  drizzle-kit doesn't know them: changing the type of `title`, `description_md` or `body_md` needs a hand-written
  migration that drops and recreates them, and changing `doozy_pt` needs a rewrite of the stored vectors.
- The DB enforces invariants where it can: key format; `(project_id, number)`; a task's
  `(column_id, project_id, status)` must match its column (so moving a task updates column and status in
  the same statement, and a non-empty column can't change status or be deleted); `completed_at` ⇔ `done`;
  Inbox shape. Services still validate first and return domain errors.
- `project_key_aliases` holds every key a project has had, including the current one; the project service
  writes it with `projects.key` in the same transaction, which keeps keys unique across history.
- `pnpm db:seed` only runs against a local host unless `ALLOW_SEED=1`. `next dev`, `pnpm db:migrate` and the
  E2E session fixture refuse a non-local `DATABASE_URL` unless `ALLOW_REMOTE_DATABASE=1`: the Neon integration
  puts the production URL in the Development environment, so `vercel env pull` would point dev at production.
- Integration tests: call `setupTestDb()` at the top of the file to get a fresh, migrated database cloned
  from a per-run template (`tests/helpers/global-setup.ts`). Concurrent runs don't interfere.

## Auth

- Better Auth 1.7 (`src/server/auth/auth.ts`), GitHub only, Drizzle adapter with the plural tables
  `users`, `sessions`, `accounts`, `verifications`. Mounted at `/api/auth/*`.
- **One account.** `user.validateUserInfo` checks the fresh GitHub profile's `login` (and numeric `id`,
  when `ALLOWED_GITHUB_ID` is set) against `ALLOWED_GITHUB_LOGIN` on user creation and on every sign-in; anything else lands on
  `/login?error=access_restricted` with nothing written. `databaseHooks.session.create.before` is a second
  gate. Account linking and the self-service user endpoints (`/update-user`, …) are disabled.
- `src/server/auth/index.ts`: `getAuth()`, `getCurrentUser()` (per-request), `requireUser()` (redirects to
  `/login`), `getActor()`. `getCurrentUser()` re-checks the allowlist, so a changed allowlist ends old
  sessions at once. Sign in/out are Server Actions (`src/server/auth/actions.ts`).
- Protection: `src/proxy.ts` redirects requests without a session cookie to `/login` (optimistic; `/api/*`
  excluded, routes authenticate themselves). The `(app)` layout validates the session in `<Suspense>`.
- Cache Components: read the request (`await headers()`) **before** touching the DB or `getAuth()`, so
  prerendering never opens a connection.
- `Actor` (`src/server/auth/actor.ts`): `{ type: 'user' | 'agent' | 'github' | 'system', id, name }`;
  agents also carry `scope` (`read` | `write`).
- Agent tokens (PRD 5.4, T1.9): `dz_` + 32 random bytes in base62 (`src/server/auth/agent-token.ts`).
  `agent_tokens` keeps only the SHA-256 and the last 4 characters; the value is returned once by
  `createAgentToken` and shown once on `/settings/tokens`. `getActor()` reads `Authorization` first:
  `Bearer dz_…` → `authenticateAgentToken` → `{ type: 'agent', id, name, scope }`; any other or
  revoked credential → `null` (401), never a fallback to the cookie. Every request looks the token up
  again, so revoking is immediate. `last_used_at` is written at most once per minute. `requireActor()`
  throws `unauthorized` for routes. Token management (create, list, revoke) is user-only.
- E2E signed in: import `test` from `tests/e2e/fixtures/auth.ts`. It writes a session row into the local
  database (refuses a remote one) and signs the cookie with `BETTER_AUTH_SECRET` from the env or
  `.env.local`. Use role locators (`getByRole`): Next keeps visited pages mounted but hidden.
- Tests: `tests/integration/auth.test.ts` runs the real OAuth callback against a fake GitHub (`fetch` stub).
- Local dev: `.env.local` needs `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL` and a dev OAuth App's
  `GITHUB_CLIENT_ID`/`GITHUB_CLIENT_SECRET` (callback `http://localhost:3000/api/auth/callback/github`).

## Como escrever um serviço

Business rules live only in `src/server/services/`. A service is a plain async function that takes a
`ServiceContext` (`{ db, actor }`) and validated input, and returns plain data or throws a `DomainError`.
Route handlers, MCP tools and Server Actions build the context, call the service, and translate the result.

```ts
// src/server/services/projects.ts (abridged)
export async function updateProject(
  svc: ServiceContext,
  ref: string,
  input: UpdateProjectInput,
  options: { expectedVersion?: number } = {},
) {
  const patch = parseInput(updateProjectInput, input); // zod → validation_failed
  return withTransaction(svc, async ({ tx, record }) => {
    // one transaction
    const found = await findProject(tx, ref);
    if (!found) throw notFound("project", ref); // domain error, stable code
    const { before, after } = await updateVersioned(tx, projects, found.id, patch, {
      entity: "project",
      expectedVersion: options.expectedVersion, // If-Match → version_conflict
    });
    await record({
      action: "project.updated",
      entityType: "project",
      entityId: after.id,
      projectId: after.id,
      diff: diffFields(before, after, EDITABLE),
    });
    return after; // change + activity commit together
  });
}

// An API route (T1.10) only translates:
try {
  return Response.json(await updateProject(svc, key, body, { expectedVersion }));
} catch (e) {
  return toErrorResponse(e);
}
```

Rules:

- **Every write goes through `withTransaction(svc, fn)` and calls `record()`** for each change. If `fn`
  throws, the change and its activity are both rolled back. Activity `diff` is before → after
  (`diffFields`) for updates, a small snapshot for creations.
- **Scopes** (`src/server/services/access.ts`): `withTransaction` calls `requireWrite(svc)` first, so a
  `read` token can't write anything (`forbidden`, 403). Actions only João's session may do (deleting a
  project, managing tokens) call `requireUserActor(svc)` at the top of the service.
- Validate with the shared zod schemas in `src/lib/schemas/` (`parseInput`), never trust the caller.
- Editable rows have `version`; update them with `updateVersioned()`, which locks the row, checks
  `expectedVersion` and bumps it. A mismatch throws `version_conflict` carrying the current row.
- Throw domain errors from `src/server/services/errors.ts` (`not_found`, `validation_failed`,
  `version_conflict`, `conflict`, `forbidden`, `unauthorized`, `rate_limited`). Map DB errors you expect
  (e.g. `isUniqueViolation`) to them; let the rest bubble up. `src/server/http/errors.ts` turns them into
  `{ "error": { code, message, details } }` with the right status, and anything unexpected into a 500
  `internal_error` with a logged `request_id`.
- **Compose services through `ctx.svc`.** Inside `withTransaction`, pass `svc` (bound to the transaction)
  to any other service; its `withTransaction` becomes a savepoint, so everything commits or rolls back
  together (e.g. a create plus its `Idempotency-Key` row). Never call a service with the outer, non-tx
  context from inside a transaction: that's a second connection, and it can wait forever on your locks.
- A DB error inside `fn` aborts the transaction; catching it and carrying on doesn't work. Check first,
  or wrap the risky statement in a nested `withTransaction` (savepoint).
- When a write locks several rows (moving or reordering tasks), lock them in a stable order (by id) to
  avoid deadlocks.
- `updateVersioned()` skips no-op updates (version unchanged, `changed: false`): record activity only
  when something changed.
- Services never read cookies, headers or `process.env`, and never decide anything by a column's name.
- Test services in `tests/integration/` against Postgres (`setupTestDb()`), including the failure path.

## MCP

- `/api/mcp` (`src/server/mcp/`): `mcp-handler` 2 on MCP SDK v2 (`@modelcontextprotocol/server`), stateless
  Streamable HTTP. The installed packages ship no docs; read their `.d.ts`.
- Agent tokens only (no session cookie), counted in the same rate limit as `/api/v1`. The server is built per
  request, so a `read` token's server registers only the read tools.
- Tools (`tools.ts`) take the API's snake_case input schemas and call the API endpoints' `run` through the
  registry, so their JSON is the API's. Each answers a short text summary plus the JSON (also as
  `structuredContent`); domain errors come back as `isError` results with the API's error body (input that fails the tool's own schema gets the SDK's plain-text validation error).
- Agent tools (T2.10, `src/server/services/agent-work.ts`): `claim_task` (`POST /tasks/{ref}/claim`) locks the
  card, moves it to `in_progress`, sets `assignee_type`/`assignee_id` to the caller and comments, signed by it.
  A card is taken only while it is `in_progress` with another assignee whose own history entries on it are
  newer than 24 h (`CLAIM_IDLE_MS`): others' activity (João's comment) doesn't extend it, and out of
  `in_progress` the assignee is just a record. Refused with `conflict`: taken, done, blocked, archived card or
  project. João's session may always take a card. `next_task` (`GET /projects/{key}/next-task`) orders by
  epic position, plan ref (`T2.10` → 2, 10), card number, and skips `plan_done` divergences, blocked, in
  review, taken (or `in_progress` with no assignee), waiting on a dependency (done in Doozy or in the plan,
  or archived, doesn't block), or with an open pendency: one citing no `P<n>`, or citing a question that
  isn't `answered` (or wasn't imported). `get_task_prompt` is `agentPromptFor` (`task-plan.ts`), the card
  page's prompt. `link_pull_request` writes a `task_links` row (`moves_card` true, `state` null until a
  webhook) without calling GitHub; the PR number is normalized (`007` → `7`).
- AI tools (T3.5, T3.4): `suggest_next_task`, `suggest_split`, `suggest_criteria`, `suggest_gaps` (write
  scope; see AI below). They
  only create suggestions; accepting stays João's, in the app.
- Tests: `tests/helpers/mcp.ts` connects the SDK client to the handler without a server; `tests/e2e/mcp.spec.ts`
  goes through the real server.

## CLI

- `packages/cli` (T2.12, PRD RF-34, RF-22a): the `doozy` command, a pnpm workspace package with no
  dependencies. Node runs its TypeScript as is (type stripping): imports end in `.ts`, only erasable syntax
  (`packages/cli/tsconfig.json`, checked by `pnpm typecheck`). It never imports from `src/`. Run it with
  `pnpm doozy …` or `node packages/cli/src/main.ts …` (or link it: `bin` is `src/main.ts`).
- Commands: `login [--url]` (token pasted or piped, checked on `/me`), `add "texto" [-p CHAVE]`,
  `ls [-p CHAVE|INBOX] [-s STATUS]`, `show CHAVE-N`, `move CHAVE-N STATUS` (English or PT-BR status),
  `today`, `sync-brain [-p CHAVE] [--dir PASTA]`. `--json` prints the API's JSON. It only calls `/api/v1`.
- Config: `~/.config/doozy/config.json` (`{ url?, token }`), file 600 in a 700 folder, written through a
  temp file created with that mode; a config others can read is closed again on the next run. `DOOZY_URL`
  and `DOOZY_CONFIG` override URL and path. Default URL `https://doozy.joaomarcos.dev`; plain HTTP only for
  localhost. Redirects are refused, so the token goes only to that origin.
- **The token never appears in output or errors**: everything printed goes through `redact()`
  (the saved token and anything shaped `dz_…`). There's no `--token` flag (shell history).
- `sync-brain` reads `plan_path` under `brain_local_path` (`~` expanded; both in the API's project) and
  posts `brain-sync`; without `-p`, every upload-sourced project whose local folder holds the current one.
  It sends `commit_sha` only when the files match the brain's `HEAD`. Questions and decisions files are sent
  only when the project has their path and the OpenAPI document lists the field in `brain-sync`'s body.
  Same for `brain_files` (T3.2): which expected files exist and the first 4,000 characters of each ADR.
- Tests: `tests/unit/cli.test.ts`; `tests/integration/cli.test.ts` runs the commands through
  `apiClient(...).fetch()` (the real handler, no server); `tests/e2e/cli.spec.ts` runs the process.

## GitHub App

- One App for Doozy (ADR-0003), set up per `docs/github-app.md`. Env: `GITHUB_APP_ID`, `GITHUB_APP_SLUG`,
  `GITHUB_APP_PRIVATE_KEY`, `GITHUB_APP_WEBHOOK_SECRET`, read only in `src/server/github/config.ts`. All
  optional: without them webhooks answer 503 and `/settings/github` explains what's missing.
- `POST /api/github/webhook` (`src/server/github/webhook.ts`) verifies the signature on the raw body first,
  then calls `receiveGitHubWebhook` (`src/server/services/github.ts`) as the `github` actor. The delivery
  row (`github_deliveries`, by `X-GitHub-Delivery`) commits with the effects: a processed delivery is
  skipped, a failed one leaves nothing and can be redelivered (GitHub never retries on its own). Add an event's handler to `HANDLERS` there; handlers run
  inside that transaction and must not call GitHub (do that before, or in a later step).
- GitHub API calls go through `GitHubAppClient` (`src/server/github/client.ts`), so tests pass a stub.
- Project link (T2.2): `updateProjectLink` (`src/server/services/project-link.ts`) saves app repo, brain
  source (`github` | `upload`), brain repo and paths. A new repo must be in `listInstalledRepos` (non-suspended
  installations); an already-saved one stays valid. After saving, `checkBrainFiles`
  (`src/server/github/brain-files.ts`) looks for the files on the default branch: missing ones are warnings
  (`?missing=` on the settings page), never a refusal. Several projects may share one brain.
- Plan import (T2.4): `importPlan` (`src/server/services/plan-import.ts`) is the one import, for every
  trigger: the settings button and a brain `push` (`importPlanFromGitHub` / `readPushedPlans` in
  `src/server/github/brain-import.ts`, which read GitHub first), and `POST /api/v1/projects/{key}/brain-sync`
  (upload). One transaction; locks the project's cards (by id), then the project. Reimport rewrites only
  the plan fields (`PLAN_FIELDS`), never status, column, rank, priority, labels, comments or checklist.
  A manual card titled `T2.4 — …` is adopted instead of duplicated. Divergence (`src/lib/plan.ts`) is
  computed from `plan_done` and the status, never stored and never applied on its own.
  Never call the GitHub API while rendering a page (T2.9).
- Questions and decisions (T2.7): pure parsers `parseQuestions` / `parseDecisions` (`src/server/brain/`,
  over `markdown-tables.ts`) find columns by header, never position. They ride the same `importPlan`
  (`questions` / `decisions` inputs; `brain-sync` body fields of the same names): a file that's sent
  replaces the project's `questions` / `decisions` rows in the import's transaction, a file not sent
  (no path, missing on GitHub, not uploaded) leaves them as they were. A push touching any of the three
  paths rereads all three at the tip. "Precisa de mim" (`/me`) = `listQuestions({ waitingOn: ME })`:
  open or partial, `'J' = ANY(waiting_on)` (words of `Quem`, uppercased). `GET /api/v1/questions` and
  the MCP `list_questions` share that service. Real-brain tests (`brain-files.real.test.ts`) assert
  only structure and counts.
- Plan card (T2.5): the panel shows the plan fields read-only (`PlanContent`), with phase, dependencies and
  brain from `getTaskPlanContext` (`src/server/services/task-plan.ts`). `updateTask` refuses a new title
  on a card still in the plan (the brain owns it). "Copiar prompt para agente" is `buildAgentPrompt`
  (`src/lib/agent-prompt.ts`, PRD 5.13), pure, built on the server; `get_task_prompt` (T2.10) reuses it.
- Dependencies (T2.6): `src/server/services/dependencies.ts`. `addDependency` refuses self, Inbox cards and
  cycles (the message names the path). Every dependency write, the plan import's included, takes one
  advisory lock, so no two writes close a cycle together; the check is a BFS over cards (`pathBetween`),
  linear even on dense plan phases. A plan edge that would close a cycle is skipped with a
  `dependency_cycle` warning; a manual pair the plan declares becomes `plan`. Plan dependencies can't be
  removed in Doozy. `getTask` returns `dependencies`
  (API/MCP `get_task` too); the board card shows open ones as a warning, never a lock. The phase filter and
  lanes (`?fase=`, `?raias=fase`) are client-side in `BoardColumns`: the board is a layout, which never
  sees search params. Card links and the panel's close link carry the query, so opening a card keeps the view.
- PRs, branches and commits (T2.8): `src/server/services/github-links.ts`, citations in
  `src/server/github/citations.ts`. `task_links` holds the links; CI state is `commit_checks` per commit,
  aggregated at read time for the PR's head (`linksOf`). The card shows its PR and CI; `getTask` returns
  `links`. A stranger's fork PR (the repo is public; `isTrustedPullRequest`) is linked with `moves_card` false
  and moves nothing. Failed deliveries are redelivered by the `github-redeliver` schedule (`vercel.ts`, a `path`
  target guarded by `CRON_SECRET`, `src/server/github/redeliver.ts`).
- Repo activity (T2.9): `src/server/services/repo-activity.ts` keeps an app repo's default-branch commits
  (30 days), PRs (open, plus 10 days after closing, for the weekly digest) and the newest deployment per environment, from `push`,
  `pull_request` and `deployment_status`, whether or not they cite a card; `repo` is lowercase there. The
  history before the install comes from `syncRepoActivity` (`src/server/github/repo-sync.ts`): read through
  `GitHubAppClient.readRepoActivity` first, then one store transaction; runs on saving a new app repo, on the
  Setup URL and on "Sincronizar". `repo_syncs` skips a sync within 5 minutes of the last attempt (the short
  cache; 1 minute after a failure). A repo that stops being any project's app repo loses all its rows
  (`forgetOrphanRepos`, on link changes and every prune). `commit_checks.repo` is lowercase too; `ciOf`
  matches any spelling. The panel (`/projects/[key]/repo`) reads only `getRepoActivity`;
  `tests/integration/repo-activity-render.test.ts` renders it with every GitHub client throwing.
- Brain skeleton (T3.7, "Criar brain" on the settings of a project without a brain): templates in
  `src/server/brain/templates/` (pure, no AI; the generated plan, questions and decisions must parse
  cleanly, `tests/unit/brain-skeleton.test.ts`). `createBrain` (`src/server/github/brain-skeleton.ts`)
  checks first (`brainSkeletonTarget`: user only, no brain, not any project's app or brain repo), calls
  `GitHubAppClient.openBrainPullRequest`, then `linkCreatedBrain` links in one transaction and records
  `project.brain_created` with the PR. The PR logic (`brain-pr.ts`) runs on a bare `request`, tested on
  `tests/helpers/fake-github-repo.ts`: only an empty repo qualifies (blobs limited to `README*`,
  `LICENSE*`, `.gitignore`, `.github/**`); a repo with no commit gets a placeholder README by the
  Contents API first (the Git Data API answers 409); this project's open PR from `doozy/brain-skeleton`
  is returned, and that branch is moved only when its tip is this project's skeleton commit. The
  App's only write: Contents and Pull requests write are optional and App-wide, so the client asks for a
  token scoped to the chosen repo (`docs/github-app.md`, "Create a brain").
- Tests: `tests/integration/github-webhook.test.ts` signs synthetic payloads; `tests/e2e/github.spec.ts`
  goes through the real server with `GITHUB_APP_WEBHOOK_SECRET` (CI sets a throwaway one; locally it
  skips unless you set it).

## AI

- T3.1, `docs/ai.md`. `src/server/ai/`: `config.ts` (the only reader of `ANTHROPIC_API_KEY`, `AI_MODEL`,
  `AI_MONTHLY_BUDGET_USD`), `pricing.ts` (USD per million tokens; a model not listed is refused), `client.ts`
  (`AiClient`, the SDK behind it), `fake.ts` (`fakeAiClient`), `index.ts` (`aiRuntime()`, `aiStatus()`).
  Without a key the AI is off and the screens say so.
- **Tests never call the real API**: pass `fakeAiClient(...)` in the `AiRuntime`; it records the requests.
- `runAi` (`src/server/services/ai.ts`) is the one way to call the model: context → budget → size → call →
  zod. Every outcome but "nothing to send" writes an `ai_runs` row (`ok`, `error` with the cost of what came
  back, `blocked_budget` with cost 0). The cap is checked before the call against the month's spend
  (`America/Sao_Paulo`, `ai-usage.ts`); a single call may overshoot it. A request over `maxInputChars`
  (`AI_MAX_INPUT_CHARS` = 200k characters by default) is an `error` run (`request_too_large`), nothing sent.
  `strict: true` refuses when any asked project left the context (single-project features use it); a
  `prompt` function gets the context, so what it adds is only about projects in it (the general digest).
  Errors are `conflict` with `details.reason` (`ai_not_configured`, `ai_budget_reached`, …; PT-BR in
  `form-errors.ts`).
- Context (`ai-context.ts`): only projects with `ai_enabled` (off by default, user-only toggle in the
  project's settings) and not archived; only plan cards, questions, decisions and GitHub metadata. Never
  manual cards, descriptions, comments or checklists. GitHub data (links, PRs, commits, deploys) only from
  the project's own app/brain repos, minus any repo an AI-off or archived project uses: `citedCards` links
  a `KEY-N` cited in any repo. Text inside `<project>` is escaped and the output decoded (`ai/escape.ts`).
  **Shared brain, strict (T3.8)**: `aiBoundaries` (one query) holds the closed projects' repos, brains (by
  `brain_repo`, or `brain_local_path` normalized in `src/lib/brain-path.ts`) and plan files. A project whose
  brain is a closed project's sends no questions or decisions, in any path; if the plan file is the same too,
  no plan card text either (context, `<week>`, card actions, reviews, gap health). Lists are capped
  (`CONTEXT_LIMITS`). `tests/integration/ai.test.ts` inspects the request.
- **`tests/integration/ai-isolation.test.ts` is the test every AI entry point must join**: a closed project
  with a marker in every field, cross-linked every way, and every entry point run against one capturing
  fake; it iterates over `AI_PURPOSES`, so a new purpose fails until it's exercised there.
- Suggestions (`suggestions.ts`): `createSuggestions` needs no AI. The fingerprint (kind + target +
  normalized action) is unique among `pending` and `dismissed` rows (partial unique index): running twice
  adds nothing, a dismissed one never returns, an accepted one may be proposed again.
  `acceptSuggestion` is user-only, one transaction: the change is applied by the `system` actor with
  `svc.suggestionId` set, so its activity rows cite the suggestion (`activity.suggestion_id`); the decision is
  recorded under João. A card whose version changed since the suggestion needs `taskVersion`, the version
  João confirmed at, and it must still be current. A deleted card sets `task_id` null. Screens: `/me`,
  `/projects/[key]/suggestions`, usage at `/settings/ai`. `GET /api/v1/suggestions` and MCP
  `list_suggestions` list them.
- AI actions (T3.5, `src/server/services/ai-actions.ts`, `docs/ai.md`), each on `runAi`, each ending in
  pending suggestions only: `suggestNextTask` (`readyTasks` in `agent-work.ts`, `next_task`'s first 5 ready
  cards; the output schema is `z.enum` of their refs; `move_task` to `todo` from the backlog, else a `note`
  carrying the card as its target), `suggestSplit` (`split_task`, 2–6 parts; accepting also comments on the
  card) and `suggestCriteria` (`add_criteria`, 1–10; `criteria_in_plan` on a plan card with criteria).
  Purposes `next_task` and `split` (criteria too: no new enum value). They send the project's context plus
  the cards asked about; a dependency in a project with AI off or archived goes only as a count.
- A pending suggestion that still applies is reused (no call); one that doesn't (card changed, checklist
  included, or no longer a candidate) is closed by `obsoleteSuggestions`: `dismissed` by `system`, with
  `result.obsolete` and its fingerprint rewritten, so it doesn't block the same proposal. Staleness of
  `add_criteria`/`split_task` also counts `checklist.*` history (checklist writes don't bump `version`).
  Accepting one closes the other pending ones of its kind on the card.
- Rules and PT-BR reasons for the disabled buttons: `src/lib/ai-actions.ts`; `aiActionsBlock` /
  `cardAiActionsBlock` read the DB only. Entry points: Server Actions `src/app/(app)/ai-actions.ts` (João),
  `POST /projects/{key}/suggestions/{next-task,gaps}`, `POST /tasks/{ref}/suggestions/{split,criteria}` and MCP
  `suggest_*` (write scope). Endpoints get the AI as `ctx.ai()` (`ApiDeps.ai`; absent = off);
  `apiClient(db, { ai })` and `mcpClient(db, token, { ai })` take a fake.
- Caching: `cache_control` on the `<context>` block (`runAi`'s `cache: false` drops every breakpoint, for
  the weekly digest). The AI actions share `AI_ACTIONS_SYSTEM` and `AI_ACTIONS_EFFORT`; anything that
  varies goes in the prompt, after the context. A feature's own stable material goes in `runAi`'s `sources`
  (a second breakpoint, `<sources>`), between the two.
- "O que está faltando" (T3.4, RF-45, `src/server/services/gap-analysis.ts`, purpose and origin
  `gap_analysis`): GitHub is read first, outside any transaction, by `collectGapSources` through a
  `GapReader` (`headCommit`, `readTree`, `readFile`): the app repo's tree and key files, a GitHub brain's
  PRD and ADRs; never a repo an AI-off or archived project uses (its health findings are dropped too). An
  upload brain sends only ADR headers. Symlinks (mode `120000`) are never read. Rendering and bounds are
  pure in `src/server/ai/gap-sources.ts`: the evidence sections (limits, CI, health, tree) have reserved
  budgets, the documents share the rest; `MAX_GAP_INPUT_CHARS` caps the request. Up to 10 gaps, each a `create_task`. A gap is known by its card
  title (fingerprint normalization): dismissed or accepted is never saved again, pending is returned;
  pending ones the model lists in `resolved_earlier` are obsoleted. Endpoints get GitHub as `ctx.github()`
  (`ApiDeps.github`, `githubClientFromEnv` in production); `apiClient`/`mcpClient` take `{ github }`.
- Brain health (T3.2, no AI, every live project with a brain or app repo): rules are pure
  `(snapshot, now)` functions in `src/server/brain/health/rules.ts` (one per PRD 5.15 / RF-43 row, plus the
  plan divergence); a rule without data answers `no_data`, never ok. `buildHealthSnapshot`
  (`services/brain-health.ts`) reads the DB only; GitHub-only data (expected files, ADR headers, branches) is
  collected first into `brain_health_inputs` by `src/server/github/brain-health.ts` (GraphQL: one query for the brain, one per 100 branches up to 3,
  at most one read per project per 5 min) or sent by `brain-sync` (`brain_files`, the CLI fills it). Runs:
  at the end of every `importPlan` as a savepoint that can't fail it, daily (`brain-health` schedule,
  `POST /api/brain-health` + `CRON_SECRET`), and "Rodar agora" on `/projects/[key]/health`. The latest run
  per project is `brain_health_runs`. Findings become suggestions (origin `brain_health`, actor `system`,
  max 20 new per rule, counted after dropping known fingerprints): notes whose text must stay stable (no
  day counts, it's the fingerprint), and `move_task` to done for a card done in the plan. A note in any
  state is never proposed again (accepting it, "Ciente", applies nothing and would free the fingerprint).
  A finding that goes away leaves its suggestion as it was. Inputs are tied to their repo (`files_repo`,
  `branches_repo`); a link change clears the old ones and the project's run, and `forgetOrphanRepos`
  clears files of a repo that is no longer any project's brain.
- Criteria review (T3.6, RF-48, `docs/ai.md`): `src/server/services/pr-reviews.ts` (queue, claim, finish) and
  `src/server/github/pr-review.ts` (`processPrReview`, `requestPrReview`, deps `{ ai, github }` injected).
  The `pull_request` handler only queues a `pr_reviews` row (`ready_for_review`, or `opened` not draft; one
  per card, PR and head sha); the work runs in `after()` and the `pr-reviews` schedule
  (`/api/reviews/run`). Only AI-on projects, their own app repo, PR links with `moves_card`, cards with
  criteria (plan criteria + checklist), and PRs `isTrustedPullRequest` accepts (`src/server/github/trust.ts`:
  head repo = base repo, or author OWNER/MEMBER/COLLABORATOR; a stranger's fork PR is reviewed only on
  demand). The diff (`src/server/review/diff.ts`) is limited and numbered; the output (`review/output.ts`)
  must have one verdict per criterion (`runAi`'s `check`), else `failed` with no comment; evidence outside the
  diff is dropped, a bare `met` becomes `unverifiable`, the model's text is neutralized (`quiet`). The result
  is a card comment by `REVIEWER_ACTOR` (`system`, "Revisor de critérios"); on the PR only with
  `projects.review_comment_on_pr` (user-only), Pull requests write (scoped token) and a trusted PR, posted
  once after the review is saved (`prComment` `posting` → `recordPrComment`), never retried. On demand: panel button, `POST /tasks/{ref}/review`, MCP
  `review_pull_request` (write).
- Weekly digest (T3.3, RF-44, `docs/ai.md`): `src/server/services/digests.ts`; shape and the one renderer
  (screen and e-mail) in `src/lib/digest.ts`. One digest per AI-on project and one general per week
  (`previousWeek`: Monday–Sunday, São Paulo), one `digests` row per (project, week), general = null
  (`unique nulls not distinct`); on demand replaces it. Context, then the `<week>` delta (plan cards by ref,
  manual cards only counted, own-repo PRs, question counts), **no cache breakpoint** (`runAi` `cache: false`:
  nothing reads it again within the cache's lifetime). Each call has a timeout inside the invocation's time
  (`timeoutMs`, 1 retry). Stalled projects (> 14 days without a card created or changing status, a commit or a
  PR; `stalledProjects`, all active projects) come from data and are **never sent**. Output suggestions go
  through `saveAiSuggestions` (origin `digest`); citations outside what was sent are dropped. Schedule
  `weekly-digest` (`POST /api/digests/run` + `CRON_SECRET`, `src/server/jobs/digests.ts`) runs every 15 min on
  Monday 08–10h, in sequence with a 150 s budget, resumable (`running` rows older than 10 min are taken
  over); once the week is complete it e-mails it once through `DigestMailer` (`src/server/email/mailer.ts`,
  only the "not configured" one for now): `deliverDigests` claims the rows first (`email_status` null →
  `pending` + `email_claimed_at`, none `running`; a claim older than 10 min is taken again), so overlapping
  runs send once; `send` times out after 30 s. "Gerar agora" never e-mails and is refused (`digest_emailed`)
  for a digest the e-mail claimed or sent. A cap refusal marks the rest `blocked_budget` without more calls.
  `/digests`, `GET /api/v1/digests`, MCP `get_digest`.
- Agent sessions (RF-49): `listAgentSessions` (`agent-sessions.ts`) builds them from the database only:
  a session starts at an agent's `task.claimed` and holds its comments, the PR links made while it ran,
  merge/close, done reviews and the card's completion. Screens: `/projects/[key]/sessions` (`?agente=`)
  and the card panel's "Sessões de agente".

## PWA

- Installable (T2.11): `src/app/manifest.ts`, icons in `public/icons/` (regenerate with
  `node scripts/generate-icons.mts`), service worker `public/sw.js`, registered by `ServiceWorker`
  (`src/components/layout/pwa.tsx`).
- The service worker caches only `/offline.html` and the icons. **Never cache pages or API responses**:
  they carry João's data. Navigations go to the network; when that fails, the offline page is shown.
  Bump `CACHE` in `sw.js` when the shell changes.
- No offline data mode: actions fail without a network, as before, and `OfflineBanner` (browser
  `online`/`offline` events) says so. `experimental.useOffline` was tried and dropped: it queues Server
  Actions silently, so a move looked saved while nothing was.
- `src/proxy.ts` lets root-level static files (`*.js`, `*.html`, `*.webmanifest`…) and `/icons/*` through
  without a session; anything new the PWA needs before sign-in must match there.
- Screens João uses on the phone (Hoje, Inbox, quick capture, card panel) must work at 375 px: header labels
  collapse to icons below `sm`, and grids that hold truncated text need `grid-cols-[minmax(0,1fr)]`.
  `tests/e2e/pwa.spec.ts` checks it.

## Conventions

- **One service layer.** Business rules only in `src/server/services/`. Server Actions, `/api/v1` routes and
  MCP tools only parse input, call a service and format output. They never touch the DB.
- Every service receives an `Actor` and writes `activity` in the same transaction as the change.
- Status is fixed (`backlog`, `todo`, `in_progress`, `review`, `done`); columns are presentation only. No code
  decides anything by a column's name. `blocked` is a flag, not a status.
- Code, identifiers, tables, API and MCP in English. **UI text in PT-BR.**
- Every task ships tests. Unit tests in `tests/unit/` (or next to the code as `*.test.ts`); component tests
  opt into jsdom with `// @vitest-environment jsdom`.
- Theme: the `dark` class on `<html>` is set by an inline script in `<head>` before first paint
  (`src/lib/theme.ts`); components read it via `useSyncExternalStore` to avoid hydration mismatches.
- Branch and PR per plan task, with the ID in the name (`t1.3-cards`). Cite the task ID in the PR title.
- When a task is done, the brain gets `**Status:** FEITO dd/mm/aaaa` in the plan and a line in `decisoes.md`.

## Glossary

| PT-BR (UI)             | Code                   | Meaning                                                                          |
| ---------------------- | ---------------------- | -------------------------------------------------------------------------------- |
| Projeto                | `project`              | Something João works on, with a board; may have an app repo and a brain repo     |
| Chave                  | `key`                  | Short uppercase project key (2–6 letters, e.g. `ABC`)                            |
| Quadro                 | `board`                | A project's columns                                                              |
| Coluna                 | `column`               | Visual stage, mapped to a fixed status                                           |
| Status                 | `status`               | `backlog`, `todo`, `in_progress`, `review`, `done` (PRD 5.1)                     |
| Bloqueado              | `blocked`              | Flag (with reason) valid in any status; not a status                             |
| Cartão / tarefa        | `task`                 | Unit of work, cited as `KEY-N` (e.g. `ABC-42`); may come from a plan task `Tn.m` |
| Épico                  | `epic`                 | A plan phase (`FASE 0`)                                                          |
| Inbox                  | `inbox`                | Tasks without a project                                                          |
| Hoje                   | `today`                | Cross-project view: in progress, blocked, due soon, inbox                        |
| Histórico / atividade  | `activity`             | Who changed what, before → after                                                 |
| Ator                   | `actor`                | Who did it: `user`, `agent`, `github`, `system`                                  |
| Brain                  | `brain_repo`           | A project's knowledge repo (PRD, plan, ADRs, decisions, questions)               |
| Repo do app            | `app_repo`             | A project's code repo                                                            |
| Plano de implementação | `plan`                 | The brain's plan: phases and tasks with prompt and acceptance criteria           |
| Critério de aceite     | `acceptance_criterion` | Verifiable condition for a task to be done                                       |
| Agente                 | `agent`                | Automated client (Claude Code, Orca…) with its own token (`dz_…`)                |
| Sugestão               | `suggestion`           | AI proposal João accepts or dismisses; never applied on its own                  |
