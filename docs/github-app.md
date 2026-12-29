# GitHub App

Doozy reads GitHub through **one GitHub App** (ADR-0003 in the brain), installed on João's account. It only
reads: brains (plan, questions, decisions) and code repos (branches, PRs, CI). Its one write is optional:
**Criar brain** opens a pull request with a brain skeleton on an empty repo, only where João grants write
access to that repo ([below](#create-a-brain-optional-write-permission)).

## 1. Create the App (once)

GitHub → **Settings → Developer settings → GitHub Apps → New GitHub App**
(<https://github.com/settings/apps/new>). Fill in:

| Field                                                  | Value                                                                                                                                                                                                     |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GitHub App name                                        | `Doozy (joaomarcosbc)` (any unique name; it becomes the slug)                                                                                                                                             |
| Homepage URL                                           | `https://doozy.joaomarcos.dev`                                                                                                                                                                            |
| Callback URL                                           | leave empty                                                                                                                                                                                               |
| Request user authorization (OAuth) during installation | off                                                                                                                                                                                                       |
| Setup URL                                              | `https://doozy.joaomarcos.dev/api/github/setup`                                                                                                                                                           |
| Redirect on update                                     | **on** (changing the repos also comes back to Doozy)                                                                                                                                                      |
| Webhook → Active                                       | **on**                                                                                                                                                                                                    |
| Webhook URL                                            | `https://doozy.joaomarcos.dev/api/github/webhook`                                                                                                                                                         |
| Webhook secret                                         | a new random value: `openssl rand -hex 32` (keep it for step 2)                                                                                                                                           |
| Repository permissions                                 | **Contents: Read-only**, **Metadata: Read-only** (mandatory), **Pull requests: Read-only**, **Checks: Read-only**, **Commit statuses: Read-only**, **Deployments: Read-only**. Everything else: No access |
| Organization and account permissions                   | none                                                                                                                                                                                                      |
| Subscribe to events                                    | **Push**, **Pull request**, **Check run**, **Status**, **Deployment status** (the Checks, Commit statuses and Deployments permissions must be set first, or these boxes don't show)                       |
| Where can this GitHub App be installed?                | **Only on this account**                                                                                                                                                                                  |

`installation` and `installation_repositories` events reach every App without subscribing.

### Adding a permission to an App that already exists

The repo panel (T2.9) needs **Deployments: Read-only** and the **Deployment status** event, which the App
didn't ask for before. On the App's page → **Permissions & events**: set **Repository permissions →
Deployments** to **Read-only**, tick **Subscribe to events → Deployment status**, **Save changes**. GitHub
then asks the account to accept the new permission: **Settings → Applications → Installed GitHub Apps →
the App → Review request → Accept new permissions**. Until then the panel shows commits and PRs, and
"Sincronizar" says the deploys can't be read.

Click **Create GitHub App**. On the App's page:

- **App ID**: shown under "About".
- **Slug**: the last part of the App's public link (`https://github.com/apps/<slug>`).
- **Private keys → Generate a private key**: downloads a `.pem` file.

## 2. Give the values to Vercel

Project `doozy-app` on Vercel → **Settings → Environment Variables**, environment **Production** only
(webhooks always go to the production URL). Mark the key and the secret as **Sensitive**.

| Variable                    | Value                                                                                |
| --------------------------- | ------------------------------------------------------------------------------------ |
| `GITHUB_APP_ID`             | the App ID                                                                           |
| `GITHUB_APP_SLUG`           | the slug                                                                             |
| `GITHUB_APP_PRIVATE_KEY`    | the whole content of the `.pem`, line breaks included (GitHub's PKCS#1 format works) |
| `GITHUB_APP_WEBHOOK_SECRET` | the webhook secret from step 1                                                       |
| `CRON_SECRET`               | a new random value, at least 16 characters: `openssl rand -hex 32`                   |

For the key, open the `.pem` in a text editor, copy everything (from `-----BEGIN` to the last `-----`)
and paste it as the value.

Then **redeploy production** (Deployments → the latest → Redeploy): environment changes only apply to new
deployments. Delete the `.pem` afterwards, or keep it in a password manager; a lost key is replaced by
generating a new one on the App's page.

## 3. Install

Open <https://doozy.joaomarcos.dev/settings/github> → **Instalar** → choose the account →
**All repositories** (P13: read-only, and new repos come in on their own) → **Install**.

GitHub sends you back to `/api/github/setup`, which reads the installation from the API and opens
`/settings/github` with the list of repositories. Later changes arrive by webhook; **Atualizar lista**
fetches them again.

## Checking

- `/settings/github` lists the repositories.
- On the App's page, **Advanced → Recent Deliveries**: deliveries answered `200` (redeliver any that failed). A `401` means the webhook
  secret on Vercel differs from the App's; a `503` means `GITHUB_APP_WEBHOOK_SECRET` is not set.

## Create a brain (optional write permission)

**Criar brain** (T3.7, PRD RF-51) is on a project's **Configurações**, only while the project has no
brain. It renders the brain skeleton (`src/server/brain/templates/`: README, `AGENTS.md`, `decisoes.md`,
`arquitetura/adr/0001-brain-repo.md`, `operacao/perguntas-em-aberto.md`, `dominio/glossario.md` and
`produto/Plano-Implementacao.md` with one starter task, no AI), opens a pull request with it on an empty
repo, and links the project to that repo (source GitHub, those plan, questions and decisions paths).

It is the App's only write, and it needs two permissions the App doesn't ask for by default:
**Contents: Read and write** and **Pull requests: Read and write**. They are optional: without them
everything else works, and **Criar brain** answers that the App only reads the repo, linking nothing.

**Scope.** GitHub grants an App's permissions to **every repository of its installation**, not per
repo. With the installation on **All repositories** (P13), write access covers all of João's repos,
clients' included. Doozy narrows each write itself: it asks GitHub for a token limited to the chosen
repo and to `contents: write`, `pull_requests: write` (`openBrainPullRequest` in
`src/server/github/client.ts`), and writes only to the branch `doozy/brain-skeleton`. Still, while the
permission stands, the App's private key could write anywhere the installation reaches. So grant it for
the brain, and take it back afterwards:

1. Create the repo on GitHub: empty (no README needed), private, e.g. `<project>-brain`. Only an empty
   repo is accepted: no commit, or nothing but what GitHub's form adds (`README*`, `LICENSE*`,
   `.gitignore`) and `.github/`. Anything else (code, `CLAUDE.md`, a brain's files) is refused, and so
   is a repo some project already uses as app or brain repo (those aren't even offered). With **All repositories** it joins the installation on its own (with **Only select
   repositories**, add it: Settings → Applications → the App → Configure). In Doozy, `/settings/github`
   → **Atualizar lista** if it isn't listed yet.
2. The App's page → **Permissions & events** → **Repository permissions**: **Contents** → **Read and
   write**, **Pull requests** → **Read and write** → **Save changes**. Then accept them on the
   installation: **Settings → Applications → Installed GitHub Apps → the App → Review request → Accept
   new permissions**.
3. In Doozy: the project → **Configurações** → **Criar brain** → choose the repo → **Criar brain**. The
   page shows the PR's link; the project's history records it (`project.brain_created`).
4. On GitHub, review and merge the PR. The push to the default branch imports the plan (one card, T0.1),
   the questions (none) and the decisions (ADR-0001's) on its own.
5. Take the write access back: the App's page → **Permissions & events** → **Contents** and **Pull
   requests** → **Read-only** → **Save changes** (accept on the installation if GitHub asks).

How it writes: the default branch's tree is checked first (a tree too big to list counts as not
empty). On a repo with no commit (GitHub's Git Data API answers `409 Git Repository is empty`), the
Contents API first commits a placeholder README to the default branch; a Git Data call that still sees
the repo empty right after is retried once. The skeleton then goes on `doozy/brain-skeleton` as one
commit (a tree with every file, its commit, the ref) and the PR targets the default branch. A second
click while that PR is open returns it, if it cites the project's key; a branch left from a closed PR
is moved to the new commit only when its tip is this project's skeleton commit
(`Esqueleto do brain (KEY)`). Any other branch or PR by that name (João's commits) is left alone and
the action is refused. GitHub is called before the link's transaction, and a refusal links nothing.
A token refused with 422 means a missing permission, or (by GitHub's message) a repo that left the
installation.

## Review comments on PRs (optional write permission)

The criteria review (T3.6, `docs/ai.md`) always comments on the card. It also comments on the PR only when
the project's **Comentar a revisão no PR** is on (**Configurações → IA**, off by default) and the App has
**Pull requests: Read and write**. The review itself only reads (`GET /pulls/{n}` and `/pulls/{n}/files`,
covered by **Pull requests: Read-only**).

As with **Criar brain**, the permission is App-wide: GitHub grants it on every repository of the
installation. Doozy asks for a token scoped to the PR's repo and to `pull_requests: write`
(`commentOnPullRequest` in `src/server/github/client.ts`) and only posts an issue comment on that PR.
Without the permission, GitHub refuses the token (422) or the call (403): the review is still saved and a
line on the card says it couldn't comment on the PR. The comment goes once and is never retried. Fork PRs
from anyone who isn't the repo's owner, a member or a collaborator are never commented on. They aren't
reviewed on their own, and their merge moves no card (T2.8).

To turn it on: the App's page → **Permissions & events** → **Pull requests** → **Read and write** → **Save
changes**, then accept on the installation (**Settings → Applications → Installed GitHub Apps → the App →
Review request**). Then turn on the option in the project.

Reviews queued by the webhook run after the answer; the `pr-reviews` schedule (`vercel.ts`, every 15
minutes, `POST /api/reviews/run` with `CRON_SECRET`) runs what's left pending or stuck.

## How it works

- `POST /api/github/webhook` checks `X-Hub-Signature-256` (HMAC of the raw body with the webhook secret)
  before anything else; a missing or wrong signature gets `401` and changes nothing.
- Each `X-GitHub-Delivery` is processed once: its row in `github_deliveries` is written in the same
  transaction as its effects, so a redelivery of a processed delivery is acknowledged and skipped, and a
  delivery that failed leaves nothing behind. **GitHub does not retry failed deliveries**, so the
  `github-redeliver` schedule (`vercel.ts`, every 15 minutes) calls `POST /api/github/redeliver` with
  `Authorization: Bearer $CRON_SECRET`. It lists the App's failed deliveries of the last 2 days, skips those
  processed since, and redelivers the rest, giving up on a delivery after 4 failed attempts. Without
  `CRON_SECRET` the route answers `503` and failed deliveries wait for a manual **Redeliver**. Rows are
  kept 30 days.
- Brain health (T3.2): the `brain-health` schedule (`vercel.ts`, daily at 06:00 America/Sao_Paulo) calls
  `POST /api/brain-health` with the same `CRON_SECRET`. For each live project with a brain or an app repo
  it reads, by GraphQL (one query for the brain, one per 100 branches), whether the brain's `AGENTS.md`, `README.md`, decisions log and
  plan exist and the headers of `arquitetura/adr/*.md`, and the app repo's branches (up to 300) with their
  last commit; then it runs the rules. It needs no new permission (Contents and Metadata, read). Without
  `CRON_SECRET` the route answers `503`; the rules still run after each import and on **Rodar agora**.
- `installation` and `installation_repositories` keep `github_installations` up to date.
- `push` to a brain's default branch that adds or modifies a linked project's plan reimports that plan
  (T2.4). The route reads the plan at the pushed commit before the delivery's transaction; if GitHub fails,
  the delivery is not recorded and can be redelivered. A plan the import refuses (a repeated ref) is
  recorded in the project's history instead.
- Links (T2.8, PRD 5.12): a PR, a new branch or a commit message citing `KEY-N` (any linked repo) or a
  plan ref like `T1.3` (only the app repo of the project with that plan) links the card. With the
  project's automation on, an open non-draft PR moves backlog, todo and in-progress cards to review, and
  a merge moves them to done; a PR closed without merge is only recorded. Once linked, a PR keeps its
  cards even if an edit drops the citation.
- CI: `check_run` and `status` are stored per commit (`commit_checks`) and aggregated when read for the
  PR's head commit, so checks that arrive before the PR still count. `check_suite` is ignored: queued
  suites of apps that never run would stay pending forever.
- `/api/github/setup` and **Atualizar lista** list the installations and their repositories with the App's
  key (`@octokit/app`) and replace what is stored.
- Repo activity (T2.9, PRD RF-30), on `/projects/<KEY>/repo` ("Repo" on the board): the app repo's commits
  on the default branch in the last 7 days by day, its open PRs with their CI and linked cards, and the
  latest deployment of each environment. Kept from webhooks whether or not they cite a card: `push` to the
  default branch (`repo_commits`, 30 days), `pull_request` (`repo_pull_requests`: open, plus 7 days after
  closing), `deployment_status` (`repo_deployments`: the newest deployment per environment). Only repos
  that are some project's app repo are kept: when a repo stops being one (the link changes or is cleared,
  and no other project uses it), its commits, PRs, deployments and sync state are deleted.
- Repo sync: GitHub only sends what happens after installing, so the history before it is read from the API
  (`syncRepoActivity`): when a project's app repo is saved or changed, after the install's Setup URL (every
  linked app repo, 3 at a time, within 30 seconds), and with **Sincronizar** on the panel. It reads the
  commits since midnight 6 days ago (São Paulo), up to 300 open PRs (with their head commit's checks for the
  20 newest, 4 requests at a time) and the latest deployment of each environment, within 20 seconds, then
  stores them in one transaction. A stored open PR missing from a complete list was closed and goes; a list
  cut at the cap closes nothing. A sync less than 5 minutes after the last one is skipped (`repo_syncs`),
  so the API limit can't be reached; after a failed read, the wait is 1 minute. A `403` on deployments is
  "no permission" only when it isn't a rate limit. Each sync logs one `{"where":"github/repo-sync",…}`
  line: **pages never call GitHub**, they read only these tables.
- `commit_checks.repo` is stored in lowercase, so a PR's CI matches whatever spelling GitHub sends.

### Checking the repo panel (T2.9)

1. Enable **Deployments: Read-only** and **Deployment status** (above) and accept the new permission.
2. Open the project whose app repo is `joaomarcosbc/doozy-app` → **Repo** → **Sincronizar**. The message
   counts the commits, open PRs and deploy environments read; the panel shows them, the PRs with their CI.
3. Push to `main` or open a PR: after the webhook, reload the panel and the commit or PR is there, without
   syncing. A Vercel deploy shows under **Último deploy** with its state.
4. In the Vercel logs, `github/repo-sync` lines appear only when syncing, never when opening the panel.
