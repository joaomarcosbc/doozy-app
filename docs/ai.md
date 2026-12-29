# AI

Doozy can ask Claude (Anthropic API) for **suggestions**. João accepts, edits or dismisses each one. Nothing
is ever applied on its own (PRD, ADR-0004 in the brain). The base (T3.1) is the client, context, cost,
budget and the suggestions screens. T3.5 adds the card and project actions (next task, split, criteria).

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

Manual cards, descriptions, comments and checklists never go in the context. The card actions (below) add
only the cards João (or an agent) asked about. A project that is off is never part of a request: `tests/integration/ai.test.ts` inspects the request body to prove it. If no project in the request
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

## Card and project actions (T3.5)

Three actions (PRD RF-46, RF-47), in `src/server/services/ai-actions.ts`. Each one only creates pending
suggestions. Each needs the project's AI on and the project active, and runs under the same budget and
`ai_runs` rules as everything else.

| Action                         | Where                                                                               | Purpose     | Suggestion                                                                    |
| ------------------------------ | ----------------------------------------------------------------------------------- | ----------- | ----------------------------------------------------------------------------- |
| Próxima tarefa (IA)            | board header; `POST /projects/{key}/suggestions/next-task`; MCP `suggest_next_task` | `next_task` | `move_task` to `todo` if the pick is in the backlog, otherwise a `note`       |
| Quebrar em subtarefas          | card panel; `POST /tasks/{ref}/suggestions/split`; MCP `suggest_split`              | `split`     | one `split_task`, 2–6 parts (title, prompt as description, criteria)          |
| Escrever critérios (de aceite) | card panel; `POST /tasks/{ref}/suggestions/criteria`; MCP `suggest_criteria`        | `split`     | one `add_criteria`, 1–10 criteria (manual cards, or a plan card without them) |

- **Next task**: the candidates are `next_task`'s first five ready cards, in its order. The model must
  answer with one of their refs: the output schema is an enum of them, so any other card is invalid output
  (an `error` run, no suggestion). It weighs priority, due date, risk, dependencies and the brain's
  questions, and says why. No ready card: refused before anything is sent.
- **Split**: accepting creates the parts in the card's project (each ends with `Parte de KEY-N.` and gets
  its criteria as checklist) and comments on the card with their refs. The card stays as it is. No
  dependency is added between them.
- **Criteria**: refused (`criteria_in_plan`) on a card still in the plan whose plan has criteria. Those
  belong to the brain.
- **What goes**, besides the project's context (above), which every action sends:
  - **Next task**: for each candidate (at most five, all from the same project), its ref, plan ref,
    phase, title, status, priority, due date and done dependencies. **Manual candidates' titles go too**,
    never their descriptions. A dependency on a card of a project the AI may not see (AI off or
    archived) goes only as a count ("1 dependência externa feita"), never its key or title.
  - **Split and criteria**: the one card asked about: title, status, phase, the plan's prompt, criteria
    and pendencies, **its checklist and, for a manual card, its description**.
  - Comments never go.
- **Who can trigger them**: João's session (the buttons) and **any agent with a write token** (API and
  MCP). The calls count in the rate limit. Accepting stays João's, in the app.
- **No repeat spend**: a pending suggestion from the same action that still applies is returned instead
  (`reused`) and the model isn't called. "Still applies" means:
  - next task: the card it names is still among the candidates, in the same state (backlog for a move,
    past it for a note), and unchanged;
  - split and criteria: the card is unchanged since the suggestion, its checklist included (checklist
    edits don't bump the card's version, so its `checklist.*` history counts).
- **Obsolete suggestions**: a pending one that no longer applies is closed when the action runs again,
  before the new one is saved: `dismissed` by the `system` actor, with `result.obsolete` (the screens say
  "Obsoleta") and its fingerprint freed, so the same proposal can come back. Accepting a split or criteria
  suggestion also closes the other pending ones of that kind on the card, so the same work can't be
  applied twice. A proposal equal to a pending one returns that one; equal to one João dismissed, it is
  not saved (`skipped`).
- **Accepting later**: a split of a card that was archived or done since is refused (`card_archived`,
  `card_done`); criteria for an archived card too. A card changed since, checklist included, asks first.
- **Buttons off**: without a key, with a model that has no price, with the project's AI off or archived,
  or with the month's cap reached, the buttons are disabled and the reason shows next to them
  (`src/lib/ai-actions.ts`). Rendering reads the database only; it never calls the model.
- **Prompt caching**: the three actions use the same system prompt and effort, and the request puts
  `cache_control` at the end of `<context>`. What each action asks (candidates, card, instructions) comes
  after it. So the prefix up to the breakpoint is the same for every action on a project. The output
  schema differs per action; if the API counts it in the prefix, a different action misses the cache, and
  only the same action reads it. A context under the model's minimum cacheable size isn't cached.

## Differences from the plan

- Server-side fallbacks are not enabled. A refusal is recorded as an `error` run. This keeps one model and one
  price per run.
- Sensitive-content marking (ADR-0004) is not implemented (see Known limits above).
- The fingerprint blocks pending and dismissed duplicates only; accepted suggestions may return.
- T3.5: writing criteria uses the `split` purpose and origin (PRD 5.14 lists no other, and a new enum value
  would need a migration). The kind (`add_criteria`) tells them apart.
- T3.5: the card actions send the asked card's own text (for a manual card, its description and checklist),
  which the T3.1 context never sends. Without it there is nothing to write criteria for.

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
7. Caching (T3.5): on the same AI-on project, with a plan large enough to pass the model's minimum
   cacheable size, run "Escrever critérios" on one card and then on another within 5 minutes. The second
   run's `ai_runs.cache_read_tokens` (the API's `cache_read_input_tokens`) should be above 0. Then run
   "Quebrar em subtarefas" and check the same field: that tells whether a different action shares the
   cache. If both stay at 0, something before the breakpoint is changing.
