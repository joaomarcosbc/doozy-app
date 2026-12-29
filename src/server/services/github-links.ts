import { and, asc, desc, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { z } from "zod";

import type { CiState, LinkKind, TaskStatus } from "@/lib/domain";
import type { DbOrTx, Tx } from "@/server/db/client";
import { commitChecks, projects, repoPullRequests, taskLinks, tasks } from "@/server/db/schema";
import { findCitations, type Citations } from "@/server/github/citations";
import { isTrustedPullRequest, pullRequestAuthor } from "@/server/github/trust";

import { withTransaction, type ServiceContext, type TxContext } from "./context";
import { conflict, validationFailed } from "./errors";
import { findTask, lockTask, updateTask, type Task } from "./tasks";
import { parseInput } from "./validation";

/**
 * Cards ↔ branches, PRs and commits (T2.8, PRD 5.12, RF-28, RF-29). Webhook handlers, run inside
 * the delivery's transaction as the `github` actor; they never call GitHub.
 */

const CHECKS_RETENTION = "30 days";
/** Commits of one push looked at for citations; a huge push (a rebase) is cut here. */
const MAX_COMMITS = 50;

const repository = z.object({
  full_name: z.string(),
  html_url: z.string().optional(),
  default_branch: z.string().optional(),
});

/** A GitHub timestamp, or null when absent or unreadable. */
export const timestampOf = (value: string | null | undefined) => {
  const t = value ? new Date(value) : null;
  return t && !Number.isNaN(t.getTime()) ? t : null;
};

/** A repo linked to some project, and the projects whose app repo it is. */
type LinkedRepo = { appProjects: string[] };

async function linkedRepo(tx: Tx, fullName: string): Promise<LinkedRepo | null> {
  const name = fullName.toLowerCase();
  const rows = await tx
    .select({ id: projects.id, appRepo: projects.appRepo })
    .from(projects)
    .where(
      and(
        // An archived project's repos aren't followed any more (like the brain import).
        isNull(projects.archivedAt),
        or(sql`lower(${projects.appRepo}) = ${name}`, sql`lower(${projects.brainRepo}) = ${name}`),
      ),
    );
  if (rows.length === 0) return null;
  return {
    appProjects: rows.filter((r) => r.appRepo?.toLowerCase() === name).map((r) => r.id),
  };
}

/**
 * The cards a text cites from this repo: `KEY-N` anywhere it's linked; plan refs only in the app
 * repo of the project with that plan. A repo no project links cites nothing.
 */
async function citedCards(tx: Tx, repo: LinkedRepo, citations: Citations): Promise<Task[]> {
  const found = new Map<string, Task>();
  for (const { key, number } of citations.keys) {
    // `INBOX-N` names a card without a project; it keeps that number after triage, so skip it.
    if (key === "INBOX") continue;
    const task = await findTask(tx, `${key}-${number}`);
    if (task && task.projectId && !task.archivedAt) found.set(task.id, task);
  }
  if (citations.planRefs.length > 0 && repo.appProjects.length > 0) {
    const rows = await tx
      .select()
      .from(tasks)
      .where(
        and(
          inArray(tasks.projectId, repo.appProjects),
          inArray(tasks.planRef, citations.planRefs),
          isNull(tasks.planRemovedAt),
          isNull(tasks.archivedAt),
        ),
      );
    for (const t of rows) found.set(t.id, t);
  }
  return [...found.values()];
}

/**
 * Locks the cards, by id, before linking them: inserting a link takes a key-share lock on the card,
 * and a later move asks for an update lock, so two deliveries on the same cards could deadlock.
 */
async function lockCards(tx: Tx, ids: string[]) {
  if (ids.length === 0) return;
  await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(inArray(tasks.id, ids))
    .orderBy(asc(tasks.id))
    .for("update");
}

type LinkInput = {
  kind: LinkKind;
  repo: string;
  ref: string;
  url: string;
  title: string | null;
  state: string | null;
  headSha?: string | null;
  movesCard?: boolean;
  /** GitHub's time for this state; an older one than stored is a late delivery. */
  eventAt?: Date | null;
};

/** PR states a later event never takes back: a merge is final. */
const FINAL_STATES = new Set(["merged"]);

/**
 * Creates or refreshes a link; records `task.linked` the first time. A late delivery (older than
 * what's stored, or one that would undo a merge) changes nothing and comes back `stale`.
 */
async function upsertLink(
  ctx: TxContext,
  task: Task,
  link: LinkInput,
): Promise<{
  created: boolean;
  stale: boolean;
  previousState: string | null;
  movesCard: boolean;
}> {
  const [existing] = await ctx.tx
    .select({
      id: taskLinks.id,
      state: taskLinks.state,
      eventAt: taskLinks.eventAt,
      movesCard: taskLinks.movesCard,
    })
    .from(taskLinks)
    .where(
      and(
        eq(taskLinks.taskId, task.id),
        eq(taskLinks.kind, link.kind),
        eq(taskLinks.repo, link.repo),
        eq(taskLinks.ref, link.ref),
      ),
    );
  if (existing) {
    const movesCard = existing.movesCard || !!link.movesCard;
    const stale =
      (existing.eventAt !== null && !!link.eventAt && link.eventAt < existing.eventAt) ||
      (FINAL_STATES.has(existing.state ?? "") && link.state !== existing.state);
    if (stale) {
      // Still learn that the title or branch cites the card.
      if (movesCard !== existing.movesCard) {
        await ctx.tx.update(taskLinks).set({ movesCard }).where(eq(taskLinks.id, existing.id));
      }
      return { created: false, stale: true, previousState: existing.state, movesCard };
    }
    await ctx.tx
      .update(taskLinks)
      .set({
        url: link.url,
        title: link.title,
        state: link.state,
        movesCard,
        ...(link.headSha !== undefined ? { headSha: link.headSha } : {}),
        ...(link.eventAt ? { eventAt: link.eventAt } : {}),
        updatedAt: new Date(),
      })
      .where(eq(taskLinks.id, existing.id));
    return { created: false, stale: false, previousState: existing.state, movesCard };
  }
  await ctx.tx.insert(taskLinks).values({
    taskId: task.id,
    ...link,
    headSha: link.headSha ?? null,
    movesCard: !!link.movesCard,
    eventAt: link.eventAt ?? null,
  });
  await ctx.record({
    action: "task.linked",
    entityType: "task",
    entityId: task.id,
    projectId: task.projectId,
    taskId: task.id,
    diff: { kind: link.kind, repo: link.repo, ref: link.ref, url: link.url, title: link.title },
  });
  return { created: true, stale: false, previousState: null, movesCard: !!link.movesCard };
}

/** Whether the card's project lets PRs move its cards (RF-28; on by default). */
async function automationOn(tx: Tx, task: Task): Promise<boolean> {
  if (!task.projectId || task.archivedAt) return false;
  const [p] = await tx
    .select({ on: projects.automationEnabled, archivedAt: projects.archivedAt })
    .from(projects)
    .where(eq(projects.id, task.projectId));
  return !!p?.on && !p.archivedAt;
}

const OPEN_TO_REVIEW: ReadonlySet<TaskStatus> = new Set(["backlog", "todo", "in_progress"]);

const pullRequestEvent = z.object({
  action: z.string(),
  number: z.number(),
  pull_request: z.object({
    html_url: z.string(),
    title: z.string(),
    body: z.string().nullable().optional(),
    state: z.string(),
    merged: z.boolean().nullable().optional(),
    draft: z.boolean().optional(),
    updated_at: z.string().nullable().optional(),
    ...pullRequestAuthor,
    base: z.object({ ref: z.string() }).optional(),
  }),
  repository,
});

const PR_ACTIONS = new Set([
  "opened",
  "reopened",
  "edited",
  "synchronize",
  "ready_for_review",
  "converted_to_draft",
  "closed",
]);

/**
 * `pull_request` (RF-28): links the PR to every card its title, body or branch cites, and to the
 * cards already linked to it. With the project's automation on, the cards its title or branch
 * cites move: an open PR (not a draft) takes them from backlog, todo or in progress to review; a
 * merge into the default branch, to done. A card only mentioned in the body is linked, not moved
 * (PR bodies mention neighbouring tasks). A PR closed without merging moves nothing; the history
 * says so. A late delivery (older than the stored state) changes nothing. A fork PR from someone
 * who isn't the repo's owner, a member or a collaborator (the repo is public) is linked with
 * `moves_card` false: it moves no card, unless the card's PR was linked by hand.
 */
export async function onPullRequest(ctx: TxContext, payload: Record<string, unknown>) {
  const parsed = pullRequestEvent.safeParse(payload);
  if (!parsed.success || !PR_ACTIONS.has(parsed.data.action)) return "pull_request.ignored";
  const { action, number, pull_request: pr, repository: repo } = parsed.data;
  const linked = await linkedRepo(ctx.tx, repo.full_name);
  if (!linked) return "pull_request.unlinked_repo";

  const ref = String(number);
  const trusted = isTrustedPullRequest({
    baseRepo: repo.full_name,
    headRepo: pr.head.repo?.full_name,
    authorAssociation: pr.author_association,
  });
  const primary = await citedCards(ctx.tx, linked, findCitations(pr.title, pr.head.ref));
  const mentioned = await citedCards(ctx.tx, linked, findCitations(pr.body));
  const primaryIds = new Set(primary.map((t) => t.id));
  // Cards linked earlier stay linked when an edit drops the citation, and still hear the merge.
  const earlier = await ctx.tx
    .select({ task: tasks })
    .from(taskLinks)
    .innerJoin(tasks, eq(tasks.id, taskLinks.taskId))
    .where(
      and(eq(taskLinks.kind, "pr"), eq(taskLinks.repo, repo.full_name), eq(taskLinks.ref, ref)),
    );
  const cards = new Map([...mentioned, ...primary].map((t) => [t.id, t]));
  for (const { task } of earlier) cards.set(task.id, task);
  await lockCards(ctx.tx, [...cards.keys()]);

  const state = pr.merged ? "merged" : pr.state === "closed" ? "closed" : "open";
  // A merge into another branch (a stacked PR) isn't the work landing.
  const landed =
    state === "merged" && (!pr.base || !repo.default_branch || pr.base.ref === repo.default_branch);
  let moved = 0;
  for (const card of [...cards.values()].sort((a, b) => a.id.localeCompare(b.id))) {
    const { previousState, stale, created, movesCard } = await upsertLink(ctx, card, {
      kind: "pr",
      repo: repo.full_name,
      ref,
      url: pr.html_url,
      title: pr.title,
      state,
      headSha: pr.head.sha,
      movesCard: trusted && primaryIds.has(card.id),
      eventAt: timestampOf(pr.updated_at),
    });
    if (stale) continue;
    if (action === "closed" && state === "closed" && previousState !== "closed") {
      await ctx.record({
        action: "task.pr_closed",
        entityType: "task",
        entityId: card.id,
        projectId: card.projectId,
        taskId: card.id,
        diff: { repo: repo.full_name, pr: number, url: pr.html_url },
      });
    }
    if (!movesCard || !(await automationOn(ctx.tx, card))) continue;
    // Read again: an earlier card in this delivery, or another delivery, may have moved it.
    const [current] = await ctx.tx.select().from(tasks).where(eq(tasks.id, card.id));
    // The first event that links the card to an open PR counts as opening it for the card: an
    // edit that starts citing it, or a push that arrives before a failed "opened" is redelivered
    // (which is then stale). A later push doesn't send back a card João moved out of review.
    const opens = ["opened", "reopened", "ready_for_review"].includes(action) || created;
    let target: TaskStatus | null = null;
    if (landed && current.status !== "done") target = "done";
    else if (state === "open" && !pr.draft && opens && OPEN_TO_REVIEW.has(current.status)) {
      target = "review";
    }
    if (target) {
      await updateTask(ctx.svc, card.id, { status: target });
      moved++;
    }
  }
  return `pull_request.${action}:linked:${cards.size},moved:${moved}`;
}

const pushEvent = z.object({
  ref: z.string(),
  created: z.boolean().optional(),
  deleted: z.boolean().optional(),
  commits: z.array(z.object({ id: z.string(), message: z.string(), url: z.string() })).default([]),
  repository,
});

/**
 * The branch and commit side of a `push` (RF-28): a new branch that cites a card is linked (never
 * moves it); a deleted one is marked; each commit that cites a card is linked.
 */
export async function linkPush(ctx: TxContext, payload: Record<string, unknown>) {
  const parsed = pushEvent.safeParse(payload);
  if (!parsed.success || !parsed.data.ref.startsWith("refs/heads/")) return 0;
  const { ref, created, deleted, commits, repository: repo } = parsed.data;
  const linked = await linkedRepo(ctx.tx, repo.full_name);
  if (!linked) return 0;
  const branch = ref.slice("refs/heads/".length);
  const repoUrl = repo.html_url ?? `https://github.com/${repo.full_name}`;
  let links = 0;

  if (deleted) {
    await ctx.tx
      .update(taskLinks)
      .set({ state: "deleted", updatedAt: new Date() })
      .where(
        and(
          eq(taskLinks.kind, "branch"),
          eq(taskLinks.repo, repo.full_name),
          eq(taskLinks.ref, branch),
        ),
      );
    return 0;
  }
  const branchCards = created ? await citedCards(ctx.tx, linked, findCitations(branch)) : [];
  const commitCards = [];
  for (const commit of commits.slice(-MAX_COMMITS)) {
    commitCards.push({
      commit,
      cards: await citedCards(ctx.tx, linked, findCitations(commit.message)),
    });
  }
  await lockCards(ctx.tx, [
    ...new Set([...branchCards, ...commitCards.flatMap((c) => c.cards)].map((t) => t.id)),
  ]);
  if (created) {
    for (const card of branchCards) {
      await upsertLink(ctx, card, {
        kind: "branch",
        repo: repo.full_name,
        ref: branch,
        url: `${repoUrl}/tree/${branch.split("/").map(encodeURIComponent).join("/")}`,
        title: branch,
        state: "active",
      });
      links++;
    }
  }
  for (const { commit, cards } of commitCards) {
    for (const card of cards) {
      const { created: isNew } = await upsertLink(ctx, card, {
        kind: "commit",
        repo: repo.full_name,
        ref: commit.id,
        url: commit.url,
        title: commit.message.split("\n")[0].slice(0, 200),
        state: null,
      });
      if (isNew) links++;
    }
  }
  return links;
}

const checkRunEvent = z.object({
  check_run: z.object({
    id: z.number(),
    name: z.string(),
    status: z.string(),
    conclusion: z.string().nullable().optional(),
    head_sha: z.string(),
    started_at: z.string().nullable().optional(),
    completed_at: z.string().nullable().optional(),
    app: z.object({ id: z.number() }).nullable().optional(),
  }),
  repository,
});

const statusEvent = z.object({
  sha: z.string(),
  state: z.string(),
  context: z.string(),
  updated_at: z.string().nullable().optional(),
  repository,
});

const PASSING = new Set(["success", "neutral", "skipped"]);

/** A check run's state: anything not completed runs; a completed one passes or fails. */
export function checkRunState(status: string, conclusion: string | null | undefined): CiState {
  if (status !== "completed") return "pending";
  return PASSING.has(conclusion ?? "") ? "success" : "failure";
}

/** A commit status's state (`error` fails too). */
export function commitStatusState(state: string): CiState {
  return state === "success" ? "success" : state === "pending" ? "pending" : "failure";
}

/**
 * `check_run` (RF-29): the state of the commit's latest run of this check. Keyed by app and name,
 * as GitHub's "latest" filter does, so a re-run that passes replaces the failed run. `check_suite` events aren't used: GitHub
 * opens a suite for every app with the Checks permission, and the ones that never run stay
 * "queued" forever, which would leave the CI "rodando".
 */
export async function onCheckRun(ctx: TxContext, payload: Record<string, unknown>) {
  const parsed = checkRunEvent.safeParse(payload);
  if (!parsed.success) return "check_run.ignored";
  const { check_run: run, repository: repo } = parsed.data;
  if (!(await linkedRepo(ctx.tx, repo.full_name))) return "check_run.unlinked_repo";
  const state = checkRunState(run.status, run.conclusion);
  await saveCheck(ctx.tx, {
    repo: repo.full_name,
    sha: run.head_sha,
    key: `run:${run.app?.id ?? ""}:${run.name}`,
    name: run.name,
    state,
    eventAt: timestampOf(run.completed_at) ?? timestampOf(run.started_at),
  });
  return `check_run.${state}`;
}

/** `status` (commit statuses, e.g. from deploy services): the same, by context. */
export async function onStatus(ctx: TxContext, payload: Record<string, unknown>) {
  const parsed = statusEvent.safeParse(payload);
  if (!parsed.success) return "status.ignored";
  const { sha, state: raw, context, updated_at, repository: repo } = parsed.data;
  if (!(await linkedRepo(ctx.tx, repo.full_name))) return "status.unlinked_repo";
  const state = commitStatusState(raw);
  await saveCheck(ctx.tx, {
    repo: repo.full_name,
    sha,
    key: `status:${context}`,
    name: context,
    state,
    eventAt: timestampOf(updated_at),
  });
  return `status.${state}`;
}

/** A check of a commit, as a webhook or the API reports it. */
export type CheckSnapshot = { key: string; name: string; state: CiState; eventAt: Date | null };

type Check = CheckSnapshot & { repo: string; sha: string };

/**
 * Stores a check, unless what's stored is newer (a late delivery of an earlier state). The repo is
 * stored in lowercase, so checks match a PR whatever the spelling (GitHub names are
 * case-insensitive). `prune: false` leaves the stale-check prune to the caller (the repo sync runs
 * it once per sync, not per check).
 */
export async function saveCheck(tx: Tx, check: Check, options: { prune?: boolean } = {}) {
  const row = { ...check, repo: check.repo.toLowerCase() };
  await tx
    .insert(commitChecks)
    .values(row)
    .onConflictDoUpdate({
      target: [commitChecks.repo, commitChecks.sha, commitChecks.key],
      set: { name: row.name, state: row.state, eventAt: row.eventAt, updatedAt: new Date() },
      setWhere: row.eventAt
        ? sql`${commitChecks.eventAt} is null or ${commitChecks.eventAt} <= ${row.eventAt.toISOString()}`
        : undefined,
    });
  if (options.prune !== false) await pruneStaleChecks(tx);
}

/**
 * Old checks go, except those of an open PR's head, whose CI the card or the repo panel (T2.9)
 * still shows.
 */
export async function pruneStaleChecks(tx: Tx) {
  await tx
    .delete(commitChecks)
    .where(
      and(
        lt(commitChecks.updatedAt, sql`now() - ${CHECKS_RETENTION}::interval`),
        sql`not exists (select 1 from ${taskLinks} where ${taskLinks.kind} = 'pr' and ${taskLinks.state} = 'open' and lower(${taskLinks.repo}) = ${commitChecks.repo} and ${taskLinks.headSha} = ${commitChecks.sha})`,
        sql`not exists (select 1 from ${repoPullRequests} where ${repoPullRequests.state} = 'open' and ${repoPullRequests.repo} = ${commitChecks.repo} and ${repoPullRequests.headSha} = ${commitChecks.sha})`,
      ),
    );
}

/**
 * Aggregate CI of commits (RF-29): any failure fails, else any pending runs, else passed. Matches
 * the repo case-insensitively; the result is keyed `repo@sha` with the repo as the caller spelled it.
 */
export async function ciOf(
  tx: DbOrTx,
  commits: Array<{ repo: string; sha: string }>,
): Promise<Map<string, CiState>> {
  const result = new Map<string, CiState>();
  if (commits.length === 0) return result;
  const rows = await tx
    .select({ repo: commitChecks.repo, sha: commitChecks.sha, state: commitChecks.state })
    .from(commitChecks)
    .where(
      or(
        ...commits.map((c) =>
          and(eq(commitChecks.repo, c.repo.toLowerCase()), eq(commitChecks.sha, c.sha)),
        ),
      ),
    );
  const states = new Map<string, Set<CiState>>();
  for (const r of rows) {
    const k = `${r.repo}@${r.sha}`;
    states.set(k, (states.get(k) ?? new Set()).add(r.state));
  }
  for (const c of commits) {
    const s = states.get(`${c.repo.toLowerCase()}@${c.sha}`);
    if (!s) continue;
    result.set(
      `${c.repo}@${c.sha}`,
      s.has("failure") ? "failure" : s.has("pending") ? "pending" : "success",
    );
  }
  return result;
}

/** A card's link as the panel and the API show it. */
export type TaskLink = {
  id: string;
  kind: LinkKind;
  repo: string;
  ref: string;
  url: string;
  title: string | null;
  state: string | null;
  /** PRs only: the aggregate CI of the head commit; null before any check. */
  ci: CiState | null;
  updatedAt: Date;
};

/** The links of these cards, newest first: PRs, then branches, then commits. */
export async function linksOf(tx: DbOrTx, taskIds: string[]): Promise<Map<string, TaskLink[]>> {
  const out = new Map<string, TaskLink[]>();
  if (taskIds.length === 0) return out;
  const rows = await tx
    .select()
    .from(taskLinks)
    .where(inArray(taskLinks.taskId, taskIds))
    .orderBy(desc(taskLinks.updatedAt));
  const heads = rows
    .filter((r) => r.kind === "pr" && r.headSha)
    .map((r) => ({ repo: r.repo, sha: r.headSha! }));
  const ci = await ciOf(tx, heads);
  const order: Record<LinkKind, number> = { pr: 0, branch: 1, commit: 2 };
  for (const r of [...rows].sort((a, b) => order[a.kind] - order[b.kind])) {
    const list = out.get(r.taskId) ?? [];
    list.push({
      id: r.id,
      kind: r.kind,
      repo: r.repo,
      ref: r.ref,
      url: r.url,
      title: r.title,
      state: r.state,
      ci: r.kind === "pr" && r.headSha ? (ci.get(`${r.repo}@${r.headSha}`) ?? null) : null,
      updatedAt: r.updatedAt,
    });
    out.set(r.taskId, list);
  }
  return out;
}

/** An open PR linked to cards, for "Precisa de mim" (PRD 5.10): its review is João's. */
export type OpenPullRequest = {
  repo: string;
  number: string;
  url: string;
  title: string | null;
  ci: CiState | null;
  updatedAt: Date;
  cards: Array<{ ref: string; title: string; projectKey: string }>;
};

/** Open PRs linked to cards of active projects, most recently changed first. */
export async function listOpenPullRequests(svc: ServiceContext): Promise<OpenPullRequest[]> {
  const rows = await svc.db
    .select({
      repo: taskLinks.repo,
      ref: taskLinks.ref,
      url: taskLinks.url,
      title: taskLinks.title,
      headSha: taskLinks.headSha,
      updatedAt: taskLinks.updatedAt,
      number: tasks.number,
      cardTitle: tasks.title,
      projectKey: projects.key,
    })
    .from(taskLinks)
    .innerJoin(tasks, eq(tasks.id, taskLinks.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(
      and(
        eq(taskLinks.kind, "pr"),
        eq(taskLinks.state, "open"),
        isNull(tasks.archivedAt),
        isNull(projects.archivedAt),
      ),
    )
    .orderBy(desc(taskLinks.updatedAt), asc(projects.key), asc(tasks.number));
  const ci = await ciOf(
    svc.db,
    rows.filter((r) => r.headSha).map((r) => ({ repo: r.repo, sha: r.headSha! })),
  );
  const prs = new Map<string, OpenPullRequest>();
  for (const r of rows) {
    const id = `${r.repo}#${r.ref}`;
    const pr = prs.get(id) ?? {
      repo: r.repo,
      number: r.ref,
      url: r.url,
      title: r.title,
      ci: r.headSha ? (ci.get(`${r.repo}@${r.headSha}`) ?? null) : null,
      updatedAt: r.updatedAt,
      cards: [],
    };
    pr.cards.push({
      ref: `${r.projectKey}-${r.number}`,
      title: r.cardTitle,
      projectKey: r.projectKey,
    });
    prs.set(id, pr);
  }
  return [...prs.values()];
}

const PR_URL =
  /^https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)\/pull\/(\d{1,9})(?:[/?#].*)?$/;

export const linkPullRequestInput = z
  .object({
    url: z
      .string()
      .trim()
      .max(500)
      .regex(PR_URL, "A GitHub pull request URL: https://github.com/owner/repo/pull/N")
      .refine((url) => pullRequestOf(url) !== null, "Not a repository name: `.` or `..`"),
    title: z.string().trim().min(1).max(200).optional(),
  })
  .strict();

/** `owner/repo` and the PR number (`007` → `7`) of a PR URL; null when it names no repo. */
function pullRequestOf(url: string): { repo: string; number: string } | null {
  const m = PR_URL.exec(url);
  if (!m) return null;
  const [, owner, rawName, n] = m;
  const name = rawName.replace(/\.git$/, "");
  if ([owner, name].some((part) => part === "" || part === "." || part === "..")) return null;
  return { repo: `${owner}/${name}`, number: String(Number(n)) };
}
export type LinkPullRequestInput = z.input<typeof linkPullRequestInput>;

/**
 * `link_pull_request` (T2.10): links a PR to a card by hand, for a PR whose title and branch don't
 * cite it. Never calls GitHub: the PR's state stays unknown (null) until a webhook for it arrives,
 * which then updates this same link. A hand-made link counts as a citation in the title, so the
 * PR's merge moves the card (with the project's automation on). The repo is spelled as the
 * project link spells it, when it's a linked repo, so webhooks find the row. Linking it again
 * changes nothing.
 */
export async function linkPullRequest(
  svc: ServiceContext,
  ref: string,
  input: LinkPullRequestInput,
): Promise<{ link: TaskLink; created: boolean }> {
  const data = parseInput(linkPullRequestInput, input);
  const { repo: typed, number } = pullRequestOf(data.url)!;
  return withTransaction(svc, async (ctx) => {
    // Locked and read again: the archive check uses the row as it is once the lock is granted.
    const found = await lockTask(ctx.tx, ref);
    if (!found.projectId) {
      throw validationFailed([{ path: ["ref"], message: "Triage the card into a project first" }]);
    }
    if (found.archivedAt) throw conflict("The card is archived", { reason: "archived" });

    const wanted = typed.toLowerCase();
    const [linked] = await ctx.tx
      .select({ appRepo: projects.appRepo, brainRepo: projects.brainRepo })
      .from(projects)
      .where(
        or(
          sql`lower(${projects.appRepo}) = ${wanted}`,
          sql`lower(${projects.brainRepo}) = ${wanted}`,
        ),
      )
      .limit(1);
    const repo =
      [linked?.appRepo, linked?.brainRepo].find((r) => r?.toLowerCase() === wanted) ?? typed;

    const [existing] = await ctx.tx
      .select({ id: taskLinks.id, movesCard: taskLinks.movesCard, title: taskLinks.title })
      .from(taskLinks)
      .where(
        and(
          eq(taskLinks.taskId, found.id),
          eq(taskLinks.kind, "pr"),
          eq(taskLinks.repo, repo),
          eq(taskLinks.ref, number),
        ),
      );
    let created = false;
    if (!existing) {
      await upsertLink(ctx, found, {
        kind: "pr",
        repo,
        ref: number,
        url: `https://github.com/${repo}/pull/${number}`,
        title: data.title ?? null,
        state: null,
        movesCard: true,
      });
      created = true;
    } else if (!existing.movesCard || (data.title && !existing.title)) {
      // Linked before by a mention in a PR body: linked by hand, it's now the card's PR.
      await ctx.tx
        .update(taskLinks)
        .set({
          movesCard: true,
          title: existing.title ?? data.title ?? null,
          updatedAt: new Date(),
        })
        .where(eq(taskLinks.id, existing.id));
      if (!existing.movesCard) {
        await ctx.record({
          action: "task.linked",
          entityType: "task",
          entityId: found.id,
          projectId: found.projectId,
          taskId: found.id,
          diff: { kind: "pr", repo, ref: number, moves_card: true },
        });
      }
    }
    const link = ((await linksOf(ctx.tx, [found.id])).get(found.id) ?? []).find(
      (l) => l.kind === "pr" && l.repo === repo && l.ref === number,
    )!;
    return { link, created };
  });
}
