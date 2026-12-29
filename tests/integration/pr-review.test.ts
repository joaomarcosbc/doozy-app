import { sign } from "@octokit/webhooks-methods";
import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import type { Actor } from "@/server/auth/actor";
import { fakeAiClient, type FakeAiClient } from "@/server/ai/fake";
import {
  activity,
  aiRuns,
  comments,
  githubInstallations,
  prReviews,
  projects,
  taskLinks,
  tasks,
} from "@/server/db/schema";
import type { PullRequestCommentResult } from "@/server/github/client";
import { processPendingReviews, requestPrReview, type ReviewDeps } from "@/server/github/pr-review";
import { handleGitHubWebhook } from "@/server/github/webhook";
import type { PullRequestDiff } from "@/server/review/diff";
import { claimTask } from "@/server/services/agent-work";
import { listAgentSessions } from "@/server/services/agent-sessions";
import { addComment } from "@/server/services/comments";
import { DomainError } from "@/server/services/errors";
import { importPlan } from "@/server/services/plan-import";
import {
  createProject,
  setProjectAiEnabled,
  setProjectReviewCommentOnPr,
} from "@/server/services/projects";
import { REVIEW_CRITERIA_LIMIT } from "@/server/services/pr-reviews";
import { addChecklistItem, createTask, getTask, updateTask } from "@/server/services/tasks";
import { createAgentToken } from "@/server/services/tokens";

import { apiClient } from "../helpers/api";
import { setupTestDb } from "../helpers/db";
import { callTool, mcpClient } from "../helpers/mcp";

// T3.6 (PRD RF-48, RF-49): the criteria reviewer and agent sessions. The model is a fake client
// and GitHub a stub: nothing reaches the network. Synthetic repos and plans only.

const testDb = setupTestDb();
const SECRET = "test-webhook-secret";
const JOAO: Actor = { type: "user", id: "u-joao", name: "João" };
const svc = (actor: Actor = JOAO) => ({ db: testDb.db, actor });
const HEAD = "a".repeat(40);

const PATCH = [
  "@@ -1,2 +1,3 @@",
  " export const canteiro = 1;",
  "+export const medido = true;",
  " export const fim = 2;",
].join("\n");

const prDiff = (over: Partial<PullRequestDiff> = {}): PullRequestDiff => ({
  number: 7,
  state: "open",
  draft: false,
  headSha: HEAD,
  headRepo: null,
  authorAssociation: "OWNER",
  url: "https://github.com/exemplo/x/pull/7",
  files: [
    { filename: "src/horta.ts", status: "modified", additions: 1, deletions: 0, patch: PATCH },
  ],
  filesComplete: true,
  ...over,
});

/** The model's answer: `n` criteria, the first met with evidence at src/horta.ts:2. */
const verdicts = (n: number, evidence = { file: "src/horta.ts", line: 2 as number | null }) => ({
  summary: "O PR mede o canteiro.",
  criteria: Array.from({ length: n }, (_, i) => ({
    criterion: i + 1,
    verdict: i === 0 ? "met" : "unverifiable",
    reason: i === 0 ? "A constante foi criada." : "Depende de rodar.",
    evidence: i === 0 ? [{ ...evidence, note: "nova constante" }] : [],
  })),
});

type Stub = {
  deps: ReviewDeps;
  ai: FakeAiClient;
  reads: number;
  comments: string[];
};

function stub(
  options: {
    diff?: PullRequestDiff | null;
    reply?: unknown;
    comment?: PullRequestCommentResult;
  } = {},
): Stub {
  const ai = fakeAiClient(options.reply ?? verdicts(2));
  const s: Stub = {
    ai,
    reads: 0,
    comments: [],
    deps: {
      ai: { client: ai, model: "claude-opus-5-5", budgetUsd: 10 },
      github: {
        async readPullRequestDiff() {
          s.reads++;
          return options.diff === undefined ? prDiff() : options.diff;
        },
        async commentOnPullRequest(_installation, _repo, _number, body) {
          s.comments.push(body);
          return options.comment ?? { status: "posted", url: "https://github.com/c/1" };
        },
      },
    },
  };
  return s;
}

let n = 0;
let installation = 1;
/** A project with a two-criteria plan (T0.1), its app repo in the App's installation. */
async function reviewProject(opts: { ai?: boolean } = {}) {
  const key = `RV${String.fromCharCode(65 + Math.floor(n / 26))}${String.fromCharCode(65 + (n++ % 26))}`;
  const project = await createProject(svc(), { key, name: `Horta ${key}` });
  const app = `exemplo/${key.toLowerCase()}-app`;
  await testDb.db.update(projects).set({ appRepo: app }).where(eq(projects.id, project.id));
  await testDb.db.insert(githubInstallations).values({
    installationId: installation++,
    accountLogin: "exemplo",
    accountType: "User",
    repositorySelection: "all",
    repos: [{ id: installation * 100, fullName: app, private: true }],
  });
  await importPlan(svc(), key, {
    source: "upload",
    markdown: [
      "## FASE 0 — Base",
      "### T0.1 — Medir o canteiro",
      "**Prompt:**",
      "> Meça o canteiro.",
      "",
      "**Critérios de aceite:**",
      "- [ ] O canteiro está medido",
      "- [ ] A medida aparece na tela",
    ].join("\n"),
  });
  if (opts.ai !== false) await setProjectAiEnabled(svc(), project.id, true);
  return { key, id: project.id, app, card: `${key}-1` };
}

let deliveries = 0;
/** A signed delivery; the work it leaves for after the answer is collected, not run. */
async function deliver(event: string, payload: unknown, deps: ReviewDeps) {
  const body = JSON.stringify(payload);
  const later: Array<() => Promise<unknown>> = [];
  const res = await handleGitHubWebhook(
    new Request("http://localhost/api/github/webhook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": event,
        "x-github-delivery": `review-${++deliveries}`,
        "x-hub-signature-256": await sign(SECRET, body),
      },
      body,
    }),
    {
      db: () => testDb.db,
      secret: () => SECRET,
      client: () => null,
      afterResponse: (task) => later.push(task),
      reviews: () => deps,
    },
  );
  expect(res.status).toBe(200);
  return { handled: ((await res.json()) as { handled: string }).handled, later };
}

const pull = (
  repo: string,
  o: {
    action?: string;
    draft?: boolean;
    sha?: string;
    merged?: boolean;
    state?: string;
    /** A fork PR by someone outside the repo; `association` overrides GitHub's NONE. */
    stranger?: boolean;
    association?: string;
  } = {},
) => ({
  action: o.action ?? "opened",
  number: 7,
  pull_request: {
    html_url: `https://github.com/${repo}/pull/7`,
    title: "T0.1 — Medir o canteiro",
    body: null,
    state: o.state ?? "open",
    merged: o.merged ?? false,
    draft: o.draft ?? false,
    head: {
      ref: "t0.1-canteiro",
      sha: o.sha ?? HEAD,
      repo: { full_name: o.stranger ? "estranho/fork" : repo },
    },
    base: { ref: "main" },
    user: { login: o.stranger ? "estranho" : "joao" },
    author_association: o.association ?? (o.stranger ? "NONE" : "OWNER"),
  },
  repository: { full_name: repo, default_branch: "main" },
});

const reviewsOf = async (card: string) => {
  const task = await getTask(svc(), card);
  return testDb.db.select().from(prReviews).where(eq(prReviews.taskId, task.id));
};
const reviewerComments = async (card: string) => {
  const task = await getTask(svc(), card);
  return testDb.db
    .select()
    .from(comments)
    .where(and(eq(comments.taskId, task.id), eq(comments.actorId, "reviewer")));
};
const runAll = async (later: Array<() => Promise<unknown>>) => {
  for (const task of later) await task();
};

async function linked(p: Awaited<ReturnType<typeof reviewProject>>) {
  await deliver("pull_request", pull(p.app, { action: "synchronize" }), stub().deps);
}

describe("the webhook queues; the review runs after the answer", () => {
  it("a PR opened ready queues one review, with no GitHub or AI call in the delivery", async () => {
    const p = await reviewProject();
    const s = stub({ diff: prDiff({ url: `https://github.com/${p.app}/pull/7` }) });
    const { handled, later } = await deliver("pull_request", pull(p.app), s.deps);
    expect(handled).toContain("reviews:1");
    const [queued] = await reviewsOf(p.card);
    expect(queued).toMatchObject({
      status: "pending",
      trigger: "webhook",
      headSha: HEAD,
      prNumber: 7,
    });
    expect(queued.requestedByType).toBe("github");
    expect(s.reads).toBe(0);
    expect(s.ai.requests).toHaveLength(0);

    await runAll(later);
    const [done] = await reviewsOf(p.card);
    expect(done.status).toBe("done");
    expect(done.result?.criteria.map((c) => c.verdict)).toEqual(["met", "unverifiable"]);
    expect(done.prComment).toBe("off");
    expect(s.comments).toHaveLength(0);

    const [comment] = await reviewerComments(p.card);
    expect(comment.actorType).toBe("system");
    expect(comment.actorName).toBe("Revisor de critérios");
    expect(comment.bodyMd).toContain("1. ✅ **Atendido**: O canteiro está medido");
    expect(comment.bodyMd).toContain("2. ❔ **Não verificável**: A medida aparece na tela");
    expect(comment.bodyMd).toContain(`https://github.com/${p.app}/blob/${HEAD}/src/horta.ts#L2`);

    // What went to the model: the card's criteria and the numbered diff, nothing else's.
    const sent = JSON.stringify(s.ai.requests[0]);
    expect(sent).toContain("O canteiro está medido");
    expect(sent).toContain("+     2 | export const medido = true;");
    const [run] = await testDb.db.select().from(aiRuns).where(eq(aiRuns.id, done.aiRunId!));
    expect(run).toMatchObject({ purpose: "review", status: "ok", projectId: p.id });

    const history = await testDb.db
      .select({ action: activity.action })
      .from(activity)
      .where(eq(activity.taskId, done.taskId));
    expect(history.map((h) => h.action)).toEqual(
      expect.arrayContaining(["task.review_requested", "task.reviewed", "comment.added"]),
    );
  });

  it("one review per head commit: a redelivery or a second ready event adds nothing", async () => {
    const p = await reviewProject();
    const s = stub();
    await runAll((await deliver("pull_request", pull(p.app), s.deps)).later);
    const again = await deliver(
      "pull_request",
      pull(p.app, { action: "ready_for_review" }),
      s.deps,
    );
    expect(again.handled).not.toContain("reviews:");
    await runAll(again.later);
    expect(await reviewsOf(p.card)).toHaveLength(1);
    expect(s.ai.requests).toHaveLength(1);
    expect(await reviewerComments(p.card)).toHaveLength(1);

    // A new head commit marked ready again is a new review.
    await runAll(
      (
        await deliver(
          "pull_request",
          pull(p.app, { action: "ready_for_review", sha: "b".repeat(40) }),
          stub({ diff: prDiff({ headSha: "b".repeat(40) }) }).deps,
        )
      ).later,
    );
    expect(await reviewsOf(p.card)).toHaveLength(2);
  });

  it("a draft isn't reviewed until it's ready; a push or a merge never queues one", async () => {
    const p = await reviewProject();
    const s = stub();
    expect(
      (await deliver("pull_request", pull(p.app, { draft: true }), s.deps)).handled,
    ).not.toContain("reviews:");
    await deliver("pull_request", pull(p.app, { action: "synchronize" }), s.deps);
    expect(await reviewsOf(p.card)).toHaveLength(0);
    const ready = await deliver(
      "pull_request",
      pull(p.app, { action: "ready_for_review" }),
      s.deps,
    );
    expect(ready.handled).toContain("reviews:1");
  });

  it("a stranger's fork PR queues nothing (the repo is public); a collaborator's does", async () => {
    const p = await reviewProject();
    const s = stub();
    const fork = await deliver("pull_request", pull(p.app, { stranger: true }), s.deps);
    expect(fork.handled).not.toContain("reviews:");
    await runAll(fork.later);
    expect(await reviewsOf(p.card)).toHaveLength(0);
    expect(JSON.stringify(s.ai.requests)).not.toContain(p.key);

    const collaborator = await deliver(
      "pull_request",
      pull(p.app, { stranger: true, association: "COLLABORATOR", action: "ready_for_review" }),
      s.deps,
    );
    expect(collaborator.handled).toContain("reviews:1");
  });

  it("a project with AI off gets no review, and nothing is sent", async () => {
    const p = await reviewProject({ ai: false });
    const s = stub();
    const { handled, later } = await deliver("pull_request", pull(p.app), s.deps);
    expect(handled).not.toContain("reviews:");
    await runAll(later);
    expect(await reviewsOf(p.card)).toHaveLength(0);
    // The schedule may pick other tests' pending reviews; none of this project's content goes.
    expect(JSON.stringify(s.ai.requests)).not.toContain(p.key);
  });

  it("a PR outside the project's app repo is never reviewed", async () => {
    const p = await reviewProject();
    await testDb.db
      .update(projects)
      .set({ brainRepo: "exemplo/outro" })
      .where(eq(projects.id, p.id));
    const s = stub();
    const { handled } = await deliver("pull_request", pull("exemplo/outro"), s.deps);
    expect(handled).not.toContain("reviews:");
  });

  it("a new push before the review: skipped as head_moved, no AI call", async () => {
    const p = await reviewProject();
    const s = stub({ diff: prDiff({ headSha: "c".repeat(40) }) });
    await runAll((await deliver("pull_request", pull(p.app), s.deps)).later);
    const [r] = await reviewsOf(p.card);
    expect(r).toMatchObject({ status: "skipped", error: "head_moved" });
    expect(s.ai.requests).toHaveLength(0);
  });

  it("a review stuck past its tries is failed, with a history entry", async () => {
    const p = await reviewProject();
    const s = stub();
    await deliver("pull_request", pull(p.app), s.deps);
    const [queued] = await reviewsOf(p.card);
    await testDb.db
      .update(prReviews)
      .set({ status: "running", attempts: 3, startedAt: new Date(Date.now() - 3_600_000) })
      .where(eq(prReviews.id, queued.id));
    await processPendingReviews(testDb.db, s.deps, 50);
    expect((await reviewsOf(p.card))[0]).toMatchObject({ status: "failed", error: "stuck" });
    const failed = await testDb.db
      .select({ diff: activity.diff })
      .from(activity)
      .where(and(eq(activity.taskId, queued.taskId), eq(activity.action, "task.review_failed")));
    expect(failed).toEqual([{ diff: expect.objectContaining({ reason: "stuck", pr: 7 }) }]);
  });

  it("a GitHub failure leaves it pending for the schedule", async () => {
    const p = await reviewProject();
    const s = stub();
    s.deps.github!.readPullRequestDiff = async () => {
      throw new Error("GitHub is down");
    };
    await runAll((await deliver("pull_request", pull(p.app), s.deps)).later);
    expect((await reviewsOf(p.card))[0]).toMatchObject({
      status: "pending",
      error: "read_failed",
      attempts: 1,
    });
    const ok = stub();
    // Stale enough? No: a pending row is taken by the schedule at once.
    const report = await processPendingReviews(testDb.db, ok.deps, 50);
    expect(report.processed.find((r) => r.status === "done")).toBeTruthy();
    expect((await reviewsOf(p.card))[0].status).toBe("done");
  });
});

describe("the model's answer is checked before anything is written", () => {
  it("a wrong number of verdicts: failed, an error run, no comment", async () => {
    const p = await reviewProject();
    const s = stub({ reply: verdicts(1) });
    await runAll((await deliver("pull_request", pull(p.app), s.deps)).later);
    const [r] = await reviewsOf(p.card);
    expect(r).toMatchObject({ status: "failed", error: "ai_invalid_output:criteria_count" });
    expect(await reviewerComments(p.card)).toHaveLength(0);
    const [run] = await testDb.db.select().from(aiRuns).where(eq(aiRuns.id, r.aiRunId!));
    expect(run).toMatchObject({ status: "error", error: "criteria_count", purpose: "review" });
  });

  it("evidence citing a file that isn't in the diff is dropped; a met left bare is unverifiable", async () => {
    const p = await reviewProject();
    const s = stub({ reply: verdicts(2, { file: "src/inventado.ts", line: 1 }) });
    await runAll((await deliver("pull_request", pull(p.app), s.deps)).later);
    const [r] = await reviewsOf(p.card);
    expect(r.status).toBe("done");
    expect(r.result?.criteria[0]).toMatchObject({ verdict: "unverifiable", evidence: [] });
    expect(r.result?.droppedEvidence).toBe(1);
    const [comment] = await reviewerComments(p.card);
    expect(comment.bodyMd).toContain("1. ❔ **Não verificável**");
    expect(comment.bodyMd).not.toContain("inventado");
  });

  it("a big diff goes cut, the model is told so, and the comment says so", async () => {
    const p = await reviewProject();
    const big = [
      "@@ -1,1 +1,3000 @@",
      ...Array.from({ length: 3000 }, (_, i) => `+linha ${i + 1} ${"x".repeat(40)}`),
    ].join("\n");
    const s = stub({
      diff: prDiff({
        files: [
          {
            filename: "src/horta.ts",
            status: "modified",
            additions: 1,
            deletions: 0,
            patch: PATCH,
          },
          { filename: "src/grande.ts", status: "added", additions: 3000, deletions: 0, patch: big },
        ],
      }),
    });
    await runAll((await deliver("pull_request", pull(p.app), s.deps)).later);
    const sent = JSON.stringify(s.ai.requests[0]);
    expect(sent).toContain("o diff foi cortado");
    expect(sent.length).toBeLessThan(90_000);
    const [r] = await reviewsOf(p.card);
    expect(r.result?.truncated).toBe(true);
    expect((await reviewerComments(p.card))[0].bodyMd).toContain("foi cortado");
  });
});

describe("the PR comment, only with the project's option on", () => {
  it("on: posted on the PR too, and the card's comment links it", async () => {
    const p = await reviewProject();
    await setProjectReviewCommentOnPr(svc(), p.id, true);
    const s = stub();
    await runAll((await deliver("pull_request", pull(p.app), s.deps)).later);
    expect(s.comments).toHaveLength(1);
    expect(s.comments[0]).toContain(`de ${p.card}`);
    const [r] = await reviewsOf(p.card);
    expect(r).toMatchObject({ prComment: "posted", prCommentUrl: "https://github.com/c/1" });
    const card = await reviewerComments(p.card);
    expect(card).toHaveLength(1);
    expect(card[0].bodyMd).toContain("também vai como comentário no PR");
  });

  it("the PR comment is posted once: a failure isn't retried, and asking again doesn't post", async () => {
    const p = await reviewProject();
    await setProjectReviewCommentOnPr(svc(), p.id, true);
    const s = stub();
    let posts = 0;
    s.deps.github!.commentOnPullRequest = async () => {
      posts++;
      throw new Error("GitHub timed out");
    };
    await runAll((await deliver("pull_request", pull(p.app), s.deps)).later);
    const [r] = await reviewsOf(p.card);
    expect(r).toMatchObject({ status: "done", prComment: "failed" });
    expect(r.commentId).not.toBeNull();
    await processPendingReviews(testDb.db, s.deps, 50);
    const again = await requestPrReview(svc(), p.card, {}, s.deps);
    expect(again.reused).toBe(true);
    expect(posts).toBe(1);
    expect(s.ai.requests).toHaveLength(1);
    const bodies = (await reviewerComments(p.card)).map((c) => c.bodyMd);
    expect(bodies.some((b) => b.includes("Não consegui comentar no PR"))).toBe(true);
  });

  it("without the write permission: the card only, with a note", async () => {
    const p = await reviewProject();
    await setProjectReviewCommentOnPr(svc(), p.id, true);
    const s = stub({ comment: { status: "no_permission" } });
    await runAll((await deliver("pull_request", pull(p.app), s.deps)).later);
    expect((await reviewsOf(p.card))[0]).toMatchObject({
      status: "done",
      prComment: "no_permission",
    });
    const bodies = (await reviewerComments(p.card)).map((c) => c.bodyMd);
    expect(bodies.some((b) => b.includes("não tem permissão de escrita"))).toBe(true);
  });

  it("a repo the App no longer reaches: its own note, not the permission one", async () => {
    const p = await reviewProject();
    await setProjectReviewCommentOnPr(svc(), p.id, true);
    const s = stub({ comment: { status: "no_access" } });
    await runAll((await deliver("pull_request", pull(p.app), s.deps)).later);
    expect((await reviewsOf(p.card))[0]).toMatchObject({ prComment: "no_access" });
    const bodies = (await reviewerComments(p.card)).map((c) => c.bodyMd).join("\n");
    expect(bodies).toContain("não alcança mais este repo");
    expect(bodies).not.toContain("permissão de escrita");
  });

  it("a stranger's fork PR: reviewed only on demand, and never commented on the PR", async () => {
    const p = await reviewProject();
    await setProjectReviewCommentOnPr(svc(), p.id, true);
    await deliver("pull_request", pull(p.app, { stranger: true }), stub().deps);
    expect(await reviewsOf(p.card)).toHaveLength(0);
    const s = stub({ diff: prDiff({ headRepo: "estranho/fork", authorAssociation: "NONE" }) });
    const { review } = await requestPrReview(svc(), p.card, {}, s.deps);
    expect(review).toMatchObject({ status: "done", prComment: "fork", trigger: "manual" });
    expect(s.comments).toHaveLength(0);
    const [comment] = await reviewerComments(p.card);
    expect(comment.bodyMd).toContain("vem de um fork de alguém de fora do repo");
  });

  it("only João's session turns it on", async () => {
    const p = await reviewProject();
    const agent: Actor = { type: "agent", id: "t", name: "x", scope: "write" };
    await expect(setProjectReviewCommentOnPr(svc(agent), p.id, true)).rejects.toMatchObject({
      code: "forbidden",
    });
  });
});

describe("on demand: Revisar critérios, the API and MCP", () => {
  /** Links PR #7 to the card as the webhook would (no review queued: it's a push). */

  it("reviews now; asked again for the same head, answers it without the AI", async () => {
    const p = await reviewProject();
    await linked(p);
    const s = stub();
    const first = await requestPrReview(svc(), p.card, {}, s.deps);
    expect(first).toMatchObject({ reused: false, ref: p.card });
    expect(first.review.status).toBe("done");
    const second = await requestPrReview(svc(), p.card, {}, s.deps);
    expect(second.reused).toBe(true);
    expect(s.ai.requests).toHaveLength(1);
  });

  it("checklist items count as criteria; a card without any is refused", async () => {
    const p = await reviewProject();
    await linked(p);
    const task = await getTask(svc(), p.card);
    await addChecklistItem(svc(), task.id, { text: "Critério do checklist" });
    const s = stub({ reply: verdicts(3) });
    const { review } = await requestPrReview(svc(), p.card, {}, s.deps);
    expect(review.result?.criteria.map((c) => c.text)).toEqual([
      "O canteiro está medido",
      "A medida aparece na tela",
      "Critério do checklist",
    ]);

    await testDb.db.update(tasks).set({ planCriteria: [] }).where(eq(tasks.id, task.id));
    await testDb.db.delete(taskLinks).where(eq(taskLinks.taskId, task.id));
    const error = await requestPrReview(svc(), p.card, {}, s.deps).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DomainError);
    expect((error as DomainError).details.reason).toBe("no_pull_request");
  });

  it("AI off or not configured: refused before GitHub is read", async () => {
    const p = await reviewProject({ ai: false });
    await linked(p);
    const s = stub();
    await expect(requestPrReview(svc(), p.card, {}, s.deps)).rejects.toMatchObject({
      details: { reason: "ai_not_enabled" },
    });
    await setProjectAiEnabled(svc(), p.id, true);
    await expect(
      requestPrReview(svc(), p.card, {}, { ...s.deps, ai: { ...s.deps.ai, client: null } }),
    ).rejects.toMatchObject({ details: { reason: "ai_not_configured" } });
    expect(s.reads).toBe(0);
  });

  it("POST /tasks/{ref}/review and review_pull_request: write tokens; the API's JSON", async () => {
    const p = await reviewProject();
    await linked(p);
    const s = stub();
    const api = apiClient(() => testDb.db, { reviewer: () => s.deps });
    const write = (await createAgentToken(svc(), { name: "revisor-api", scope: "write" })).value;
    const read = (await createAgentToken(svc(), { name: "leitor-api", scope: "read" })).value;

    expect(
      (await api.call("POST", `/tasks/${p.card}/review`, { token: read, body: {} })).status,
    ).toBe(403);
    const res = await api.call("POST", `/tasks/${p.card}/review`, { token: write, body: {} });
    expect(res.status).toBe(200);
    expect(res.body.reused).toBe(false);
    expect(res.body.review).toMatchObject({ task: p.card, status: "done", pr_number: 7 });
    expect(res.body.review.criteria[0]).toMatchObject({ verdict: "met", criterion: 1 });

    const mcp = await mcpClient(() => testDb.db, write, { reviewer: () => s.deps });
    const outcome = await callTool(mcp, "review_pull_request", { ref: p.card });
    expect(outcome.isError).toBe(false);
    expect(outcome.text).toContain("(reviewed before)");
    expect(outcome.text).toContain("1. [met] O canteiro está medido (src/horta.ts:2)");
    expect(outcome.data.reused).toBe(true);
    await mcp.close();
    expect(s.ai.requests).toHaveLength(1);
  });
});

describe("agent sessions (RF-49)", () => {
  it("claim → comments → PR → merge, with durations, from the history", async () => {
    const p = await reviewProject();
    const { token } = await createAgentToken(svc(), { name: "claude-code", scope: "write" });
    const agent: Actor = { type: "agent", id: token.id, name: "claude-code", scope: "write" };
    await claimTask(svc(agent), p.card);
    await addComment(svc(agent), p.card, { bodyMd: "Comecei pelo canteiro." });
    await addComment(svc(), p.card, { bodyMd: "Comentário do João (não é da sessão)." });
    await deliver("pull_request", pull(p.app, { action: "synchronize" }), stub().deps);
    await deliver(
      "pull_request",
      pull(p.app, { action: "closed", state: "closed", merged: true }),
      stub().deps,
    );
    const task = await getTask(svc(), p.card);
    expect(task.status).toBe("done");

    // Spread the times out as a real session would be.
    const t0 = new Date("2026-12-20T12:00:00Z");
    const at = (minutes: number) => new Date(t0.getTime() + minutes * 60_000);
    await testDb.db
      .update(activity)
      .set({ createdAt: t0 })
      .where(and(eq(activity.taskId, task.id), eq(activity.action, "task.claimed")));
    const own = await testDb.db.select().from(comments).where(eq(comments.taskId, task.id));
    for (const [i, c] of own.entries()) {
      await testDb.db
        .update(comments)
        .set({ createdAt: at(i * 10) })
        .where(eq(comments.id, c.id));
    }
    await testDb.db
      .update(taskLinks)
      .set({ createdAt: at(60), eventAt: at(180) })
      .where(eq(taskLinks.taskId, task.id));
    await testDb.db
      .update(tasks)
      .set({ completedAt: at(181) })
      .where(eq(tasks.id, task.id));

    const { sessions, agents } = await listAgentSessions(svc(), { project: p.key });
    expect(agents).toEqual(["claude-code"]);
    expect(sessions).toHaveLength(1);
    const [s] = sessions;
    expect(s.agent.name).toBe("claude-code");
    expect(s.task).toMatchObject({ ref: p.card, status: "done" });
    expect(s.events.map((e) => e.kind)).toEqual([
      "claim",
      "comment",
      "comment",
      "pr_opened",
      "pr_merged",
      "done",
    ]);
    expect(s.events.filter((e) => e.kind === "comment").map((e) => e.text)).not.toContain(
      "Comentário do João (não é da sessão).",
    );
    expect(s.durations).toEqual({
      toPullRequest: 60 * 60_000,
      toMerge: 120 * 60_000,
      total: 180 * 60_000,
    });
    expect(s.pullRequests[0]).toMatchObject({ number: "7", state: "merged" });

    expect((await listAgentSessions(svc(), { task: p.card })).sessions).toHaveLength(1);
    expect((await listAgentSessions(svc(), { project: p.key, agent: "outro" })).sessions).toEqual(
      [],
    );
  });

  it("the agent filter comes after the PRs go to the session running then", async () => {
    const p = await reviewProject();
    const a = (await createAgentToken(svc(), { name: "agente-a", scope: "write" })).token;
    const b = (await createAgentToken(svc(), { name: "agente-b", scope: "write" })).token;
    await claimTask(svc({ type: "agent", id: a.id, name: "agente-a", scope: "write" }), p.card);
    await updateTask(svc(), p.card, { status: "todo" }); // out of in progress: free to claim
    await claimTask(svc({ type: "agent", id: b.id, name: "agente-b", scope: "write" }), p.card);
    const task = await getTask(svc(), p.card);
    const t0 = new Date("2026-12-20T12:00:00Z");
    const claims = await testDb.db
      .select()
      .from(activity)
      .where(and(eq(activity.taskId, task.id), eq(activity.action, "task.claimed")));
    for (const c of claims) {
      const offset = c.actorName === "agente-a" ? 0 : 60;
      await testDb.db
        .update(activity)
        .set({ createdAt: new Date(t0.getTime() + offset * 60_000) })
        .where(eq(activity.id, c.id));
    }
    await deliver("pull_request", pull(p.app, { action: "synchronize" }), stub().deps);
    await testDb.db
      .update(taskLinks)
      .set({ createdAt: new Date(t0.getTime() + 90 * 60_000) })
      .where(eq(taskLinks.taskId, task.id));

    const onlyA = await listAgentSessions(svc(), { project: p.key, agent: "agente-a" });
    expect(onlyA.sessions).toHaveLength(1);
    expect(onlyA.sessions[0].pullRequests).toEqual([]);
    expect(onlyA.agents).toEqual(["agente-a", "agente-b"]);
    const onlyB = await listAgentSessions(svc(), { project: p.key, agent: "agente-b" });
    expect(onlyB.sessions[0].pullRequests.map((pr) => pr.number)).toEqual(["7"]);
  });

  it("an open session has no end and no total", async () => {
    const p = await reviewProject();
    const { token } = await createAgentToken(svc(), { name: "orca", scope: "write" });
    await claimTask(svc({ type: "agent", id: token.id, name: "orca", scope: "write" }), p.card);
    const [s] = (await listAgentSessions(svc(), { project: p.key })).sessions;
    expect(s.endedAt).toBeNull();
    expect(s.durations).toEqual({ toPullRequest: null, toMerge: null, total: null });
    expect(s.events.map((e) => e.kind)).toEqual(["claim", "comment"]);
  });
});

describe("T3.8: what an automatic review may send", () => {
  it("a manual card is reviewed only on demand: the webhook queues nothing for it", async () => {
    const p = await reviewProject();
    const manual = await createTask(svc(), {
      project: p.id,
      title: "Cerca manual",
      descriptionMd: "Texto do cartão manual.",
    });
    await addChecklistItem(svc(), manual.id, { text: "Cerca firme" });
    const ref = `${p.key}-${manual.number}`;
    const s = stub({ reply: verdicts(1) });
    const payload = pull(p.app);
    payload.pull_request.title = `${ref} Cerca`;
    payload.pull_request.head.ref = "cerca";
    const { handled, later } = await deliver("pull_request", payload, s.deps);
    expect(handled).not.toContain("reviews:");
    await runAll(later);
    expect(await reviewsOf(ref)).toHaveLength(0);
    expect(s.ai.requests).toHaveLength(0);

    // Asked for, it is reviewed.
    const { review } = await requestPrReview(svc(), ref, {}, s.deps);
    expect(review).toMatchObject({ status: "done", trigger: "manual" });
    expect(JSON.stringify(s.ai.requests[0])).toContain("Cerca firme");
  });

  it("AI turned off after a review was queued: skipped, no GitHub read, no call", async () => {
    const p = await reviewProject();
    const s = stub();
    const { later } = await deliver("pull_request", pull(p.app), s.deps);
    const [queued] = await reviewsOf(p.card);
    expect(queued.status).toBe("pending");
    await setProjectAiEnabled(svc(), p.id, false);
    await runAll(later);
    await processPendingReviews(testDb.db, s.deps, 10);
    const [after] = await reviewsOf(p.card);
    expect(after).toMatchObject({ status: "skipped", error: "ai_not_enabled" });
    expect(s.reads).toBe(0);
    expect(s.ai.requests).toHaveLength(0);
  });

  it("sends at most 30 criteria; the comment says how many were left out", async () => {
    const p = await reviewProject();
    await linked(p);
    const task = await getTask(svc(), p.card);
    // Two from the plan, 33 from the checklist: 35 in all.
    for (let i = 1; i <= 33; i++) await addChecklistItem(svc(), task.id, { text: `Item ${i}` });
    const s = stub({ reply: verdicts(REVIEW_CRITERIA_LIMIT) });
    const { review } = await requestPrReview(svc(), p.card, {}, s.deps);
    expect(review.status).toBe("done");
    expect(review.result?.criteria).toHaveLength(REVIEW_CRITERIA_LIMIT);
    const sent = JSON.stringify(s.ai.requests[0]);
    expect(sent).toContain(`Avalie os ${REVIEW_CRITERIA_LIMIT} critério(s)`);
    expect(sent).toContain("Item 28");
    expect(sent).not.toContain("Item 29");
    const [comment] = await reviewerComments(p.card);
    expect(comment.bodyMd).toContain("5 critério(s) além dos 30 primeiros ficaram fora");
  });
});
