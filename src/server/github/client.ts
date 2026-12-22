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
   * For each path, whether it is a file on the repo's default branch (`false` for a missing file
   * or a folder). Other failures (credentials, rate limit, GitHub down) throw.
   */
  filesExist(installationId: number, fullName: string, paths: string[]): Promise<boolean[]>;
  /** The commit SHA at the tip of `branch`. */
  headCommit(installationId: number, fullName: string, branch: string): Promise<string>;
  /** A file's text at `ref` (a SHA or branch); `null` when it's missing or not a file. */
  readFile(
    installationId: number,
    fullName: string,
    path: string,
    ref: string,
  ): Promise<string | null>;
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
    async filesExist(installationId, fullName, paths) {
      const [owner, repo] = fullName.split("/");
      const octokit = await app.getInstallationOctokit(installationId); // one token for all paths
      return Promise.all(
        paths.map(async (path) => {
          try {
            // No `ref`: the contents API reads the default branch. The `object` media type
            // answers with metadata only, whatever the file's size.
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
        }),
      );
    },
    async headCommit(installationId, fullName, branch) {
      const [owner, repo] = fullName.split("/");
      const octokit = await app.getInstallationOctokit(installationId);
      const { data } = await octokit.request("GET /repos/{owner}/{repo}/commits/{ref}", {
        owner,
        repo,
        ref: branch,
        headers: { accept: "application/vnd.github.sha" },
      });
      // With the `sha` media type the body is the bare SHA.
      const sha = asText(data)?.trim() ?? "";
      if (!/^[0-9a-f]{40,64}$/.test(sha)) throw new Error(`Unexpected commit SHA for ${fullName}`);
      return sha;
    },
    async readFile(installationId, fullName, path, ref) {
      const [owner, repo] = fullName.split("/");
      const octokit = await app.getInstallationOctokit(installationId);
      try {
        const { data } = await octokit.request("GET /repos/{owner}/{repo}/contents/{path}", {
          owner,
          repo,
          path,
          ref,
          headers: { accept: "application/vnd.github.raw+json" },
        });
        // The raw media type answers a file's bytes; a folder still comes back as a JSON list.
        return asText(data);
      } catch (error) {
        if ((error as { status?: number }).status === 404) return null;
        throw error;
      }
    },
  };
}

/** Octokit hands non-JSON bodies back as text, or as bytes when there's no charset. */
function asText(data: unknown): string | null {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
  return null;
}

/** The App's client from the server's env, or `null` when the App isn't configured. */
export function githubClientFromEnv(): GitHubAppClient | null {
  const credentials = githubAppCredentials();
  return credentials ? createGitHubAppClient(credentials) : null;
}
