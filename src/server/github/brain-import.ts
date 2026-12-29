import "server-only";

import { z } from "zod";

import type { ServiceContext } from "@/server/services/context";
import { conflict, validationFailed } from "@/server/services/errors";
import { listInstalledRepos, type PushedPlan } from "@/server/services/github";
import { importPlan, type PlanImport } from "@/server/services/plan-import";
import { listProjectsByBrainRepo } from "@/server/services/project-link";
import { getProject } from "@/server/services/projects";

import { claimHealthCollect } from "@/server/services/brain-health";

import { collectHealthInputs } from "./brain-health";
import { githubClientFromEnv, type GitHubAppClient } from "./client";

type Reader = Pick<GitHubAppClient, "headCommit" | "readFile"> &
  Partial<Pick<GitHubAppClient, "readBrainHealth" | "readBranches">>;

/**
 * "Importar plano" / "Reimportar" for a GitHub brain (T2.4): reads the plan at the tip of the
 * brain's default branch, then imports it. GitHub is read before the import's transaction opens.
 * The questions and decisions (T2.7) come along, read at the same commit, when their paths are set;
 * a path that isn't set, or a file that isn't there, leaves that part as it was.
 */
export async function importPlanFromGitHub(
  svc: ServiceContext,
  projectRef: string,
  client: Reader | null = githubClientFromEnv(),
): Promise<PlanImport> {
  const project = await getProject(svc, projectRef);
  if (project.brainSource !== "github" || !project.brainRepo || !project.planPath) {
    throw conflict("The project's brain is not on GitHub", { reason: "brain_not_github" });
  }
  if (!client)
    throw conflict("The GitHub App is not configured", { reason: "github_not_configured" });
  const repo = (await listInstalledRepos(svc)).get(project.brainRepo.toLowerCase());
  if (!repo) throw conflict("The GitHub App can't read the brain repo", { reason: "no_access" });

  const readAt = new Date();
  const sha = await client.headCommit(
    repo.installationId,
    repo.fullName,
    repo.defaultBranch ?? "HEAD",
  );
  const markdown = await client.readFile(repo.installationId, repo.fullName, project.planPath, sha);
  if (markdown === null) {
    throw validationFailed(
      [{ path: ["planPath"], message: `O plano não está em ${project.planPath}` }],
      "Plan file not found",
    );
  }
  const read = (path: string) => client.readFile(repo.installationId, repo.fullName, path, sha);
  await collectForHealth(svc, project, client);
  return importPlan(svc, project.id, {
    markdown,
    source: "github",
    commitSha: sha,
    planPath: project.planPath,
    readAt,
    ...(await readBrainFiles(project, read)),
  });
}

/**
 * The brain's files and branches for the health run the import ends with (T3.2), read before its
 * transaction like the plan. Best effort: a failure here never stops the import.
 */
async function collectForHealth(
  svc: ServiceContext,
  project: Awaited<ReturnType<typeof getProject>>,
  client: Reader,
) {
  const { readBrainHealth, readBranches } = client;
  if (!readBrainHealth || !readBranches) return;
  try {
    if ((await claimHealthCollect(svc, project.id)).claimed) {
      await collectHealthInputs(svc, project, {
        readBrainHealth: readBrainHealth.bind(client),
        readBranches: readBranches.bind(client),
      });
    }
  } catch (error) {
    console.error("brain health collection failed", error);
  }
}

/** The questions and decisions files of a project, when set and present. */
async function readBrainFiles(
  project: { questionsPath: string | null; decisionsPath: string | null },
  read: (path: string) => Promise<string | null>,
): Promise<Pick<PushedPlan, "questions" | "decisions">> {
  const file = async (path: string | null) => {
    if (!path) return null;
    const markdown = await read(path);
    return markdown === null ? null : { markdown, path };
  };
  return {
    questions: await file(project.questionsPath),
    decisions: await file(project.decisionsPath),
  };
}

const pushPayload = z.object({
  ref: z.string(),
  after: z.string(),
  deleted: z.boolean().optional(),
  repository: z.object({ full_name: z.string(), default_branch: z.string() }),
  installation: z.object({ id: z.number() }).optional(),
  forced: z.boolean().optional(),
  commits: z
    .array(
      z.object({
        added: z.array(z.string()).default([]),
        modified: z.array(z.string()).default([]),
      }),
    )
    .default([]),
});

/**
 * For a `push` to a brain's default branch that touches a project's plan, questions or decisions,
 * reads all three (T2.7), one entry per project (several may share the brain). The webhook handler then imports them inside the
 * delivery's transaction. A failure here throws: the delivery isn't recorded and can be redelivered.
 *
 * The plan is read at the branch's tip, not at the pushed commit, with the time of the read: a slow
 * or redelivered push then brings the current plan, and the import refuses a read older than the
 * last one (`stale_plan`). A force-push, or one without commits (a reset), may change the plan
 * without listing it, so it counts as touching every plan.
 */
export async function readPushedPlans(
  svc: ServiceContext,
  payload: unknown,
  client: Reader | null,
): Promise<PushedPlan[]> {
  const parsed = pushPayload.safeParse(payload);
  if (!parsed.success) return [];
  const push = parsed.data;
  if (push.deleted || push.ref !== `refs/heads/${push.repository.default_branch}`) return [];
  if (/^0+$/.test(push.after) || !push.installation) return [];

  const everything = push.forced === true || push.commits.length === 0;
  const touched = new Set(push.commits.flatMap((c) => [...c.added, ...c.modified]));
  const touches = (path: string | null) => path !== null && touched.has(path);
  const projects = (await listProjectsByBrainRepo(svc, push.repository.full_name)).filter(
    (p) =>
      p.planPath &&
      (everything || touches(p.planPath) || touches(p.questionsPath) || touches(p.decisionsPath)),
  );
  if (projects.length === 0) return [];
  if (!client) throw new Error("A brain push arrived but the GitHub App is not configured");

  const { id: installationId } = push.installation;
  const repo = push.repository.full_name;
  const readAt = new Date();
  const sha = await client.headCommit(installationId, repo, push.repository.default_branch);
  const plans: PushedPlan[] = [];
  for (const project of projects) {
    const read = (path: string) => client.readFile(installationId, repo, path, sha);
    const markdown = await read(project.planPath!);
    if (markdown === null) continue; // gone at the tip (renamed away)
    plans.push({
      projectId: project.id,
      markdown,
      commitSha: sha,
      planPath: project.planPath!,
      readAt,
      ...(await readBrainFiles(project, read)),
    });
  }
  return plans;
}
