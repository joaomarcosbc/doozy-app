# AI

Doozy can ask Claude (Anthropic API) for **suggestions**. João accepts, edits or dismisses each one. Nothing
is ever applied on its own (PRD, ADR-0004 in the brain). The base (T3.1) is the client, context, cost,
budget and the suggestions screens. T3.5 adds the card and project actions (next task, split, criteria);
T3.4, "O que está faltando". T3.8 checks what each path sends (below) and bounds it.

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
- the brain's questions and decisions;
- GitHub metadata: open PRs, recent default-branch commits, latest deployments.

GitHub data comes only from the project's own app and brain repos, and never from a repo that a project
with AI off (or archived) uses as its app or brain repo. This matters because a PR in any repo that cites
`KEY-N` links to that card. Brain and GitHub text is escaped (`&amp; &lt; &gt; &quot;`,
`src/server/ai/escape.ts`), so it can't close the context's tags. The model is told so, and `runAi`
decodes those entities in its output before validating it.

Manual cards, descriptions, comments and checklists never go in the context. The card actions (below) add
only the cards João (or an agent) asked about, and the criteria review the reviewed card's checklist and the
PR's diff (below). A project that is off is never part of a request. If no project in the request is on,
nothing is sent and no run is recorded.

### Each path

Every path goes through `runAi`, with the context above for the projects it names, and then adds:

| Path (purpose)                                          | Context                              | Added after the context                                                                                                                                                                            |
| ------------------------------------------------------- | ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Próxima tarefa (`next_task`)                            | the project                          | up to 5 ready cards: ref, plan ref, phase, title (manual ones too), status, priority, due date, done dependencies (another project's only as a count if its AI is off or it's archived)            |
| Quebrar, Escrever critérios (`split`)                   | the project                          | the one card: title, status, phase, plan prompt, plan criteria and pendencies, checklist, and a manual card's description                                                                          |
| O que está faltando (`gap_analysis`)                    | the project, cut at 80,000           | `<sources>`: the app repo's tree and key files, a GitHub brain's PRD and ADRs, the latest health run, the CI of the last commits, ADR headers of an upload brain; then the earlier gap suggestions |
| Resumo semanal (`digest`), per project and general      | the projects, each with its share    | a `<week>` per project in the context: plan cards created, moved and done, manual cards as counts, PRs opened and merged in the project's own repos, question counts                               |
| Revisor de critérios (`review`), automatic or on demand | only the reviewed card (`onlyCards`) | the card's ref, title, plan prompt (4,000), its first 30 criteria (plan criteria, then checklist), and the PR's diff                                                                               |

Comments never go. The automatic review (the `pull_request` webhook) takes **plan cards only**: a manual
card's checklist is reviewed only when someone asks ("Revisar critérios", the API, MCP).

### Caps

A big project can't grow a request without bound:

- `runAi` refuses a request over `maxInputChars` characters (system, context, sources and question): the
  default is `AI_MAX_INPUT_CHARS` = 200,000; "O que está faltando" passes its own `MAX_GAP_INPUT_CHARS` =
  225,000. Over it, nothing is sent and an `error` run (`request_too_large`, cost 0) is recorded; the reason is
  `ai_request_too_large`.
- The context (`CONTEXT_LIMITS`): 150 plan cards (open ones first; the done ones past it only as a count), 5
  PR or branch links per card, 60 questions (open and partial first, newest first), 40 decisions, 30 open
  PRs, 15 commits, 10 deployments. Each brain field is cut at 1,500 characters (criteria, pendencies and
  questions at 300–500).
- The card of a split or criteria action (`CARD_LIMITS`): the plan prompt and a manual description at 8,000
  characters each, 50 items per list (checklist, plan criteria, pendencies) at 300 characters each.
- The review: 30 criteria (`REVIEW_CRITERIA_LIMIT`; the comment says how many were left out), the diff as
  in T3.6 (60 files, 60,000 characters, 12,000 per file).
- The digest: the context gets `DIGEST_CONTEXT_MAX_CHARS` = 140,000 and the `<week>` blocks
  `DIGEST_WEEK_MAX_CHARS` = 40,000, split evenly between the projects of the general digest (each project's
  section is cut at its share, with a marker).

### Shared brains (strict, T3.8)

Several projects may share a brain (one client brain, two products). When a project's brain is also the
brain of a project the AI may not see (AI off or archived), that brain's questions and decisions **are the
closed project's**, so they never go, in any path. The context says "Perguntas e decisões omitidas: brain
compartilhado com projeto sem IA" instead.

- "Shared" means the same `brain_repo` (case-insensitive), or the same `brain_local_path` after
  normalization (`src/lib/brain-path.ts`: `~` and a home folder like `/Users/x` or `/home/x` are the same,
  `.` and `..` resolved, slashes and case folded). So an upload brain on the same folder counts.
- If the closed project also has the same `plan_path` in that brain, the plan is its plan too: **no plan card
  text goes** either. The context says "Plano omitido"; the digest's `<week>` counts those cards without
  titles and leaves out the question counts; "Próxima tarefa" lists them by `KEY-N` and status only;
  "Quebrar" and "Escrever critérios" on such a card are refused (`ai_brain_shared`, the buttons say so); the
  reviewer skips it (`brain_shared`). Manual cards of that project are its own and still go when asked for.
- A plan card from a **different** plan file in that brain still goes: it's the AI-on project's own plan.
- "O que está faltando" on such a project reads neither the brain repo nor its PRD and ADRs (nor an upload
  brain's ADR headers), and drops the health rules about the brain (files, ADRs, decisions, questions, plan
  criteria, dependencies, divergence; also "feito sem PR" when the plan file is shared). A line in "Limites
  desta análise" says so.

`aiBoundaries` reads the closed projects' repos, brains and plan files in one query; every path uses it.

### Races

What the AI may see is decided when the context is built, inside `runAi`, right before the call:

- **Digest**: the `<week>` blocks are built by a `prompt` function from the projects in the returned
  context, never from the list read earlier, so a project turned off meanwhile is in neither. A project's own
  digest is `strict` (refused if its project went off); so are the T3.5 actions, the review and the gap
  analysis.
- **O que está faltando**: GitHub reads take seconds. Right before `runAi`, the project and `aiBoundaries`
  are read again; if a repo it read became a closed project's, or its brain or plan became shared, nothing is
  sent (`ai_sources_changed`). If the project itself went off, `runAi` refuses.
- **Reviews**: a review queued while the AI was on is `skipped` (`ai_not_enabled`) when its project is off by
  the time it runs, before GitHub is read.

### The isolation test

`tests/integration/ai-isolation.test.ts` seeds a project with AI off and an archived one, each with a marker
in every field (key, name, epics, plan and manual cards, prompts, criteria, pendencies, checklists,
comments, questions, decisions, repo names, PRs, commits, deployments, branches, links, health findings, ADR
headers, leftover suggestions and digests, a queued review), cross-links them to AI-on projects (a
dependency, a PR citing a card, a shared app repo, a shared brain on GitHub and by upload), and runs every
entry point (services, webhook queue, API and MCP) against one capturing fake model and a GitHub stub. No
request may carry the marker, their keys, ids or repos, and their repos are never read. It also covers a
project turned off mid-read and before the general digest's call. It iterates over `AI_PURPOSES`: **a new
AI entry point must be added there**, or the test fails.

### Known limits

- Content marked as sensitive (ADR-0004) is not filtered: the brains have no marking convention yet.
- An upload-sourced brain (`brain-sync`) sends whatever the local files held, including uncommitted text.
- A shared brain is recognized only by the same repo or the same folder. The same brain under two names (a
  fork, a renamed repo, a copied folder) isn't, and a home folder elsewhere than `/Users/x` or `/home/x`
  only matches when spelled the same.
- A repo shared with an AI-off project is left out entirely. A repo that only a project not in Doozy uses
  can't be recognized, so its PRs linked to an AI-on project's card still go.
- The window between building the context and the call is a few database reads: a project turned off in
  that window can still go once.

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

## Criteria review (T3.6)

When a pull request linked to a card becomes ready for review (`opened` not as a draft, or
`ready_for_review`), the webhook queues a `pr_reviews` row (`pending`) in the delivery's transaction. The
handler never calls GitHub or the model: the review runs after the answer (`after()`), and the `pr-reviews`
schedule (every 15 minutes, `POST /api/reviews/run`, `CRON_SECRET`) picks up what's pending or stuck.
**Revisar critérios** on the card's panel, `POST /api/v1/tasks/{ref}/review` and MCP `review_pull_request`
(write token) review on demand, synchronously.

Only reviewed when all hold: the project has AI on and isn't archived, the PR is in the project's own app
repo (not a repo an AI-off project uses), it moves the card (cited by title or branch, or linked by hand),
and the card has criteria. The automatic (webhook) review takes only plan cards (T3.8): a manual card is reviewed only when asked for, and a plan card of a plan file shared with an AI-off project never. **Fork PRs**: the app repo is public, so anyone can open a fork PR citing a
card. Its diff would go to the model next to the card's plan, so a fork PR is queued only when its author
is the repo's owner, a member or a collaborator (`author_association`). Anyone else's is reviewed only when
João asks, and is never commented on the PR. One review per (card, PR, head commit): a redelivery or a second "ready" adds
nothing; a new push marked ready again is a new review. A head that moved before the review ran is
`skipped` (`head_moved`). GitHub failures go back to `pending` (3 tries); model errors are `failed`.

What goes, besides the usual context of that one card (`onlyCards`: no questions, decisions or repo
activity): the card's plan ref, title, plan prompt (cut at 4,000 characters), its criteria (the plan's
acceptance criteria **and the checklist items**, since `add_criteria` suggestions land in the checklist),
and the PR's diff. The diff (`src/server/review/diff.ts`) lists every file with its status and +/− counts;
patches have numbered new-file lines. It stops at 60 files, 60,000 characters and 12,000 per file;
lockfiles and `drizzle/meta` snapshots go without their patch. When cut, the model is told and the comment
says so.

The answer (`src/server/review/output.ts`) is one verdict per criterion: `met`, `not_met` or
`unverifiable`, with a reason and evidence (file and line). It's checked before anything is written: one
verdict per criterion, numbered once each, or the review is `failed` with an `error` run (`criteria_count`,
`criteria_numbers`) and no comment. Evidence naming a file or line that isn't in the diff as sent is dropped
(the comment says how many), and a `met` left with no evidence becomes `unverifiable`. The model's text goes
out neutralized: no `@mentions`, `#N` or `owner/repo#N` references, links or images.

The result is a comment on the card by the `system` actor **Revisor de critérios** (✅/❌/❔, evidence
linked at the head commit), the JSON in `pr_reviews.result`, and the history entries `task.reviewed` or
`task.review_failed`. No suggestions are created: the comment is the result, and João decides. On the PR,
only when the project's **Comentar a revisão no PR** is on (off by default, João only) and the App has
**Pull requests: Read and write** (`docs/github-app.md`). The PR comment is posted once, after the card's
comment and the row are saved, and never retried. If it doesn't go (no permission, repo out of reach,
GitHub failing), a short line on the card says why.

### Manual test on a real PR

Tests use `fakeAiClient` and a GitHub stub. Once, with the real key, locally against the local database:

1. `.env.local` with `ANTHROPIC_API_KEY` and the GitHub App's variables (`docs/github-app.md`).
2. In a local project whose app repo is this repo (`joaomarcosbc/doozy-app`), turn on AI and import a plan
   with a task that has acceptance criteria.
3. Link an open PR of this repo to the card (MCP `link_pull_request`, or a title citing the card).
4. On the card, **Revisar critérios**. Check: one verdict per criterion, evidence links that open the right
   lines at the head commit, an `ok` run with purpose `review` at `/settings/ai`, and nothing on the PR.
5. Optionally, grant **Pull requests: Read and write**, turn on **Comentar a revisão no PR**, push a commit,
   review again: the comment is also on the PR. Take the permission back afterwards.

## Weekly digest (T3.3)

PRD RF-44, ideas D1, D2, D7. `src/server/services/digests.ts`; the stored shape and the renderer in
`src/lib/digest.ts`; screen `/digests`.

- **Scope**: one digest per project with AI on (and not archived), plus one general digest built from those
  projects only. Each is one `runAi` call (purpose `digest`, effort `medium`).
- **Week**: Monday 00:00 to Sunday 23:59:59 in `America/Sao_Paulo`, the last complete week before the run
  (`previousWeek`). `digests.period_start` is that Monday (a check constraint enforces it).
- **What goes**: the projects' usual context (`assembleAiContext`), and after it a `<week>` block per
  project: plan cards created, moved (status at the start → at the end of the week) and
  done, by ref and title; **manual cards only as counts** (the T3.1 rule: their titles never go), and plan
  cards archived or out of the plan as a count of their own; PRs
  opened and merged in the week in the project's own repos (the app repo's `repo_pull_requests`, plus the
  plan cards' PR links), never a repo an AI-off or archived project uses; and the questions' counts by
  state. The brain doesn't date answers, so "answered this week" can't be told; the questions themselves are
  in the context. The instructions are in the system prompt (`DIGEST_SYSTEM`). **No cache breakpoint**
  (`runAi`'s `cache: false`): a digest's prefix comes back a week later at the earliest, after the cache
  expired, so a cache write would only cost 1.25× the input. The model may cite only the cards in the
  context and the PRs listed in `<week>`.
- **Stalled projects** (more than 14 days without movement): computed from data for every active
  project, AI on or off. Movement is the newest of: a card created (or triaged into the project), a card
  changing status (moved, done, claimed), a commit on its app repo's default branch, a PR opened or closed
  on it, or the project's creation. Edits, comments, links and plan reimports don't count (a brain push
  rewrites every plan card without anything moving); days are whole São Paulo days (`14` is not
  stalled, `15` is). **The list is never sent to the model**: only key, name and days are stored with the
  general digest and shown after the model's output, on screen and in the e-mail. An AI-off project's key
  appears there and nowhere else.
- **Output** (zod, `digestOutput`): summary, `done`, `blocked`, `next_steps`, `risks` (each item a text
  plus the cards and PRs it cites) and up to 5 suggestions in the `aiSuggestionsOutput` shape. A cited
  card or PR that wasn't in what was sent is dropped (the item stays). The suggestions are saved through
  `saveAiSuggestions` (the same checks as `runAiSuggestions`: a card outside the context is rejected,
  fingerprints dedupe) as pending, origin `digest`. Invalid output: an `error` digest with no content and no
  suggestions (the run's cost is still recorded).
- **Idempotent per (project, week)**: one row (`unique nulls not distinct`, so one general row per week).
  The schedule only fills scopes without a row; "Gerar agora" replaces the row in place (same id), with
  fresh content, runs and cost. Earlier suggestions stay; the same proposal again is deduplicated by its
  fingerprint and listed again on the new digest.
- **Schedule**: `weekly-digest` in `vercel.ts`, `*/15 8-10 * * 1` in `America/Sao_Paulo`, a `path` target
  (`POST /api/digests/run`, `Authorization: Bearer $CRON_SECRET`, 503 without it, 401 with a wrong one; same
  pattern as `github-redeliver` and `brain-health`). Each invocation goes in sequence (projects by key,
  the general last) and starts no new call after 150 s, well inside the 300 s limit (`maxDuration`). Each
  call has a timeout of at most 120 s that also ends it before 270 s into the invocation, with at most 1
  retry (`DIGEST_CALL_TIMEOUT_MS`, `DIGEST_RUN_LIMIT_MS`): a call that runs out is aborted and the digest is
  an `error` (`ai_failed`, cause `timeout`) with its `error` run recorded. The next invocation, 15 minutes later, does the rest. A row left `running` by a run that died is taken over
  after 10 minutes. Once every scope of the week has a finished row, the week's digests go out in one
  e-mail, **once a week**: `deliverDigests` first claims the rows in one statement (`email_status` null →
  `pending`, only while no digest of the week is `running` and none was claimed before), then renders and
  sends only what it claimed and records the result. Two overlapping invocations send one e-mail; a
  `running` digest is never in it. `send` is given up on after 30 s (`failed`). A claim still `pending`
  10 minutes later (`email_claimed_at`, a run that died mid-send) is claimed again by a later run, so after
  such a crash the e-mail may go twice, never zero times. Later invocations then do nothing. A digest that failed (`error`) is not retried by the schedule
  (it would spend again); "Gerar agora" makes it again.
- **On demand**: "Gerar agora" / "Gerar de novo" on `/digests` (the general one and each AI-on project; João's
  session only, `generateDigestNow`), always for the previous week. It **never e-mails**: the weekly e-mail
  is the schedule's and carries whatever content the rows have when it goes (a digest made again before it
  goes out is sent with the new content). Once the e-mail claimed (`pending`) or sent a digest, "Gerar de
  novo" is refused (`digest_emailed`, the button says why): what was sent is what's stored.
- **Cost**: each digest stores its `ai_runs` ids (failed and refused ones too) and their summed cost; the
  screen and the API show it. The cap is checked before each call. When a call is refused for the cap, the
  rest of the batch is marked `blocked_budget` without asking again (no more `ai_runs`), and the screen and
  the e-mail say "Teto mensal de IA atingido".
- **Statuses**: `running`, `ok`, `error` (`ai_invalid_output`, `ai_failed`), `blocked_budget`, `skipped`
  (`ai_not_configured`, `ai_model_unpriced`, `ai_not_enabled`, or `no_ai_projects` for a general digest
  with no AI project: it still lists the stalled projects and is e-mailed). E-mail: `pending` (claimed,
  being sent), `sent`, `failed`, `not_configured`.
- **Read**: `/digests` (newest 8 weeks; the database only, never the model), `GET /api/v1/digests`
  (`project` = key or `general`, `week` = a Monday, `weeks`), MCP `get_digest` (the newest general digest, or
  a project's). Read scope.
- **Retention**: closed PRs now stay 10 days in `repo_pull_requests` (was 7), so Monday's digest still sees
  a PR merged early on the Monday before.

### E-mail (pending: João provisions the provider)

The week's digests go in one weekly e-mail with the same content as the screen: `renderDigestEmail` (`src/lib/digest.ts`)
builds the subject, HTML and text from the stored digests, with the same sections, links and notices the
screen renders (`tests/unit/digest.test.tsx` checks they match). Sending goes through the `DigestMailer` port
(`src/server/email/mailer.ts`: `{ configured, send({ subject, html, text }) }`). **No provider is wired**:
`digestMailer()` returns the "not configured" mailer, so the week's digests record
`email_status = 'not_configured'` and nothing is sent. `sent` and `failed` are recorded once an adapter
exists.

To wire it (needs João: the Vercel CLI isn't installed or linked here):

1. Install the Vercel CLI (`pnpm add -g vercel`) and sign in (`vercel login`).
2. In the app folder, `vercel link` to the Doozy project.
3. `vercel integration discover --category messaging` and pick the top e-mail provider; add it with
   `vercel integration add <slug>`. It provisions the account and injects its key into the project's
   environment variables (Production).
4. Verify a sending domain with the provider (for example `doozy.joaomarcos.dev`).
5. Set `DIGEST_EMAIL_FROM` (a sender on that domain) and `DIGEST_EMAIL_TO` (João's address) in Vercel,
   Production only. Don't `vercel env pull` (it would bring the production database URL).
6. The adapter (follow-up): implement `DigestMailer` in `src/server/email/` with the provider's SDK or HTTP
   API, reading only the provider's key variable (the name the integration injects, e.g.
   `RESEND_API_KEY` for Resend), `DIGEST_EMAIL_FROM` and `DIGEST_EMAIL_TO`, and return it from
   `digestMailer()` when all three are set. Links use `BETTER_AUTH_URL` (`appBaseUrl()`).

## O que está faltando (T3.4)

On demand, per project (PRD RF-45): the model compares what the brain asks with what the app repo shows and
proposes up to 10 concrete gaps, each a `create_task` suggestion (origin and purpose `gap_analysis`). The
rationale starts with the category (Testes, CI, Deploy, Segurança, LGPD, Decisão sem ADR, Outro) and gives the
evidence; the card is in the plan's format: the prompt becomes the description, the criteria the checklist.

- **Where**: the board's "O que está faltando" button (next to "Próxima tarefa (IA)", João's session),
  `POST /api/v1/projects/{key}/suggestions/gaps` and MCP `suggest_gaps` (write token). The result links to
  the project's suggestions page.
- **Refused** (nothing read, nothing sent): AI off, archived project, neither brain nor app repo
  (`gap_no_sources`). Without a key, with an unpriced model or at the cap, GitHub isn't read either, and the
  run is refused as for every action (`blocked_budget` at the cap).
- **What goes**, besides the project's context (above):
  - from the **app repo** at its default branch's tip: the file tree, paths only (at most 400 lines; deeper
    folders are collapsed into `pasta/ (N arquivos)`; `node_modules`, `dist`, `.next`… left out), and
    `README` (`.md` first, else `README`, `.markdown`, `.mdx`, `.txt` or `.rst`), `CLAUDE.md`, `AGENTS.md`,
    `package.json` and up to 5 `.github/workflows/*.yml`, each cut at 8,000 characters (a file over 200 KB
    isn't downloaded). When GitHub cut the recursive tree, its top level is read again as a tree, without
    recursion (complete, with modes and sizes), and the root key files go through the same checks. Nothing
    is ever read by name: the contents API follows symlinks and knows no size limit;
  - **symlinks** (Git mode `120000`) are never read, in either repo: reading `CLAUDE.md -> .env.production`
    would send `.env.production`;
  - from a **GitHub brain**: the PRD (a `PRD*.md` in the plan's folder, else in each folder above it up to
    the root, the nearest first; a PRD anywhere else isn't sent, and a line in "Limites desta análise"
    says no PRD was found; cut at 40,000 characters) and the newest
    20 ADRs in `arquitetura/adr/` (5,000 characters each, 40,000 in all);
  - from an **upload brain**: no PRD or ADR text (the CLI doesn't send them). Only the ADR headers
    `brain-sync` sent (title, status, date), and the model is told the PRD isn't available;
  - from the database: the latest brain health run (each rule's light and up to 5 findings), the CI of the
    default branch's last 5 commits, and the earlier gap suggestions: the newest 40 pending ones (title and
    the start of the rationale) and the titles João dismissed (newest 40). Accepted ones don't go. The
    repeat check reads the newest 300 decided gaps (dismissed or accepted): a title older than that bound
    can be proposed again.
  - GitHub is read only from the project's own app and brain repos. A repo that an AI-off or archived
    project also uses is not read at all, and health findings about it (branches, merged PRs, decisions
    behind commits, brain files, ADRs) are dropped. A failed read becomes a line in "Limites desta análise", not a failure.
- **Size**: the context is cut at 80,000 characters, `<sources>` at 120,000, the earlier list at 12,000.
  Inside `<sources>` the small evidence sections have reserved budgets and always go: limits 4,000, CI
  2,000, health 12,000, tree 30,000, ADR headers 6,000. The PRD, ADRs and key files share what's left
  (`fitGroups`): from the shortest group up, each gets `min(size, what's left / groups left)`, so a short
  group (say "Nenhum PRD") always goes whole and the long ones split the rest.
  The whole request stays under `MAX_GAP_INPUT_CHARS` = 225,000 characters (about 60K tokens, under
  US$ 0.25 of input at Opus 5.5's price); the test builds an oversized project and checks it.
- **Request layout**: the shared system prompt and `<context>` (breakpoint 1, the same prefix as the T3.5
  actions), then `<sources>` (breakpoint 2: a second run on the same project within 5 minutes reads it from
  the cache), then the earlier suggestions and the task.
- **Repeats**: a gap is identified by its card's title, normalized as fingerprints are (case, spacing,
  Unicode form). A title João dismissed, or accepted, is never saved again (`skipped`); a pending one is
  returned as it is. The fingerprint (kind + project + action) also blocks an identical dismissed one. No
  fuzzy matching: a gap reworded beyond that can come back, and the model is told the dismissed titles so it
  avoids them.
- **Earlier pending gaps**: they stay pending across runs (they don't depend on a card version). The model
  may list in `resolved_earlier` the ones the sources show resolved (ids `G1`, `G2`… from the question; the
  schema is the same every run, at most 40 ids shaped `G<n>`, and an id naming no earlier gap is ignored);
  those are closed as obsolete, as in T3.5, and may come back later. The answer lists the new gaps and the
  kept ones still pending when the call commits (one dismissed meanwhile isn't returned).
- **Invalid output** (unknown category, more than 10 gaps, a card without criteria, bad JSON): an `error`
  run, no suggestion.

### Manual run on DOOZY (acceptance criterion)

Needs the real key (pendency P5); tests use a fake model and a GitHub stub. Once the key is set on Vercel:

1. On the published app, turn on **Permitir análise por IA externa** for `DOOZY` (its app repo is
   `joaomarcosbc/doozy-app` and its brain is on GitHub). Run **Rodar agora** on `/projects/DOOZY/health`
   first, so the health result is fresh.
2. On the `DOOZY` board, click **O que está faltando**. Check `/settings/ai`: one `ok` run with purpose
   `gap_analysis`, its cost, and `cache_*` tokens.
3. On `/projects/DOOZY/suggestions`, read each gap: accept the useful ones, dismiss the rest.
4. **Record how many João accepted** out of how many were proposed, with the date and the cost, in the
   T3.4 entry of the plan (`Plano-Implementacao.md`) and a line in `decisoes.md`.
5. Click again: no dismissed or accepted gap comes back (`skipped` in the API answer, or nothing new on the
   page).

## Differences from the plan

- Server-side fallbacks are not enabled. A refusal is recorded as an `error` run. This keeps one model and one
  price per run.
- Sensitive-content marking (ADR-0004) is not implemented (see Known limits above).
- T3.8: a brain shared with a project with AI off is strict (its questions and decisions never go, and
  neither does the plan text when the plan file is the same), decided by João's agent in the data-sending
  review. Before, an AI-on project's own imported rows went even when the brain was shared.
- The fingerprint blocks pending and dismissed duplicates only; accepted suggestions may return.
- T3.5: writing criteria uses the `split` purpose and origin (PRD 5.14 lists no other, and a new enum value
  would need a migration). The kind (`add_criteria`) tells them apart.
- T3.5: the card actions send the asked card's own text (for a manual card, its description and checklist),
  which the T3.1 context never sends. Without it there is nothing to write criteria for.
- Criteria review (T3.6): fork PRs from outside the repo are reviewed only on demand and never commented on
  the PR; evidence outside the diff is dropped rather than failing the review; checklist items count as criteria; the review creates no suggestions; only PRs
  that move the card are reviewed; a head that moved before the review is skipped, not reviewed at the new
  head.
- T3.4: an upload brain sends no PRD or ADR texts (the CLI wasn't extended); only ADR headers. A gap is
  identified by its card title, and accepted gaps aren't proposed again either (the card already exists).
  The app repo's file tree and key files are file content, beyond "metadados do GitHub" in ADR-0004; they
  come only from the project's own repo, with AI on.

- Weekly digest (T3.3): the e-mail isn't sent yet (no provider; see "E-mail" above). Manual cards go only
  as counts. "Answered this week" isn't known (the brain doesn't date answers). The digest stores JSON
  (`content`) rather than the PRD's `body_md`; the text is rendered from it. Generating again replaces the
  week's digest instead of keeping versions. The stalled list is not sent to the model.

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
8. Weekly digest (T3.3): on `/digests`, "Gerar agora" on the AI-on project and then on the general digest.
   Check that the request had no `cache_control` (the digest sends no breakpoint), that `/settings/ai` shows
   two `digest` runs with their cost, that the digest cites only cards and PRs that exist, and that the
   AI-off project's key appears only in "Projetos parados" (if it's stalled). Nothing is e-mailed on demand.
