import "server-only";

import { App } from "@octokit/app";

import { MAX_ADRS } from "@/server/brain/health/adr";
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

import {
  openBrainPullRequest,
  type BrainPullRequestInput,
  type BrainPullRequestResult,
  type GitHubRequest,
} from "./brain-pr";
import { githubAppCredentials, type GitHubAppCredentials } from "./config";
import type { PullRequestDiff, PullRequestFile } from "@/server/review/diff";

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
    /**
     * `branch` absent: the default branch. `budgetMs`: the read's time limit (every request aborts
     * at it; the PRs' checks stop being read at half of it).
     */
    options: { branch?: string | null; since: Date; budgetMs?: number },
  ): Promise<RepoActivityRead>;
  /**
   * Opens the brain skeleton's PR on a repo without a brain (T3.7). The App's only write, and only
   * where João granted Contents and Pull requests write (docs/github-app.md).
   */
  openBrainPullRequest(
    installationId: number,
    fullName: string,
    input: BrainPullRequestInput,
  ): Promise<BrainPullRequestResult>;
  /**
   * For the health rules (T3.2), one GraphQL query on the default branch: whether each path is a
   * file, and the Markdown files of `adrDir` with their text (null when the folder isn't there).
   */
  readBrainHealth(
    installationId: number,
    fullName: string,
    options: { paths: string[]; adrDir: string },
  ): Promise<{ exists: boolean[]; adrs: Array<{ path: string; text: string }> | null }>;
  /**
   * The repo's branches (up to `MAX_BRANCH_PAGES` pages of 100) with their last commit's time, by
   * GraphQL (T3.2).
   */
  readBranches(installationId: number, fullName: string): Promise<BranchesRead>;
  /**
   * A PR with its changed files and their patches (T3.6, the criteria reviewer): at most
   * `MAX_PR_FILE_PAGES` pages of 100 files. Null when the PR doesn't exist (or the App can't see it).
   */
  readPullRequestDiff(
    installationId: number,
    fullName: string,
    number: number,
  ): Promise<PullRequestDiff | null>;
  /**
   * Comments on a PR (T3.6, the project's "comentar no PR" option), with a token for this repo
   * only and `pull_requests: write`. `no_permission`: the App wasn't given that permission.
   */
  commentOnPullRequest(
    installationId: number,
    fullName: string,
    number: number,
    body: string,
  ): Promise<PullRequestCommentResult>;
  /**
   * The repo's whole file tree at `ref` (a commit SHA), paths only, in one call to the Git trees
   * API (T3.4). GitHub cuts very large trees itself (`truncated`). `recursive: false` reads only the
   * top level, which is complete even when the recursive tree is cut.
   */
  readTree(
    installationId: number,
    fullName: string,
    ref: string,
    options?: { recursive?: boolean },
  ): Promise<TreeRead>;
}

export type PullRequestCommentResult =
  { status: "posted"; url: string } | { status: "no_permission" } | { status: "no_access" };

/** What `readTree` brings: every entry's path, kind and (blobs) size in bytes. */
export type TreeRead = {
  /** `mode` is Git's (`120000`: a symlink, never read as a file). */
  entries: Array<{ path: string; type: "blob" | "tree"; size: number | null; mode: string }>;
  /** GitHub left entries out: the tree is over its limits. */
  truncated: boolean;
};

/** Pages of 100 files a review reads (GitHub lists up to 3000). */
const MAX_PR_FILE_PAGES = 3;

/** What `readBranches` brings. `complete` is false when the repo has more branches than were read. */
export type BranchesRead = {
  defaultBranch: string | null;
  branches: Array<{ name: string; committedAt: Date }>;
  complete: boolean;
};

/** Pages of 100 branches a health read lists; more than that and the list is marked incomplete. */
export const MAX_BRANCH_PAGES = 3;

/** How many open PRs a sync reads the checks of (two calls each). */
const MAX_SYNCED_PULLS = 20;
/** Pages of 100 open PRs a sync reads; more than that and the list is marked incomplete. */
const MAX_PULL_PAGES = 3;
/** How many environments a sync reads the latest status of (one call each). */
const MAX_SYNCED_ENVIRONMENTS = 10;
/** Parallel requests for checks and deployment statuses. */
const CHECKS_CONCURRENCY = 4;
/** A repo read's default time limit. */
const READ_BUDGET_MS = 20_000;

/** `fn` over `items`, at most `limit` at a time, results in order. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>) {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/**
 * A 403 for a permission the App lacks, not a rate limit: GitHub answers rate limits with 403 too,
 * with `x-ratelimit-remaining: 0`, a `retry-after`, or "rate limit" in the message.
 */
export function isMissingPermission(error: unknown): boolean {
  const e = error as {
    status?: number;
    message?: string;
    response?: { headers?: Record<string, string | undefined> };
  };
  if (e?.status !== 403) return false;
  const headers = e.response?.headers ?? {};
  if (headers["x-ratelimit-remaining"] === "0" || headers["retry-after"]) return false;
  return !/rate limit/i.test(e.message ?? "");
}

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
    async openBrainPullRequest(installationId, fullName, input) {
      // A token for this one repo and only the permissions the PR needs: whatever the App was
      // granted, this write can't reach another repo. GitHub answers 422 both when the
      // installation lacks a requested permission ("The permissions requested are not granted…")
      // and when the repo left it ("…repository that does not exist or is not accessible…").
      let token: string;
      try {
        ({ token } = (await app.octokit.auth({
          type: "installation",
          installationId,
          repositoryNames: [fullName.split("/")[1]],
          permissions: { metadata: "read", contents: "write", pull_requests: "write" },
        })) as { token: string });
      } catch (error) {
        const { status, message = "" } = error as { status?: number; message?: string };
        if (status === 422 && /repositor/i.test(message)) return { status: "no_access" };
        if (status === 422 || isMissingPermission(error)) return { status: "no_permission" };
        throw error;
      }
      const Octokit = app.octokit.constructor as new (options: { auth: string }) => {
        request: unknown;
      };
      const octokit = new Octokit({ auth: token });
      return openBrainPullRequest(octokit.request as GitHubRequest, fullName, input);
    },
    async readPullRequestDiff(installationId, fullName, number) {
      const [owner, repo] = fullName.split("/");
      const octokit = await app.getInstallationOctokit(installationId);
      const request = { signal: AbortSignal.timeout(READ_BUDGET_MS) };
      let pr;
      try {
        ({ data: pr } = await octokit.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
          owner,
          repo,
          pull_number: number,
          request,
        }));
      } catch (error) {
        if ((error as { status?: number }).status === 404) return null;
        throw error;
      }
      const files: PullRequestFile[] = [];
      let filesComplete = false;
      for (let page = 1; page <= MAX_PR_FILE_PAGES; page++) {
        const { data } = await octokit.request(
          "GET /repos/{owner}/{repo}/pulls/{pull_number}/files",
          { owner, repo, pull_number: number, per_page: 100, page, request },
        );
        for (const f of data) {
          files.push({
            filename: f.filename,
            status: f.status,
            additions: f.additions,
            deletions: f.deletions,
            patch: f.patch ?? null,
          });
        }
        if (data.length < 100) {
          filesComplete = true;
          break;
        }
      }
      return {
        number: pr.number,
        state: pr.merged ? "merged" : pr.state === "closed" ? "closed" : "open",
        draft: pr.draft ?? false,
        headSha: pr.head.sha,
        headRepo: pr.head.repo?.full_name ?? null,
        authorAssociation: pr.author_association ?? null,
        url: pr.html_url,
        files,
        filesComplete,
      };
    },
    async commentOnPullRequest(installationId, fullName, number, body) {
      // As for the brain skeleton (T3.7): a token for this repo only, with only the permission
      // the comment needs, whatever else the App was granted. 422: not granted, or not reachable.
      let token: string;
      try {
        ({ token } = (await app.octokit.auth({
          type: "installation",
          installationId,
          repositoryNames: [fullName.split("/")[1]],
          permissions: { metadata: "read", pull_requests: "write" },
        })) as { token: string });
      } catch (error) {
        const { status, message = "" } = error as { status?: number; message?: string };
        if (status === 422 && /repositor/i.test(message)) return { status: "no_access" };
        if (status === 422 || isMissingPermission(error)) return { status: "no_permission" };
        throw error;
      }
      const Octokit = app.octokit.constructor as new (options: { auth: string }) => {
        request: GitHubRequest;
      };
      const [owner, repo] = fullName.split("/");
      try {
        // PR comments are issue comments (the conversation tab).
        const { data } = await new Octokit({ auth: token }).request(
          "POST /repos/{owner}/{repo}/issues/{issue_number}/comments",
          { owner, repo, issue_number: number, body },
        );
        return { status: "posted", url: String((data as { html_url?: unknown }).html_url ?? "") };
      } catch (error) {
        if (isMissingPermission(error)) return { status: "no_permission" };
        if ((error as { status?: number }).status === 404) return { status: "no_access" };
        throw error;
      }
    },
    async readRepoActivity(installationId, fullName, { branch, since, budgetMs = READ_BUDGET_MS }) {
      const [owner, repo] = fullName.split("/");
      const octokit = await app.getInstallationOctokit(installationId);
      // The time budget: every request aborts at the hard limit; the optional checks stop being
      // read at the soft one, so a slow GitHub still leaves time for the deployments.
      const started = Date.now();
      const request = { signal: AbortSignal.timeout(budgetMs) };
      const softDeadline = started + budgetMs / 2;

      const { data: commits } = await octokit.request("GET /repos/{owner}/{repo}/commits", {
        owner,
        repo,
        ...(branch ? { sha: branch } : {}),
        since: since.toISOString(),
        per_page: 100,
        request,
      });

      // Every open PR, up to the cap; a full last page means there may be more.
      const pulls: Array<{
        number: number;
        title: string;
        html_url: string;
        draft?: boolean;
        head: { sha: string; ref: string };
        user: { login: string } | null;
        created_at: string;
        updated_at: string;
      }> = [];
      let pullsComplete = false;
      for (let page = 1; page <= MAX_PULL_PAGES; page++) {
        const { data } = await octokit.request("GET /repos/{owner}/{repo}/pulls", {
          owner,
          repo,
          state: "open",
          sort: "updated",
          direction: "desc",
          per_page: 100,
          page,
          request,
        });
        pulls.push(...data);
        if (data.length < 100) {
          pullsComplete = true;
          break;
        }
      }

      const checksOf = async (sha: string): Promise<CheckSnapshot[]> => {
        if (Date.now() > softDeadline) return []; // the webhooks bring the rest
        const [{ data: runs }, { data: combined }] = await Promise.all([
          octokit.request("GET /repos/{owner}/{repo}/commits/{ref}/check-runs", {
            owner,
            repo,
            ref: sha,
            filter: "latest",
            per_page: 100,
            request,
          }),
          octokit.request("GET /repos/{owner}/{repo}/commits/{ref}/status", {
            owner,
            repo,
            ref: sha,
            per_page: 100,
            request,
          }),
        ]);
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

      // The newest PRs' checks only, a few at a time: older ones still show, with the CI their
      // webhooks bring.
      const checks = await mapLimit(pulls.slice(0, MAX_SYNCED_PULLS), CHECKS_CONCURRENCY, (pr) =>
        checksOf(pr.head.sha),
      );
      const pullSnapshots: RepoPullSnapshot[] = pulls.map((pr, i) => ({
        number: pr.number,
        title: pr.title,
        url: pr.html_url,
        draft: pr.draft ?? false,
        headSha: pr.head.sha,
        headRef: pr.head.ref,
        authorLogin: pr.user?.login ?? null,
        openedAt: timestampOf(pr.created_at),
        eventAt: timestampOf(pr.updated_at),
        checks: checks[i] ?? [],
      }));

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
        pullsComplete,
        deployments: await readDeployments(),
      };

      async function readDeployments(): Promise<RepoDeploymentSnapshot[] | null> {
        let list;
        try {
          ({ data: list } = await octokit.request("GET /repos/{owner}/{repo}/deployments", {
            owner,
            repo,
            per_page: 50,
            request,
          }));
        } catch (error) {
          // A 403 that isn't a rate limit: the App wasn't given the Deployments permission
          // (docs/github-app.md). A rate limit fails the sync like any other error.
          if (isMissingPermission(error)) return null;
          throw error;
        }
        // Newest first: the first one of each environment is its latest.
        const latest = new Map<string, (typeof list)[number]>();
        for (const d of list) if (!latest.has(d.environment)) latest.set(d.environment, d);
        const environments = [...latest.values()].slice(0, MAX_SYNCED_ENVIRONMENTS);
        const statuses = await mapLimit(environments, CHECKS_CONCURRENCY, async (d) => {
          const { data } = await octokit.request(
            "GET /repos/{owner}/{repo}/deployments/{deployment_id}/statuses",
            { owner, repo, deployment_id: Number(d.id), per_page: 1, request },
          );
          return data[0];
        });
        const out: RepoDeploymentSnapshot[] = [];
        for (const [i, d] of environments.entries()) {
          const status = statuses[i];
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
    async readBrainHealth(installationId, fullName, { paths, adrDir }) {
      const [owner, name] = fullName.split("/");
      const octokit = await app.getInstallationOctokit(installationId);
      // `HEAD:<path>` is the path on the default branch; each file is an aliased `object`. GraphQL
      // can't filter a tree's entries, so every blob of the ADR folder comes with its text: the
      // folder holds only ADRs (small Markdown files) by the brain pattern, and only the first
      // `MAX_ADRS` Markdown files are kept, as headers.
      const vars: Record<string, string> = { owner, name, adr: `HEAD:${adrDir}` };
      const fields = paths.map((path, i) => {
        vars[`p${i}`] = `HEAD:${path}`;
        return `f${i}: object(expression: $p${i}) { __typename }`;
      });
      const declared = paths.map((_, i) => `, $p${i}: String!`).join("");
      const data = await octokit.graphql<{
        repository: Record<string, { __typename: string } | null> & {
          adrs: {
            __typename: string;
            entries?: Array<{
              name: string;
              path: string;
              type: string;
              object: { text?: string | null } | null;
            }>;
          } | null;
        };
      }>(
        `query($owner: String!, $name: String!, $adr: String!${declared}) {
          repository(owner: $owner, name: $name) {
            ${fields.join("\n")}
            adrs: object(expression: $adr) {
              __typename
              ... on Tree { entries { name path type object { ... on Blob { text } } } }
            }
          }
        }`,
        vars,
      );
      const repo = data.repository;
      const tree = repo.adrs?.__typename === "Tree" ? (repo.adrs.entries ?? []) : null;
      return {
        exists: paths.map((_, i) => repo[`f${i}`]?.__typename === "Blob"),
        adrs: tree
          ? tree
              .filter((e) => e.type === "blob" && typeof e.object?.text === "string")
              .slice(0, MAX_ADRS)
              .map((e) => ({ path: e.path, text: e.object!.text! }))
          : null,
      };
    },
    async readBranches(installationId, fullName) {
      const [owner, name] = fullName.split("/");
      const octokit = await app.getInstallationOctokit(installationId);
      type Page = {
        repository: {
          defaultBranchRef: { name: string } | null;
          refs: {
            totalCount: number;
            pageInfo: { hasNextPage: boolean; endCursor: string | null };
            nodes: Array<{ name: string; target: { committedDate?: string } | null }>;
          };
        };
      };
      // GitHub orders refs by commit date only under refs/tags/ (`RefOrderField.TAG_COMMIT_DATE`),
      // so branches can't be asked stalest first: read pages of 100, up to `MAX_BRANCH_PAGES`.
      let defaultBranch: string | null = null;
      let after: string | null = null;
      let complete = false;
      const branches: BranchesRead["branches"] = [];
      for (let page = 0; page < MAX_BRANCH_PAGES; page++) {
        const data: Page = await octokit.graphql<Page>(
          `query($owner: String!, $name: String!, $after: String) {
            repository(owner: $owner, name: $name) {
              defaultBranchRef { name }
              refs(refPrefix: "refs/heads/", first: 100, after: $after) {
                totalCount
                pageInfo { hasNextPage endCursor }
                nodes { name target { ... on Commit { committedDate } } }
              }
            }
          }`,
          { owner, name, after },
        );
        const { defaultBranchRef, refs } = data.repository;
        defaultBranch = defaultBranchRef?.name ?? null;
        for (const n of refs.nodes) {
          const at = timestampOf(n.target?.committedDate);
          if (at) branches.push({ name: n.name, committedAt: at });
        }
        if (!refs.pageInfo.hasNextPage || !refs.pageInfo.endCursor) {
          complete = true;
          break;
        }
        after = refs.pageInfo.endCursor;
      }
      return { defaultBranch, branches, complete };
    },
    async readTree(installationId, fullName, ref, { recursive = true } = {}) {
      const [owner, repo] = fullName.split("/");
      const octokit = await app.getInstallationOctokit(installationId);
      const { data } = await octokit.request("GET /repos/{owner}/{repo}/git/trees/{tree_sha}", {
        owner,
        repo,
        tree_sha: ref,
        // Any value turns recursion on, so leave the parameter out for the top level.
        ...(recursive ? { recursive: "1" } : {}),
      });
      return {
        // Submodules (`commit`) aren't this repo's files.
        entries: data.tree.flatMap((e) =>
          e.path && (e.type === "blob" || e.type === "tree")
            ? [
                {
                  path: e.path,
                  type: e.type as "blob" | "tree",
                  size: typeof e.size === "number" ? e.size : null,
                  mode: e.mode ?? "",
                },
              ]
            : [],
        ),
        truncated: data.truncated,
      };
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
