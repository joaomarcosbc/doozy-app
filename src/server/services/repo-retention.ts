import { sql } from "drizzle-orm";

import type { Tx } from "@/server/db/client";
import {
  projects,
  repoCommits,
  repoDeployments,
  repoPullRequests,
  repoSyncs,
} from "@/server/db/schema";

/**
 * Deletes the repo activity (T2.9) of every repo that is no longer any project's app repo: its
 * commits, PRs, deployments and sync state. A client's repo doesn't linger once unlinked. Called
 * when a project's app repo changes or is cleared, and with every prune, so a repo left behind by
 * any other path (a project removed in the database) goes too. Its own module so the project
 * services can call it without importing the panel's.
 */
export async function forgetOrphanRepos(tx: Tx) {
  const orphan = (repo: unknown) =>
    sql`not exists (select 1 from ${projects} where lower(${projects.appRepo}) = ${repo})`;
  await tx.delete(repoCommits).where(orphan(repoCommits.repo));
  await tx.delete(repoPullRequests).where(orphan(repoPullRequests.repo));
  await tx.delete(repoDeployments).where(orphan(repoDeployments.repo));
  await tx.delete(repoSyncs).where(orphan(repoSyncs.repo));
}
