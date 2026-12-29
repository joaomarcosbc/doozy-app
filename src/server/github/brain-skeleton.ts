import "server-only";

import type { CreateBrainInput } from "@/lib/schemas/project";
import { todayISO } from "@/lib/dates";
import {
  placeholderReadme,
  renderBrainSkeleton,
  SKELETON_BLOCKERS,
  SKELETON_PATHS,
  type BrainTemplateContext,
  type SkeletonFile,
} from "@/server/brain/templates";
import { oneLine } from "@/server/brain/templates/context";
import { brainSkeletonTarget, linkCreatedBrain } from "@/server/services/brain-skeleton";
import type { ServiceContext } from "@/server/services/context";
import { conflict } from "@/server/services/errors";
import type { Project } from "@/server/services/projects";

import { BRAIN_BRANCH } from "./brain-pr";
import { githubClientFromEnv, type GitHubAppClient } from "./client";

export type CreateBrainResult = {
  project: Project;
  /** `opened` now, or `existing` (an open PR from an earlier click). */
  status: "opened" | "existing";
  pullRequest: { number: number; url: string };
};

/** `YYYY-MM-DD` → `dd/mm/aaaa`. */
const brDate = (iso: string) => iso.split("-").reverse().join("/");

/**
 * "Criar brain" (T3.7, PRD RF-51): renders the skeleton, opens its PR on the chosen repo, then
 * links the project to it. GitHub first, outside any transaction; the link is one transaction
 * after it. A refusal from GitHub (the repo has a brain, the App can't write) links nothing.
 */
export async function createBrain(
  svc: ServiceContext,
  projectRef: string,
  input: CreateBrainInput,
  client: Pick<GitHubAppClient, "openBrainPullRequest"> | null = githubClientFromEnv(),
  now: Date = new Date(),
): Promise<CreateBrainResult> {
  const { project, repo } = await brainSkeletonTarget(svc, projectRef, input);
  if (!client) {
    throw conflict("The GitHub App is not configured", { reason: "github_not_configured" });
  }
  const ctx: BrainTemplateContext = {
    name: project.name,
    key: project.key,
    date: brDate(todayISO(now)),
    brainRepo: repo.fullName,
    appRepo: project.appRepo,
  };
  const files = renderBrainSkeleton(ctx);
  const result = await client.openBrainPullRequest(repo.installationId, repo.fullName, {
    files,
    initialFile: { path: "README.md", content: placeholderReadme(ctx) },
    blockers: SKELETON_BLOCKERS,
    initialMessage: "Inicia o brain",
    commitMessage: `Esqueleto do brain (${project.key})`,
    title: `Esqueleto do brain — ${oneLine(project.name)}`,
    body: pullRequestBody(ctx, files),
    marker: keyMarker(project.key),
  });
  switch (result.status) {
    case "has_brain":
      throw conflict("The repo already has brain files", {
        reason: "has_brain",
        found: result.found,
      });
    case "not_empty":
      throw conflict("The repo isn't empty", { reason: "not_empty", found: result.found });
    case "foreign_branch":
      throw conflict(`The repo's ${BRAIN_BRANCH} branch isn't this project's skeleton`, {
        reason: "foreign_branch",
      });
    case "no_permission":
      throw conflict("The GitHub App can't write to the repo", { reason: "no_write_permission" });
    case "no_access":
      throw conflict("The GitHub App can't reach that repo", { reason: "no_access" });
  }
  if (!/^https:\/\/github\.com\//.test(result.url)) {
    throw new Error(`Unexpected pull request URL for ${repo.fullName}`);
  }
  const linked = await linkCreatedBrain(svc, project.id, {
    repo: repo.fullName,
    number: result.number,
    url: result.url,
  });
  return {
    project: linked,
    status: result.status,
    pullRequest: { number: result.number, url: result.url },
  };
}

/** How the PR body cites the project; an open PR without it isn't this project's. */
const keyMarker = (key: string) => `\`${key}\` no Doozy`;

function pullRequestBody(ctx: BrainTemplateContext, files: SkeletonFile[]): string {
  return [
    `Esqueleto do brain do projeto **${oneLine(ctx.name)}** (${keyMarker(ctx.key)}), criado em ${ctx.date} a partir dos modelos do Doozy (sem IA).`,
    "",
    "Arquivos:",
    "",
    ...files.map((f) => `- \`${f.path}\``),
    "",
    `\`${SKELETON_PATHS.planPath}\` vem no formato que o Doozy importa, com uma tarefa só (T0.1: escrever o PRD e as fases). O projeto já está vinculado a este repo com esse plano, \`${SKELETON_PATHS.questionsPath}\` e \`${SKELETON_PATHS.decisionsPath}\`: depois do merge, o push na branch padrão importa os três.`,
    "",
    `Branch \`${BRAIN_BRANCH}\`. Revise e ajuste o texto antes do merge.`,
  ].join("\n");
}
