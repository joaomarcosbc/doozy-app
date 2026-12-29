/**
 * An in-memory GitHub repo behind the REST routes `openBrainPullRequest` uses (T3.7), with GitHub's
 * quirks that matter: the Git Data API answers 409 on a repo without commits, the Contents API can
 * make the first commit, an existing ref or PR answers 422. Synthetic; no network.
 */
import type { GitHubRequest } from "@/server/github/brain-pr";

type Commit = { sha: string; tree: string; parents: string[]; message: string };
type Pull = {
  number: number;
  html_url: string;
  head: string;
  base: string;
  state: string;
  title: string;
  body: string;
};

export type FakeRepoOptions = {
  owner?: string;
  name?: string;
  defaultBranch?: string;
  /** Files on the default branch; none = an empty repo (no commit at all). */
  files?: Record<string, string>;
  /** Writes the App isn't allowed: every write answers 403 (as without Contents write). */
  readOnly?: boolean;
  /** Only opening PRs is refused (Contents write without Pull requests write). */
  noPullRequests?: boolean;
  /** Every request answers a rate-limited 403. */
  rateLimited?: boolean;
  /**
   * After the Contents API's first commit on an empty repo, this many Git Data calls still answer
   * 409 "Git Repository is empty" (GitHub catching up).
   */
  emptyLag?: number;
  /** The recursive tree is cut (too big): `truncated: true`. */
  truncatedTree?: boolean;
};

export class FakeGitHubRepo {
  readonly owner: string;
  readonly name: string;
  readonly defaultBranch: string;
  readonly trees = new Map<string, Map<string, string>>();
  readonly commits = new Map<string, Commit>();
  readonly refs = new Map<string, string>();
  readonly pulls: Pull[] = [];
  readonly calls: string[] = [];
  private seq = 0;

  constructor(private options: FakeRepoOptions = {}) {
    this.owner = options.owner ?? "acme";
    this.name = options.name ?? "novo-brain";
    this.defaultBranch = options.defaultBranch ?? "main";
    if (options.files && Object.keys(options.files).length > 0) {
      const tree = this.putTree(new Map(Object.entries(options.files)));
      this.refs.set(this.defaultBranch, this.putCommit(tree, [], "Initial commit"));
    }
  }

  get fullName() {
    return `${this.owner}/${this.name}`;
  }

  /** The files at a branch's tip. */
  filesAt(branch: string): Map<string, string> {
    const sha = this.refs.get(branch);
    if (!sha) return new Map();
    return this.trees.get(this.commits.get(sha)!.tree)!;
  }

  /** Closes a PR without merging (its branch stays). */
  closePull(number: number) {
    this.pulls.find((p) => p.number === number)!.state = "closed";
  }

  /** João pushes a commit on top of `branch` (which must exist). */
  pushCommit(branch: string, path: string, content: string, message: string) {
    const files = new Map(this.filesAt(branch));
    files.set(path, content);
    this.refs.set(branch, this.putCommit(this.putTree(files), [this.refs.get(branch)!], message));
  }

  /** A PR someone else opened from `head`, which must exist. */
  openPull(head: string, title: string, body: string) {
    const number = this.pulls.length + 1;
    this.pulls.push({
      number,
      html_url: `https://github.com/${this.fullName}/pull/${number}`,
      head,
      base: this.defaultBranch,
      state: "open",
      title,
      body,
    });
  }

  /** Creates `branch` at the default branch's tip. */
  branchOff(branch: string) {
    this.refs.set(branch, this.refs.get(this.defaultBranch)!);
  }

  private lag = 0;

  private nextSha(prefix: string) {
    return `${prefix}${String(++this.seq).padStart(39, "0")}`.slice(0, 40);
  }

  private putTree(files: Map<string, string>) {
    const sha = this.nextSha("t");
    this.trees.set(sha, files);
    return sha;
  }

  private putCommit(tree: string, parents: string[], message: string) {
    const sha = this.nextSha("c");
    this.commits.set(sha, { sha, tree, parents, message });
    return sha;
  }

  /** No commit yet, or (with `emptyLag`) GitHub's Git Data API not caught up with the first. */
  private get empty() {
    if (this.refs.size === 0) return true;
    if (this.lag > 0) {
      this.lag--;
      return true;
    }
    return false;
  }

  request: GitHubRequest = async (route, params = {}) => {
    this.calls.push(route);
    if (this.options.rateLimited) {
      throw fail(403, "API rate limit exceeded", { "x-ratelimit-remaining": "0" });
    }
    if (params.owner !== this.owner || params.repo !== this.name) throw fail(404, "Not Found");
    const [method] = route.split(" ");
    if (method !== "GET" && this.options.readOnly) {
      throw fail(403, "Resource not accessible by integration");
    }
    const data = this.handle(route, params);
    return { data };
  };

  private handle(route: string, p: Record<string, unknown>): unknown {
    switch (route) {
      case "GET /repos/{owner}/{repo}":
        return { full_name: this.fullName, default_branch: this.defaultBranch };
      case "GET /repos/{owner}/{repo}/pulls": {
        const head = String(p.head ?? "");
        return this.pulls
          .filter((pr) => pr.state === p.state && `${this.owner}:${pr.head}` === head)
          .map(({ number, html_url, title, body }) => ({ number, html_url, title, body }));
      }
      case "GET /repos/{owner}/{repo}/git/ref/{ref}": {
        if (this.empty) throw fail(409, "Git Repository is empty.");
        const sha = this.refs.get(String(p.ref).replace(/^heads\//, ""));
        if (!sha) throw fail(404, "Not Found");
        return { ref: `refs/${p.ref}`, object: { sha, type: "commit" } };
      }
      case "PUT /repos/{owner}/{repo}/contents/{path}": {
        const branch = String(p.branch ?? this.defaultBranch);
        const path = String(p.path);
        const files = new Map(this.filesAt(branch));
        if (files.has(path) && !p.sha) throw fail(422, '"sha" wasn\'t supplied.');
        files.set(path, Buffer.from(String(p.content), "base64").toString("utf8"));
        const tree = this.putTree(files);
        const parent = this.refs.get(branch);
        const sha = this.putCommit(tree, parent ? [parent] : [], String(p.message));
        if (this.refs.size === 0) this.lag = this.options.emptyLag ?? 0;
        this.refs.set(branch, sha);
        return { content: { path }, commit: { sha, tree: { sha: tree } } };
      }
      case "GET /repos/{owner}/{repo}/git/commits/{commit_sha}": {
        if (this.empty) throw fail(409, "Git Repository is empty.");
        const commit = this.commits.get(String(p.commit_sha));
        if (!commit) throw fail(404, "Not Found");
        return {
          sha: commit.sha,
          message: commit.message,
          tree: { sha: commit.tree },
          parents: commit.parents,
        };
      }
      case "GET /repos/{owner}/{repo}/git/trees/{tree_sha}": {
        if (this.empty) throw fail(409, "Git Repository is empty.");
        const tree = this.trees.get(String(p.tree_sha));
        if (!tree) throw fail(404, "Not Found");
        return {
          tree: [...tree.keys()].map((path) => ({ path, type: "blob" })),
          truncated: this.options.truncatedTree ?? false,
        };
      }
      case "POST /repos/{owner}/{repo}/git/trees": {
        if (this.empty) throw fail(409, "Git Repository is empty.");
        const base = this.trees.get(String(p.base_tree)) ?? new Map<string, string>();
        const files = new Map(base);
        for (const entry of p.tree as Array<{ path: string; content: string; mode: string }>) {
          if (entry.mode !== "100644") throw fail(422, "Invalid mode");
          files.set(entry.path, entry.content);
        }
        return { sha: this.putTree(files) };
      }
      case "POST /repos/{owner}/{repo}/git/commits": {
        if (this.empty) throw fail(409, "Git Repository is empty.");
        const parents = p.parents as string[];
        if (!this.trees.has(String(p.tree)) || parents.some((s) => !this.commits.has(s))) {
          throw fail(422, "Invalid tree or parent");
        }
        return { sha: this.putCommit(String(p.tree), parents, String(p.message)) };
      }
      case "POST /repos/{owner}/{repo}/git/refs": {
        if (this.empty) throw fail(409, "Git Repository is empty.");
        const branch = String(p.ref).replace(/^refs\/heads\//, "");
        if (this.refs.has(branch)) throw fail(422, "Reference already exists");
        this.refs.set(branch, String(p.sha));
        return { ref: p.ref, object: { sha: p.sha } };
      }
      case "PATCH /repos/{owner}/{repo}/git/refs/{ref}": {
        const branch = String(p.ref).replace(/^heads\//, "");
        if (!this.refs.has(branch)) throw fail(422, "Reference does not exist");
        if (p.force !== true) throw fail(422, "Update is not a fast forward");
        this.refs.set(branch, String(p.sha));
        return { ref: `refs/${p.ref}`, object: { sha: p.sha } };
      }
      case "POST /repos/{owner}/{repo}/pulls": {
        if (this.options.noPullRequests) {
          throw fail(403, "Resource not accessible by integration");
        }
        const head = String(p.head);
        if (!this.refs.has(head)) throw fail(422, "Validation Failed: head");
        if (this.pulls.some((pr) => pr.head === head && pr.state === "open")) {
          throw fail(422, `A pull request already exists for ${this.owner}:${head}.`);
        }
        const number = this.pulls.length + 1;
        const pull = {
          number,
          html_url: `https://github.com/${this.fullName}/pull/${number}`,
          head,
          base: String(p.base),
          state: "open",
          title: String(p.title),
          body: String(p.body),
        };
        this.pulls.push(pull);
        return pull;
      }
      default:
        throw new Error(`Fake GitHub: unexpected route ${route}`);
    }
  }
}

function fail(status: number, message: string, headers: Record<string, string> = {}) {
  return Object.assign(new Error(message), { status, response: { headers } });
}
