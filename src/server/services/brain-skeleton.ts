import { and, desc, eq } from "drizzle-orm";

import { createBrainInput, type CreateBrainInput } from "@/lib/schemas/project";
import { SKELETON_PATHS } from "@/server/brain/templates";
import { activity, projects, type GitHubRepo } from "@/server/db/schema";

import { requireUserActor } from "./access";
import { withTransaction, type ServiceContext } from "./context";
import { diffFields } from "./diff";
import { conflict, notFound } from "./errors";
import { listInstalledRepos } from "./github";
import { LINK_FIELDS } from "./project-link";
import { findProject, type Project } from "./projects";
import { parseInput } from "./validation";
import { updateVersioned } from "./versioning";

/** The activity entry of "Criar brain" (T3.7); its diff carries the repo and the PR. */
export const BRAIN_CREATED = "project.brain_created";

export type BrainSkeletonTarget = {
  project: Project;
  repo: GitHubRepo & { installationId: number };
};

/**
 * Who and where "Criar brain" may run (T3.7), checked before GitHub is called: João's session
 * only, a live project without a brain, and a repo the App reads that isn't the project's app repo.
 * Whether the repo is empty is GitHub's to say (`openBrainPullRequest`).
 */
export async function brainSkeletonTarget(
  svc: ServiceContext,
  projectRef: string,
  input: CreateBrainInput,
): Promise<BrainSkeletonTarget> {
  requireUserActor(svc);
  const { repo: name } = parseInput(createBrainInput, input);
  const project = await findProject(svc.db, projectRef);
  if (!project) throw notFound("project", projectRef);
  if (project.archivedAt) {
    throw conflict("The project is archived", { reason: "project_archived" });
  }
  if (project.brainSource) {
    throw conflict("The project already has a brain", { reason: "brain_linked" });
  }
  const repo = (await listInstalledRepos(svc)).get(name.toLowerCase());
  if (!repo) throw conflict("The GitHub App can't read that repo", { reason: "no_access" });
  if (project.appRepo?.toLowerCase() === repo.fullName.toLowerCase()) {
    throw conflict("That repo is the project's app repo", { reason: "app_repo" });
  }
  if ((await reposInUse(svc)).has(repo.fullName.toLowerCase())) {
    throw conflict("That repo is another project's app or brain repo", { reason: "repo_in_use" });
  }
  return { project, repo };
}

/** Every repo some project (archived included) uses as app or brain repo, lowercase. */
async function reposInUse(svc: ServiceContext): Promise<Set<string>> {
  const rows = await svc.db
    .select({ appRepo: projects.appRepo, brainRepo: projects.brainRepo })
    .from(projects);
  const used = new Set<string>();
  for (const row of rows) {
    if (row.appRepo) used.add(row.appRepo.toLowerCase());
    if (row.brainRepo) used.add(row.brainRepo.toLowerCase());
  }
  return used;
}

/**
 * The repos "Criar brain" offers: those the App reads that no project uses as app or brain repo,
 * sorted. Whether one is empty is GitHub's to say, on submit.
 */
export async function listBrainSkeletonRepos(svc: ServiceContext): Promise<string[]> {
  const used = await reposInUse(svc);
  return [...(await listInstalledRepos(svc)).values()]
    .map((r) => r.fullName)
    .filter((name) => !used.has(name.toLowerCase()))
    .sort();
}

export type CreatedBrain = { repo: string; number: number; url: string };

/**
 * After the skeleton's PR is open: links the project to the new brain (GitHub source, the
 * skeleton's paths) and records it with the PR, in one transaction. Linking the same repo again
 * (a second click that found the open PR) changes nothing.
 */
export async function linkCreatedBrain(
  svc: ServiceContext,
  projectId: string,
  created: CreatedBrain,
): Promise<Project> {
  requireUserActor(svc);
  return withTransaction(svc, async ({ tx, record }) => {
    const [locked] = await tx
      .select()
      .from(projects)
      .where(eq(projects.id, projectId))
      .for("update");
    if (!locked) throw notFound("project", projectId);
    if (locked.brainSource) {
      const same =
        locked.brainSource === "github" &&
        locked.brainRepo?.toLowerCase() === created.repo.toLowerCase();
      if (same) return locked;
      throw conflict("The project already has a brain", { reason: "brain_linked" });
    }
    const { before, after } = await updateVersioned(
      tx,
      projects,
      locked.id,
      { brainSource: "github", brainRepo: created.repo, ...SKELETON_PATHS },
      { entity: "project" },
    );
    await record({
      action: BRAIN_CREATED,
      entityType: "project",
      entityId: after.id,
      projectId: after.id,
      diff: {
        ...diffFields(before, after, LINK_FIELDS),
        repo: created.repo,
        pull_request: { number: created.number, url: created.url },
      },
    });
    return after;
  });
}

export type BrainCreation = CreatedBrain & { createdAt: Date };

/** The project's last "Criar brain", for the settings page; null when it never ran. */
export async function lastBrainCreation(
  svc: ServiceContext,
  projectId: string,
): Promise<BrainCreation | null> {
  const [row] = await svc.db
    .select({ diff: activity.diff, createdAt: activity.createdAt })
    .from(activity)
    .where(and(eq(activity.projectId, projectId), eq(activity.action, BRAIN_CREATED)))
    .orderBy(desc(activity.createdAt))
    .limit(1);
  if (!row?.diff) return null;
  const pr = row.diff.pull_request as { number?: unknown; url?: unknown } | undefined;
  const repo = row.diff.repo;
  if (typeof repo !== "string" || typeof pr?.number !== "number" || typeof pr.url !== "string") {
    return null;
  }
  return { repo, number: pr.number, url: pr.url, createdAt: row.createdAt };
}
