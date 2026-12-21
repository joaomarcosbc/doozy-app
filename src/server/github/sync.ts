import "server-only";

import type { ServiceContext } from "@/server/services/context";
import { syncGitHubInstallations } from "@/server/services/github";

import { createGitHubAppClient, type GitHubAppClient } from "./client";
import { githubAppCredentials } from "./config";

export type SyncResult =
  { status: "synced"; installations: number; repos: number } | { status: "not_configured" };

/** Reads the installations from the GitHub API and stores them (button and post-install redirect). */
export async function syncFromGitHub(
  svc: ServiceContext,
  client: GitHubAppClient | null = clientFromEnv(),
): Promise<SyncResult> {
  if (!client) return { status: "not_configured" };
  const snapshots = await client.listInstallations();
  return { status: "synced", ...(await syncGitHubInstallations(svc, snapshots)) };
}

function clientFromEnv(): GitHubAppClient | null {
  const credentials = githubAppCredentials();
  return credentials ? createGitHubAppClient(credentials) : null;
}
