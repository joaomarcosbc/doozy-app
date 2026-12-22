import "server-only";

import type { ServiceContext } from "@/server/services/context";
import { listInstalledRepos } from "@/server/services/github";
import { getProject } from "@/server/services/projects";
import {
  claimRepoSync,
  commitWindowStart,
  listAppRepoProjects,
  releaseRepoSync,
  storeRepoSnapshot,
  type RepoSyncCounts,
} from "@/server/services/repo-activity";

import { githubClientFromEnv, type GitHubAppClient } from "./client";

type Reader = Pick<GitHubAppClient, "readRepoActivity">;

export type RepoSyncResult =
  | ({ status: "synced" } & RepoSyncCounts)
  /** The last attempt was under `SYNC_INTERVAL_MS` ago (a minute, after a failure): GitHub wasn't asked. */
  | { status: "skipped"; retryAt: Date }
  | { status: "unavailable"; reason: "no_app_repo" | "not_configured" | "no_access" };

/**
 * Reads a project's app repo activity from the GitHub API and stores it (T2.9): when the repo is
 * linked or changed, after installing the App, and on "Sincronizar". GitHub is read before the
 * store's transaction opens; the short cache (`claimRepoSync`) skips a sync right after another.
 * A failed read leaves a one-minute cooldown and throws.
 */
export async function syncRepoActivity(
  svc: ServiceContext,
  projectRef: string,
  client: Reader | null = githubClientFromEnv(),
  options: { budgetMs?: number } = {},
): Promise<RepoSyncResult> {
  const project = await getProject(svc, projectRef);
  if (!project.appRepo) return { status: "unavailable", reason: "no_app_repo" };
  if (!client) return { status: "unavailable", reason: "not_configured" };
  const repo = (await listInstalledRepos(svc)).get(project.appRepo.toLowerCase());
  if (!repo) return { status: "unavailable", reason: "no_access" };

  const claim = await claimRepoSync(svc, repo.fullName);
  if (!claim.claimed) return { status: "skipped", retryAt: claim.retryAt };
  try {
    const readAt = new Date();
    const read = await client.readRepoActivity(repo.installationId, repo.fullName, {
      branch: repo.defaultBranch ?? null,
      // The panel's window: today and the 6 days before it, in João's time zone.
      since: commitWindowStart(readAt),
      ...(options.budgetMs ? { budgetMs: options.budgetMs } : {}),
    });
    const counts = await storeRepoSnapshot(svc, project.id, { ...read, readAt });
    // One line per sync, the only time Doozy reads a repo's activity from the API: the logs show
    // that page renders never do (T2.9).
    console.info(
      JSON.stringify({ level: "info", where: "github/repo-sync", repo: repo.fullName, ...counts }),
    );
    return { status: "synced", ...counts };
  } catch (error) {
    await releaseRepoSync(svc, repo.fullName, claim);
    throw error;
  }
}

/** At most this many reads of GitHub per `syncLinkedRepos` (after installing). */
const MAX_LINKED_SYNCS = 10;
/** The whole `syncLinkedRepos` stays under this; repos left over sync on their own button. */
const LINKED_BUDGET_MS = 30_000;
/** No repo read starts with less time than this left. */
const MIN_READ_MS = 5_000;
/** Repos synced at once. */
const LINKED_CONCURRENCY = 3;

/**
 * Syncs the app repo of every live project (after installing the App, from the Setup URL), one
 * project per repo, a few at a time and within a time budget. Failures are logged and skipped: the
 * list of installations matters more.
 */
export async function syncLinkedRepos(
  svc: ServiceContext,
  client: Reader | null = githubClientFromEnv(),
  budgetMs = LINKED_BUDGET_MS,
): Promise<number> {
  if (!client) return 0;
  const deadline = Date.now() + budgetMs;
  const seen = new Set<string>();
  const queue = (await listAppRepoProjects(svc)).filter((row) => {
    const key = row.appRepo.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  let synced = 0;
  let reads = 0; // syncs that asked GitHub: skipped and unavailable ones don't count
  const worker = async () => {
    for (let row = queue.shift(); row; row = queue.shift()) {
      const left = deadline - Date.now();
      if (reads >= MAX_LINKED_SYNCS || left < MIN_READ_MS) return;
      try {
        const result = await syncRepoActivity(svc, row.id, client, { budgetMs: left });
        if (result.status === "synced") {
          synced++;
          reads++;
        }
      } catch (error) {
        reads++;
        console.error(
          JSON.stringify({ level: "error", where: "github/repo-sync", message: String(error) }),
        );
      }
    }
  };
  await Promise.all(Array.from({ length: LINKED_CONCURRENCY }, worker));
  return synced;
}
