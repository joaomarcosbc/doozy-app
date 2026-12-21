import "server-only";

import type { ServiceContext } from "@/server/services/context";
import { listInstalledRepos } from "@/server/services/github";
import type { ProjectLink } from "@/server/services/project-link";

import { githubClientFromEnv, type GitHubAppClient } from "./client";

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
  client: Pick<GitHubAppClient, "fileExists"> | null = githubClientFromEnv(),
): Promise<BrainFilesCheck> {
  if (link.brainSource !== "github" || !link.brainRepo) return { status: "skipped" };
  if (!client) return { status: "unavailable", reason: "not_configured" };
  const repo = (await listInstalledRepos(svc)).get(link.brainRepo.toLowerCase());
  if (!repo) return { status: "unavailable", reason: "no_access" };
  try {
    const missing: BrainPathField[] = [];
    for (const field of BRAIN_PATH_FIELDS) {
      const path = link[field];
      if (path && !(await client.fileExists(repo.installationId, repo.fullName, path))) {
        missing.push(field);
      }
    }
    return { status: "checked", missing };
  } catch (error) {
    console.error("brain file check failed", error);
    return { status: "unavailable", reason: "error" };
  }
}
