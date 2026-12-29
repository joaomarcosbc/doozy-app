import { asc, eq, isNull, lt, sql } from "drizzle-orm";
import { z } from "zod";

import type { Tx } from "@/server/db/client";
import { githubDeliveries, githubInstallations, type GitHubRepo } from "@/server/db/schema";

import { withTransaction, type ServiceContext, type TxContext } from "./context";
import { isDomainError, type DomainError } from "./errors";
import { linkPush, onCheckRun, onPullRequest, onStatus } from "./github-links";
import { importPlan } from "./plan-import";
import { onDeploymentStatus, recordRepoPullRequest, recordRepoPush } from "./repo-activity";
import { queueWebhookReviews } from "./pr-reviews";
import { parseInput } from "./validation";

/**
 * GitHub App (T2.1, ADR-0003). Webhook deliveries are processed once each (`X-GitHub-Delivery`),
 * in one transaction with their effects; installations and their repositories are kept in
 * `github_installations`. The handlers for `push`, `pull_request` and checks come with T2.4/T2.8;
 * until then those deliveries are only recorded.
 */

/** Deliveries are kept this long for de-duplication (GitHub redelivers within days, not weeks). */
const DELIVERY_RETENTION = "30 days";

export type InstallationSnapshot = {
  installationId: number;
  accountLogin: string;
  accountType: string;
  repositorySelection: string;
  suspendedAt: Date | null;
  repos: GitHubRepo[];
};

const webhookInput = z.object({
  deliveryId: z.string().min(1).max(200),
  event: z.string().min(1).max(100),
  payload: z.record(z.string(), z.unknown()),
});
export type WebhookInput = z.input<typeof webhookInput>;

const repoPayload = z.object({
  id: z.number(),
  full_name: z.string(),
  private: z.boolean().optional(),
});

const installationPayload = z.object({
  id: z.number(),
  // Enterprise installations have a `slug` instead of a `login`.
  account: z
    .object({
      login: z.string().optional(),
      slug: z.string().optional(),
      type: z.string().optional(),
    })
    .nullable(),
  repository_selection: z.string(),
  suspended_at: z.string().nullable().optional(),
});

const installationEvent = z.object({
  action: z.string(),
  installation: installationPayload,
  repositories: z.array(repoPayload).optional(),
});

const installationRepositoriesEvent = z.object({
  action: z.string(),
  installation: installationPayload,
  repository_selection: z.string().optional(),
  repositories_added: z.array(repoPayload).default([]),
  repositories_removed: z.array(repoPayload).default([]),
});

/** A brain's plan read from GitHub for a `push`, before the delivery's transaction (T2.4). */
export type PushedPlan = {
  projectId: string;
  markdown: string;
  commitSha: string;
  planPath: string;
  readAt: Date;
  /** Read at the same commit when the project sets their paths (T2.7); null skips that part. */
  questions?: { markdown: string; path: string } | null;
  decisions?: { markdown: string; path: string } | null;
};

/** What the route read from GitHub before the transaction: handlers never call GitHub. */
export type WebhookPrefetch = { plans?: PushedPlan[] };

type Handler = (
  ctx: TxContext,
  payload: Record<string, unknown>,
  prefetch: WebhookPrefetch,
) => Promise<string>;

/** What each event does. Events missing here are recorded and acknowledged. */
const HANDLERS: Partial<Record<string, Handler>> = {
  installation: onInstallation,
  installation_repositories: onInstallationRepositories,
  push: onPush,
  pull_request: async (ctx, payload) => {
    await recordRepoPullRequest(ctx, payload); // the repo panel's copy (T2.9)
    const handled = await onPullRequest(ctx, payload);
    // Ready for review: the criteria reviewer's queue (T3.6), worked on after the answer.
    const reviews = await queueWebhookReviews(ctx, payload);
    return reviews > 0 ? `${handled},reviews:${reviews}` : handled;
  },
  check_run: onCheckRun,
  status: onStatus,
  deployment_status: onDeploymentStatus,
};

export type WebhookResult = { duplicate: boolean; handled: string };

/**
 * Processes one webhook delivery. The delivery row and its effects commit together, so a delivery
 * received twice (a redelivery) is handled once, and one that failed leaves no row and can be
 * redelivered. GitHub does not retry failed deliveries on its own: they are redelivered by hand
 * (the App's "Recent Deliveries") or by the API. A concurrent duplicate waits on the first one's
 * row and then skips. The signature is checked by the route before this is called.
 */
export async function receiveGitHubWebhook(
  svc: ServiceContext,
  input: WebhookInput,
  prefetch: WebhookPrefetch = {},
): Promise<WebhookResult> {
  const { deliveryId, event, payload } = parseInput(webhookInput, input);
  return withTransaction(svc, async (ctx) => {
    const action = typeof payload.action === "string" ? payload.action : null;
    const installation = payload.installation as { id?: unknown } | undefined;
    const inserted = await ctx.tx
      .insert(githubDeliveries)
      .values({
        deliveryId,
        event,
        action,
        installationId: typeof installation?.id === "number" ? installation.id : null,
      })
      .onConflictDoNothing()
      .returning({ deliveryId: githubDeliveries.deliveryId });
    if (inserted.length === 0) return { duplicate: true, handled: "duplicate" };

    await ctx.tx
      .delete(githubDeliveries)
      .where(lt(githubDeliveries.receivedAt, sql`now() - ${DELIVERY_RETENTION}::interval`));

    const handler = HANDLERS[event];
    const handled = handler ? await handler(ctx, payload, prefetch) : "recorded";
    return { duplicate: false, handled };
  });
}

/** The installations the App knows about, oldest first. */
export async function listGitHubInstallations(svc: ServiceContext) {
  return svc.db.select().from(githubInstallations).orderBy(asc(githubInstallations.createdAt));
}

/**
 * Replaces the stored installations with what the GitHub API reports (after installing, or when
 * a webhook was missed). Installations no longer reported are removed.
 */
export async function syncGitHubInstallations(
  svc: ServiceContext,
  snapshots: InstallationSnapshot[],
): Promise<{ installations: number; repos: number }> {
  return withTransaction(svc, async (ctx) => {
    await lockInstallations(ctx.tx);
    const seen = new Set(snapshots.map((s) => s.installationId));
    const stored = await ctx.tx
      .select({ installationId: githubInstallations.installationId })
      .from(githubInstallations)
      .for("update");
    // Each change records its own activity; a sync that changes nothing records nothing.
    for (const row of stored) {
      if (!seen.has(row.installationId)) await removeInstallation(ctx, row.installationId);
    }
    for (const snapshot of snapshots) await upsertInstallation(ctx, snapshot);
    return {
      installations: snapshots.length,
      repos: snapshots.reduce((n, s) => n + s.repos.length, 0),
    };
  });
}

// --- handlers ---------------------------------------------------------------------------------

async function onInstallation(ctx: TxContext, payload: Record<string, unknown>) {
  const event = parseInput(installationEvent, payload);
  await lockInstallations(ctx.tx);
  const id = event.installation.id;
  if (event.action === "deleted") {
    await removeInstallation(ctx, id);
    return "installation.deleted";
  }
  const current = await findInstallation(ctx.tx, id);
  const repos = event.repositories ? event.repositories.map(toRepo) : (current?.repos ?? []);
  await upsertInstallation(ctx, {
    ...fromPayload(event.installation),
    // `suspend` comes with suspended_at set, `unsuspend` with null.
    repos,
  });
  return `installation.${event.action}`;
}

async function onInstallationRepositories(ctx: TxContext, payload: Record<string, unknown>) {
  const event = parseInput(installationRepositoriesEvent, payload);
  await lockInstallations(ctx.tx);
  const current = await findInstallation(ctx.tx, event.installation.id);
  // Unknown installation (its creation was missed, or it arrived after `deleted`): the payload has
  // only the change, not the full list, so storing it would show a partial list as complete. The
  // sync after installing (Setup URL) or "Atualizar lista" brings the real one.
  if (!current) return "installation_repositories.unknown_installation";
  const removed = new Set(event.repositories_removed.map((r) => r.id));
  const byId = new Map<number, GitHubRepo>();
  for (const repo of current.repos) if (!removed.has(repo.id)) byId.set(repo.id, repo);
  for (const repo of event.repositories_added)
    byId.set(repo.id, { ...byId.get(repo.id), ...toRepo(repo) });
  await upsertInstallation(ctx, {
    ...fromPayload(event.installation),
    repositorySelection: event.repository_selection ?? event.installation.repository_selection,
    repos: [...byId.values()],
  });
  return `installation_repositories.${event.action}`;
}

// --- storage ----------------------------------------------------------------------------------

/**
 * Serializes every write to `github_installations` (webhooks and syncs): the first insert of an
 * installation has no row to lock, and a webhook and the post-install sync arrive together.
 */
async function lockInstallations(tx: Tx) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('github_installations'))`);
}

async function findInstallation(tx: Tx, installationId: number) {
  const [row] = await tx
    .select()
    .from(githubInstallations)
    .where(eq(githubInstallations.installationId, installationId))
    .for("update");
  return row;
}

async function upsertInstallation(ctx: TxContext, snapshot: InstallationSnapshot) {
  const repos = [...snapshot.repos].sort((a, b) => a.fullName.localeCompare(b.fullName));
  const before = await findInstallation(ctx.tx, snapshot.installationId);
  const values = {
    accountLogin: snapshot.accountLogin,
    accountType: snapshot.accountType,
    repositorySelection: snapshot.repositorySelection,
    suspendedAt: snapshot.suspendedAt,
    repos,
  };
  if (!before) {
    await ctx.tx
      .insert(githubInstallations)
      .values({ installationId: snapshot.installationId, ...values });
    await ctx.record({
      action: "github.installation.created",
      entityType: "github_installation",
      entityId: String(snapshot.installationId),
      diff: { account: snapshot.accountLogin, repos: repos.map((r) => r.fullName) },
    });
    return;
  }
  const beforeNames = before.repos.map((r) => r.fullName);
  const afterNames = repos.map((r) => r.fullName);
  const suspensionChanged =
    (before.suspendedAt?.getTime() ?? null) !== (values.suspendedAt?.getTime() ?? null);
  const changed =
    before.accountLogin !== values.accountLogin ||
    before.repositorySelection !== values.repositorySelection ||
    suspensionChanged ||
    JSON.stringify(before.repos) !== JSON.stringify(repos);
  if (!changed) return;
  await ctx.tx
    .update(githubInstallations)
    .set(values)
    .where(eq(githubInstallations.installationId, snapshot.installationId));
  await ctx.record({
    action: "github.installation.updated",
    entityType: "github_installation",
    entityId: String(snapshot.installationId),
    diff: {
      added: afterNames.filter((n) => !beforeNames.includes(n)),
      removed: beforeNames.filter((n) => !afterNames.includes(n)),
      ...(suspensionChanged ? { suspended: values.suspendedAt !== null } : {}),
    },
  });
}

async function removeInstallation(ctx: TxContext, installationId: number) {
  const deleted = await ctx.tx
    .delete(githubInstallations)
    .where(eq(githubInstallations.installationId, installationId))
    .returning({ accountLogin: githubInstallations.accountLogin });
  if (deleted.length === 0) return;
  await ctx.record({
    action: "github.installation.deleted",
    entityType: "github_installation",
    entityId: String(installationId),
    diff: { account: deleted[0].accountLogin },
  });
}

function fromPayload(i: z.output<typeof installationPayload>): Omit<InstallationSnapshot, "repos"> {
  return {
    installationId: i.id,
    accountLogin: i.account?.login ?? i.account?.slug ?? "",
    accountType: i.account?.type ?? "User",
    repositorySelection: i.repository_selection,
    suspendedAt: i.suspended_at ? new Date(i.suspended_at) : null,
  };
}

function toRepo(r: z.output<typeof repoPayload>): GitHubRepo {
  return { id: r.id, fullName: r.full_name, private: r.private ?? true };
}

/**
 * Every repository the App can read now, keyed by lowercase `owner/name` (GitHub names are
 * case-insensitive). Suspended installations can't read anything, so they're left out.
 */
export async function listInstalledRepos(
  svc: ServiceContext,
): Promise<Map<string, GitHubRepo & { installationId: number }>> {
  const rows = await svc.db
    .select()
    .from(githubInstallations)
    .where(isNull(githubInstallations.suspendedAt))
    .orderBy(asc(githubInstallations.createdAt));
  const repos = new Map<string, GitHubRepo & { installationId: number }>();
  for (const row of rows) {
    for (const repo of row.repos) {
      const key = repo.fullName.toLowerCase();
      if (!repos.has(key)) repos.set(key, { ...repo, installationId: row.installationId });
    }
  }
  return repos;
}

/**
 * A push to a brain's default branch that touched a plan, questions or decisions (T2.4, T2.7):
 * reimports each project's plan with its questions and decisions, read by the route at the tip. A plan the import refuses (repeated refs, archived
 * project) is recorded in the project's history and doesn't fail the delivery: redelivering it
 * would fail the same way.
 */
async function onPush(ctx: TxContext, payload: Record<string, unknown>, prefetch: WebhookPrefetch) {
  // The brain's plans first (T2.4): the import takes its locks before any card row, and a commit
  // that adds a task and cites it then finds the new card. Then the default branch's commits for
  // the repo panel (T2.9) and the branches and commits that cite cards (T2.8).
  const plans = prefetch.plans ?? [];
  const result = plans.length > 0 ? await importPushedPlans(ctx, plans) : null;
  await recordRepoPush(ctx, payload);
  const links = await linkPush(ctx, payload);
  if (result) return result;
  return links > 0 ? `push.linked:${links}` : "push.ignored";
}

async function importPushedPlans(ctx: TxContext, plans: NonNullable<WebhookPrefetch["plans"]>) {
  let imported = 0;
  let failed = 0;
  for (const plan of plans) {
    try {
      await importPlan(ctx.svc, plan.projectId, {
        markdown: plan.markdown,
        source: "github",
        commitSha: plan.commitSha,
        planPath: plan.planPath,
        readAt: plan.readAt,
        questions: plan.questions ?? null,
        decisions: plan.decisions ?? null,
      });
      imported++;
    } catch (error) {
      if (!isDomainError(error)) throw error;
      // Another delivery already imported a newer read: nothing to do.
      if (error.details.reason === "stale_plan") continue;
      failed++;
      await ctx.record({
        action: "plan.import_failed",
        entityType: "project",
        entityId: plan.projectId,
        projectId: plan.projectId,
        diff: { commit: plan.commitSha.slice(0, 7), reason: failureReason(error) },
      });
    }
  }
  return failed > 0
    ? `push.plans_imported:${imported},failed:${failed}`
    : `push.plans_imported:${imported}`;
}

/** Why an import was refused, in PT-BR for the history. */
function failureReason(error: DomainError): string {
  const issues = (error.details.issues ?? []) as Array<{ message: string }>;
  if (error.code === "validation_failed" && issues.length > 0) {
    return issues.map((i) => i.message).join(" ");
  }
  if (error.details.reason === "project_archived") return "o projeto está arquivado.";
  if (error.code === "not_found") return "o projeto não existe mais.";
  return "a importação foi recusada.";
}

/** Whether a delivery was already processed (a cheap check before reading GitHub for it). */
export async function isDeliveryProcessed(svc: ServiceContext, deliveryId: string) {
  const [row] = await svc.db
    .select({ id: githubDeliveries.deliveryId })
    .from(githubDeliveries)
    .where(eq(githubDeliveries.deliveryId, deliveryId));
  return row !== undefined;
}
