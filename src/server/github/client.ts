import "server-only";

import { App } from "@octokit/app";

import type { GitHubRepo } from "@/server/db/schema";
import type { InstallationSnapshot } from "@/server/services/github";
import {
  checkRunState,
  commitStatusState,
  timestampOf,
  type CheckSnapshot,
} from "@/server/services/github-links";
import type {
  RepoActivityRead,
  RepoDeploymentSnapshot,
  RepoPullSnapshot,
} from "@/server/services/repo-activity";

import { githubAppCredentials, type GitHubAppCredentials } from "./config";

/** One attempt at delivering a webhook (`GET /app/hook/deliveries`). */
export type HookDelivery = {
  /** The attempt's id, for redelivering it. */
  id: number;
  /** `X-GitHub-Delivery`: the same for a delivery and its redeliveries. */
  guid: string;
  deliveredAt: Date;
  statusCode: number;
  event: string;
};

/** The GitHub API calls the App makes. An interface so tests can stub it. */
export interface GitHubAppClient {
  /** The App's failed webhook deliveries since `since`, newest first. */
  listFailedDeliveries(since: Date): Promise<HookDelivery[]>;
  /** Asks GitHub to deliver an attempt again (`POST …/attempts`). */
  redeliver(attemptId: number): Promise<void>;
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
  /**
   * An app repo's recent activity (T2.9): commits on `branch` since `since`, the open PRs with their
   * head commit's checks, and the latest deployment of each environment. `deployments` is null
   * when the App can't read them (no Deployments permission).
   */
  readRepoActivity(
    installationId: number,
    fullName: string,
    /** `branch` absent: the default branch. */
    options: { branch?: string | null; since: Date },
  ): Promise<RepoActivityRead>;
}

/** How many open PRs a sync reads the checks of (two calls each). */
const MAX_SYNCED_PULLS = 20;
/** How many environments a sync reads the latest status of (one call each). */
const MAX_SYNCED_ENVIRONMENTS = 10;

export function createGitHubAppClient({
  appId,
  privateKey,
}: GitHubAppCredentials): GitHubAppClient {
  // The webhook secret is unused here (the route verifies signatures), but the constructor wants one.
  const app = new App({ appId, privateKey, webhooks: { secret: "unused" } });
  return {
    async listFailedDeliveries(since) {
      const found: HookDelivery[] = [];
      let cursor: string | undefined;
      // Pages come newest first; stop at the first one older than `since`.
      for (let page = 0; page < 20; page++) {
        const { data, headers } = await app.octokit.request("GET /app/hook/deliveries", {
          per_page: 100,
          status: "failure",
          ...(cursor ? { cursor } : {}),
        });
        let older = false;
        for (const d of data) {
          const deliveredAt = new Date(d.delivered_at);
          if (deliveredAt < since) {
            older = true;
            break;
          }
          found.push({
            id: Number(d.id),
            guid: d.guid,
            deliveredAt,
            statusCode: d.status_code,
            event: d.event,
          });
        }
        cursor = /[?&]cursor=([^&>]+)[^>]*>;\s*rel="next"/.exec(headers.link ?? "")?.[1];
        if (older || !cursor || data.length === 0) break;
      }
      return found;
    },
    async redeliver(attemptId) {
      await app.octokit.request("POST /app/hook/deliveries/{delivery_id}/attempts", {
        delivery_id: attemptId,
      });
    },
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
    async readRepoActivity(installationId, fullName, { branch, since }) {
      const [owner, repo] = fullName.split("/");
      const octokit = await app.getInstallationOctokit(installationId);

      const { data: commits } = await octokit.request("GET /repos/{owner}/{repo}/commits", {
        owner,
        repo,
        ...(branch ? { sha: branch } : {}),
        since: since.toISOString(),
        per_page: 100,
      });
      const { data: pulls } = await octokit.request("GET /repos/{owner}/{repo}/pulls", {
        owner,
        repo,
        state: "open",
        sort: "updated",
        direction: "desc",
        per_page: 50,
      });

      const checksOf = async (sha: string): Promise<CheckSnapshot[]> => {
        const { data: runs } = await octokit.request(
          "GET /repos/{owner}/{repo}/commits/{ref}/check-runs",
          { owner, repo, ref: sha, filter: "latest", per_page: 100 },
        );
        const { data: combined } = await octokit.request(
          "GET /repos/{owner}/{repo}/commits/{ref}/status",
          { owner, repo, ref: sha, per_page: 100 },
        );
        return [
          ...runs.check_runs.map((run) => ({
            key: `run:${run.app?.id ?? ""}:${run.name}`,
            name: run.name,
            state: checkRunState(run.status, run.conclusion),
            eventAt: timestampOf(run.completed_at) ?? timestampOf(run.started_at),
          })),
          ...combined.statuses.map((s) => ({
            key: `status:${s.context}`,
            name: s.context,
            state: commitStatusState(s.state),
            eventAt: timestampOf(s.updated_at),
          })),
        ];
      };

      const pullSnapshots: RepoPullSnapshot[] = [];
      for (const [i, pr] of pulls.entries()) {
        pullSnapshots.push({
          number: pr.number,
          title: pr.title,
          url: pr.html_url,
          draft: pr.draft ?? false,
          headSha: pr.head.sha,
          headRef: pr.head.ref,
          authorLogin: pr.user?.login ?? null,
          openedAt: timestampOf(pr.created_at),
          eventAt: timestampOf(pr.updated_at),
          // The newest PRs only: older ones still show, with the CI their webhooks bring.
          checks: i < MAX_SYNCED_PULLS ? await checksOf(pr.head.sha) : [],
        });
      }

      return {
        fullName,
        commits: commits.map((c) => ({
          sha: c.sha,
          message: c.commit.message,
          authorName: c.commit.author?.name ?? null,
          authorLogin: c.author && "login" in c.author ? c.author.login : null,
          url: c.html_url,
          committedAt:
            timestampOf(c.commit.committer?.date) ?? timestampOf(c.commit.author?.date) ?? since,
        })),
        pulls: pullSnapshots,
        deployments: await readDeployments(),
      };

      async function readDeployments(): Promise<RepoDeploymentSnapshot[] | null> {
        let list;
        try {
          ({ data: list } = await octokit.request("GET /repos/{owner}/{repo}/deployments", {
            owner,
            repo,
            per_page: 50,
          }));
        } catch (error) {
          // 403: the App wasn't given the Deployments permission (docs/github-app.md).
          if ((error as { status?: number }).status === 403) return null;
          throw error;
        }
        // Newest first: the first one of each environment is its latest.
        const latest = new Map<string, (typeof list)[number]>();
        for (const d of list) if (!latest.has(d.environment)) latest.set(d.environment, d);
        const out: RepoDeploymentSnapshot[] = [];
        for (const d of [...latest.values()].slice(0, MAX_SYNCED_ENVIRONMENTS)) {
          const { data: statuses } = await octokit.request(
            "GET /repos/{owner}/{repo}/deployments/{deployment_id}/statuses",
            { owner, repo, deployment_id: Number(d.id), per_page: 1 },
          );
          const status = statuses[0];
          const deployedAt = timestampOf(d.created_at) ?? since;
          out.push({
            deploymentId: Number(d.id),
            environment: d.environment,
            sha: d.sha,
            ref: d.ref,
            deployedAt,
            // A deployment without statuses is waiting: GitHub shows it as pending.
            state: status?.state ?? "pending",
            description: status?.description || null,
            url: status?.environment_url || status?.target_url || null,
            logUrl: status?.log_url || null,
            statusAt: timestampOf(status?.created_at) ?? deployedAt,
          });
        }
        return out;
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
