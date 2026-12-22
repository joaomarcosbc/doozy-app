import "server-only";

import type { ServiceContext } from "@/server/services/context";
import { listInstalledRepos } from "@/server/services/github";
import { getProject } from "@/server/services/projects";
import {
  claimRepoSync,
  listAppRepoProjects,
  releaseRepoSync,
  SHOWN_DAYS,
  storeRepoSnapshot,
  type RepoSyncCounts,
} from "@/server/services/repo-activity";

import { githubClientFromEnv, type GitHubAppClient } from "./client";

type Reader = Pick<GitHubAppClient, "readRepoActivity">;

export type RepoSyncResult =
  | ({ status: "synced" } & RepoSyncCounts)
  /** The last attempt was under `SYNC_INTERVAL_MS` ago: GitHub wasn't asked. */
  | { status: "skipped"; retryAt: Date }
  | { status: "unavailable"; reason: "no_app_repo" | "not_configured" | "no_access" };

/**
 * Reads a project's app repo activity from the GitHub API and stores it (T2.9): when the repo is
 * linked or changed, after installing the App, and on "Sincronizar". GitHub is read before the
 * store's transaction opens; the short cache (`claimRepoSync`) skips a sync right after another.
 * A failed read gives the slot back and throws.
 */
export async function syncRepoActivity(
  svc: ServiceContext,
  projectRef: string,
  client: Reader | null = githubClientFromEnv(),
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
      since: new Date(readAt.getTime() - SHOWN_DAYS * 86_400_000),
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

/**
 * Syncs the app repo of every live project (after installing the App, from the Setup URL), one
 * project per repo. Failures are logged and skipped: the list of installations matters more.
 */
export async function syncLinkedRepos(
  svc: ServiceContext,
  client: Reader | null = githubClientFromEnv(),
): Promise<number> {
  if (!client) return 0;
  const seen = new Set<string>();
  let synced = 0;
  let reads = 0; // syncs that asked GitHub: skipped and unavailable ones don't count
  for (const row of await listAppRepoProjects(svc)) {
    const key = row.appRepo.toLowerCase();
    if (seen.has(key) || reads >= MAX_LINKED_SYNCS) continue;
    seen.add(key);
    try {
      const result = await syncRepoActivity(svc, row.id, client);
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
  return synced;
}
