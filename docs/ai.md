# AI

Doozy can ask Claude (Anthropic API) for **suggestions**. João accepts, edits or dismisses each one. Nothing
is ever applied on its own (PRD, ADR-0004 in the brain). This is the base (T3.1): client, context, cost,
budget and the suggestions screens. The features that generate suggestions come in later tasks.

## Setup

| Variable                | Default           | What it does                                                               |
| ----------------------- | ----------------- | -------------------------------------------------------------------------- |
| `ANTHROPIC_API_KEY`     | none              | API key. Without it the AI is off and the screens say so                   |
| `AI_MODEL`              | `claude-opus-5-5` | Model id. Must be in `src/server/ai/pricing.ts`, or every call is refused  |
| `AI_MONTHLY_BUDGET_USD` | `10`              | Monthly cap in US$, in the `America/Sao_Paulo` month. Checked before calls |

Only `src/server/ai/config.ts` reads them. To get a key on your machine, sign in with `ant auth login`
(Claude Console) or create an API key in the Console and put it in `.env.local` (never committed). On
Vercel, set it as a Secret in Production only.

Then turn on **Permitir análise por IA externa** in each project's settings (`/projects/KEY/settings#ai`).
It is off by default. Client projects should stay off.

## What gets sent

`assembleAiContext` (`src/server/services/ai-context.ts`) builds the context. It includes only projects
with `ai_enabled` that aren't archived, and only:

- plan cards (source `plan`): ref, title, phase, status, blocked flag, acceptance criteria, pendencies,
  linked PRs and branches, and the plan prompt when a feature asks for it;
- the brain's questions and decisions (newest 40);
- GitHub metadata: open PRs, recent default-branch commits, latest deployments.

Manual cards, descriptions, comments and checklists never go. A project that is off is never part of a
request: `tests/integration/ai.test.ts` inspects the request body to prove it. If no project in the request
is on, nothing is sent and no run is recorded.

## Cost and budget

Every call writes an `ai_runs` row: project, purpose, model, tokens (input, output, cache read and write),
`cost_usd`, status and who asked.

- `ok`: the output was valid.
- `error`: the API failed (cost 0), or the reply was refused, truncated or failed the zod schema (the cost of
  what came back is still counted).
- `blocked_budget`: the month's spend had reached the cap, so nothing was sent (cost 0).

Prices (US$ per million tokens) live in `src/server/ai/pricing.ts`. A 5-minute cache write costs 1.25× the
input price and a 1-hour write costs 2×. Haiku has a long-context rate above 100K input tokens. Update the
table when Anthropic's prices change. Spend by project and purpose is at `/settings/ai`, which warns when the
cap is reached.

The cap is checked before each call, against the spend already recorded. It is not a lock: two calls at the
same moment can both go out, and one call can go over the cap. The next call is then blocked.

## Suggestions

A suggestion has a kind (`create_task`, `update_task`, `move_task`, `add_criteria`, `split_task`, `note`), an
origin (the feature that made it), a rationale and an action validated by `src/lib/schemas/suggestion.ts`.
They show on `/me`, on `/projects/KEY/suggestions`, through `GET /api/v1/suggestions` and through MCP
`list_suggestions`.

- **Fingerprint**: kind + target + normalized action. It is unique across every state. A suggestion that was
  pending, accepted or dismissed is never created again.
- **Accept**: only João's session can accept. One transaction applies the action through the services as the
  `system` actor. Those activity rows carry `suggestion_id`, and the history shows "via sugestão". The
  decision itself is recorded under João.
- **Edit and accept**: the edited action is validated again and stored as `applied_action`.
- **Stale**: if the card changed since the suggestion was made (`task_version`), accepting asks for
  confirmation.
- **Dismiss**: keeps the row and its fingerprint.

## Differences from the plan

- Server-side fallbacks are not enabled. A refusal is recorded as an `error` run. This keeps one model and one
  price per run.
- Content marked as sensitive (ADR-0004) is not filtered yet: there is no marking convention in the brains.
  Only `ai_enabled` decides what goes.

## Manual test with the real key (pendency P5)

Tests use `fakeAiClient` and never call the API. Run this check once a key exists, locally, against the local
database (`pnpm db:up`), never production:

1. Put `ANTHROPIC_API_KEY` in `.env.local`. Optionally set `AI_MONTHLY_BUDGET_USD=1`.
2. `pnpm dev`, open `/settings/ai`: the "sem chave" note is gone and the model and cap are shown.
3. Turn on AI for a test project with a synthetic plan. Leave another project off.
4. In a Node script or a test-only route, call
   `runAiSuggestions(svc, aiRuntime(), { purpose: "review", projectIds: [on, off], system: "Revise o plano.", prompt: "Sugira um cartão." })`.
5. Check:
   - `/settings/ai` shows one `ok` run with tokens and a cost close to the Console's;
   - the project's suggestions page shows the suggestions;
   - accepting a `create_task` suggestion creates the card, and its history says "via sugestão";
   - the run's `project_ids` doesn't contain the project that was off.
6. Set `AI_MONTHLY_BUDGET_USD` below the month's spend and run again: the call is refused,
   `/settings/ai` shows "Teto mensal de IA atingido" and a `blocked_budget` run.
