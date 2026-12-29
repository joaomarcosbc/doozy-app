import { and, asc, desc, eq, inArray, lt, or, sql } from "drizzle-orm";
import { z } from "zod";

import type { PrReviewStatus } from "@/lib/domain";
import type { DbOrTx } from "@/server/db/client";
import {
  checklistItems,
  prReviews,
  projects,
  taskLinks,
  tasks,
  type PrReviewResult,
} from "@/server/db/schema";
import { isTrustedPullRequest, pullRequestAuthor } from "@/server/github/trust";

import { aiBoundaries, brainShared, planShared, type AiBoundaries } from "./ai-context";
import { addComment } from "./comments";
import { withTransaction, type ServiceContext, type TxContext } from "./context";
import { notFound } from "./errors";
import { formatTaskRef, type Task } from "./tasks";

/**
 * The criteria reviewer's queue (T3.6, PRD RF-48). Database only: reading the PR from GitHub and
 * calling the model happen in `src/server/github/pr-review.ts`, outside any transaction.
 *
 * One `pr_reviews` row per card, PR and head commit. A webhook (`pull_request` ready for review,
 * or opened as ready) queues it inside the delivery's transaction; a worker claims it (`running`,
 * attempts + 1), and the result is the card's comment, written with the row in one transaction.
 */

export type PrReview = typeof prReviews.$inferSelect;

/** Tries per review (the claim counts them); past it, `failed`. */
export const MAX_REVIEW_ATTEMPTS = 3;
/** A `running` row older than this was left by a worker that died: it's taken again. */
export const REVIEW_LEASE_MS = 10 * 60 * 1000;

/**
 * The card's acceptance criteria, in order: the plan's, then the checklist (where criteria written
 * in Doozy, or accepted from an `add_criteria` suggestion, live). This is what the reviewer checks.
 */
export async function cardCriteria(db: DbOrTx, task: Task): Promise<string[]> {
  const items = await db
    .select({ text: checklistItems.text })
    .from(checklistItems)
    .where(eq(checklistItems.taskId, task.id))
    .orderBy(asc(checklistItems.position));
  return [...(task.planCriteria ?? []).map((c) => c.text), ...items.map((i) => i.text)]
    .map((t) => t.trim())
    .filter(Boolean);
}

type ProjectRow = typeof projects.$inferSelect;

/** The most criteria one review sends (T3.8); the rest are left out, and the comment says so. */
export const REVIEW_CRITERIA_LIMIT = 30;

/**
 * Why this card's PR can't be reviewed, or null. The diff is GitHub content of the project's own
 * app repo, so it goes only for a project with AI on (ADR-0004), from that app repo, and not from a
 * repo an AI-off or archived project also uses (the T3.1 context rule). A plan card whose plan
 * file a closed project also reads (a shared brain, T3.8) isn't reviewed: its text is that
 * project's. `trigger: "webhook"` (an automatic review) takes only plan cards: a manual card's
 * text goes only when asked for (T3.8).
 */
export async function reviewBlocker(
  db: DbOrTx,
  task: Task,
  project: ProjectRow | null,
  repo: string,
  options: { bounds?: AiBoundaries; trigger?: "webhook" | "manual" } = {},
): Promise<string | null> {
  if (!project) return "no_project";
  if (task.archivedAt) return "archived";
  if (project.archivedAt) return "project_archived";
  if (!project.aiEnabled) return "ai_not_enabled";
  if (options.trigger === "webhook" && task.source !== "plan") return "manual_card";
  if (!project.appRepo || project.appRepo.toLowerCase() !== repo.toLowerCase()) {
    return "not_app_repo";
  }
  const bounds = options.bounds ?? (await aiBoundaries(db));
  if (bounds.repos.has(repo.toLowerCase())) return "repo_closed";
  if (task.source === "plan" && brainShared(bounds, project) && planShared(bounds, project)) {
    return "brain_shared";
  }
  if ((await cardCriteria(db, task)).length === 0) return "no_criteria";
  return null;
}

export type QueueReviewInput = {
  taskId: string;
  repo: string;
  prNumber: number;
  headSha: string;
  trigger: "webhook" | "manual";
};

/**
 * Queues a review (or finds the one for this head commit). Asked again by hand, a `failed` or
 * `skipped` review is queued again; a `done` one is returned as it is: one review per head commit.
 */
export async function queuePrReview(
  svc: ServiceContext,
  input: QueueReviewInput,
): Promise<{ review: PrReview; created: boolean }> {
  return withTransaction(svc, (ctx) => queueInTx(ctx, input));
}

async function queueInTx(
  { tx, actor, record }: TxContext,
  input: QueueReviewInput,
): Promise<{ review: PrReview; created: boolean }> {
  const [task] = await tx.select().from(tasks).where(eq(tasks.id, input.taskId));
  if (!task || !task.projectId) throw notFound("task", input.taskId);
  const [inserted] = await tx
    .insert(prReviews)
    .values({
      ...input,
      projectId: task.projectId,
      requestedByType: actor.type,
      requestedById: actor.id,
      requestedByName: actor.name,
    })
    .onConflictDoNothing()
    .returning();
  const event = {
    entityType: "task",
    entityId: task.id,
    projectId: task.projectId,
    taskId: task.id,
  };
  if (inserted) {
    await record({
      ...event,
      action: "task.review_requested",
      diff: { repo: input.repo, pr: input.prNumber, head: input.headSha.slice(0, 7) },
    });
    return { review: inserted, created: true };
  }
  const [existing] = await tx
    .select()
    .from(prReviews)
    .where(
      and(
        eq(prReviews.taskId, input.taskId),
        eq(prReviews.repo, input.repo),
        eq(prReviews.prNumber, input.prNumber),
        eq(prReviews.headSha, input.headSha),
      ),
    )
    .for("update");
  if (
    input.trigger === "manual" &&
    (existing.status === "failed" || existing.status === "skipped")
  ) {
    const [again] = await tx
      .update(prReviews)
      .set({
        status: "pending",
        trigger: "manual",
        attempts: 0,
        error: null,
        requestedByType: actor.type,
        requestedById: actor.id,
        requestedByName: actor.name,
        startedAt: null,
        finishedAt: null,
      })
      .where(eq(prReviews.id, existing.id))
      .returning();
    await record({
      ...event,
      action: "task.review_requested",
      diff: { repo: input.repo, pr: input.prNumber, head: input.headSha.slice(0, 7), retry: true },
    });
    return { review: again, created: true };
  }
  return { review: existing, created: false };
}

const pullRequestEvent = z.object({
  action: z.string(),
  number: z.number(),
  pull_request: z.object({
    draft: z.boolean().optional(),
    state: z.string(),
    ...pullRequestAuthor,
  }),
  repository: z.object({ full_name: z.string() }),
});

/**
 * The webhook side (`pull_request`, inside the delivery's transaction, after the links): a PR
 * that becomes ready for review (`ready_for_review`, or `opened` not as a draft) queues a review
 * for each card it is the PR of (cited by its title or branch, or linked by hand) that can be
 * reviewed. Never calls GitHub or the AI; the route processes the queue after answering. A fork
 * PR from someone who isn't the repo's owner, a member or a collaborator queues nothing (the repo
 * is public: its diff would go to the model with the card's plan): only "Revisar critérios".
 */
export async function queueWebhookReviews(
  ctx: TxContext,
  payload: Record<string, unknown>,
): Promise<number> {
  const parsed = pullRequestEvent.safeParse(payload);
  if (!parsed.success) return 0;
  const { action, number, pull_request: pr, repository } = parsed.data;
  const ready = action === "ready_for_review" || (action === "opened" && !pr.draft);
  if (!ready || pr.state !== "open") return 0;
  const trusted = isTrustedPullRequest({
    baseRepo: repository.full_name,
    headRepo: pr.head.repo?.full_name,
    authorAssociation: pr.author_association,
  });
  if (!trusted) return 0;
  const rows = await ctx.tx
    .select({ task: tasks, project: projects, repo: taskLinks.repo })
    .from(taskLinks)
    .innerJoin(tasks, eq(tasks.id, taskLinks.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(
      and(
        eq(taskLinks.kind, "pr"),
        eq(taskLinks.ref, String(number)),
        eq(taskLinks.movesCard, true),
        sql`lower(${taskLinks.repo}) = ${repository.full_name.toLowerCase()}`,
      ),
    )
    .orderBy(asc(tasks.id));
  if (rows.length === 0) return 0;
  const bounds = await aiBoundaries(ctx.tx);
  let queued = 0;
  for (const row of rows) {
    const blocker = await reviewBlocker(ctx.tx, row.task, row.project, row.repo, {
      bounds,
      trigger: "webhook",
    });
    if (blocker) continue;
    const { created } = await queueInTx(ctx, {
      taskId: row.task.id,
      repo: row.repo,
      prNumber: number,
      headSha: pr.head.sha,
      trigger: "webhook",
    });
    if (created) queued++;
  }
  return queued;
}

/**
 * Takes a review to work on it: `pending`, or `running` past the lease (its worker died), with
 * tries left. One statement, so two workers can't both take it. Null: someone else has it, or
 * it's finished.
 */
export async function claimPrReview(svc: ServiceContext, id: string): Promise<PrReview | null> {
  // Bookkeeping, not a change João sees: no history entry.
  const [row] = await withTransaction(svc, ({ tx }) =>
    tx
      .update(prReviews)
      .set({
        status: "running",
        attempts: sql`${prReviews.attempts} + 1`,
        startedAt: new Date(),
        error: null,
      })
      .where(
        and(
          eq(prReviews.id, id),
          lt(prReviews.attempts, MAX_REVIEW_ATTEMPTS),
          or(
            eq(prReviews.status, "pending"),
            and(
              eq(prReviews.status, "running"),
              lt(prReviews.startedAt, new Date(Date.now() - REVIEW_LEASE_MS)),
            ),
          ),
        ),
      )
      .returning(),
  );
  return row ?? null;
}

/** Reviews waiting for a worker, oldest first; gives up on stale ones out of tries. */
export async function pendingReviewIds(svc: ServiceContext, limit: number): Promise<string[]> {
  const stale = new Date(Date.now() - REVIEW_LEASE_MS);
  await withTransaction(svc, async ({ tx, record }) => {
    const stuck = await tx
      .update(prReviews)
      .set({ status: "failed", error: "stuck", finishedAt: new Date() })
      .where(
        and(
          eq(prReviews.status, "running"),
          lt(prReviews.startedAt, stale),
          sql`${prReviews.attempts} >= ${MAX_REVIEW_ATTEMPTS}`,
        ),
      )
      .returning();
    // As `stopPrReview` does for a final failure.
    for (const row of stuck) {
      await record({
        action: "task.review_failed",
        entityType: "task",
        entityId: row.taskId,
        projectId: row.projectId,
        taskId: row.taskId,
        diff: { repo: row.repo, pr: row.prNumber, reason: "stuck" },
      });
    }
  });
  const rows = await svc.db
    .select({ id: prReviews.id })
    .from(prReviews)
    .where(
      or(
        eq(prReviews.status, "pending"),
        and(eq(prReviews.status, "running"), lt(prReviews.startedAt, stale)),
      ),
    )
    .orderBy(asc(prReviews.createdAt))
    .limit(limit);
  return rows.map((r) => r.id);
}

export async function getPrReview(db: DbOrTx, id: string): Promise<PrReview> {
  const [row] = await db.select().from(prReviews).where(eq(prReviews.id, id));
  if (!row) throw notFound("review", id);
  return row;
}

/**
 * Locks a running review row; null when it isn't running any more (another worker finished). The
 * card first (KEY SHARE, as comments do), then the row: deleting the card locks it, then cascades
 * to its reviews, so the same order can't deadlock.
 */
async function lockRunning(ctx: TxContext, id: string) {
  const [peek] = await ctx.tx
    .select({ taskId: prReviews.taskId })
    .from(prReviews)
    .where(eq(prReviews.id, id));
  if (!peek) return null;
  await ctx.tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(eq(tasks.id, peek.taskId))
    .for("key share");
  const [row] = await ctx.tx
    .select()
    .from(prReviews)
    .where(and(eq(prReviews.id, id), eq(prReviews.status, "running")))
    .for("update");
  return row ?? null;
}

export type CompleteReviewInput = {
  result: PrReviewResult;
  aiRunId: string;
  commentMd: string;
  /** `off`, `fork` or `posting` (the PR comment goes next, through `recordPrComment`). */
  prComment: string;
};

/** The review's comment on the card and its row, in one transaction. */
export async function completePrReview(
  svc: ServiceContext,
  id: string,
  input: CompleteReviewInput,
): Promise<PrReview> {
  return withTransaction(svc, async (ctx) => {
    const row = await lockRunning(ctx, id);
    if (!row) return getPrReview(ctx.tx, id);
    const body =
      input.commentMd.length <= 20_000 ? input.commentMd : `${input.commentMd.slice(0, 19_990)}…`;
    const comment = await addComment(ctx.svc, row.taskId, { bodyMd: body });
    const [after] = await ctx.tx
      .update(prReviews)
      .set({
        status: "done",
        result: input.result,
        aiRunId: input.aiRunId,
        commentId: comment.id,
        prComment: input.prComment,
        error: null,
        finishedAt: new Date(),
      })
      .where(eq(prReviews.id, id))
      .returning();
    const count = (v: string) => input.result.criteria.filter((c) => c.verdict === v).length;
    await ctx.record({
      action: "task.reviewed",
      entityType: "task",
      entityId: row.taskId,
      projectId: row.projectId,
      taskId: row.taskId,
      diff: {
        repo: row.repo,
        pr: row.prNumber,
        head: row.headSha.slice(0, 7),
        met: count("met"),
        not_met: count("not_met"),
        unverifiable: count("unverifiable"),
        pr_comment: input.prComment,
      },
    });
    return after;
  });
}

/**
 * How the PR comment went, after the review is done: only while it's `posting`, so it's saved
 * once. A comment that didn't go gets a line on the card.
 */
export async function recordPrComment(
  svc: ServiceContext,
  id: string,
  outcome: { status: string; url: string | null; note: string | null },
): Promise<PrReview> {
  return withTransaction(svc, async (ctx) => {
    const [after] = await ctx.tx
      .update(prReviews)
      .set({ prComment: outcome.status, prCommentUrl: outcome.url })
      .where(and(eq(prReviews.id, id), eq(prReviews.prComment, "posting")))
      .returning();
    if (!after) return getPrReview(ctx.tx, id);
    if (outcome.note) await addComment(ctx.svc, after.taskId, { bodyMd: `_${outcome.note}_` });
    await ctx.record({
      action: "task.review_pr_comment",
      entityType: "task",
      entityId: after.taskId,
      projectId: after.projectId,
      taskId: after.taskId,
      diff: { repo: after.repo, pr: after.prNumber, status: outcome.status, url: outcome.url },
    });
    return after;
  });
}

/**
 * A review that didn't finish: back to `pending` when it may work on another try (GitHub or the
 * API failed) and tries are left, else `failed` or `skipped`. A final failure is recorded in the
 * card's history.
 */
export async function stopPrReview(
  svc: ServiceContext,
  id: string,
  outcome: {
    status: Extract<PrReviewStatus, "pending" | "failed" | "skipped">;
    error: string;
    aiRunId?: string | null;
  },
): Promise<PrReview> {
  return withTransaction(svc, async (ctx) => {
    const row = await lockRunning(ctx, id);
    if (!row) return getPrReview(ctx.tx, id);
    const status =
      outcome.status === "pending" && row.attempts >= MAX_REVIEW_ATTEMPTS
        ? "failed"
        : outcome.status;
    const [after] = await ctx.tx
      .update(prReviews)
      .set({
        status,
        error: outcome.error.slice(0, 500),
        ...(outcome.aiRunId ? { aiRunId: outcome.aiRunId } : {}),
        finishedAt: status === "pending" ? null : new Date(),
      })
      .where(eq(prReviews.id, id))
      .returning();
    if (status === "failed") {
      await ctx.record({
        action: "task.review_failed",
        entityType: "task",
        entityId: row.taskId,
        projectId: row.projectId,
        taskId: row.taskId,
        diff: { repo: row.repo, pr: row.prNumber, reason: outcome.error.slice(0, 200) },
      });
    }
    return after;
  });
}

/** What a review needs from the database: the card, its project, ref and criteria. */
export async function reviewSubject(db: DbOrTx, review: PrReview) {
  const [row] = await db
    .select({ task: tasks, project: projects })
    .from(tasks)
    .leftJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, review.taskId));
  if (!row) throw notFound("task", review.taskId);
  return {
    task: row.task,
    project: row.project,
    ref: formatTaskRef(row.task, row.project?.key),
    criteria: await cardCriteria(db, row.task),
    blocker: await reviewBlocker(db, row.task, row.project, review.repo, {
      trigger: review.trigger === "webhook" ? "webhook" : "manual",
    }),
  };
}

/** The card's PRs that a review can be about (cited by title or branch, or linked by hand). */
/**
 * The card's PRs a review on demand may take, the card's own first (`moves_card`: cited by title
 * or branch by someone with a say in the repo, or linked by hand), then those only mentioned or
 * from a stranger's fork, which João may still ask to review. Newest first within each.
 */
export async function reviewablePullRequests(db: DbOrTx, taskId: string) {
  return db
    .select({
      repo: taskLinks.repo,
      ref: taskLinks.ref,
      url: taskLinks.url,
      state: taskLinks.state,
      movesCard: taskLinks.movesCard,
      updatedAt: taskLinks.updatedAt,
    })
    .from(taskLinks)
    .where(and(eq(taskLinks.taskId, taskId), eq(taskLinks.kind, "pr")))
    .orderBy(desc(taskLinks.movesCard), desc(taskLinks.updatedAt));
}

export type ReviewPanel = {
  /** Why "Revisar critérios" can't run now (the panel says it), or null. */
  blocker: string | null;
  pullRequests: Array<{ repo: string; number: number; state: string | null }>;
  reviews: PrReview[];
};

/** The card panel's "Revisão de critérios": its PRs, the reviews so far, and whether it may run. */
export async function getReviewPanel(svc: ServiceContext, taskId: string): Promise<ReviewPanel> {
  const [row] = await svc.db
    .select({ task: tasks, project: projects })
    .from(tasks)
    .leftJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, taskId));
  if (!row) throw notFound("task", taskId);
  const prs = await reviewablePullRequests(svc.db, taskId);
  const reviews = await listTaskReviews(svc.db, [taskId]);
  const pick = prs.find((p) => p.state === "open") ?? prs[0];
  return {
    blocker: pick
      ? await reviewBlocker(svc.db, row.task, row.project, pick.repo)
      : "no_pull_request",
    pullRequests: prs.map((p) => ({ repo: p.repo, number: Number(p.ref), state: p.state })),
    reviews: reviews.slice(0, 5),
  };
}

/** A card's reviews, newest first (the panel and the API). */
export async function listTaskReviews(db: DbOrTx, taskIds: string[]): Promise<PrReview[]> {
  if (taskIds.length === 0) return [];
  return db
    .select()
    .from(prReviews)
    .where(inArray(prReviews.taskId, taskIds))
    .orderBy(desc(prReviews.createdAt))
    .limit(20);
}
