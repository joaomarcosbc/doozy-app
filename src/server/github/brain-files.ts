import "server-only";

import type { ProjectLinkInput } from "@/lib/schemas/project";
import type { ServiceContext } from "@/server/services/context";
import { listInstalledRepos } from "@/server/services/github";
import { updateProjectLink, type ProjectLink } from "@/server/services/project-link";
import { getProject, type Project } from "@/server/services/projects";

import { githubClientFromEnv, type GitHubAppClient } from "./client";
import { syncRepoActivity, type RepoSyncResult } from "./repo-sync";

export const BRAIN_PATH_FIELDS = ["planPath", "questionsPath", "decisionsPath"] as const;
export type BrainPathField = (typeof BRAIN_PATH_FIELDS)[number];

export type BrainFilesCheck =
  /** Not a GitHub brain: nothing to check. */
  | { status: "skipped" }
  /** Couldn't ask GitHub: the App isn't configured, can't read the repo, or the call failed. */
  | { status: "unavailable"; reason: "not_configured" | "no_access" | "error" }
  | { status: "checked"; missing: BrainPathField[] };

/**
 * Looks for the plan, questions and decisions files on the brain's default branch (T2.2). Read
 * only; called after saving, so a missing file is a warning and never blocks the save.
 */
export async function checkBrainFiles(
  svc: ServiceContext,
  link: Pick<ProjectLink, "brainSource" | "brainRepo" | BrainPathField>,
  client: Pick<GitHubAppClient, "filesExist"> | null = githubClientFromEnv(),
): Promise<BrainFilesCheck> {
  if (link.brainSource !== "github" || !link.brainRepo) return { status: "skipped" };
  if (!client) return { status: "unavailable", reason: "not_configured" };
  const repo = (await listInstalledRepos(svc)).get(link.brainRepo.toLowerCase());
  if (!repo) return { status: "unavailable", reason: "no_access" };
  const fields = BRAIN_PATH_FIELDS.filter((field) => link[field]);
  if (fields.length === 0) return { status: "checked", missing: [] };
  try {
    const found = await client.filesExist(
      repo.installationId,
      repo.fullName,
      fields.map((field) => link[field]!),
    );
    return { status: "checked", missing: fields.filter((_, i) => !found[i]) };
  } catch (error) {
    console.error("brain file check failed", error);
    return { status: "unavailable", reason: "error" };
  }
}

/** The repo sync after saving a link: null when the app repo didn't change. */
export type LinkRepoSync = RepoSyncResult | { status: "failed" } | null;

/**
 * Saves the link (`updateProjectLink`, one transaction), then checks the brain's files outside it:
 * GitHub is never called while rows are locked, and a failed check can't undo the save. A new app
 * repo is synced (T2.9) the same way, after the save; a failed sync is reported, not thrown.
 */
export async function saveProjectLink(
  svc: ServiceContext,
  ref: string,
  input: ProjectLinkInput,
  options: { expectedVersion?: number } = {},
  client: Pick<GitHubAppClient, "filesExist" | "readRepoActivity"> | null = githubClientFromEnv(),
): Promise<{ project: Project; check: BrainFilesCheck; repoSync: LinkRepoSync }> {
  const before = await getProject(svc, ref);
  const project = await updateProjectLink(svc, ref, input, options);
  const check = await checkBrainFiles(svc, project, client);
  let repoSync: LinkRepoSync = null;
  if (project.appRepo && project.appRepo.toLowerCase() !== before.appRepo?.toLowerCase()) {
    try {
      repoSync = await syncRepoActivity(svc, project.id, client);
    } catch (error) {
      console.error("repo activity sync failed", error);
      repoSync = { status: "failed" };
    }
  }
  return { project, check, repoSync };
}
