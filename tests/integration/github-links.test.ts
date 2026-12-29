import { sign } from "@octokit/webhooks-methods";
import { eq, inArray } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import type { Actor } from "@/server/auth/actor";
import { activity, githubDeliveries, projects, taskLinks } from "@/server/db/schema";
import { redeliverFailed, MAX_ATTEMPTS } from "@/server/github/redeliver";
import type { HookDelivery } from "@/server/github/client";
import { handleGitHubWebhook } from "@/server/github/webhook";
import { getBoard } from "@/server/services/board";
import { listOpenPullRequests } from "@/server/services/github-links";
import { importPlan } from "@/server/services/plan-import";
import { archiveProject, createProject } from "@/server/services/projects";
import { archiveTask, createTask, getTask, updateTask } from "@/server/services/tasks";

import { setupTestDb } from "../helpers/db";

const testDb = setupTestDb();
const SECRET = "test-webhook-secret";
const JOAO: Actor = { type: "user", id: "u-joao", name: "João" };
const ctx = () => ({ db: testDb.db, actor: JOAO });

let deliveries = 0;
async function deliver(event: string, payload: unknown) {
  const body = JSON.stringify(payload);
  const headers = new Headers({
    "content-type": "application/json",
    "x-github-event": event,
    "x-github-delivery": `links-${++deliveries}`,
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
/** A project with a plan (T1.1, T1.2, T1.3), linked to its own app and brain repos. */
async function linkedProject(opts: { automation?: boolean } = {}) {
  const key = `GL${String.fromCharCode(65 + Math.floor(n / 26))}${String.fromCharCode(65 + (n++ % 26))}`;
  const project = await createProject(ctx(), { key, name: `Links ${key}` });
  const app = `exemplo/${key.toLowerCase()}-app`;
  await testDb.db
    .update(projects)
    .set({
      appRepo: app,
      brainRepo: `exemplo/${key.toLowerCase()}-brain`,
      automationEnabled: opts.automation ?? true,
    })
    .where(eq(projects.id, project.id));
  await importPlan(ctx(), key, {
    source: "upload",
    markdown: [
      "## FASE 1 — Base",
      ...["T1.1", "T1.2", "T1.3"].flatMap((r) => [
        `### ${r} — Tarefa ${r}`,
        "**Prompt:**",
        "> Faça.",
      ]),
    ].join("\n"),
  });
  return { key, app, brain: `exemplo/${key.toLowerCase()}-brain` };
}

const pr = (
  repo: string,
  number: number,
  o: {
    action?: string;
    title?: string;
    body?: string;
    branch?: string;
    sha?: string;
    state?: string;
    merged?: boolean;
    draft?: boolean;
    updatedAt?: string;
    base?: string;
    /** A fork PR by someone outside the repo (the repo is public). */
    stranger?: boolean;
    /** GitHub's `author_association` (default: from the repo's own branch, OWNER). */
    association?: string;
  } = {},
) => ({
  action: o.action ?? "opened",
  number,
  pull_request: {
    html_url: `https://github.com/${repo}/pull/${number}`,
    title: o.title ?? "Sem citação",
    body: o.body ?? null,
    state: o.state ?? "open",
    merged: o.merged ?? false,
    draft: o.draft ?? false,
    updated_at: o.updatedAt,
    head: {
      ref: o.branch ?? "main-ish",
      sha: o.sha ?? "a".repeat(40),
      repo: { full_name: o.stranger ? "estranho/fork" : repo },
    },
    base: { ref: o.base ?? "main" },
    user: { login: o.stranger ? "estranho" : "joao" },
    author_association: o.association ?? (o.stranger ? "NONE" : "OWNER"),
  },
  repository: { full_name: repo, default_branch: "main" },
});

const status = async (ref: string) => (await getTask(ctx(), ref)).status;

describe("pull_request (T2.8, RF-28)", () => {
  it("an open PR citing T1.3 moves its card from in_progress to review; the merge, to done", async () => {
    const { key, app } = await linkedProject();
    await updateTask(ctx(), `${key}-3`, { status: "in_progress" });

    expect((await deliver("pull_request", pr(app, 7, { title: "T1.3 — Feito" }))).handled).toBe(
      "pull_request.opened:linked:1,moved:1",
    );
    expect(await status(`${key}-3`)).toBe("review");
    const [link] = (await getTask(ctx(), `${key}-3`)).links;
    expect(link).toMatchObject({ kind: "pr", repo: app, ref: "7", state: "open", ci: null });

    await deliver("pull_request", pr(app, 7, { action: "closed", state: "closed", merged: true }));
    expect(await status(`${key}-3`)).toBe("done");
    expect((await getTask(ctx(), `${key}-3`)).links[0].state).toBe("merged");

    const card = await getTask(ctx(), `${key}-3`);
    const moves = await testDb.db
      .select({ action: activity.action, actorType: activity.actorType })
      .from(activity)
      .where(eq(activity.taskId, card.id));
    expect(moves).toEqual(
      expect.arrayContaining([
        { action: "task.linked", actorType: "github" },
        { action: "task.updated", actorType: "github" },
      ]),
    );
  });

  it("a stranger's fork PR citing a card links it but moves nothing, not even its merge", async () => {
    const { key, app } = await linkedProject();
    await updateTask(ctx(), `${key}-3`, { status: "in_progress" });
    expect(
      (await deliver("pull_request", pr(app, 8, { title: "T1.3 — De fora", stranger: true })))
        .handled,
    ).toBe("pull_request.opened:linked:1,moved:0");
    expect(await status(`${key}-3`)).toBe("in_progress");
    const card = await getTask(ctx(), `${key}-3`);
    const [link] = await testDb.db.select().from(taskLinks).where(eq(taskLinks.taskId, card.id));
    expect(link).toMatchObject({ ref: "8", state: "open", movesCard: false });

    await deliver(
      "pull_request",
      pr(app, 8, {
        title: "T1.3 — De fora",
        stranger: true,
        action: "closed",
        state: "closed",
        merged: true,
      }),
    );
    expect(await status(`${key}-3`)).toBe("in_progress");
  });

  it("a fork PR from a collaborator moves the card, as one from the repo's own branch", async () => {
    const { key, app } = await linkedProject();
    await updateTask(ctx(), `${key}-3`, { status: "in_progress" });
    await deliver(
      "pull_request",
      pr(app, 9, { title: "T1.3 — Colaborador", stranger: true, association: "COLLABORATOR" }),
    );
    expect(await status(`${key}-3`)).toBe("review");
  });

  it("moves the cards its title or branch (t1.1-upload) cite; a mention in the body only links", async () => {
    const { key, app } = await linkedProject();
    await deliver(
      "pull_request",
      pr(app, 8, { branch: "t1.1-upload", body: `Depende de ${key}-2; próxima: T1.3.` }),
    );
    expect(await status(`${key}-1`)).toBe("review");
    expect(await status(`${key}-2`)).toBe("backlog");
    expect((await getTask(ctx(), `${key}-2`)).links).toHaveLength(1);
    expect((await getTask(ctx(), `${key}-3`)).links).toHaveLength(1);

    await deliver("pull_request", pr(app, 8, { action: "closed", state: "closed", merged: true }));
    expect(await status(`${key}-1`)).toBe("done");
    expect(await status(`${key}-2`)).toBe("backlog");
    expect(await status(`${key}-3`)).toBe("backlog");
  });

  it("a merge into another branch (a stacked PR) doesn't finish the card", async () => {
    const { key, app } = await linkedProject();
    await deliver("pull_request", pr(app, 14, { title: "T1.2", base: "t1.1-upload" }));
    await deliver(
      "pull_request",
      pr(app, 14, { action: "closed", state: "closed", merged: true, base: "t1.1-upload" }),
    );
    expect(await status(`${key}-2`)).toBe("review");
    expect((await getTask(ctx(), `${key}-2`)).links[0].state).toBe("merged");
  });

  it("a push linking the PR first still moves the card when 'opened' failed", async () => {
    const { key, app } = await linkedProject();
    const t = (m: number) => new Date(Date.UTC(2026, 11, 22, 12, m)).toISOString();
    // "opened" failed; a push (synchronize) arrives first, then the redelivered (older) "opened".
    await deliver(
      "pull_request",
      pr(app, 19, { action: "synchronize", title: "T1.3", updatedAt: t(5) }),
    );
    expect(await status(`${key}-3`)).toBe("review");
    await deliver("pull_request", pr(app, 19, { title: "T1.3", updatedAt: t(1) }));
    expect(await status(`${key}-3`)).toBe("review");
  });

  it("an archived project's repo isn't followed", async () => {
    const { key, app } = await linkedProject();
    await archiveProject(ctx(), key);
    expect((await deliver("pull_request", pr(app, 22, { title: "T1.1" }))).handled).toBe(
      "pull_request.unlinked_repo",
    );
  });

  it("an edit that starts citing a card moves it, like opening the PR for it", async () => {
    const { key, app } = await linkedProject();
    await deliver("pull_request", pr(app, 15, { title: "Sem nada" }));
    await deliver("pull_request", pr(app, 15, { action: "edited", title: "T1.2 — Tela" }));
    expect(await status(`${key}-2`)).toBe("review");
    // Later pushes don't send back a card João took out of review.
    await updateTask(ctx(), `${key}-2`, { status: "in_progress" });
    await deliver("pull_request", pr(app, 15, { action: "synchronize", title: "T1.2 — Tela" }));
    expect(await status(`${key}-2`)).toBe("in_progress");
  });

  it("a late delivery doesn't undo newer state (GitHub redelivers the original payload)", async () => {
    const { key, app } = await linkedProject();
    const t = (m: number) => new Date(Date.UTC(2026, 11, 22, 10, m)).toISOString();
    await updateTask(ctx(), `${key}-1`, { status: "in_progress" });
    // The "opened" delivery failed; the PR was then closed without merging.
    await deliver(
      "pull_request",
      pr(app, 16, { action: "closed", state: "closed", title: "T1.1", updatedAt: t(5) }),
    );
    await deliver("pull_request", pr(app, 16, { title: "T1.1", updatedAt: t(1) }));
    expect((await getTask(ctx(), `${key}-1`)).links[0].state).toBe("closed");
    expect(await status(`${key}-1`)).toBe("in_progress");

    // A merge is final, even against a payload without a time.
    await deliver("pull_request", pr(app, 17, { title: "T1.2" }));
    await deliver("pull_request", pr(app, 17, { action: "closed", state: "closed", merged: true }));
    await deliver(
      "pull_request",
      pr(app, 17, { action: "synchronize", title: "T1.2", sha: "e".repeat(40) }),
    );
    expect((await getTask(ctx(), `${key}-2`)).links[0].state).toBe("merged");
  });

  it("cards removed from the plan, archived cards and INBOX-N aren't linked", async () => {
    const { key, app } = await linkedProject();
    await archiveTask(ctx(), `${key}-3`);
    const inbox = await createTask(ctx(), { title: "Na inbox" });
    await deliver("pull_request", pr(app, 18, { title: `T1.3 e INBOX-${inbox.inboxNumber}` }));
    const archived = await getTask(ctx(), `${key}-3`);
    const rows = await testDb.db
      .select()
      .from(taskLinks)
      .where(inArray(taskLinks.taskId, [archived.id, inbox.id]));
    expect(rows).toEqual([]);
  });

  it("T1.1 in a repo no project links reaches no card", async () => {
    const { key } = await linkedProject();
    const result = await deliver("pull_request", pr("exemplo/outro", 1, { title: "T1.1" }));
    expect(result.handled).toBe("pull_request.unlinked_repo");
    expect((await getTask(ctx(), `${key}-1`)).links).toEqual([]);
  });

  it("a plan ref only counts in the app repo; KEY-N counts in the brain repo too", async () => {
    const { key, brain } = await linkedProject();
    await deliver("pull_request", pr(brain, 3, { title: `T1.1 e ${key}-2` }));
    expect((await getTask(ctx(), `${key}-1`)).links).toEqual([]);
    expect((await getTask(ctx(), `${key}-2`)).links).toHaveLength(1);
  });

  it("with the automation off, links but doesn't move", async () => {
    const { key, app } = await linkedProject({ automation: false });
    await deliver("pull_request", pr(app, 9, { title: "T1.2" }));
    expect(await status(`${key}-2`)).toBe("backlog");
    expect((await getTask(ctx(), `${key}-2`)).links).toHaveLength(1);
    await deliver("pull_request", pr(app, 9, { action: "closed", state: "closed", merged: true }));
    expect(await status(`${key}-2`)).toBe("backlog");
  });

  it("a draft only links; ready for review moves; closed without merge records it, no move", async () => {
    const { key, app } = await linkedProject();
    await deliver("pull_request", pr(app, 10, { title: "T1.2", draft: true }));
    expect(await status(`${key}-2`)).toBe("backlog");
    await deliver("pull_request", pr(app, 10, { action: "ready_for_review", title: "T1.2" }));
    expect(await status(`${key}-2`)).toBe("review");
    await deliver("pull_request", pr(app, 10, { action: "closed", state: "closed" }));
    expect(await status(`${key}-2`)).toBe("review");
    const card = await getTask(ctx(), `${key}-2`);
    const actions = await testDb.db
      .select({ action: activity.action })
      .from(activity)
      .where(eq(activity.taskId, card.id));
    expect(actions.map((a) => a.action)).toContain("task.pr_closed");
  });

  it("a card already in review or done isn't moved back by an open PR", async () => {
    const { key, app } = await linkedProject();
    await updateTask(ctx(), `${key}-1`, { status: "done" });
    await deliver("pull_request", pr(app, 11, { title: "T1.1" }));
    expect(await status(`${key}-1`)).toBe("done");
  });

  it("an edit that drops the citation keeps the link, and the merge still lands", async () => {
    const { key, app } = await linkedProject();
    await deliver("pull_request", pr(app, 12, { title: "T1.3" }));
    await deliver("pull_request", pr(app, 12, { action: "edited", title: "Outro nome" }));
    await deliver("pull_request", pr(app, 12, { action: "closed", state: "closed", merged: true }));
    expect(await status(`${key}-3`)).toBe("done");
  });

  it("the board shows the card's PR", async () => {
    const { key, app } = await linkedProject();
    await deliver("pull_request", pr(app, 13, { title: "T1.1" }));
    const card = (await getBoard(ctx(), key)).columns
      .flatMap((c) => c.tasks)
      .find((t) => t.number === 1)!;
    expect(card.pr).toEqual({ number: "13", state: "open", ci: null });
  });
});

describe("Precisa de mim: open PRs", () => {
  it("lists each open PR once, with its cards, and drops it when merged", async () => {
    const { key, app } = await linkedProject();
    await deliver("pull_request", pr(app, 40, { title: `T1.1 e ${key}-2` }));
    const mine = async () => (await listOpenPullRequests(ctx())).filter((p) => p.repo === app);
    expect(await mine()).toEqual([
      expect.objectContaining({
        number: "40",
        cards: [
          expect.objectContaining({ ref: `${key}-1` }),
          expect.objectContaining({ ref: `${key}-2` }),
        ],
      }),
    ]);
    await deliver("pull_request", pr(app, 40, { action: "closed", state: "closed", merged: true }));
    expect(await mine()).toEqual([]);
  });
});

describe("push: branches and commits", () => {
  it("a new branch citing a card links it without moving; deleting it marks the link", async () => {
    const { key, app } = await linkedProject();
    const push = (o: Record<string, unknown>) => ({
      ref: "refs/heads/t1.2-tela",
      commits: [],
      repository: { full_name: app, html_url: `https://github.com/${app}` },
      ...o,
    });
    expect((await deliver("push", push({ created: true }))).handled).toBe("push.linked:1");
    const [link] = (await getTask(ctx(), `${key}-2`)).links;
    expect(link).toMatchObject({
      kind: "branch",
      ref: "t1.2-tela",
      state: "active",
      url: `https://github.com/${app}/tree/t1.2-tela`,
    });
    expect(await status(`${key}-2`)).toBe("backlog");

    await deliver("push", push({ deleted: true }));
    expect((await getTask(ctx(), `${key}-2`)).links[0].state).toBe("deleted");
  });

  it("each commit that cites a card is linked once", async () => {
    const { key, app } = await linkedProject();
    const commit = (id: string, message: string) => ({
      id,
      message,
      url: `https://github.com/${app}/commit/${id}`,
    });
    const payload = {
      ref: "refs/heads/main",
      commits: [
        commit("c1".padEnd(40, "0"), `${key}-1: arruma\n\ncorpo`),
        commit("c2".padEnd(40, "0"), "nada"),
      ],
      repository: { full_name: app },
    };
    await deliver("push", payload);
    await deliver("push", payload);
    const links = (await getTask(ctx(), `${key}-1`)).links;
    expect(links).toEqual([expect.objectContaining({ kind: "commit", title: `${key}-1: arruma` })]);
  });
});

describe("CI (RF-29)", () => {
  const run = (
    repo: string,
    id: number,
    sha: string,
    statusValue: string,
    conclusion: string | null,
    o: { name?: string; startedAt?: string; completedAt?: string } = {},
  ) => ({
    action: statusValue === "completed" ? "completed" : "created",
    check_run: {
      id,
      name: o.name ?? `job-${id}`,
      status: statusValue,
      conclusion,
      head_sha: sha,
      started_at: o.startedAt ?? null,
      completed_at: o.completedAt ?? null,
      app: { id: 15368 },
    },
    repository: { full_name: repo },
  });

  it("a re-run that passes replaces the failed run; a late 'in progress' doesn't undo it", async () => {
    const { key, app } = await linkedProject();
    const sha = "f".repeat(40);
    const t = (m: number) => new Date(Date.UTC(2026, 11, 22, 11, m)).toISOString();
    const test = (
      id: number,
      st: string,
      c: string | null,
      startedAt: string,
      completedAt?: string,
    ) => run(app, id, sha, st, c, { name: "test", startedAt, completedAt });
    await deliver("pull_request", pr(app, 21, { title: "T1.2", sha }));
    const ci = async () => (await getTask(ctx(), `${key}-2`)).links[0].ci;
    await deliver("check_run", test(100, "completed", "failure", t(0), t(4)));
    expect(await ci()).toBe("failure");
    await deliver("check_run", test(101, "in_progress", null, t(10)));
    expect(await ci()).toBe("pending");
    await deliver("check_run", test(101, "completed", "success", t(10), t(14)));
    expect(await ci()).toBe("success");
    // The "in progress" of run 101, redelivered after it completed.
    await deliver("check_run", test(101, "in_progress", null, t(10)));
    expect(await ci()).toBe("success");
  });

  it("aggregates the head commit's checks: running, failed, passed", async () => {
    const { key, app } = await linkedProject();
    const sha = "b".repeat(40);
    // Checks start before the PR exists: they still count once it does.
    await deliver("check_run", run(app, 1, sha, "in_progress", null));
    await deliver("pull_request", pr(app, 20, { title: "T1.1", sha }));
    const ci = async () => (await getTask(ctx(), `${key}-1`)).links[0].ci;
    expect(await ci()).toBe("pending");

    await deliver("check_run", run(app, 1, sha, "completed", "success"));
    await deliver("check_run", run(app, 2, sha, "completed", "failure"));
    expect(await ci()).toBe("failure");
    await deliver("check_run", run(app, 2, sha, "completed", "success"));
    await deliver("status", {
      sha,
      state: "pending",
      context: "vercel",
      repository: { full_name: app },
    });
    expect(await ci()).toBe("pending");
    await deliver("status", {
      sha,
      state: "success",
      context: "vercel",
      repository: { full_name: app },
    });
    expect(await ci()).toBe("success");

    // A new commit on the PR: its own checks.
    await deliver(
      "pull_request",
      pr(app, 20, { action: "synchronize", title: "T1.1", sha: "c".repeat(40) }),
    );
    expect(await ci()).toBeNull();
  });

  it("checks of repos no project links aren't stored", async () => {
    expect(
      (await deliver("check_run", run("exemplo/nada", 5, "d".repeat(40), "queued", null))).handled,
    ).toBe("check_run.unlinked_repo");
  });
});

describe("redelivery of failed webhooks", () => {
  const attempt = (id: number, guid: string, minutesAgo: number): HookDelivery => ({
    id,
    guid,
    deliveredAt: new Date(Date.now() - minutesAgo * 60_000),
    statusCode: 500,
    event: "push",
  });

  it("redelivers failed deliveries not processed since, up to the attempt limit", async () => {
    await testDb.db.insert(githubDeliveries).values({ deliveryId: "ok-later", event: "push" });
    const failures = [
      attempt(1, "lost", 30),
      attempt(2, "ok-later", 40),
      attempt(3, "twice", 50),
      attempt(4, "twice", 20),
      ...Array.from({ length: MAX_ATTEMPTS }, (_, i) => attempt(10 + i, "hopeless", 60 - i)),
    ];
    const redelivered: number[] = [];
    let since: Date | undefined;
    const report = await redeliverFailed(testDb.db, {
      listFailedDeliveries: async (s) => {
        since = s;
        return failures;
      },
      redeliver: async (id) => {
        redelivered.push(id);
      },
    });
    expect(redelivered.sort()).toEqual([1, 4]); // "twice": its latest attempt
    expect(report).toEqual({ failed: 4, redelivered: ["lost", "twice"], gaveUp: ["hopeless"] });
    expect(Date.now() - since!.getTime()).toBeGreaterThan(24 * 60 * 60 * 1000);
  });
});

describe("links are per card", () => {
  it("a manual card cited by KEY-N gets a link too", async () => {
    const { key, app } = await linkedProject();
    const manual = await createTask(ctx(), { project: key, title: "Avulso" });
    await deliver("pull_request", pr(app, 30, { title: `Corrige ${key}-${manual.number}` }));
    const rows = await testDb.db.select().from(taskLinks).where(eq(taskLinks.taskId, manual.id));
    expect(rows).toHaveLength(1);
  });
});
