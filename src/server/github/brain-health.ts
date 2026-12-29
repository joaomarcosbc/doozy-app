import "server-only";

import { isAdrFile, parseAdrHeader } from "@/server/brain/health/adr";
import {
  ADR_DIR,
  claimHealthCollect,
  expectedBrainFiles,
  isHealthApplicable,
  listHealthProjects,
  runBrainHealth,
  storeHealthInputs,
  type BrainHealthRun,
  type HealthInputs,
} from "@/server/services/brain-health";
import type { ServiceContext } from "@/server/services/context";
import { notFound } from "@/server/services/errors";
import { listInstalledRepos } from "@/server/services/github";
import { findProject, type Project } from "@/server/services/projects";

import { githubClientFromEnv, type GitHubAppClient } from "./client";

type Reader = Pick<GitHubAppClient, "readBrainHealth" | "readBranches">;

/** What a collection did with each part. */
export type CollectPart = "read" | "not_applicable" | "unavailable" | "failed";
export type CollectResult = { brain: CollectPart; branches: CollectPart };

/**
 * Reads from GitHub what the health rules need and the database doesn't keep (T3.2): the brain's
 * expected files and ADR headers (GitHub brains; an upload brain sends them with `brain-sync`), and
 * the app repo's branches. Two GraphQL queries at most, outside any transaction. A part that fails
 * is logged and left as it was; the other is still saved.
 */
export async function collectHealthInputs(
  svc: ServiceContext,
  project: Project,
  client: Reader | null,
): Promise<CollectResult> {
  const result: CollectResult = { brain: "not_applicable", branches: "not_applicable" };
  const github = project.brainSource === "github" && project.brainRepo;
  if (!github && !project.appRepo) return result;
  if (!client) {
    return {
      brain: github ? "unavailable" : "not_applicable",
      branches: project.appRepo ? "unavailable" : "not_applicable",
    };
  }
  const repos = await listInstalledRepos(svc);
  const inputs: HealthInputs = {};

  if (github) {
    const repo = repos.get(project.brainRepo!.toLowerCase());
    if (!repo) result.brain = "unavailable";
    else {
      try {
        const paths = expectedBrainFiles(project);
        const read = await client.readBrainHealth(repo.installationId, repo.fullName, {
          paths,
          adrDir: ADR_DIR,
        });
        inputs.brain = {
          source: "github",
          repo: repo.fullName,
          files: paths.map((path, i) => ({ path, exists: read.exists[i] ?? false })),
          adrs: read.adrs
            ? read.adrs
                .filter((a) => isAdrFile(a.path.split("/").pop() ?? ""))
                .map((a) => parseAdrHeader(a.path, a.text))
            : null,
          adrDir: ADR_DIR,
        };
        result.brain = "read";
      } catch (error) {
        log("brain", project, error);
        result.brain = "failed";
      }
    }
  }

  if (project.appRepo) {
    const repo = repos.get(project.appRepo.toLowerCase());
    if (!repo) result.branches = "unavailable";
    else {
      try {
        const read = await client.readBranches(repo.installationId, repo.fullName);
        inputs.branches = {
          repo: repo.fullName,
          defaultBranch: read.defaultBranch ?? repo.defaultBranch ?? null,
          items: read.branches.map((b) => ({
            name: b.name,
            committedAt: b.committedAt.toISOString(),
          })),
          complete: read.complete,
        };
        result.branches = "read";
      } catch (error) {
        log("branches", project, error);
        result.branches = "failed";
      }
    }
  }

  if (inputs.brain || inputs.branches) await storeHealthInputs(svc, project.id, inputs);
  return result;
}

function log(part: string, project: Project, error: unknown) {
  console.error(
    JSON.stringify({
      level: "error",
      where: "github/brain-health",
      part,
      project: project.key,
      message: String(error),
    }),
  );
}

export type HealthRunNow = {
  run: BrainHealthRun | null;
  /** Null: GitHub wasn't asked, the last read was under 5 minutes ago (`retryAt`). */
  collected: CollectResult | null;
  retryAt?: Date;
};

/**
 * "Rodar agora" on the panel: reads GitHub (at most once per 5 minutes per project), then runs the
 * rules. The rules always run: they only read the database.
 */
export async function runBrainHealthNow(
  svc: ServiceContext,
  projectRef: string,
  client: Reader | null = githubClientFromEnv(),
): Promise<HealthRunNow> {
  const project = await findProject(svc.db, projectRef);
  if (!project) throw notFound("project", projectRef);
  if (!isHealthApplicable(project)) return { run: null, collected: null };
  const claim = await claimHealthCollect(svc, project.id);
  const collected = claim.claimed ? await collectHealthInputs(svc, project, client) : null;
  const run = await runBrainHealth(svc, project.id, { trigger: "manual" });
  return { run, collected, ...(claim.claimed ? {} : { retryAt: claim.retryAt }) };
}

export type DailyHealthReport = {
  projects: number;
  ran: number;
  collected: number;
  failed: number;
};

/** The whole daily job stays under this; projects left over aren't read from GitHub this time. */
const DAILY_BUDGET_MS = 120_000;

/**
 * The daily run (Vercel Schedule `brain-health`): for each project the rules apply to, reads its
 * GitHub inputs (while the time budget lasts), then runs the rules. One project failing doesn't
 * stop the others.
 */
export async function runDailyBrainHealth(
  svc: ServiceContext,
  client: Reader | null = githubClientFromEnv(),
  budgetMs = DAILY_BUDGET_MS,
): Promise<DailyHealthReport> {
  const deadline = Date.now() + budgetMs;
  const list = await listHealthProjects(svc);
  const report: DailyHealthReport = { projects: list.length, ran: 0, collected: 0, failed: 0 };
  for (const project of list) {
    try {
      if (Date.now() < deadline && (await claimHealthCollect(svc, project.id)).claimed) {
        const c = await collectHealthInputs(svc, project, client);
        if (c.brain === "read" || c.branches === "read") report.collected++;
      }
      await runBrainHealth(svc, project.id, { trigger: "schedule" });
      report.ran++;
    } catch (error) {
      report.failed++;
      log("daily", project, error);
    }
  }
  return report;
}
