import "server-only";

import { App } from "@octokit/app";

import type { GitHubRepo } from "@/server/db/schema";
import type { InstallationSnapshot } from "@/server/services/github";

import type { GitHubAppCredentials } from "./config";

/** The GitHub API calls the App makes. An interface so tests can stub it. */
export interface GitHubAppClient {
  /** Every installation of the App, with the repositories each can read. */
  listInstallations(): Promise<InstallationSnapshot[]>;
}

export function createGitHubAppClient({
  appId,
  privateKey,
}: GitHubAppCredentials): GitHubAppClient {
  // The webhook secret is unused here (the route verifies signatures), but the constructor wants one.
  const app = new App({ appId, privateKey, webhooks: { secret: "unused" } });
  return {
    async listInstallations() {
      const snapshots: InstallationSnapshot[] = [];
      for await (const { installation } of app.eachInstallation.iterator()) {
        const repos: GitHubRepo[] = [];
        for await (const { repository } of app.eachRepository.iterator({
          installationId: installation.id,
        })) {
          repos.push({
            id: Number(repository.id),
            fullName: repository.full_name,
            private: repository.private,
            defaultBranch: repository.default_branch,
          });
        }
        const account = installation.account as {
          login?: string;
          slug?: string;
          type?: string;
        } | null;
        snapshots.push({
          installationId: installation.id,
          accountLogin: account?.login ?? account?.slug ?? "",
          accountType: account?.type ?? "User",
          repositorySelection: installation.repository_selection,
          suspendedAt: installation.suspended_at ? new Date(installation.suspended_at) : null,
          repos,
        });
      }
      return snapshots;
    },
  };
}
