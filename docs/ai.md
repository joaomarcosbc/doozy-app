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

GitHub data comes only from the project's own app and brain repos, and never from a repo that a project
with AI off (or archived) uses as its app or brain repo. This matters because a PR in any repo that cites
`KEY-N` links to that card. Brain and GitHub text is escaped (`&amp; &lt; &gt; &quot;`,
`src/server/ai/escape.ts`), so it can't close the context's tags. The model is told so, and `runAi`
decodes those entities in its output before validating it.

Manual cards, descriptions, comments and checklists never go. A project that is off is never part of a
request: `tests/integration/ai.test.ts` inspects the request body to prove it. If no project in the request
is on, nothing is sent and no run is recorded.

### Known limits

- Content marked as sensitive (ADR-0004) is not filtered: the brains have no marking convention yet.
- An upload-sourced brain (`brain-sync`) sends whatever the local files held, including uncommitted text.
- A shared brain: an AI-on project's own imported rows (plan, questions, decisions) are its data and go,
  even when an AI-off project uses the same brain repo.
- A repo shared with an AI-off project is left out entirely. A repo that only a project not in Doozy uses
  can't be recognized, so its PRs linked to an AI-on project's card still go.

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

- **Fingerprint**: kind + target + normalized action (`null`, meaning "clear", counts). It is unique among
  pending and dismissed suggestions, through a partial unique index. Running the same source twice adds
  nothing, and a dismissed suggestion never comes back. An accepted one may be proposed again later, for
  example when a card is reopened.
- **Accept**: only João's session can accept. One transaction applies the action through the services as the
  `system` actor. Those activity rows carry `suggestion_id`, and the history shows "via sugestão". The
  decision itself is recorded under João.
- **Edit and accept**: the edited action is validated again and stored as `applied_action`. Any change
  counts as an edit, including one of case or spacing.
- **Stale**: if the card changed since the suggestion was made (`task_version`), accepting asks for
  confirmation. Confirming sends the card version João saw, and the suggestion is applied only if the card
  is still at that version; a newer change asks again.
- **Dismiss**: keeps the row and its fingerprint.
- **Deleted card**: the suggestion stays (`task_id` becomes null), so the history keeps its link. A pending
  one about that card can only be dismissed.

## Differences from the plan

- Server-side fallbacks are not enabled. A refusal is recorded as an `error` run. This keeps one model and one
  price per run.
- Sensitive-content marking (ADR-0004) is not implemented (see Known limits above).
- The fingerprint blocks pending and dismissed duplicates only; accepted suggestions may return.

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
