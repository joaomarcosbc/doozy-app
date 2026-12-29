import { eq, sql } from "drizzle-orm";

import type { Tx } from "@/server/db/client";
import {
  brainHealthInputs,
  brainHealthRuns,
  projects,
  repoCommits,
  repoDeployments,
  repoPullRequests,
  repoSyncs,
} from "@/server/db/schema";

const NO_BRANCHES = {
  branches: null,
  branchesRepo: null,
  defaultBranch: null,
  branchesCheckedAt: null,
} as const;
const NO_FILES = {
  files: null,
  adrs: null,
  adrDir: null,
  filesSource: null,
  filesRepo: null,
  filesCheckedAt: null,
} as const;

/**
 * Deletes the repo activity (T2.9) of every repo that is no longer any project's app repo: its
 * commits, PRs, deployments and sync state, and the branch list the health rules keep (T3.2). The
 * brain files and ADR headers (T3.2) of a repo that is no longer any project's brain go too. A
 * client's repo doesn't linger once unlinked. Called when a project's app repo changes or is
 * cleared, and with every prune, so a repo left behind by any other path (a project removed in
 * the database) goes too. Its own module so the project services can call it without importing
 * the panel's.
 */
export async function forgetOrphanRepos(tx: Tx) {
  const orphan = (repo: unknown) =>
    sql`not exists (select 1 from ${projects} where lower(${projects.appRepo}) = ${repo})`;
  await tx.delete(repoCommits).where(orphan(repoCommits.repo));
  await tx.delete(repoPullRequests).where(orphan(repoPullRequests.repo));
  await tx.delete(repoDeployments).where(orphan(repoDeployments.repo));
  await tx.delete(repoSyncs).where(orphan(repoSyncs.repo));
  await tx
    .update(brainHealthInputs)
    .set(NO_BRANCHES)
    .where(
      sql`${brainHealthInputs.branchesRepo} is not null and ${orphan(brainHealthInputs.branchesRepo)}`,
    );
  await tx
    .update(brainHealthInputs)
    .set(NO_FILES)
    .where(
      sql`${brainHealthInputs.filesRepo} is not null and not exists (select 1 from ${projects} where ${projects.brainSource} = 'github' and lower(${projects.brainRepo}) = ${brainHealthInputs.filesRepo})`,
    );
}

/**
 * After a project's link changed (T3.2): what its health inputs and last run knew about the old
 * brain or app repo goes, so nothing of an unlinked repo lingers (T2.9's rule), and its last run
 * with it (a project left with neither a brain nor an app repo has none).
 */
export async function forgetHealthOfOldLink(
  tx: Tx,
  before: Pick<typeof projects.$inferSelect, "id" | "brainSource" | "brainRepo" | "appRepo">,
  after: Pick<typeof projects.$inferSelect, "brainSource" | "brainRepo" | "appRepo">,
) {
  const lower = (s: string | null) => s?.toLowerCase() ?? null;
  const brainChanged =
    before.brainSource !== after.brainSource || lower(before.brainRepo) !== lower(after.brainRepo);
  const appChanged = lower(before.appRepo) !== lower(after.appRepo);
  if (!brainChanged && !appChanged) return;
  await tx
    .update(brainHealthInputs)
    .set({ ...(brainChanged ? NO_FILES : {}), ...(appChanged ? NO_BRANCHES : {}) })
    .where(eq(brainHealthInputs.projectId, before.id));
  // The run's findings cite the old repos (files, PRs, branches): it goes; the next run rebuilds it.
  await tx.delete(brainHealthRuns).where(eq(brainHealthRuns.projectId, before.id));
}
