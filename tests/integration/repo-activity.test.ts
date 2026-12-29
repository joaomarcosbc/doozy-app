import { sign } from "@octokit/webhooks-methods";
import { and, eq, sql } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Actor } from "@/server/auth/actor";
import {
  activity,
  commitChecks,
  projects,
  repoCommits,
  repoDeployments,
  repoPullRequests,
  repoSyncs,
} from "@/server/db/schema";
import { saveProjectLink } from "@/server/github/brain-files";
import type { GitHubAppClient } from "@/server/github/client";
import { syncLinkedRepos, syncRepoActivity } from "@/server/github/repo-sync";
import { handleGitHubWebhook } from "@/server/github/webhook";
import { syncGitHubInstallations, type InstallationSnapshot } from "@/server/services/github";
import { todayISO } from "@/lib/dates";
import { updateProjectLink } from "@/server/services/project-link";
import { createProject } from "@/server/services/projects";
import {
  commitWindowStart,
  FAILED_SYNC_COOLDOWN_MS,
  getRepoActivity,
  SYNC_INTERVAL_MS,
  type RepoActivityRead,
} from "@/server/services/repo-activity";
import { createTask } from "@/server/services/tasks";

import { setupTestDb } from "../helpers/db";

// T2.9: the app repo's activity (RF-30) from webhooks and from the API sync, with a stub client.
// Synthetic repos and payloads only.

const testDb = setupTestDb();
const SECRET = "test-webhook-secret";
const JOAO: Actor = { type: "user", id: "u-joao", name: "João" };
const svc = () => ({ db: testDb.db, actor: JOAO });
const DAY = 86_400_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

let deliveries = 0;
async function deliver(event: string, payload: unknown) {
  const body = JSON.stringify(payload);
  const headers = new Headers({
    "content-type": "application/json",
    "x-github-event": event,
    "x-github-delivery": `repo-${++deliveries}`,
    "x-hub-signature-256": await sign(SECRET, body),
  });
  const res = await handleGitHubWebhook(
    new Request("http://localhost/api/github/webhook", { method: "POST", headers, body }),
    { db: () => testDb.db, secret: () => SECRET, client: () => null },
  );
  expect(res.status).toBe(200);
  return (await res.json()) as { handled: string };
}

let n = 0;
let installation = 7000;
const installed: InstallationSnapshot[] = [];
/** A project whose app repo is `Exemplo/<key>-App` (GitHub's spelling), installed for the App. */
async function appProject(opts: { link?: boolean } = {}) {
  const key = `RA${String.fromCharCode(65 + Math.floor(n / 26))}${String.fromCharCode(65 + (n++ % 26))}`;
  const project = await createProject(svc(), { key, name: `Repo ${key}` });
  const repo = `Exemplo/${key.toLowerCase()}-App`;
  const installationId = ++installation;
  // The sync replaces the stored installations: keep every earlier one.
  installed.push({
    installationId,
    accountLogin: "Exemplo",
    accountType: "Organization",
    repositorySelection: "selected",
    suspendedAt: null,
    repos: [{ id: installationId, fullName: repo, private: true, defaultBranch: "main" }],
  });
  await syncGitHubInstallations(svc(), installed);
  if (opts.link !== false) {
    await testDb.db.update(projects).set({ appRepo: repo }).where(eq(projects.id, project.id));
  }
  return { key, id: project.id, repo, installationId };
}

const repository = (repo: string) => ({
  full_name: repo,
  html_url: `https://github.com/${repo}`,
  default_branch: "main",
});

const push = (
  repo: string,
  commits: Array<{ sha: string; message: string; at?: string }>,
  ref = "refs/heads/main",
) => ({
  ref,
  after: commits.at(-1)?.sha ?? "0".repeat(40),
  commits: commits.map((c) => ({
    id: c.sha,
    message: c.message,
    url: `https://github.com/${repo}/commit/${c.sha}`,
    timestamp: c.at ?? new Date().toISOString(),
    author: { name: "João", username: "joao" },
    added: [],
    modified: [],
  })),
  repository: repository(repo),
});

const pull = (
  repo: string,
  number: number,
  o: {
    action?: string;
    state?: string;
    merged?: boolean;
    sha?: string;
    updatedAt?: string;
    title?: string;
    closedAt?: string;
  } = {},
) => ({
  action: o.action ?? "opened",
  number,
  pull_request: {
    number,
    html_url: `https://github.com/${repo}/pull/${number}`,
    title: o.title ?? `PR ${number}`,
    body: null,
    state: o.state ?? "open",
    merged: o.merged ?? false,
    draft: false,
    created_at: ago(DAY),
    updated_at: o.updatedAt ?? new Date().toISOString(),
    closed_at: o.closedAt ?? (o.state === "closed" ? new Date().toISOString() : null),
    head: { ref: `feature-${number}`, sha: o.sha ?? `${number}`.padStart(40, "a") },
    base: { ref: "main" },
    user: { login: "joao" },
  },
  repository: repository(repo),
});

const deploymentStatus = (
  repo: string,
  o: { id: number; state: string; environment?: string; at?: string },
) => ({
  action: "created",
  deployment_status: {
    state: o.state,
    description: "Deploy",
    environment_url: `https://${o.id}.example.app`,
    target_url: "https://vercel.example/logs",
    log_url: "https://vercel.example/logs",
    created_at: o.at ?? new Date().toISOString(),
  },
  deployment: {
    id: o.id,
    sha: "d".repeat(40),
    ref: "main",
    environment: o.environment ?? "Production",
    created_at: o.at ?? new Date().toISOString(),
  },
  repository: repository(repo),
});

describe("webhooks fill the repo panel", () => {
  it("push: stores the default branch's commits of an app repo, nothing else", async () => {
    const p = await appProject();
    const brainOnly = await appProject({ link: false });
    await testDb.db
      .update(projects)
      .set({ brainRepo: brainOnly.repo })
      .where(eq(projects.id, brainOnly.id));

    const c1 = "1".repeat(40);
    const c2 = "2".repeat(40);
    await deliver(
      "push",
      push(p.repo, [
        { sha: c1, message: "Primeiro commit\n\ncorpo longo", at: ago(2 * DAY) },
        { sha: c2, message: "Segundo commit" },
      ]),
    );
    await deliver(
      "push",
      push(p.repo, [{ sha: "3".repeat(40), message: "Na branch" }], "refs/heads/feature"),
    );
    await deliver("push", push(brainOnly.repo, [{ sha: "4".repeat(40), message: "No brain" }]));
    // A redelivered push (new delivery id, same commits) doesn't duplicate.
    await deliver("push", push(p.repo, [{ sha: c2, message: "Segundo commit" }]));

    const data = await getRepoActivity(svc(), p.key);
    expect(data.repo).toBe(p.repo);
    expect(data.commits.map((c) => [c.sha, c.message, c.authorLogin])).toEqual([
      [c2, "Segundo commit", "joao"],
      [c1, "Primeiro commit", "joao"],
    ]);
    const brain = await testDb.db
      .select()
      .from(repoCommits)
      .where(eq(repoCommits.repo, brainOnly.repo.toLowerCase()));
    expect(brain).toEqual([]);
  });

  it("pull_request: open PRs with their CI and cards; closed and merged ones leave the panel", async () => {
    const p = await appProject();
    const card = await createTask(svc(), { project: p.key, title: "Cartão citado" });
    const sha = "b".repeat(40);
    await deliver(
      "pull_request",
      pull(p.repo, 1, { sha, title: `${p.key}-${card.number} Faz a coisa` }),
    );
    await deliver("pull_request", pull(p.repo, 2, { title: "Sem cartão" }));
    await deliver("check_run", {
      action: "completed",
      check_run: {
        id: 1,
        name: "ci",
        status: "completed",
        conclusion: "success",
        head_sha: sha,
        completed_at: new Date().toISOString(),
        app: { id: 15368 },
      },
      repository: repository(p.repo),
    });

    let data = await getRepoActivity(svc(), p.key);
    expect(data.pulls.map((pr) => [pr.number, pr.ci, pr.cards])).toEqual([
      [2, null, []],
      [1, "success", [`${p.key}-${card.number}`]],
    ]);

    await deliver(
      "pull_request",
      pull(p.repo, 1, { action: "closed", state: "closed", merged: true, sha }),
    );
    // A late delivery of an older state doesn't reopen it.
    await deliver(
      "pull_request",
      pull(p.repo, 1, { action: "synchronize", sha, updatedAt: ago(DAY) }),
    );
    // Nor does a newer one: a merge is final.
    await deliver("pull_request", pull(p.repo, 1, { action: "edited", sha }));
    await deliver("pull_request", pull(p.repo, 2, { action: "closed", state: "closed" }));

    data = await getRepoActivity(svc(), p.key);
    expect(data.pulls).toEqual([]);
    const rows = await testDb.db
      .select({ number: repoPullRequests.number, state: repoPullRequests.state })
      .from(repoPullRequests)
      .where(eq(repoPullRequests.repo, p.repo.toLowerCase()))
      .orderBy(repoPullRequests.number);
    expect(rows).toEqual([
      { number: 1, state: "merged" },
      { number: 2, state: "closed" },
    ]);
  });

  it("deployment_status: the latest deployment per environment", async () => {
    const p = await appProject();
    expect(
      (
        await deliver(
          "deployment_status",
          deploymentStatus(p.repo, { id: 10, state: "in_progress", at: ago(60_000) }),
        )
      ).handled,
    ).toBe("deployment_status.in_progress");
    await deliver("deployment_status", deploymentStatus(p.repo, { id: 10, state: "success" }));
    // A newer deployment replaces it; then GitHub marks the old one inactive, which changes nothing.
    await deliver("deployment_status", deploymentStatus(p.repo, { id: 11, state: "success" }));
    await deliver("deployment_status", deploymentStatus(p.repo, { id: 10, state: "inactive" }));
    // An older status of the same deployment, delivered late, changes nothing either.
    await deliver(
      "deployment_status",
      deploymentStatus(p.repo, { id: 11, state: "in_progress", at: ago(DAY) }),
    );
    await deliver(
      "deployment_status",
      deploymentStatus(p.repo, { id: 12, state: "failure", environment: "Preview" }),
    );

    const data = await getRepoActivity(svc(), p.key);
    expect(data.deployments.map((d) => [d.environment, d.deploymentId, d.state, d.url])).toEqual([
      ["Preview", 12, "failure", "https://12.example.app"],
      ["Production", 11, "success", "https://11.example.app"],
    ]);

    const other = await deliver(
      "deployment_status",
      deploymentStatus("exemplo/ninguem", { id: 1, state: "success" }),
    );
    expect(other.handled).toBe("deployment_status.unlinked_repo");
  });
});

describe("retention", () => {
  it("prunes commits after 30 days and closed PRs after 10; the panel shows 7 days", async () => {
    const p = await appProject();
    const key = p.repo.toLowerCase();
    await testDb.db.insert(repoCommits).values([
      {
        repo: key,
        sha: "old",
        message: "velho",
        url: "u",
        committedAt: new Date(Date.now() - 31 * DAY),
      },
      {
        repo: key,
        sha: "mid",
        message: "de 10 dias",
        url: "u",
        committedAt: new Date(Date.now() - 10 * DAY),
      },
    ]);
    await testDb.db.insert(repoPullRequests).values([
      {
        repo: key,
        number: 90,
        title: "fechado há muito",
        url: "u",
        state: "closed",
        closedAt: new Date(Date.now() - 11 * DAY),
      },
      {
        repo: key,
        number: 91,
        title: "fechado ontem",
        url: "u",
        state: "merged",
        closedAt: new Date(Date.now() - DAY),
      },
      {
        repo: key,
        number: 92,
        title: "aberto antigo",
        url: "u",
        state: "open",
        headSha: "c".repeat(40),
        eventAt: new Date(Date.now() - 60 * DAY),
      },
    ]);
    // An open PR's head checks outlive the 30 days of checks (stored with the repo in lowercase).
    await testDb.db.insert(commitChecks).values([
      {
        repo: key,
        sha: "c".repeat(40),
        key: "status:ci",
        name: "ci",
        state: "success",
        updatedAt: new Date(Date.now() - 40 * DAY),
      },
      {
        repo: key,
        sha: "e".repeat(40),
        key: "status:ci",
        name: "ci",
        state: "success",
        updatedAt: new Date(Date.now() - 40 * DAY),
      },
    ]);

    await deliver("push", push(p.repo, [{ sha: "5".repeat(40), message: "Novo" }]));
    await deliver("status", {
      sha: "f".repeat(40),
      state: "success",
      context: "ci",
      updated_at: new Date().toISOString(),
      repository: repository(p.repo),
    });

    const commits = await testDb.db
      .select({ sha: repoCommits.sha })
      .from(repoCommits)
      .where(eq(repoCommits.repo, key))
      .orderBy(repoCommits.sha);
    expect(commits.map((c) => c.sha)).toEqual(["5".repeat(40), "mid"]);
    expect((await getRepoActivity(svc(), p.key)).commits.map((c) => c.sha)).toEqual([
      "5".repeat(40),
    ]);

    await deliver("pull_request", pull(p.repo, 93));
    const pulls = await testDb.db
      .select({ number: repoPullRequests.number })
      .from(repoPullRequests)
      .where(eq(repoPullRequests.repo, key))
      .orderBy(repoPullRequests.number);
    expect(pulls.map((r) => r.number)).toEqual([91, 92, 93]);

    const checks = await testDb.db
      .select({ sha: commitChecks.sha })
      .from(commitChecks)
      .where(eq(commitChecks.repo, key))
      .orderBy(commitChecks.sha);
    expect(checks.map((c) => c.sha)).toEqual(["c".repeat(40), "f".repeat(40)]);
  });
});

/** A stub GitHub that answers `read` and counts the calls. */
function stub(read: (fullName: string) => RepoActivityRead | Promise<RepoActivityRead>) {
  const calls: Array<{
    installationId: number;
    fullName: string;
    branch?: string | null;
    since: Date;
  }> = [];
  const client: Pick<GitHubAppClient, "readRepoActivity"> = {
    async readRepoActivity(installationId, fullName, options) {
      calls.push({ installationId, fullName, ...options });
      return read(fullName);
    },
  };
  return { client, calls };
}

const snapshotOf = (fullName: string, extra: Partial<RepoActivityRead> = {}): RepoActivityRead => ({
  fullName,
  commits: [
    {
      sha: "9".repeat(40),
      message: "Commit do sync\n\ncorpo",
      authorName: "João",
      authorLogin: "joao",
      url: `https://github.com/${fullName}/commit/${"9".repeat(40)}`,
      committedAt: new Date(Date.now() - DAY),
    },
  ],
  pulls: [
    {
      number: 7,
      title: "PR do sync",
      url: `https://github.com/${fullName}/pull/7`,
      draft: true,
      headSha: "7".repeat(40),
      headRef: "t2.9-repo",
      authorLogin: "joao",
      openedAt: new Date(Date.now() - DAY),
      eventAt: new Date(Date.now() - 60_000),
      checks: [{ key: "run:1:ci", name: "ci", state: "pending", eventAt: new Date() }],
    },
  ],
  pullsComplete: true,
  deployments: [
    {
      deploymentId: 99,
      environment: "Production",
      sha: "9".repeat(40),
      ref: "main",
      state: "success",
      description: null,
      url: "https://doozy.example.app",
      logUrl: null,
      deployedAt: new Date(Date.now() - DAY),
      statusAt: new Date(Date.now() - DAY),
    },
  ],
  ...extra,
});

describe("syncRepoActivity", () => {
  afterEach(() => vi.useRealTimers());

  it("reads the repo through the client, stores it, and records the sync", async () => {
    const p = await appProject();
    // Open before the sync, missing from it: closed in the meantime (a missed webhook).
    await testDb.db.insert(repoPullRequests).values({
      repo: p.repo.toLowerCase(),
      number: 3,
      title: "fechado sem webhook",
      url: "u",
      state: "open",
      updatedAt: new Date(Date.now() - 60_000),
    });
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const { client, calls } = stub((fullName) => snapshotOf(fullName));
    expect(await syncRepoActivity(svc(), p.key, client)).toEqual({
      status: "synced",
      commits: 1,
      pulls: 1,
      deployments: 1,
    });
    expect(info).toHaveBeenCalledOnce();
    info.mockRestore();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      installationId: p.installationId,
      fullName: p.repo,
      branch: "main",
    });
    // Today and the 6 days before it, from midnight in São Paulo.
    expect(calls[0].since).toEqual(commitWindowStart());
    expect(todayISO(calls[0].since)).toBe(todayISO(new Date(Date.now() - 6 * DAY)));
    expect(todayISO(new Date(calls[0].since.getTime() - 1))).toBe(
      todayISO(new Date(Date.now() - 7 * DAY)),
    );

    const data = await getRepoActivity(svc(), p.key);
    expect(data.syncedAt).toBeInstanceOf(Date);
    expect(data.commits.map((c) => c.message)).toEqual(["Commit do sync"]);
    expect(data.pulls.map((pr) => [pr.number, pr.draft, pr.ci, pr.headRef])).toEqual([
      [7, true, "pending", "t2.9-repo"],
    ]);
    expect(data.deployments.map((d) => [d.environment, d.state])).toEqual([
      ["Production", "success"],
    ]);

    const [entry] = await testDb.db
      .select()
      .from(activity)
      .where(and(eq(activity.projectId, p.id), eq(activity.action, "project.repo_synced")));
    expect(entry.diff).toEqual({ repo: p.repo, commits: 1, pulls: 1, deployments: 1 });
  });

  it("is the short cache: a second sync within minutes doesn't call GitHub", async () => {
    const p = await appProject();
    vi.spyOn(console, "info").mockImplementation(() => {});
    const { client, calls } = stub((fullName) => snapshotOf(fullName));
    await syncRepoActivity(svc(), p.key, client);
    const again = await syncRepoActivity(svc(), p.key, client);
    expect(again.status).toBe("skipped");
    expect(calls).toHaveLength(1);

    // Once the interval has passed, it reads again.
    await testDb.db
      .update(repoSyncs)
      .set({ attemptedAt: new Date(Date.now() - SYNC_INTERVAL_MS - 1000) })
      .where(eq(repoSyncs.repo, p.repo.toLowerCase()));
    expect((await syncRepoActivity(svc(), p.key, client)).status).toBe("synced");
    expect(calls).toHaveLength(2);
    vi.mocked(console.info).mockRestore();
  });

  it("concurrent syncs ask GitHub once", async () => {
    const p = await appProject();
    vi.spyOn(console, "info").mockImplementation(() => {});
    const { client, calls } = stub((fullName) => snapshotOf(fullName));
    const results = await Promise.all([
      syncRepoActivity(svc(), p.key, client),
      syncRepoActivity(svc(), p.key, client),
      syncRepoActivity(svc(), p.key, client),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(["skipped", "skipped", "synced"]);
    expect(calls).toHaveLength(1);
    vi.mocked(console.info).mockRestore();
  });

  it("a failed read stores nothing and leaves a one-minute cooldown", async () => {
    const p = await appProject();
    const { client, calls } = stub(() => {
      throw new Error("GitHub down");
    });
    await expect(syncRepoActivity(svc(), p.key, client)).rejects.toThrow("GitHub down");
    const again = await syncRepoActivity(svc(), p.key, client);
    expect(again.status).toBe("skipped");
    const wait = (again as { retryAt: Date }).retryAt.getTime() - Date.now();
    expect(wait).toBeGreaterThan(FAILED_SYNC_COOLDOWN_MS - 5_000);
    expect(wait).toBeLessThanOrEqual(FAILED_SYNC_COOLDOWN_MS);
    expect(calls).toHaveLength(1);

    // A minute later, it asks again.
    await testDb.db
      .update(repoSyncs)
      .set({ attemptedAt: new Date(Date.now() - SYNC_INTERVAL_MS - 1000) })
      .where(eq(repoSyncs.repo, p.repo.toLowerCase()));
    await expect(syncRepoActivity(svc(), p.key, client)).rejects.toThrow("GitHub down");
    expect(calls).toHaveLength(2);
    expect((await getRepoActivity(svc(), p.key)).syncedAt).toBeNull();
  });

  it("a capped list of open PRs closes none of the stored ones", async () => {
    const p = await appProject();
    await testDb.db.insert(repoPullRequests).values({
      repo: p.repo.toLowerCase(),
      number: 3,
      title: "aberto, além do limite da leitura",
      url: "u",
      state: "open",
      updatedAt: new Date(Date.now() - 60_000),
    });
    vi.spyOn(console, "info").mockImplementation(() => {});
    const { client } = stub((fullName) => snapshotOf(fullName, { pullsComplete: false }));
    await syncRepoActivity(svc(), p.key, client);
    expect((await getRepoActivity(svc(), p.key)).pulls.map((pr) => pr.number).sort()).toEqual([
      3, 7,
    ]);
    vi.mocked(console.info).mockRestore();
  });

  it("matches a PR's CI whatever the repo's spelling", async () => {
    const p = await appProject();
    const sha = "c".repeat(40);
    await deliver("pull_request", pull(p.repo.toLowerCase(), 5, { sha }));
    // The check arrives spelled as GitHub does, the PR in lowercase, the project in yet another.
    await deliver("status", {
      sha,
      state: "failure",
      context: "ci",
      updated_at: new Date().toISOString(),
      repository: repository(p.repo),
    });
    await testDb.db
      .update(projects)
      .set({ appRepo: p.repo.toUpperCase() })
      .where(eq(projects.id, p.id));
    expect((await getRepoActivity(svc(), p.key)).pulls.map((pr) => pr.ci)).toEqual(["failure"]);
  });

  it("without deployment access, keeps the stored deployments", async () => {
    const p = await appProject();
    await deliver("deployment_status", deploymentStatus(p.repo, { id: 5, state: "success" }));
    vi.spyOn(console, "info").mockImplementation(() => {});
    const { client } = stub((fullName) => snapshotOf(fullName, { deployments: null }));
    expect(await syncRepoActivity(svc(), p.key, client)).toMatchObject({ deployments: null });
    expect((await getRepoActivity(svc(), p.key)).deployments.map((d) => d.deploymentId)).toEqual([
      5,
    ]);
    vi.mocked(console.info).mockRestore();
  });

  it("explains why it can't sync, without calling GitHub", async () => {
    const { client, calls } = stub((fullName) => snapshotOf(fullName));
    const none = await appProject({ link: false });
    expect(await syncRepoActivity(svc(), none.key, client)).toEqual({
      status: "unavailable",
      reason: "no_app_repo",
    });
    const p = await appProject();
    expect(await syncRepoActivity(svc(), p.key, null)).toEqual({
      status: "unavailable",
      reason: "not_configured",
    });
    await testDb.db
      .update(projects)
      .set({ appRepo: "exemplo/sem-acesso" })
      .where(eq(projects.id, p.id));
    expect(await syncRepoActivity(svc(), p.key, client)).toEqual({
      status: "unavailable",
      reason: "no_access",
    });
    expect(calls).toEqual([]);
  });

  it("runs when the app repo is linked or changed, not on other link edits", async () => {
    const p = await appProject({ link: false });
    vi.spyOn(console, "info").mockImplementation(() => {});
    const { client, calls } = stub((fullName) => snapshotOf(fullName));
    const files = {
      ...client,
      filesExist: async (_: number, __: string, paths: string[]) => paths.map(() => true),
    };
    const link = {
      appRepo: p.repo.toLowerCase(), // GitHub's spelling is stored
      brainSource: null,
      brainRepo: null,
      planPath: null,
      questionsPath: null,
      decisionsPath: null,
      brainLocalPath: null,
      automationEnabled: true,
    };
    const first = await saveProjectLink(svc(), p.key, link, {}, files);
    expect(first.project.appRepo).toBe(p.repo);
    expect(first.repoSync).toMatchObject({ status: "synced" });
    const second = await saveProjectLink(
      svc(),
      p.key,
      { ...link, automationEnabled: false },
      {},
      files,
    );
    expect(second.repoSync).toBeNull();
    expect(calls).toHaveLength(1);
    vi.mocked(console.info).mockRestore();
  });

  it("a failed sync doesn't undo the link", async () => {
    const p = await appProject({ link: false });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { client } = stub(() => {
      throw new Error("GitHub down");
    });
    const saved = await saveProjectLink(
      svc(),
      p.key,
      {
        appRepo: p.repo,
        brainSource: null,
        brainRepo: null,
        planPath: null,
        questionsPath: null,
        decisionsPath: null,
        brainLocalPath: null,
        automationEnabled: true,
      },
      {},
      { ...client, filesExist: async () => [] },
    );
    expect(saved.project.appRepo).toBe(p.repo);
    expect(saved.repoSync).toEqual({ status: "failed" });
    error.mockRestore();
  });

  it("after installing, syncs each linked app repo once", async () => {
    // Every earlier project here is linked too; count only this file's new repo.
    const p = await appProject();
    await testDb.db
      .update(repoSyncs)
      .set({ attemptedAt: new Date() })
      .where(sql`true`);
    vi.spyOn(console, "info").mockImplementation(() => {});
    const { client, calls } = stub((fullName) => snapshotOf(fullName));
    expect(await syncLinkedRepos(svc(), client)).toBeGreaterThanOrEqual(1);
    expect(calls.filter((c) => c.fullName === p.repo)).toHaveLength(1);
    vi.mocked(console.info).mockRestore();
  });

  it("after installing, stops starting syncs when the time budget is spent", async () => {
    await appProject();
    await testDb.db
      .update(repoSyncs)
      .set({ attemptedAt: new Date(0) })
      .where(sql`true`);
    const { client, calls } = stub((fullName) => snapshotOf(fullName));
    // Less than one read's minimum time: nothing starts.
    expect(await syncLinkedRepos(svc(), client, 1_000)).toBe(0);
    expect(calls).toEqual([]);
  });
});

describe("a repo that stops being an app repo", () => {
  const LINK = {
    brainSource: null,
    brainRepo: null,
    planPath: null,
    questionsPath: null,
    decisionsPath: null,
    brainLocalPath: null,
    automationEnabled: true,
  };

  async function rowsOf(repo: string) {
    const key = repo.toLowerCase();
    const count = async (
      table:
        typeof repoCommits | typeof repoPullRequests | typeof repoDeployments | typeof repoSyncs,
    ) => (await testDb.db.select().from(table).where(eq(table.repo, key))).length;
    return [
      await count(repoCommits),
      await count(repoPullRequests),
      await count(repoDeployments),
      await count(repoSyncs),
    ];
  }

  it("loses its commits, PRs, deployments and sync state, once no project uses it", async () => {
    const p = await appProject();
    const other = await appProject();
    // A second project on the same app repo.
    const twin = await createProject(svc(), { key: `T${p.key}`, name: "Gêmeo" });
    await testDb.db.update(projects).set({ appRepo: p.repo }).where(eq(projects.id, twin.id));

    await deliver("push", push(p.repo, [{ sha: "6".repeat(40), message: "Algo" }]));
    await deliver("pull_request", pull(p.repo, 8));
    await deliver("deployment_status", deploymentStatus(p.repo, { id: 30, state: "success" }));
    vi.spyOn(console, "info").mockImplementation(() => {});
    await syncRepoActivity(svc(), p.key, stub((fullName) => snapshotOf(fullName)).client);
    vi.mocked(console.info).mockRestore();
    expect(await rowsOf(p.repo)).toEqual([2, 1, 1, 1]);

    // (The sync closed PR 8: it wasn't in the complete list.) The twin still uses the repo: it all stays.
    await updateProjectLink(svc(), p.key, { ...LINK, appRepo: null });
    expect(await rowsOf(p.repo)).toEqual([2, 1, 1, 1]);

    // Changed to another repo: the last project left, so it all goes.
    await updateProjectLink(svc(), twin.key, { ...LINK, appRepo: other.repo });
    expect(await rowsOf(p.repo)).toEqual([0, 0, 0, 0]);
  });

  it("is swept by the next prune when it lost its project another way", async () => {
    const p = await appProject();
    const live = await appProject();
    await deliver("push", push(p.repo, [{ sha: "7".repeat(40), message: "Algo" }]));
    // Unlinked outside the link service (a project removed in the database).
    await testDb.db.update(projects).set({ appRepo: null }).where(eq(projects.id, p.id));
    expect((await rowsOf(p.repo))[0]).toBe(1);
    await deliver("push", push(live.repo, [{ sha: "8".repeat(40), message: "Outro" }]));
    expect(await rowsOf(p.repo)).toEqual([0, 0, 0, 0]);
  });
});
