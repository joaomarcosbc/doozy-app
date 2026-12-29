import type { SkeletonFile } from "@/server/brain/templates";

/**
 * Opening the brain skeleton's pull request (T3.7) over GitHub's REST API. Written against a bare
 * `request` function (Octokit's, in production) so tests run it on an in-memory fake GitHub.
 *
 * GitHub's Git Data API answers `409 Git Repository is empty` on a repo without commits, so an
 * empty repo first gets a placeholder README through the Contents API (which can create the first
 * commit on the default branch); the skeleton then goes on a branch, in one commit, and the PR
 * replaces the placeholder. Needs Contents and Pull requests write (docs/github-app.md).
 */

/** `octokit.request`, untyped. */
export type GitHubRequest = (
  route: string,
  params?: Record<string, unknown>,
) => Promise<{ data: unknown }>;

/** The branch the skeleton is pushed to. One per repo: a second run finds it. */
export const BRAIN_BRANCH = "doozy/brain-skeleton";

export interface BrainPullRequestInput {
  /** The skeleton's files, committed together on `BRAIN_BRANCH`. */
  files: SkeletonFile[];
  /** Committed alone on the default branch when the repo has no commit yet. */
  initialFile: SkeletonFile;
  /** Paths whose presence on the default branch means there's a brain already. */
  blockers: readonly string[];
  initialMessage: string;
  commitMessage: string;
  title: string;
  body: string;
}

export type BrainPullRequestResult =
  /** `opened` now, or `existing`: an open PR from `BRAIN_BRANCH` was already there. */
  | { status: "opened" | "existing"; number: number; url: string; baseBranch: string }
  /** The default branch already holds some of the brain's files. */
  | { status: "has_brain"; found: string[] }
  /** The App can read the repo but not write to it (or open PRs). */
  | { status: "no_permission" };

type Pull = { number: number; html_url: string };

class NoPermission extends Error {}

const statusOf = (error: unknown) => (error as { status?: number })?.status;

/** A 403 that isn't a rate limit, or a 404 on a write the App could read: no write permission. */
function isWriteRefusal(error: unknown): boolean {
  const status = statusOf(error);
  if (status === 404) return true;
  if (status !== 403) return false;
  const e = error as { message?: string; response?: { headers?: Record<string, string> } };
  const headers = e.response?.headers ?? {};
  if (headers["x-ratelimit-remaining"] === "0" || headers["retry-after"]) return false;
  return !/rate limit/i.test(e.message ?? "");
}

export async function openBrainPullRequest(
  request: GitHubRequest,
  fullName: string,
  input: BrainPullRequestInput,
): Promise<BrainPullRequestResult> {
  const [owner, repo] = fullName.split("/");
  const at = { owner, repo };
  const write = async <T>(route: string, params: Record<string, unknown>) => {
    try {
      return (await request(route, { ...at, ...params })).data as T;
    } catch (error) {
      if (isWriteRefusal(error)) throw new NoPermission();
      throw error;
    }
  };
  const read = async <T>(route: string, params: Record<string, unknown> = {}) =>
    (await request(route, { ...at, ...params })).data as T;

  /** The tip of a branch; null when the repo is empty (409) or the branch doesn't exist (404). */
  const tipOf = async (branch: string): Promise<string | null> => {
    try {
      const ref = await read<{ object: { sha: string } }>(
        "GET /repos/{owner}/{repo}/git/ref/{ref}",
        { ref: `heads/${branch}` },
      );
      return ref.object.sha;
    } catch (error) {
      if (statusOf(error) === 404 || statusOf(error) === 409) return null;
      throw error;
    }
  };
  const openPull = async (): Promise<Pull | null> => {
    const pulls = await read<Pull[]>("GET /repos/{owner}/{repo}/pulls", {
      state: "open",
      head: `${owner}:${BRAIN_BRANCH}`,
      per_page: 1,
    });
    return pulls[0] ?? null;
  };

  const meta = await read<{ default_branch: string }>("GET /repos/{owner}/{repo}");
  const baseBranch = meta.default_branch;
  const existing = await openPull();
  if (existing) return pullResult("existing", existing, baseBranch);

  try {
    let base = await tipOf(baseBranch);
    let baseTree: string;
    if (base === null) {
      // No commit yet: the Contents API makes the first one, on the default branch.
      try {
        const created = await write<{ commit: { sha: string; tree: { sha: string } } }>(
          "PUT /repos/{owner}/{repo}/contents/{path}",
          {
            path: input.initialFile.path,
            message: input.initialMessage,
            content: Buffer.from(input.initialFile.content, "utf8").toString("base64"),
          },
        );
        base = created.commit.sha;
        baseTree = created.commit.tree.sha;
      } catch (error) {
        // Someone (a second click) made the first commit meanwhile: build on it.
        if (statusOf(error) !== 409 && statusOf(error) !== 422) throw error;
        base = await tipOf(baseBranch);
        if (base === null) throw error;
        baseTree = (await commitOf(base)).tree.sha;
      }
    } else {
      baseTree = (await commitOf(base)).tree.sha;
    }

    const tree = await read<{ tree: Array<{ path: string; type: string }>; truncated: boolean }>(
      "GET /repos/{owner}/{repo}/git/trees/{tree_sha}",
      { tree_sha: baseTree, recursive: "1" },
    );
    const present = new Set(tree.tree.filter((e) => e.type === "blob").map((e) => e.path));
    const found = input.blockers.filter((path) => present.has(path));
    if (found.length > 0) return { status: "has_brain", found };

    const newTree = await write<{ sha: string }>("POST /repos/{owner}/{repo}/git/trees", {
      base_tree: baseTree,
      tree: input.files.map((f) => ({
        path: f.path,
        mode: "100644",
        type: "blob",
        content: f.content,
      })),
    });
    const commit = await write<{ sha: string }>("POST /repos/{owner}/{repo}/git/commits", {
      message: input.commitMessage,
      tree: newTree.sha,
      parents: [base],
    });
    try {
      await write("POST /repos/{owner}/{repo}/git/refs", {
        ref: `refs/heads/${BRAIN_BRANCH}`,
        sha: commit.sha,
      });
    } catch (error) {
      // The branch is left from a closed PR (or a second click): point it at the new commit.
      if (statusOf(error) !== 422) throw error;
      await write("PATCH /repos/{owner}/{repo}/git/refs/{ref}", {
        ref: `heads/${BRAIN_BRANCH}`,
        sha: commit.sha,
        force: true,
      });
    }
    try {
      const pull = await write<Pull>("POST /repos/{owner}/{repo}/pulls", {
        title: input.title,
        head: BRAIN_BRANCH,
        base: baseBranch,
        body: input.body,
      });
      return pullResult("opened", pull, baseBranch);
    } catch (error) {
      // "A pull request already exists": a second click opened it first.
      if (statusOf(error) !== 422) throw error;
      const raced = await openPull();
      if (!raced) throw error;
      return pullResult("existing", raced, baseBranch);
    }
  } catch (error) {
    if (error instanceof NoPermission) return { status: "no_permission" };
    throw error;
  }

  async function commitOf(sha: string) {
    return read<{ tree: { sha: string } }>("GET /repos/{owner}/{repo}/git/commits/{commit_sha}", {
      commit_sha: sha,
    });
  }
}

function pullResult(
  status: "opened" | "existing",
  pull: Pull,
  baseBranch: string,
): BrainPullRequestResult {
  return { status, number: pull.number, url: pull.html_url, baseBranch };
}
