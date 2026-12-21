import "server-only";

import type { ServiceContext } from "@/server/services/context";
import { syncGitHubInstallations } from "@/server/services/github";

import { githubClientFromEnv, type GitHubAppClient } from "./client";

export type SyncResult =
  { status: "synced"; installations: number; repos: number } | { status: "not_configured" };

/** Reads the installations from the GitHub API and stores them (button and post-install redirect). */
export async function syncFromGitHub(
  svc: ServiceContext,
  client: Pick<GitHubAppClient, "listInstallations"> | null = githubClientFromEnv(),
): Promise<SyncResult> {
  if (!client) return { status: "not_configured" };
  const snapshots = await client.listInstallations();
  return { status: "synced", ...(await syncGitHubInstallations(svc, snapshots)) };
}
