import "server-only";

import { App } from "@octokit/app";

import type { GitHubRepo } from "@/server/db/schema";
import type { InstallationSnapshot } from "@/server/services/github";

import { githubAppCredentials, type GitHubAppCredentials } from "./config";

/** The GitHub API calls the App makes. An interface so tests can stub it. */
export interface GitHubAppClient {
  /** Every installation of the App, with the repositories each can read. */
  listInstallations(): Promise<InstallationSnapshot[]>;
  /**
   * Whether `path` is a file on the repo's default branch. `false` for a missing file or a folder;
   * other failures (credentials, rate limit, GitHub down) throw.
   */
  fileExists(installationId: number, fullName: string, path: string): Promise<boolean>;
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
    async fileExists(installationId, fullName, path) {
      const [owner, repo] = fullName.split("/");
      const octokit = await app.getInstallationOctokit(installationId);
      try {
        // No `ref`: the contents API reads the default branch. The `object` media type answers
        // with metadata only, whatever the file's size.
        const { data } = await octokit.request("GET /repos/{owner}/{repo}/contents/{path}", {
          owner,
          repo,
          path,
          headers: { accept: "application/vnd.github.object+json" },
        });
        return (data as { type?: string }).type === "file";
      } catch (error) {
        if ((error as { status?: number }).status === 404) return false;
        throw error;
      }
    },
  };
}

/** The App's client from the server's env, or `null` when the App isn't configured. */
export function githubClientFromEnv(): GitHubAppClient | null {
  const credentials = githubAppCredentials();
  return credentials ? createGitHubAppClient(credentials) : null;
}
