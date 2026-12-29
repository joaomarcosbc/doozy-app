import { sign } from "@octokit/webhooks-methods";
import { and, eq } from "drizzle-orm";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { previousWeek } from "@/lib/digest";
import { AI_PURPOSES } from "@/lib/domain";
import type { AiClient, AiRequest } from "@/server/ai/client";
import { fakeAiClient } from "@/server/ai/fake";
import { SYSTEM_ACTOR, type Actor } from "@/server/auth/actor";
import {
  aiRuns,
  brainHealthInputs,
  brainHealthRuns,
  columns,
  digests,
  githubInstallations,
  prReviews,
  projects,
  repoCommits,
  repoDeployments,
  repoPullRequests,
  taskLinks,
  tasks,
} from "@/server/db/schema";
import { notConfiguredMailer } from "@/server/email/mailer";
import { processPendingReviews, requestPrReview, type ReviewDeps } from "@/server/github/pr-review";
import { handleGitHubWebhook } from "@/server/github/webhook";
import type { PullRequestDiff } from "@/server/review/diff";
import { runAi, type AiRuntime } from "@/server/services/ai";
import { suggestCriteria, suggestNextTask, suggestSplit } from "@/server/services/ai-actions";
import { BRAIN_SHARED_NOTE, PLAN_SHARED_NOTE } from "@/server/services/ai-context";
import { addComment } from "@/server/services/comments";
import { addDependency } from "@/server/services/dependencies";
import { generateDigestNow, runWeeklyDigests } from "@/server/services/digests";
import { suggestGaps, type GapReader } from "@/server/services/gap-analysis";
import { importPlan } from "@/server/services/plan-import";
import { queuePrReview } from "@/server/services/pr-reviews";
import { archiveProject, createProject, setProjectAiEnabled } from "@/server/services/projects";
import { createSuggestions } from "@/server/services/suggestions";
import { addChecklistItem, createTask, moveTask } from "@/server/services/tasks";
import { createAgentToken } from "@/server/services/tokens";

import { apiClient } from "../helpers/api";
import { setupTestDb } from "../helpers/db";
import { callTool, mcpClient } from "../helpers/mcp";

// T3.8 (ADR-0004): the cross-cutting isolation test. Every AI entry point runs here against one
// capturing fake model and a GitHub stub that serves marker text and records what it read. A
// project with AI off (`ZQXOF`) and an archived AI-on one (`ZQXAR`) carry a marker (`zqx`, any
// case) in every field, and are cross-linked to the AI-on projects in every way Doozy allows:
// a dependency, a PR citing a card, a shared app repo, a shared brain (GitHub and upload). No
// request may carry the marker, their keys, ids or repos, and their repos are never read.
//
// **A new AI entry point must join this test**: the last check iterates over `AI_PURPOSES`, so a
// new purpose fails it until it's called here. Synthetic content only.

const testDb = setupTestDb();
const db = () => testDb.db;
const JOAO: Actor = { type: "user", id: "u-joao", name: "João" };
const svc = (actor: Actor = JOAO) => ({ db: testDb.db, actor });
const SECRET = "isolation-webhook-secret";
const DAY = 86_400_000;
const MARK = "zqx";

/**
 * Runs (once) right before `runAi` assembles its context: the general digest picked its projects
 * already, so a project turned off here is a race between that pick and the context.
 */
const contextHook = vi.hoisted(() => ({ before: null as (() => Promise<void>) | null }));
vi.mock("@/server/services/ai-context", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/services/ai-context")>();
  return {
    ...actual,
    assembleAiContext: async (...args: Parameters<typeof actual.assembleAiContext>) => {
      const hook = contextHook.before;
      contextHook.before = null;
      if (hook) await hook();
      return actual.assembleAiContext(...args);
    },
  };
});

// ---- the model ----

const textOf = (request: AiRequest) =>
  [
    ...(request.system as Array<{ text: string }>).map((b) => b.text),
    ...(request.messages[0].content as Array<{ text: string }>).map((b) => b.text),
  ].join("\n");

/** A valid answer for whichever feature asked. */
function answer(request: AiRequest): unknown {
  const text = textOf(request);
  if (text.includes("resumo semanal")) {
    return {
      summary: "Semana.",
      done: [],
      blocked: [],
      next_steps: [],
      risks: [],
      suggestions: [],
    };
  }
  const review = /Avalie os (\d+) critério/.exec(text);
  if (review) {
    return {
      summary: "Revisado.",
      criteria: Array.from({ length: Number(review[1]) }, (_, i) => ({
        criterion: i + 1,
        verdict: "unverifiable",
        reason: "Depende de rodar.",
        evidence: [],
      })),
    };
  }
  if (text.includes("O que está faltando em")) return { gaps: [], resolved_earlier: [] };
  const next = /<candidates[^>]*>\n1\. (\S+)/.exec(text);
  if (next) return { task_ref: next[1], rationale: "O primeiro da regra." };
  if (text.includes("Quebre ")) {
    return {
      rationale: "Duas partes.",
      tasks: [
        { title: "Parte A", prompt: "Faça A.", criteria: ["A feito"] },
        { title: "Parte B", prompt: "Faça B.", criteria: ["B feito"] },
      ],
    };
  }
  if (text.includes("Escreva os critérios")) return { rationale: "Cobre.", criteria: ["Feito"] };
  return { ok: true };
}

const fake = fakeAiClient(answer);
/** Runs `beforeCall` (once) just before a request reaches the fake: a race in the middle. */
let beforeCall: (() => Promise<void>) | null = null;
const client: AiClient = {
  async createMessage(request, options) {
    const hook = beforeCall;
    beforeCall = null;
    if (hook) await hook();
    return fake.createMessage(request, options);
  },
};
const runtime: AiRuntime = { client, model: "claude-opus-5-5", budgetUsd: 1_000 };

// ---- GitHub ----

const HEAD = "a".repeat(40);
const HEAD2 = "c".repeat(40);
type StubRepo = { files: Record<string, string> };
const repos = new Map<string, StubRepo>();
const reads: string[] = [];
/** Runs (once) when `readFile` is called on `repo`: the race variant flips a project there. */
let onRead: { repo: string; run: () => Promise<void> } | null = null;
let prHead = HEAD;

const gapReader: GapReader = {
  async headCommit(_i, fullName) {
    reads.push(fullName.toLowerCase());
    return "f".repeat(40);
  },
  async readTree(_i, fullName) {
    reads.push(fullName.toLowerCase());
    const files = repos.get(fullName.toLowerCase())?.files ?? {};
    return {
      truncated: false,
      entries: Object.entries(files).map(([path, text]) => ({
        path,
        type: "blob" as const,
        size: text.length,
        mode: "100644",
      })),
    };
  },
  async readFile(_i, fullName, path) {
    reads.push(fullName.toLowerCase());
    const hook = onRead;
    if (hook && hook.repo === fullName.toLowerCase()) {
      onRead = null;
      await hook.run();
    }
    return repos.get(fullName.toLowerCase())?.files[path] ?? null;
  },
};

const diffOf = (repo: string, number: number): PullRequestDiff => {
  const marker = repo.includes(MARK) ? " zqxmk-diff" : "";
  return {
    number,
    state: "open",
    draft: false,
    headSha: prHead,
    headRepo: null,
    authorAssociation: "OWNER",
    url: `https://github.com/${repo}/pull/${number}`,
    files: [
      {
        filename: "src/horta.ts",
        status: "modified",
        additions: 1,
        deletions: 0,
        patch: `@@ -1,1 +1,2 @@\n export const a = 1;\n+export const medido = true;${marker}`,
      },
    ],
    filesComplete: true,
  };
};

const reviewDeps: ReviewDeps = {
  ai: runtime,
  github: {
    async readPullRequestDiff(_i, repo, number) {
      reads.push(repo.toLowerCase());
      return diffOf(repo, number);
    },
    async commentOnPullRequest() {
      return { status: "posted", url: "https://github.com/c/1" };
    },
  },
};

let deliveries = 0;
async function deliver(event: string, payload: unknown) {
  const body = JSON.stringify(payload);
  const later: Array<() => Promise<unknown>> = [];
  const res = await handleGitHubWebhook(
    new Request("http://localhost/api/github/webhook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": event,
        "x-github-delivery": `isolation-${++deliveries}`,
        "x-hub-signature-256": await sign(SECRET, body),
      },
      body,
    }),
    {
      db,
      secret: () => SECRET,
      client: () => null,
      afterResponse: (task) => later.push(task),
      reviews: () => reviewDeps,
    },
  );
  expect(res.status).toBe(200);
  for (const task of later) await task();
}

const pull = (repo: string, number: number, title: string, branch: string) => ({
  action: "opened",
  number,
  pull_request: {
    html_url: `https://github.com/${repo}/pull/${number}`,
    title,
    body: null,
    state: "open",
    merged: false,
    draft: false,
    head: { ref: branch, sha: HEAD, repo: { full_name: repo } },
    base: { ref: "main" },
    user: { login: "joao" },
    author_association: "OWNER",
  },
  repository: { full_name: repo, default_branch: "main" },
});

// ---- the brains ----

/** The AI-off project's plan: a GitHub brain and an upload brain on the same folder hold it. */
const OFF_PLAN = [
  "## FASE 0 — Fase ZQXMK-EPIC",
  "",
  "### T0.1 — Tarefa ZQXMK-PLANTITLE",
  "**Prompt:**",
  "> Prompt ZQXMK-PROMPT.",
  "",
  "**Critérios de aceite:**",
  "- [ ] Critério ZQXMK-CRIT",
  "",
  "> ⚠️ **PENDÊNCIA:** Pendência ZQXMK-PEND",
  "",
  "### T0.2 — Outra ZQXMK-PLANTITLE2",
  "**Prompt:**",
  "> Prompt ZQXMK-PROMPT2.",
  "",
].join("\n");
const OFF_QUESTIONS = [
  "| # | Pergunta | Quem | Resposta |",
  "|---|---|---|---|",
  "| P1 | Pergunta ZQXMK-QUESTION? | J | |",
  "| P2 | Respondida ZQXMK-Q2? | J | Resposta ZQXMK-ANSWER |",
].join("\n");
const OFF_DECISIONS = [
  "| Data | Decisão | ADR |",
  "|---|---|---|",
  "| 20/11/2026 | Decisão ZQXMK-DECISION | — |",
].join("\n");

const ON_PLAN = (marker = "") =>
  [
    "## FASE 0 — Base",
    "",
    `### T0.1 — Medir o canteiro${marker}`,
    "**Prompt:**",
    `> Meça o canteiro${marker}.`,
    "",
    "**Critérios de aceite:**",
    "- [ ] O canteiro está medido",
    "- [ ] A medida aparece na tela",
    "",
    `### T0.2 — Comprar sementes${marker}`,
    "**Prompt:**",
    "> Compre sementes.",
    "",
  ].join("\n");

const OFF_APP = "exemplo/zqx-app";
const OFF_BRAIN = "exemplo/zqx-brain";
const AR_APP = "exemplo/zqx-arq-app";
const AR_BRAIN = "exemplo/zqx-arq-brain";
const ON1_APP = "exemplo/liga-app";
const ON2_BRAIN = "exemplo/ligb-brain";
const ON3_APP = "exemplo/ligc-app";
const CLOSED_REPOS = [OFF_APP, OFF_BRAIN, AR_APP, AR_BRAIN];

const cleanRepo = (name: string): StubRepo => ({
  files: {
    "README.md": `# ${name}\nUm app.`,
    "package.json": '{ "name": "app" }',
    "produto/PRD-App.md": "# PRD\nO produto.",
    "arquitetura/adr/0001-brain.md": "# ADR-0001 — Brain\n- **Status:** Aceito",
  },
});
const markedRepo = (): StubRepo => ({
  files: {
    "README.md": "# ZQXMK-README",
    "package.json": '{ "name": "zqxmk-package" }',
    "produto/PRD-App.md": "# PRD ZQXMK-PRD",
    "arquitetura/adr/0001-brain.md": "# ADR-0001 — ZQXMK-ADRFILE\n- **Status:** Aceito",
  },
});

type Seeded = {
  off: { id: string; key: string };
  ar: { id: string; key: string };
  on1: { id: string; key: string };
  on2: { id: string; key: string };
  on3: { id: string; key: string };
  on1Manual: string;
  on3Manual: string;
};
let s: Seeded;
let writeToken = "";

async function project(key: string, name: string) {
  const p = await createProject(svc(), { key, name });
  return { id: p.id, key };
}
async function link(id: string, fields: Partial<typeof projects.$inferInsert>): Promise<void> {
  await testDb.db.update(projects).set(fields).where(eq(projects.id, id));
}
const refOf = async (projectId: string, planRef: string) => {
  const [row] = await testDb.db
    .select({ number: tasks.number, key: projects.key })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(and(eq(tasks.projectId, projectId), eq(tasks.planRef, planRef)));
  return `${row.key}-${row.number}`;
};
async function toDone(projectId: string, taskId: string) {
  const [done] = await testDb.db
    .select()
    .from(columns)
    .where(and(eq(columns.projectId, projectId), eq(columns.status, "done")));
  await moveTask(svc(), taskId, { columnId: done.id });
}

/** Marker rows of a repo (activity) and of a card (links), as webhooks and syncs leave them. */
async function repoActivity(repo: string, tag: string, taskId: string) {
  const now = new Date();
  await testDb.db.insert(repoPullRequests).values({
    repo,
    number: 31,
    title: `PR ZQXMK-PRTITLE-${tag}`,
    url: `https://github.com/${repo}/pull/31`,
    state: "open",
    headRef: `zqxmk-branch-${tag}`,
    openedAt: now,
  });
  await testDb.db.insert(repoCommits).values({
    repo,
    sha: `${tag}`.padEnd(40, "0"),
    message: `Commit ZQXMK-COMMIT-${tag}`,
    url: `https://github.com/${repo}/commit/x`,
    committedAt: now,
  });
  await testDb.db.insert(repoDeployments).values({
    repo,
    environment: `zqxmk-env-${tag}`,
    deploymentId: 1,
    sha: "0".repeat(40),
    state: "success",
    deployedAt: now,
    statusAt: now,
  });
  await testDb.db.insert(taskLinks).values([
    {
      taskId,
      kind: "pr",
      repo,
      ref: "31",
      url: `https://github.com/${repo}/pull/31`,
      title: `Link ZQXMK-LINKTITLE-${tag}`,
      state: "open",
      movesCard: true,
    },
    {
      taskId,
      kind: "branch",
      repo,
      ref: `zqxmk-linkbranch-${tag}`,
      url: `https://github.com/${repo}/tree/x`,
      state: "open",
    },
  ]);
}

/** A closed project's leftovers from when its AI was on, and its health rows. */
async function leftovers(projectId: string, key: string, tag: string) {
  const health = [
    {
      rule: "missing_files",
      status: "warning",
      findings: [
        {
          rule: "missing_files",
          severity: "warning",
          message: `Falta ZQXMK-HEALTH-${tag}`,
          target: { type: "project" },
        },
      ],
    },
  ];
  await testDb.db
    .insert(brainHealthRuns)
    .values({
      projectId,
      trigger: "manual",
      results: health as never,
      errors: 0,
      warnings: 1,
      suggestionsCreated: 0,
      ranAt: new Date(),
    })
    .onConflictDoUpdate({ target: brainHealthRuns.projectId, set: { results: health as never } });
  const adrs = [
    {
      path: "arquitetura/adr/0001-x.md",
      title: `ZQXMK-ADRTITLE-${tag}`,
      status: "Proposto",
      date: null,
    },
  ];
  await testDb.db
    .insert(brainHealthInputs)
    .values({ projectId, adrs, filesSource: "upload" })
    .onConflictDoUpdate({
      target: brainHealthInputs.projectId,
      set: { adrs, filesSource: "upload" },
    });
  await createSuggestions(svc(), [
    {
      kind: "note",
      origin: "gap_analysis",
      project: key,
      rationale: `Sugestão ZQXMK-SUGG-${tag}`,
      action: { text: `Nota ZQXMK-NOTE-${tag}` },
    },
  ]);
  await testDb.db.insert(digests).values({
    projectId,
    periodStart: previousWeek(new Date(Date.now() - 21 * DAY)).start,
    status: "ok",
    content: {
      summary: `Resumo ZQXMK-DIGEST-${tag}`,
      done: [],
      blocked: [],
      nextSteps: [],
      risks: [],
    },
  });
}

async function seed(): Promise<Seeded> {
  // Every repo is in the App's installation: only the isolation rules keep the closed ones unread.
  for (const r of [OFF_APP, OFF_BRAIN, AR_APP, AR_BRAIN]) repos.set(r, markedRepo());
  for (const r of [ON1_APP, ON2_BRAIN, ON3_APP]) repos.set(r, cleanRepo(r));
  await testDb.db.insert(githubInstallations).values({
    installationId: 8801,
    accountLogin: "exemplo",
    accountType: "Organization",
    repositorySelection: "all",
    repos: [...repos.keys()].map((fullName, i) => ({
      id: 8801_00 + i,
      fullName,
      private: true,
      defaultBranch: "main",
    })),
  });

  // ZQXOF: AI off, a marker everywhere.
  const off = await project("ZQXOF", "Sigilo ZQXMK-NAME");
  await importPlan(svc(), off.id, {
    markdown: OFF_PLAN,
    source: "upload",
    questions: { markdown: OFF_QUESTIONS },
    decisions: { markdown: OFF_DECISIONS },
  });
  await link(off.id, {
    appRepo: OFF_APP,
    brainSource: "github",
    brainRepo: OFF_BRAIN,
    planPath: "produto/Plano.md",
    questionsPath: "operacao/perguntas.md",
    decisionsPath: "decisoes.md",
    brainLocalPath: "~/dev/zqx-brain",
  });
  const offManual = await createTask(svc(), {
    project: off.id,
    title: "Manual ZQXMK-MTITLE",
    descriptionMd: "Descrição ZQXMK-MDESC",
  });
  await addChecklistItem(svc(), offManual.id, { text: "Item ZQXMK-CHECK" });
  await addComment(svc(), offManual.id, { bodyMd: "Comentário ZQXMK-COMMENT" });
  const offDone = await createTask(svc(), { project: off.id, title: "Feito ZQXMK-DONE" });
  await toDone(off.id, offDone.id);
  const [offPlanCard] = await testDb.db
    .select()
    .from(tasks)
    .where(and(eq(tasks.projectId, off.id), eq(tasks.planRef, "T0.1")));
  await repoActivity(OFF_APP, "off", offPlanCard.id);
  await leftovers(off.id, off.key, "off");
  // A review queued while its AI was on (below, it's turned off before the queue runs).
  await setProjectAiEnabled(svc(), off.id, true);
  await queuePrReview(svc(), {
    taskId: offPlanCard.id,
    repo: OFF_APP,
    prNumber: 31,
    headSha: HEAD,
    trigger: "webhook",
  });
  await setProjectAiEnabled(svc(), off.id, false);

  // ZQXAR: AI on, but archived.
  const ar = await project("ZQXAR", "Arquivo ZQXMK-ARNAME");
  await importPlan(svc(), ar.id, {
    markdown: OFF_PLAN.replaceAll("ZQXMK-", "ZQXMK-AR-"),
    source: "upload",
    questions: { markdown: OFF_QUESTIONS.replaceAll("ZQXMK-", "ZQXMK-AR-") },
    decisions: { markdown: OFF_DECISIONS.replaceAll("ZQXMK-", "ZQXMK-AR-") },
  });
  await link(ar.id, {
    appRepo: AR_APP,
    brainSource: "github",
    brainRepo: AR_BRAIN,
    planPath: "produto/Plano.md",
  });
  const [arCard] = await testDb.db.select().from(tasks).where(eq(tasks.projectId, ar.id));
  await repoActivity(AR_APP, "ar", arCard.id);
  await leftovers(ar.id, ar.key, "ar");
  await setProjectAiEnabled(svc(), ar.id, true);
  await archiveProject(svc(), ar.id);

  // LIGA: AI on; its brain repo is ZQXOF's (another plan file, the same questions and decisions).
  const on1 = await project("LIGA", "Liga Um");
  await importPlan(svc(), on1.id, {
    markdown: ON_PLAN(),
    source: "upload",
    questions: { markdown: OFF_QUESTIONS },
    decisions: { markdown: OFF_DECISIONS },
  });
  await link(on1.id, {
    appRepo: ON1_APP,
    brainSource: "github",
    brainRepo: "Exemplo/ZQX-Brain",
    planPath: "produto/Plano-LIGA.md",
    questionsPath: "operacao/perguntas.md",
    decisionsPath: "decisoes.md",
  });
  const on1Manual = await createTask(svc(), {
    project: on1.id,
    title: "Cerca nova",
    descriptionMd: "Cerca de arame.",
  });
  await addChecklistItem(svc(), on1Manual.id, { text: "Comprar arame" });
  // A card waiting on ZQXOF's done card.
  await addDependency(svc(), await refOf(on1.id, "T0.2"), { dependsOn: offDone.id });
  // A PR of the archived project's repo linked to a LIGA card.
  const [on1Card] = await testDb.db
    .select()
    .from(tasks)
    .where(and(eq(tasks.projectId, on1.id), eq(tasks.planRef, "T0.1")));
  await testDb.db.insert(taskLinks).values({
    taskId: on1Card.id,
    kind: "pr",
    repo: AR_APP,
    ref: "41",
    url: `https://github.com/${AR_APP}/pull/41`,
    title: "Link ZQXMK-ARLINK",
    state: "open",
    movesCard: true,
  });
  await setProjectAiEnabled(svc(), on1.id, true);

  // LIGB: AI on; its app repo is ZQXOF's.
  const on2 = await project("LIGB", "Liga Dois");
  await importPlan(svc(), on2.id, { markdown: ON_PLAN(), source: "upload" });
  await link(on2.id, {
    appRepo: "Exemplo/ZQX-App",
    brainSource: "github",
    brainRepo: ON2_BRAIN,
    planPath: "produto/Plano.md",
  });
  await setProjectAiEnabled(svc(), on2.id, true);

  // LIGC: AI on; an upload brain in ZQXOF's brain folder (spelled differently), the same plan file.
  const on3 = await project("LIGC", "Liga Três");
  await importPlan(svc(), on3.id, {
    markdown: OFF_PLAN,
    source: "upload",
    questions: { markdown: OFF_QUESTIONS },
    decisions: { markdown: OFF_DECISIONS },
  });
  await link(on3.id, {
    appRepo: ON3_APP,
    brainSource: "upload",
    brainLocalPath: "/home/exemplo/dev/./zqx-brain/",
    planPath: "./produto/Plano.md",
  });
  const on3Manual = await createTask(svc(), { project: on3.id, title: "Portão novo" });
  await setProjectAiEnabled(svc(), on3.id, true);

  // An ZQXOF-repo PR citing a LIGA card (the webhook links it), and LIGA's own PR.
  await deliver(
    "pull_request",
    pull(OFF_APP, 31, `${await refOf(on1.id, "T0.1")} ZQXMK-PRCITE`, "zqxmk-cite"),
  );

  return {
    off,
    ar,
    on1,
    on2,
    on3,
    on1Manual: `LIGA-${on1Manual.number}`,
    on3Manual: `LIGC-${on3Manual.number}`,
  };
}

// ---- checks ----

/** What must never be in a request. */
const forbidden = () => [MARK, s.off.key, s.off.id, s.ar.key, s.ar.id, ...CLOSED_REPOS];

function expectClean(requests: AiRequest[], extra: string[] = []) {
  for (const [i, request] of requests.entries()) {
    const sent = JSON.stringify(request).toLowerCase();
    for (const leak of [...forbidden(), ...extra]) {
      const at = sent.indexOf(leak.toLowerCase());
      const near = at < 0 ? "" : sent.slice(Math.max(0, at - 80), at + 80);
      expect(at, `request ${i} carries "${leak}": …${near}…`).toBe(-1);
    }
  }
}

async function refusal(
  promise: Promise<unknown>,
): Promise<{ code: string; reason: string; cause?: string }> {
  const error = (await promise.then(
    () => null,
    (e: unknown) => e,
  )) as { code?: string; details?: { reason?: string; cause?: string } } | null;
  expect(error).not.toBeNull();
  return {
    code: String(error?.code),
    reason: String(error?.details?.reason),
    ...(error?.details?.cause ? { cause: error.details.cause } : {}),
  };
}

async function domainReason(promise: Promise<unknown>): Promise<string> {
  return (await refusal(promise)).reason;
}

describe("AI isolation (T3.8, ADR-0004)", () => {
  beforeAll(async () => {
    s = await seed();
    writeToken = (await createAgentToken(svc(), { name: "isolamento", scope: "write" })).value;
  });

  it("runAi with every project id sends only the AI-on ones, and none of the closed content", async () => {
    const before = fake.requests.length;
    const { context } = await runAi(svc(), runtime, {
      purpose: "review",
      projectIds: [s.off.id, s.ar.id, s.on1.id, s.on2.id, s.on3.id],
      system: "Teste de isolamento.",
      prompt: "Tudo certo?",
      schema: z.object({ ok: z.boolean() }).strict(),
    });
    expect(context.projects.map((p) => p.key)).toEqual(["LIGA", "LIGB", "LIGC"]);
    const sent = textOf(fake.requests[before]);
    // The shared brain's questions and decisions are left out, and said so.
    expect(sent).toContain(BRAIN_SHARED_NOTE);
    // LIGC's plan is ZQXOF's plan file: its cards' plan text is left out.
    expect(sent).toContain(PLAN_SHARED_NOTE);
    // LIGA's own plan (another file in that brain) still goes.
    expect(sent).toContain("Medir o canteiro");
    expectClean(fake.requests);
  });

  it("the T3.5 actions: next task, split and criteria (manual and plan cards)", async () => {
    await suggestNextTask(svc(), runtime, s.on1.key);
    await suggestSplit(svc(), runtime, await refOf(s.on1.id, "T0.1"));
    await suggestCriteria(svc(), runtime, s.on1Manual);
    await suggestCriteria(svc(), runtime, await refOf(s.on1.id, "T0.2"));
    await suggestCriteria(svc(), runtime, s.on3Manual);
    // A card of LIGC's plan is ZQXOF's plan text: refused, nothing sent.
    const count = fake.requests.length;
    expect(await domainReason(suggestSplit(svc(), runtime, await refOf(s.on3.id, "T0.1")))).toBe(
      "ai_brain_shared",
    );
    expect(fake.requests).toHaveLength(count);
    // The closed projects themselves: refused.
    expect(await refusal(suggestSplit(svc(), runtime, "ZQXOF-3"))).toEqual({
      code: "conflict",
      reason: "ai_not_enabled",
    });
    expect(await refusal(suggestSplit(svc(), runtime, "ZQXAR-1"))).toEqual({
      code: "conflict",
      reason: "ai_project_archived",
    });
    expect(await refusal(suggestNextTask(svc(), runtime, s.off.key))).toEqual({
      code: "conflict",
      reason: "ai_not_enabled",
    });
    expect(fake.requests).toHaveLength(count);
    expectClean(fake.requests);
  });

  it("O que está faltando: never reads a closed repo", async () => {
    for (const p of [s.on1, s.on2, s.on3]) {
      await suggestGaps(svc(), runtime, p.key, { github: gapReader });
    }
    expect(await refusal(suggestGaps(svc(), runtime, s.off.key, { github: gapReader }))).toEqual({
      code: "conflict",
      reason: "ai_not_enabled",
    });
    // LIGA's app repo and LIGB's brain were read; the shared ones weren't.
    expect(reads).toContain(ON1_APP);
    expect(reads).toContain(ON2_BRAIN);
    expectClean(fake.requests);
  });

  it("O que está faltando: a brain shared with ZQXOF drops its health findings and ADR headers", async () => {
    // Health runs and `brain-sync` ADR headers of the AI-on projects whose brain is ZQXOF's: the
    // brain rules' findings (SHMK) are about that brain; the others (KEEPMK) are their own.
    const finding = (rule: string, message: string) => ({
      rule,
      status: "warning",
      findings: [{ rule, severity: "warning", message, target: { type: "project" } }],
    });
    const brainRules = [
      "missing_files",
      "adr_proposed_stale",
      "decisions_stale",
      "open_question_pendency",
      "plan_missing_criteria",
      "plan_unknown_dependency",
      "plan_divergence",
    ];
    const healthOf = (p: { id: string; key: string }) => [
      ...brainRules.map((rule) => finding(rule, `Achado SHMK-${rule}-${p.key}`)),
      // `done_without_pr` names plan cards: dropped only where the plan file is shared (LIGC).
      finding("done_without_pr", `Achado ${p === s.on3 ? "SHMK" : "KEEPMK"}-done-${p.key}`),
      finding("stale_branch", `Achado KEEPMK-stale-${p.key}`),
    ];
    for (const p of [s.on1, s.on3]) {
      const results = healthOf(p);
      await testDb.db
        .insert(brainHealthRuns)
        .values({
          projectId: p.id,
          trigger: "manual",
          results: results as never,
          errors: 0,
          warnings: results.length,
          suggestionsCreated: 0,
          ranAt: new Date(),
        })
        .onConflictDoUpdate({
          target: brainHealthRuns.projectId,
          set: { results: results as never, ranAt: new Date() },
        });
    }
    const adrs = [
      { path: "arquitetura/adr/0007-x.md", title: "SHMK-ADRTITLE", status: "Proposto", date: null },
    ];
    // LIGC's brain is an upload: its headers would go if the brain weren't shared.
    await testDb.db
      .insert(brainHealthInputs)
      .values({ projectId: s.on3.id, adrs, filesSource: "upload" })
      .onConflictDoUpdate({
        target: brainHealthInputs.projectId,
        set: { adrs, filesSource: "upload", filesRepo: null },
      });
    await testDb.db
      .insert(brainHealthInputs)
      .values({ projectId: s.on1.id, adrs, filesSource: "github", filesRepo: OFF_BRAIN })
      .onConflictDoUpdate({
        target: brainHealthInputs.projectId,
        set: { adrs, filesSource: "github", filesRepo: OFF_BRAIN },
      });

    const before = fake.requests.length;
    for (const p of [s.on1, s.on3]) {
      await suggestGaps(svc(), runtime, p.key, { github: gapReader });
    }
    const sent = fake.requests.slice(before);
    expect(sent).toHaveLength(2);
    const [liga, ligc] = sent.map(textOf);
    // The health run did go: the rules about the project's own repo and cards are there.
    expect(liga).toContain("KEEPMK-stale-LIGA");
    expect(liga).toContain("KEEPMK-done-LIGA");
    expect(ligc).toContain("KEEPMK-stale-LIGC");
    for (const text of [liga, ligc]) {
      expect(text).toContain("O brain é compartilhado com um projeto sem IA ou arquivado");
    }
    expectClean(sent, ["SHMK"]);
    expectClean(fake.requests);
  });

  it("digests: each project, the general one, and the weekly run", async () => {
    for (const p of [s.on1, s.on2, s.on3]) {
      expect((await generateDigestNow(svc(), runtime, { project: p.key })).status).toBe("ok");
    }
    expect((await generateDigestNow(svc(), runtime, { project: null })).status).toBe("ok");
    expect(await refusal(generateDigestNow(svc(), runtime, { project: s.off.key }))).toEqual({
      code: "conflict",
      reason: "ai_not_enabled",
    });
    expect(await refusal(generateDigestNow(svc(), runtime, { project: s.ar.key }))).toEqual({
      code: "conflict",
      reason: "ai_project_archived",
    });
    const report = await runWeeklyDigests(svc(SYSTEM_ACTOR), runtime, notConfiguredMailer, {
      now: new Date(Date.now() + 7 * DAY),
      baseUrl: "https://doozy.test",
    });
    expect(report.generated.map((g) => g.project)).toEqual(["LIGA", "LIGB", "LIGC", null]);
    expectClean(fake.requests);
  });

  it("the criteria reviewer: webhook queue, a review queued before AI was off, on demand", async () => {
    const card = await refOf(s.on1.id, "T0.1");
    const before = fake.requests.length;
    await deliver("pull_request", pull(ON1_APP, 21, `${card} Medir`, "t0.1-medir"));
    // ZQXOF's review was queued while its AI was on: it's skipped, with no call.
    await processPendingReviews(db(), reviewDeps, 10);
    const [offReview] = await testDb.db
      .select()
      .from(prReviews)
      .where(eq(prReviews.projectId, s.off.id));
    expect(offReview).toMatchObject({ status: "skipped", error: "ai_not_enabled" });
    expect(fake.requests.length).toBe(before + 1);

    // On demand, at a new head; the PR from ZQXOF's repo can't be reviewed.
    prHead = HEAD2;
    const { review } = await requestPrReview(svc(), card, { pr: 21 }, reviewDeps);
    expect(review.status).toBe("done");
    expect(await domainReason(requestPrReview(svc(), card, { pr: 31 }, reviewDeps))).toBe(
      "not_app_repo",
    );
    expect(fake.requests.length).toBe(before + 2);
    expectClean(fake.requests);
  });

  it("API and MCP: suggest_* and review_pull_request", async () => {
    const api = apiClient(db, {
      ai: () => runtime,
      reviewer: () => reviewDeps,
      github: () => gapReader,
    });
    const post = (path: string) => api.call("POST", path, { token: writeToken, body: {} });
    expect((await post(`/projects/${s.on2.key}/suggestions/next-task`)).status).toBe(200);
    expect((await post(`/tasks/${await refOf(s.on2.id, "T0.1")}/suggestions/split`)).status).toBe(
      200,
    );
    expect(
      (await post(`/tasks/${await refOf(s.on2.id, "T0.2")}/suggestions/criteria`)).status,
    ).toBe(200);
    expect((await post(`/projects/${s.on2.key}/suggestions/gaps`)).status).toBe(200);
    prHead = "d".repeat(40);
    expect((await post(`/tasks/${await refOf(s.on1.id, "T0.1")}/review`)).status).toBe(200);
    for (const path of [
      `/projects/${s.off.key}/suggestions/next-task`,
      "/tasks/ZQXOF-3/suggestions/criteria",
    ]) {
      const res = await post(path);
      expect(res.status, path).toBe(409);
      expect(res.body, path).toMatchObject({
        error: { code: "conflict", details: { reason: "ai_not_enabled" } },
      });
    }

    const mcp = await mcpClient(db, writeToken, {
      ai: () => runtime,
      reviewer: () => reviewDeps,
      github: () => gapReader,
    });
    try {
      expect((await callTool(mcp, "suggest_next_task", { project: s.on3.key })).isError).toBe(
        false,
      );
      expect((await callTool(mcp, "suggest_split", { ref: s.on3Manual })).isError).toBe(false);
      expect(
        (await callTool(mcp, "suggest_criteria", { ref: await refOf(s.on1.id, "T0.2") })).isError,
      ).toBe(false);
      expect((await callTool(mcp, "suggest_gaps", { project: s.on3.key })).isError).toBe(false);
      prHead = "e".repeat(40);
      expect(
        (await callTool(mcp, "review_pull_request", { ref: await refOf(s.on1.id, "T0.1") }))
          .isError,
      ).toBe(false);
      for (const [tool, args, reason] of [
        ["suggest_next_task", { project: s.off.key }, "ai_not_enabled"],
        ["suggest_gaps", { project: s.ar.key }, "ai_project_archived"],
        ["suggest_split", { ref: "ZQXOF-3" }, "ai_not_enabled"],
        ["review_pull_request", { ref: "ZQXOF-1" }, "ai_not_enabled"],
      ] as const) {
        const result = await callTool(mcp, tool, args);
        expect(result.isError, tool).toBe(true);
        expect(result.data, tool).toMatchObject({
          error: { code: "conflict", details: { reason } },
        });
      }
    } finally {
      await mcp.close();
    }
    expectClean(fake.requests);
  });

  it("race: a project turned off while GitHub is read, or before the general digest's call", async () => {
    const before = fake.requests.length;
    // Gap analysis: LIGB goes off while its brain is read. Nothing of LIGB may go.
    onRead = {
      repo: ON2_BRAIN,
      run: () => setProjectAiEnabled(svc(), s.on2.id, false).then(() => undefined),
    };
    expect(await refusal(suggestGaps(svc(), runtime, s.on2.key, { github: gapReader }))).toEqual({
      code: "conflict",
      reason: "ai_not_enabled",
    });
    expect(onRead).toBeNull();
    expect(fake.requests).toHaveLength(before);

    // Gap analysis: the repo LIGA was reading becomes another project's (AI off) mid-read.
    await setProjectAiEnabled(svc(), s.on2.id, true);
    const helper = await project("LIGD", "Liga Quatro");
    await link(helper.id, { appRepo: ON1_APP });
    await setProjectAiEnabled(svc(), helper.id, true);
    repos.get(ON1_APP)!.files["README.md"] = "# RACEMK-README";
    onRead = {
      repo: ON1_APP,
      run: () => setProjectAiEnabled(svc(), helper.id, false).then(() => undefined),
    };
    expect(await refusal(suggestGaps(svc(), runtime, s.on1.key, { github: gapReader }))).toEqual({
      code: "conflict",
      reason: "ai_sources_changed",
      cause: "repo_closed",
    });
    expect(onRead).toBeNull();
    expect(fake.requests).toHaveLength(before);
    await link(helper.id, { appRepo: null });

    // The weekly run: LIGB goes off during the call before the general digest's.
    await testDb.db.delete(digests);
    const later = new Date(Date.now() + 14 * DAY);
    let calls = 0;
    const flip = async () => {
      calls++;
      await setProjectAiEnabled(svc(), s.on2.id, false);
    };
    // The first call is LIGA's digest; LIGB's scope and the general digest come after it.
    beforeCall = flip;
    const report = await runWeeklyDigests(svc(SYSTEM_ACTOR), runtime, notConfiguredMailer, {
      now: later,
      baseUrl: "https://doozy.test",
    });
    expect(calls).toBe(1);
    expect(report.generated).toEqual([
      { project: "LIGA", status: "ok" },
      { project: "LIGB", status: "skipped" },
      { project: "LIGC", status: "ok" },
      { project: null, status: "ok" },
    ]);
    const after = fake.requests.slice(before + 1);
    expectClean(after, ["RACEMK", s.on2.id, 'key=\\"LIGB\\"', 'project=\\"LIGB\\"']);
    expectClean(fake.requests);
  });

  it("race: a project turned off between the general digest's pick and runAi's context", async () => {
    // LIGE: AI on, with a week of its own (plan cards created, a PR opened), all marked.
    const lige = await project("LIGE", "Liga RACEDG-NAME");
    await importPlan(svc(), lige.id, { markdown: ON_PLAN(" RACEDG-PLAN"), source: "upload" });
    await link(lige.id, { appRepo: "exemplo/racedg-app" });
    await testDb.db.insert(repoPullRequests).values({
      repo: "exemplo/racedg-app",
      number: 5,
      title: "PR RACEDG-PRTITLE",
      url: "https://github.com/exemplo/racedg-app/pull/5",
      state: "open",
      headRef: "racedg-branch",
      openedAt: new Date(),
    });
    await setProjectAiEnabled(svc(), lige.id, true);
    await setProjectAiEnabled(svc(), s.on2.id, true);

    // The general digest picks LIGA, LIGB, LIGC and LIGE; LIGE goes off right after, before
    // `runAi` builds its context. Its week must not be built, let alone sent.
    await testDb.db.delete(digests);
    let flipped = 0;
    contextHook.before = async () => {
      flipped++;
      await setProjectAiEnabled(svc(), lige.id, false);
    };
    const before = fake.requests.length;
    const view = await generateDigestNow(
      svc(),
      runtime,
      { project: null },
      { now: new Date(Date.now() + 7 * DAY) },
    );
    expect(flipped).toBe(1);
    expect(view.status).toBe("ok");
    const sent = fake.requests.slice(before);
    expect(sent).toHaveLength(1);
    const text = textOf(sent[0]);
    // The other projects' weeks were built and sent.
    expect(text).toContain('<week project="LIGA"');
    expect(text).toContain("cobrindo os projetos LIGA, LIGB, LIGC:");
    expectClean(sent, ["RACEDG", "LIGE", lige.id, "racedg-app"]);
    expectClean(fake.requests);
  });

  it("the closed projects' repos were never read, and every AI purpose was exercised", async () => {
    for (const repo of CLOSED_REPOS) expect(reads).not.toContain(repo);
    const runs = await testDb.db
      .select({ purpose: aiRuns.purpose })
      .from(aiRuns)
      .where(eq(aiRuns.status, "ok"));
    const purposes = new Set(runs.map((r) => r.purpose));
    // A new purpose (a new AI entry point) must be exercised above before this passes.
    for (const purpose of AI_PURPOSES) expect(purposes, purpose).toContain(purpose);
    expect(fake.requests.length).toBeGreaterThan(20);
    expectClean(fake.requests);
  });
});
