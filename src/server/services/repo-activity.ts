import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  notInArray,
  sql,
} from "drizzle-orm";
import { z } from "zod";

import { todayISO, zonedMidnight } from "@/lib/dates";
import type { CiState } from "@/lib/domain";
import type { Tx } from "@/server/db/client";
import {
  projects,
  repoCommits,
  repoDeployments,
  repoPullRequests,
  repoSyncs,
  taskLinks,
  tasks,
} from "@/server/db/schema";

import { withTransaction, type ServiceContext, type TxContext } from "./context";
import { ciOf, pruneStaleChecks, saveCheck, timestampOf, type CheckSnapshot } from "./github-links";
import { getProject } from "./projects";
import { forgetOrphanRepos } from "./repo-retention";

/**
 * Repo activity (T2.9, PRD RF-30): the commits on an app repo's default branch, its open PRs with
 * their CI, and its latest deployments, whether or not they cite a card. Webhook handlers keep it
 * current (inside the delivery's transaction, never calling GitHub); `syncRepoActivity`
 * (`src/server/github/repo-sync.ts`) fills it from the API when the repo is linked, or on
 * "Sincronizar". Pages only read it (`getRepoActivity`), so rendering never calls GitHub.
 *
 * These rows mirror GitHub, they aren't Doozy's data: webhooks write them without activity entries
 * (as `commit_checks`); a sync records one entry on the project.
 */

/** Commits are kept this long; the panel shows the last `SHOWN_DAYS`. */
const COMMIT_RETENTION = "30 days";
/** Closed and merged PRs are kept this long after closing: past a full week, so Monday's digest (T3.3) still sees a PR merged early on the Monday before. */
const CLOSED_PR_RETENTION = "10 days";
export const SHOWN_DAYS = 7;
/** The short cache: a sync less than this after the last attempt is skipped. */
export const SYNC_INTERVAL_MS = 5 * 60_000;
/** Commits of one push stored; a huge push (a history rewrite) is cut here. */
const MAX_PUSH_COMMITS = 100;

const repoKey = (fullName: string) => fullName.toLowerCase();
/** A commit message's first line, as stored and shown. */
const subject = (message: string) => message.split("\n")[0].slice(0, 200);

// --- snapshots (what the API read brings) -----------------------------------------------------

export type RepoCommitSnapshot = {
  sha: string;
  message: string;
  authorName: string | null;
  authorLogin: string | null;
  url: string;
  committedAt: Date;
};

export type RepoPullSnapshot = {
  number: number;
  title: string;
  url: string;
  draft: boolean;
  headSha: string;
  headRef: string;
  authorLogin: string | null;
  openedAt: Date | null;
  eventAt: Date | null;
  /** The head commit's checks; empty when not read. */
  checks: CheckSnapshot[];
};

export type RepoDeploymentSnapshot = {
  deploymentId: number;
  environment: string;
  sha: string;
  ref: string | null;
  state: string;
  description: string | null;
  url: string | null;
  logUrl: string | null;
  deployedAt: Date;
  statusAt: Date;
};

/** What `GitHubAppClient.readRepoActivity` returns. */
export type RepoActivityRead = {
  /** `owner/name` as GitHub spells it. */
  fullName: string;
  commits: RepoCommitSnapshot[];
  /** The open PRs, newest first; every one of them when `pullsComplete`. */
  pulls: RepoPullSnapshot[];
  /**
   * Whether `pulls` lists every open PR. When the read stopped at its cap, a stored open PR
   * missing from it may still be open, so the sync keeps it.
   */
  pullsComplete: boolean;
  /** Null when the App can't read deployments (no permission): the stored ones stay. */
  deployments: RepoDeploymentSnapshot[] | null;
};

export type RepoSnapshot = RepoActivityRead & {
  /** When the read started: open PRs stored before it and missing from it were closed since. */
  readAt: Date;
};

// --- storage ----------------------------------------------------------------------------------

/** Whether some project has this repo as its app repo: only those repos' activity is kept. */
async function isAppRepo(tx: Tx, fullName: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(and(sql`lower(${projects.appRepo}) = ${repoKey(fullName)}`, isNull(projects.archivedAt)))
    .limit(1);
  return row !== undefined;
}

async function saveCommits(tx: Tx, repo: string, commits: RepoCommitSnapshot[]) {
  if (commits.length === 0) return;
  await tx
    .insert(repoCommits)
    .values(
      commits.map((c) => ({
        repo,
        sha: c.sha,
        message: subject(c.message),
        authorName: c.authorName,
        authorLogin: c.authorLogin,
        url: c.url,
        committedAt: c.committedAt,
      })),
    )
    .onConflictDoNothing();
}

type PullRow = Omit<typeof repoPullRequests.$inferInsert, "updatedAt">;

/**
 * Stores a PR, unless what's stored is newer (a late delivery) or merged (a merge is final; only
 * another merged state replaces it).
 */
async function savePull(tx: Tx, row: PullRow) {
  const eventAt = row.eventAt ? row.eventAt.toISOString() : null;
  await tx
    .insert(repoPullRequests)
    .values(row)
    .onConflictDoUpdate({
      target: [repoPullRequests.repo, repoPullRequests.number],
      set: {
        title: row.title,
        url: row.url,
        state: row.state,
        draft: row.draft,
        headSha: row.headSha,
        headRef: row.headRef,
        authorLogin: row.authorLogin,
        openedAt: row.openedAt,
        closedAt: row.closedAt,
        eventAt: row.eventAt,
        updatedAt: new Date(),
      },
      setWhere: and(
        eventAt
          ? sql`(${repoPullRequests.eventAt} is null or ${repoPullRequests.eventAt} <= ${eventAt}::timestamptz)`
          : undefined,
        row.state === "merged" ? undefined : sql`${repoPullRequests.state} <> 'merged'`,
      ),
    });
}

/**
 * Keeps the newest deployment of the environment: a status of an older deployment (GitHub marks
 * replaced ones `inactive`) or an older status of the same one changes nothing.
 */
async function saveDeployment(tx: Tx, repo: string, d: RepoDeploymentSnapshot) {
  const row = { repo, ...d };
  await tx
    .insert(repoDeployments)
    .values(row)
    .onConflictDoUpdate({
      target: [repoDeployments.repo, repoDeployments.environment],
      set: { ...d, updatedAt: new Date() },
      setWhere: sql`${repoDeployments.deploymentId} < ${d.deploymentId} or (${repoDeployments.deploymentId} = ${d.deploymentId} and ${repoDeployments.statusAt} <= ${d.statusAt.toISOString()}::timestamptz)`,
    });
}

/**
 * Retention: commits older than 30 days, PRs closed more than 10 days ago, and everything of a repo
 * that is no longer any project's app repo.
 */
async function prune(tx: Tx, repo: string) {
  await forgetOrphanRepos(tx);
  await tx
    .delete(repoCommits)
    .where(
      and(
        eq(repoCommits.repo, repo),
        lt(repoCommits.committedAt, sql`now() - ${COMMIT_RETENTION}::interval`),
      ),
    );
  await tx
    .delete(repoPullRequests)
    .where(
      and(
        eq(repoPullRequests.repo, repo),
        sql`${repoPullRequests.state} <> 'open'`,
        sql`coalesce(${repoPullRequests.closedAt}, ${repoPullRequests.updatedAt}) < now() - ${CLOSED_PR_RETENTION}::interval`,
      ),
    );
}

// --- webhook handlers -------------------------------------------------------------------------

const repository = z.object({ full_name: z.string(), default_branch: z.string().optional() });

const pushEvent = z.object({
  ref: z.string(),
  deleted: z.boolean().optional(),
  commits: z
    .array(
      z.object({
        id: z.string(),
        message: z.string(),
        url: z.string(),
        timestamp: z.string().nullable().optional(),
        author: z
          .object({ name: z.string().optional(), username: z.string().optional() })
          .nullable()
          .optional(),
      }),
    )
    .default([]),
  repository,
});

/** `push` to an app repo's default branch: stores its commits. Returns how many it saw. */
export async function recordRepoPush(ctx: TxContext, payload: Record<string, unknown>) {
  const parsed = pushEvent.safeParse(payload);
  if (!parsed.success) return 0;
  const { ref, deleted, commits, repository: repo } = parsed.data;
  if (deleted || !repo.default_branch || ref !== `refs/heads/${repo.default_branch}`) return 0;
  if (commits.length === 0 || !(await isAppRepo(ctx.tx, repo.full_name))) return 0;
  const key = repoKey(repo.full_name);
  const now = new Date();
  await saveCommits(
    ctx.tx,
    key,
    commits.slice(-MAX_PUSH_COMMITS).map((c) => ({
      sha: c.id,
      message: c.message,
      authorName: c.author?.name ?? null,
      authorLogin: c.author?.username ?? null,
      url: c.url,
      committedAt: timestampOf(c.timestamp) ?? now,
    })),
  );
  await prune(ctx.tx, key);
  return commits.length;
}

const pullRequestEvent = z.object({
  pull_request: z.object({
    number: z.number(),
    html_url: z.string(),
    title: z.string(),
    state: z.string(),
    merged: z.boolean().nullable().optional(),
    draft: z.boolean().optional(),
    created_at: z.string().nullable().optional(),
    updated_at: z.string().nullable().optional(),
    closed_at: z.string().nullable().optional(),
    head: z.object({ ref: z.string(), sha: z.string() }),
    user: z.object({ login: z.string() }).nullable().optional(),
  }),
  repository,
});

/** `pull_request` on an app repo, any action: the repo-level copy of the PR (the card side is `onPullRequest`). */
export async function recordRepoPullRequest(ctx: TxContext, payload: Record<string, unknown>) {
  const parsed = pullRequestEvent.safeParse(payload);
  if (!parsed.success) return false;
  const { pull_request: pr, repository: repo } = parsed.data;
  if (!(await isAppRepo(ctx.tx, repo.full_name))) return false;
  const key = repoKey(repo.full_name);
  const state = pr.merged ? "merged" : pr.state === "closed" ? "closed" : "open";
  await savePull(ctx.tx, {
    repo: key,
    number: pr.number,
    title: pr.title,
    url: pr.html_url,
    state,
    draft: pr.draft ?? false,
    headSha: pr.head.sha,
    headRef: pr.head.ref,
    authorLogin: pr.user?.login ?? null,
    openedAt: timestampOf(pr.created_at),
    closedAt: state === "open" ? null : (timestampOf(pr.closed_at) ?? new Date()),
    eventAt: timestampOf(pr.updated_at),
  });
  await prune(ctx.tx, key);
  return true;
}

const deploymentStatusEvent = z.object({
  deployment_status: z.object({
    state: z.string(),
    description: z.string().nullable().optional(),
    environment_url: z.string().nullable().optional(),
    target_url: z.string().nullable().optional(),
    log_url: z.string().nullable().optional(),
    created_at: z.string(),
  }),
  deployment: z.object({
    id: z.number(),
    sha: z.string(),
    ref: z.string().nullable().optional(),
    environment: z.string(),
    created_at: z.string(),
  }),
  repository,
});

/** `deployment_status` (T2.9): the environment's latest deployment and its state. */
export async function onDeploymentStatus(ctx: TxContext, payload: Record<string, unknown>) {
  const parsed = deploymentStatusEvent.safeParse(payload);
  if (!parsed.success) return "deployment_status.ignored";
  const { deployment_status: status, deployment, repository: repo } = parsed.data;
  if (!(await isAppRepo(ctx.tx, repo.full_name))) return "deployment_status.unlinked_repo";
  const deployedAt = timestampOf(deployment.created_at) ?? new Date();
  await saveDeployment(ctx.tx, repoKey(repo.full_name), {
    deploymentId: deployment.id,
    environment: deployment.environment,
    sha: deployment.sha,
    ref: deployment.ref ?? null,
    state: status.state,
    description: status.description || null,
    url: status.environment_url || status.target_url || null,
    logUrl: status.log_url || null,
    deployedAt,
    statusAt: timestampOf(status.created_at) ?? deployedAt,
  });
  return `deployment_status.${status.state}`;
}

// --- sync -------------------------------------------------------------------------------------

export type SyncClaim =
  { claimed: true; at: Date; previous: Date | null } | { claimed: false; retryAt: Date };

/**
 * Takes the repo's sync slot (the short cache): refused when the last attempt was less than
 * `SYNC_INTERVAL_MS` ago, so two clicks, or a link save and a click, ask GitHub once.
 */
export async function claimRepoSync(
  svc: ServiceContext,
  fullName: string,
  now: Date = new Date(),
): Promise<SyncClaim> {
  const repo = repoKey(fullName);
  return withTransaction(svc, async ({ tx }) => {
    await tx
      .insert(repoSyncs)
      .values({ repo, attemptedAt: new Date(0) })
      .onConflictDoNothing();
    const [row] = await tx.select().from(repoSyncs).where(eq(repoSyncs.repo, repo)).for("update");
    const retryAt = new Date(row.attemptedAt.getTime() + SYNC_INTERVAL_MS);
    if (retryAt > now) return { claimed: false, retryAt };
    await tx.update(repoSyncs).set({ attemptedAt: now }).where(eq(repoSyncs.repo, repo));
    return {
      claimed: true,
      at: now,
      previous: row.attemptedAt.getTime() === 0 ? null : row.attemptedAt,
    };
  });
}

/** After a failed read, the next sync waits this long instead of the full interval. */
export const FAILED_SYNC_COOLDOWN_MS = 60_000;

/**
 * Shortens the slot after a failed read: João can try again in a minute, but a GitHub that keeps
 * failing (or rate-limiting) isn't asked on every click.
 */
export async function releaseRepoSync(
  svc: ServiceContext,
  fullName: string,
  claim: Extract<SyncClaim, { claimed: true }>,
  now: Date = new Date(),
) {
  const attemptedAt = new Date(now.getTime() - SYNC_INTERVAL_MS + FAILED_SYNC_COOLDOWN_MS);
  await withTransaction(svc, async ({ tx }) => {
    await tx
      .update(repoSyncs)
      .set({ attemptedAt })
      .where(and(eq(repoSyncs.repo, repoKey(fullName)), eq(repoSyncs.attemptedAt, claim.at)));
  });
}

/**
 * The first instant of the panel's window: midnight in João's time zone, `SHOWN_DAYS - 1` days
 * before today (today plus the 6 days before it).
 */
export function commitWindowStart(now: Date = new Date()): Date {
  const first = new Date(`${todayISO(now)}T00:00:00Z`);
  first.setUTCDate(first.getUTCDate() - (SHOWN_DAYS - 1));
  return zonedMidnight(first.toISOString().slice(0, 10));
}

export type RepoSyncCounts = { commits: number; pulls: number; deployments: number | null };

/**
 * Stores what a sync read (one transaction): commits, open PRs and their head's checks, latest
 * deployments. An open PR stored before the read and missing from it was closed since (a missed
 * webhook): it goes. Records `project.repo_synced` on the project.
 */
export async function storeRepoSnapshot(
  svc: ServiceContext,
  projectId: string,
  snapshot: RepoSnapshot,
): Promise<RepoSyncCounts> {
  const repo = repoKey(snapshot.fullName);
  return withTransaction(svc, async ({ tx, record }) => {
    await saveCommits(tx, repo, snapshot.commits);
    for (const pr of snapshot.pulls) {
      await savePull(tx, {
        repo,
        number: pr.number,
        title: pr.title,
        url: pr.url,
        state: "open",
        draft: pr.draft,
        headSha: pr.headSha,
        headRef: pr.headRef,
        authorLogin: pr.authorLogin,
        openedAt: pr.openedAt,
        closedAt: null,
        eventAt: pr.eventAt,
      });
      for (const check of pr.checks) {
        // Stale checks are pruned once below, not on each of these rows.
        await saveCheck(
          tx,
          { repo: snapshot.fullName, sha: pr.headSha, ...check },
          { prune: false },
        );
      }
    }
    // Only a complete list proves the missing ones closed; a capped one keeps them.
    if (snapshot.pullsComplete) {
      const open = snapshot.pulls.map((p) => p.number);
      await tx
        .delete(repoPullRequests)
        .where(
          and(
            eq(repoPullRequests.repo, repo),
            eq(repoPullRequests.state, "open"),
            lt(repoPullRequests.updatedAt, snapshot.readAt),
            open.length > 0 ? notInArray(repoPullRequests.number, open) : undefined,
          ),
        );
    }
    for (const d of snapshot.deployments ?? []) await saveDeployment(tx, repo, d);
    await prune(tx, repo);
    await pruneStaleChecks(tx);
    await tx
      .insert(repoSyncs)
      .values({ repo, attemptedAt: snapshot.readAt, syncedAt: new Date() })
      .onConflictDoUpdate({ target: repoSyncs.repo, set: { syncedAt: new Date() } });

    const counts = {
      commits: snapshot.commits.length,
      pulls: snapshot.pulls.length,
      deployments: snapshot.deployments?.length ?? null,
    };
    await record({
      action: "project.repo_synced",
      entityType: "project",
      entityId: projectId,
      projectId,
      diff: { repo: snapshot.fullName, ...counts },
    });
    return counts;
  });
}

/** Live projects with an app repo, oldest first (the syncs after installing the App). */
export async function listAppRepoProjects(
  svc: ServiceContext,
): Promise<Array<{ id: string; appRepo: string }>> {
  const rows = await svc.db
    .select({ id: projects.id, appRepo: projects.appRepo })
    .from(projects)
    .where(and(isNotNull(projects.appRepo), isNull(projects.archivedAt)))
    .orderBy(asc(projects.createdAt));
  return rows.map((r) => ({ id: r.id, appRepo: r.appRepo! }));
}

// --- reading (the panel) ----------------------------------------------------------------------

export type RepoCommit = {
  sha: string;
  message: string;
  authorName: string | null;
  authorLogin: string | null;
  url: string;
  committedAt: Date;
};

export type RepoPull = {
  number: number;
  title: string;
  url: string;
  draft: boolean;
  headRef: string | null;
  authorLogin: string | null;
  openedAt: Date | null;
  /** The head commit's aggregate CI; null before any check. */
  ci: CiState | null;
  /** Cards linked to this PR (T2.8), as `KEY-N`. */
  cards: string[];
};

export type RepoDeployment = typeof repoDeployments.$inferSelect;

export type RepoActivity = {
  /** The project's app repo as saved (GitHub's spelling); null when none is linked. */
  repo: string | null;
  /** The last sync through the API; null before the first. */
  syncedAt: Date | null;
  /** The default branch's commits of the last `SHOWN_DAYS` days, newest first. */
  commits: RepoCommit[];
  /** Open PRs, most recently changed first. */
  pulls: RepoPull[];
  /** The latest deployment of each environment, newest first. */
  deployments: RepoDeployment[];
};

/** The panel's data (RF-30), read from the database only: never calls GitHub. */
export async function getRepoActivity(
  svc: ServiceContext,
  projectRef: string,
  now: Date = new Date(),
): Promise<RepoActivity> {
  const project = await getProject(svc, projectRef);
  const empty: RepoActivity = {
    repo: project.appRepo,
    syncedAt: null,
    commits: [],
    pulls: [],
    deployments: [],
  };
  if (!project.appRepo) return empty;
  const repo = repoKey(project.appRepo);

  const [sync] = await svc.db
    .select({ syncedAt: repoSyncs.syncedAt })
    .from(repoSyncs)
    .where(eq(repoSyncs.repo, repo));
  const commits = await svc.db
    .select({
      sha: repoCommits.sha,
      message: repoCommits.message,
      authorName: repoCommits.authorName,
      authorLogin: repoCommits.authorLogin,
      url: repoCommits.url,
      committedAt: repoCommits.committedAt,
    })
    .from(repoCommits)
    .where(and(eq(repoCommits.repo, repo), gte(repoCommits.committedAt, commitWindowStart(now))))
    .orderBy(desc(repoCommits.committedAt), asc(repoCommits.sha))
    .limit(300);
  const pullRows = await svc.db
    .select()
    .from(repoPullRequests)
    .where(and(eq(repoPullRequests.repo, repo), eq(repoPullRequests.state, "open")))
    .orderBy(desc(repoPullRequests.eventAt), desc(repoPullRequests.number));
  const ci = await ciOf(
    svc.db,
    pullRows.filter((p) => p.headSha).map((p) => ({ repo: project.appRepo!, sha: p.headSha! })),
  );
  const cards = await cardsOfPulls(
    svc,
    repo,
    pullRows.map((p) => String(p.number)),
  );
  const deployments = await svc.db
    .select()
    .from(repoDeployments)
    .where(eq(repoDeployments.repo, repo))
    .orderBy(desc(repoDeployments.deployedAt));

  return {
    ...empty,
    syncedAt: sync?.syncedAt ?? null,
    commits,
    pulls: pullRows.map((p) => ({
      number: p.number,
      title: p.title,
      url: p.url,
      draft: p.draft,
      headRef: p.headRef,
      authorLogin: p.authorLogin,
      openedAt: p.openedAt,
      ci: p.headSha ? (ci.get(`${project.appRepo}@${p.headSha}`) ?? null) : null,
      cards: cards.get(String(p.number)) ?? [],
    })),
    deployments,
  };
}

/** The live cards linked to each of these PRs (T2.8), by PR number. */
async function cardsOfPulls(svc: ServiceContext, repo: string, numbers: string[]) {
  const out = new Map<string, string[]>();
  if (numbers.length === 0) return out;
  const rows = await svc.db
    .select({ pr: taskLinks.ref, key: projects.key, number: tasks.number })
    .from(taskLinks)
    .innerJoin(tasks, eq(tasks.id, taskLinks.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(
      and(
        eq(taskLinks.kind, "pr"),
        sql`lower(${taskLinks.repo}) = ${repo}`,
        inArray(taskLinks.ref, numbers),
        isNull(tasks.archivedAt),
        isNotNull(tasks.projectId),
      ),
    )
    .orderBy(asc(projects.key), asc(tasks.number));
  for (const r of rows) out.set(r.pr, [...(out.get(r.pr) ?? []), `${r.key}-${r.number}`]);
  return out;
}
