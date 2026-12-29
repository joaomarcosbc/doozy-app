import { and, asc, eq, isNull, sql } from "drizzle-orm";

import { projectLinkInput, type ProjectLinkInput } from "@/lib/schemas/project";
import { projects } from "@/server/db/schema";

import { withTransaction, type ServiceContext } from "./context";
import { diffFields } from "./diff";
import { notFound, validationFailed } from "./errors";
import { listInstalledRepos } from "./github";
import { findProject, type Project } from "./projects";
import { forgetHealthOfOldLink, forgetOrphanRepos } from "./repo-retention";
import { parseInput } from "./validation";
import { updateVersioned } from "./versioning";

/** The project fields behind its link to repos and brain (PRD RF-21, 5.8). */
export const LINK_FIELDS = [
  "appRepo",
  "brainSource",
  "brainRepo",
  "planPath",
  "questionsPath",
  "decisionsPath",
  "brainLocalPath",
  "automationEnabled",
] as const;

export type ProjectLink = Pick<Project, (typeof LINK_FIELDS)[number]>;

/**
 * Saves the project's repos, brain source and brain paths, all fields at once. A repo must be one
 * the GitHub App can read (stored as GitHub spells it); a repo that's already saved stays valid
 * even if the App lost access, so unrelated edits still save. Nothing stops two projects from
 * sharing a brain with different plans (one client brain, two products). Whether the files exist
 * is checked after saving (`checkBrainFiles`), as a warning.
 */
export async function updateProjectLink(
  svc: ServiceContext,
  ref: string,
  input: ProjectLinkInput,
  options: { expectedVersion?: number } = {},
): Promise<Project> {
  const data = parseInput(projectLinkInput, input);
  return withTransaction(svc, async ({ tx, record, svc: txSvc }) => {
    const found = await findProject(tx, ref);
    if (!found) throw notFound("project", ref);

    const installed = await listInstalledRepos(txSvc);
    const issues: Array<{ path: string[]; message: string }> = [];
    for (const field of ["appRepo", "brainRepo"] as const) {
      const value = data[field];
      if (!value || value === found[field]) continue;
      const repo = installed.get(value.toLowerCase());
      if (repo) data[field] = repo.fullName;
      else
        issues.push({ path: [field], message: "A GitHub App não tem acesso a esse repositório" });
    }
    if (issues.length > 0) throw validationFailed(issues);

    const { before, after, changed } = await updateVersioned(tx, projects, found.id, data, {
      entity: "project",
      expectedVersion: options.expectedVersion,
    });
    const changes = diffFields(before, after, LINK_FIELDS);
    if (changed && Object.keys(changes).length > 0) {
      await record({
        action: "project.updated",
        entityType: "project",
        entityId: after.id,
        projectId: after.id,
        diff: changes,
      });
    }
    // The old app repo's activity goes with it, unless another project still uses it (T2.9), and
    // so do the old brain's files kept for the health rules (T3.2).
    const oldBrain =
      before.brainSource === "github" &&
      before.brainRepo &&
      (after.brainSource !== "github" ||
        before.brainRepo.toLowerCase() !== after.brainRepo?.toLowerCase());
    if (
      oldBrain ||
      (before.appRepo && before.appRepo.toLowerCase() !== after.appRepo?.toLowerCase())
    ) {
      await forgetOrphanRepos(tx);
    }
    await forgetHealthOfOldLink(tx, before, after);
    return after;
  });
}

/** Live projects whose brain is this GitHub repo (several may share one), oldest first. */
export async function listProjectsByBrainRepo(
  svc: ServiceContext,
  fullName: string,
): Promise<Project[]> {
  return svc.db
    .select()
    .from(projects)
    .where(
      and(
        eq(projects.brainSource, "github"),
        sql`lower(${projects.brainRepo}) = ${fullName.toLowerCase()}`,
        isNull(projects.archivedAt),
      ),
    )
    .orderBy(asc(projects.createdAt));
}
