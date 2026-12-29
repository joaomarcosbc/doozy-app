import { and, eq, inArray, isNull } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import { previousWeek, renderDigestEmail, type DigestEmail } from "@/lib/digest";
import type { Actor } from "@/server/auth/actor";
import { SYSTEM_ACTOR } from "@/server/auth/actor";
import type { AiClient, AiRequest } from "@/server/ai/client";
import { fakeAiClient } from "@/server/ai/fake";
import {
  activity,
  aiRuns,
  columns,
  digests,
  projects,
  repoPullRequests,
  suggestions,
  taskLinks,
  tasks,
} from "@/server/db/schema";
import { notConfiguredMailer, type DigestMailer } from "@/server/email/mailer";
import { digestJobResponse } from "@/server/jobs/digests";
import { AI_MAX_INPUT_CHARS, type AiRuntime } from "@/server/services/ai";
import {
  BRAIN_SHARED_NOTE,
  CONTEXT_CUT_MARKER,
  PLAN_SHARED_NOTE,
} from "@/server/services/ai-context";
import {
  DIGEST_CONTEXT_MAX_CHARS,
  deliverDigests,
  DIGEST_CLAIM_TTL_MS,
  DIGEST_EMAIL_CLAIM_TTL_MS,
  generateDigestNow,
  latestDigest,
  listDigests,
  runWeeklyDigests,
  stalledProjects,
  type DigestOutput,
} from "@/server/services/digests";
import { DomainError } from "@/server/services/errors";
import { importPlan } from "@/server/services/plan-import";
import { archiveProject, createProject, setProjectAiEnabled } from "@/server/services/projects";
import { addComment } from "@/server/services/comments";
import { archiveTask, createTask, moveTask } from "@/server/services/tasks";

import { createAgentToken } from "@/server/services/tokens";

import { apiClient } from "../helpers/api";
import { setupTestDb } from "../helpers/db";
import { callTool, mcpClient } from "../helpers/mcp";

// T3.3 (RF-44): the weekly digest. Every model call goes to a fake client that records the
// request; nothing reaches the network. Synthetic content only.

const testDb = setupTestDb();
const JOAO: Actor = { type: "user", id: "u-joao", name: "João" };
const svc = (actor: Actor = JOAO) => ({ db: testDb.db, actor });
const BASE = "https://doozy.test";
const DAY = 86_400_000;

/** A week after today: its "previous week" is the current one, where the test's writes land. */
const NOW = new Date(Date.now() + 7 * DAY);
const WEEK = previousWeek(NOW);

const PLAN = (marker: string) =>
  [
    "## FASE 0 — Base",
    "",
    `### T0.1 — Preparar o canteiro ${marker}`,
    "**Prompt:**",
    `> Prompt ${marker}.`,
    "",
    `### T0.2 — Comprar sementes ${marker}`,
    "**Prompt:**",
    `> Compre ${marker}.`,
    "",
  ].join("\n");

const runtime = (client: AiRuntime["client"], budgetUsd = 10): AiRuntime => ({
  client,
  model: "claude-opus-5-5",
  budgetUsd,
});

const output = (overrides: Partial<DigestOutput> = {}): DigestOutput => ({
  summary: "Semana boa.",
  done: [],
  blocked: [],
  next_steps: [],
  risks: [],
  suggestions: [],
  ...overrides,
});

let n = 0;
/** A project with a synthetic plan whose every text carries `marker`. */
async function project(marker: string, ai: boolean) {
  const key = `DG${String.fromCharCode(65 + Math.floor(n / 26))}${String.fromCharCode(65 + (n++ % 26))}`;
  const p = await createProject(svc(), { key, name: `Horta ${marker}` });
  await importPlan(svc(), p.id, { markdown: PLAN(marker), source: "upload" });
  if (ai) await setProjectAiEnabled(svc(), p.id, true);
  const cards = await testDb.db
    .select()
    .from(tasks)
    .where(eq(tasks.projectId, p.id))
    .orderBy(tasks.number);
  const move = async (i: number, status: "todo" | "in_progress") => {
    const [column] = await testDb.db
      .select()
      .from(columns)
      .where(and(eq(columns.projectId, p.id), eq(columns.status, status)));
    await moveTask(svc(), cards[i].id, { columnId: column.id });
  };
  return { ...p, cards, move, ref: (i: number) => `${key}-${cards[i].number}` };
}

/** Projects that don't belong to the test at hand get their AI turned off. */
async function onlyThese(...ids: string[]) {
  const all = await testDb.db.select({ id: projects.id }).from(projects);
  for (const p of all) {
    if (!ids.includes(p.id)) {
      await testDb.db.update(projects).set({ aiEnabled: false }).where(eq(projects.id, p.id));
    }
  }
  await testDb.db.delete(digests);
}

const recording = () => {
  const sent: DigestEmail[] = [];
  const mailer: DigestMailer = {
    configured: true,
    async send(message) {
      sent.push(message);
    },
  };
  return { mailer, sent };
};

const body = (r: AiRequest) => JSON.stringify(r);

describe("what goes to the model", () => {
  it("never a project with AI off, not even its key; its stall goes only into the stored digest", async () => {
    const on = await project("LIGADOX", true);
    const off = await project("DESLIGADOY", false);
    await onlyThese(on.id);
    // The AI-off project hasn't moved in a month: it's stalled.
    const old = new Date(NOW.getTime() - 30 * DAY);
    await testDb.db.update(activity).set({ createdAt: old }).where(eq(activity.projectId, off.id));
    await testDb.db.update(projects).set({ createdAt: old }).where(eq(projects.id, off.id));

    const fake = fakeAiClient(output());
    const report = await runWeeklyDigests(svc(SYSTEM_ACTOR), runtime(fake), notConfiguredMailer, {
      now: NOW,
      baseUrl: BASE,
    });
    expect(report.generated).toEqual([
      { project: on.key, status: "ok" },
      { project: null, status: "ok" },
    ]);
    expect(fake.requests).toHaveLength(2);
    for (const r of fake.requests) {
      expect(body(r)).toContain("LIGADOX");
      expect(body(r)).not.toContain("DESLIGADOY");
      expect(body(r)).not.toContain(off.key);
    }
    const general = await latestDigest(svc());
    expect(general?.stalled).toContainEqual({ key: off.key, name: off.name, days: 30 });
    // Only key, name and days.
    expect(Object.keys(general!.stalled[0]).sort()).toEqual(["days", "key", "name"]);
  });

  it("sends the brain context, then the week, with no cache breakpoint", async () => {
    const p = await project("CACHEZ", true);
    await onlyThese(p.id);
    const fake = fakeAiClient(output());
    await generateDigestNow(svc(), runtime(fake), { project: p.key }, { now: NOW });
    const content = fake.requests[0].messages[0].content as Array<{
      text: string;
      cache_control?: unknown;
    }>;
    expect(content[0].text).toContain("<context>");
    // A digest's prefix comes back a week later: a cache write would only cost more.
    expect(content[0].cache_control).toBeUndefined();
    expect(content[1].cache_control).toBeUndefined();
    expect(content[1].text).toContain(`<week project="${p.key}"`);
    expect(content[1].text).toContain(`start="${WEEK.start}"`);
  });
});

describe("the week", () => {
  it("counts only Monday 00:00 to Sunday 23:59 in São Paulo", async () => {
    const p = await project("SEMANAW", true);
    await onlyThese(p.id);
    await p.move(0, "todo");
    await p.move(1, "in_progress");
    const moves = await testDb.db
      .select()
      .from(activity)
      .where(and(eq(activity.projectId, p.id), eq(activity.action, "task.moved")))
      .orderBy(activity.createdAt);
    // One a second before the week (Sunday 23:59:59 in São Paulo), one at its first instant.
    await testDb.db
      .update(activity)
      .set({ createdAt: new Date(WEEK.startAt.getTime() - 1_000) })
      .where(eq(activity.id, moves[0].id));
    await testDb.db
      .update(activity)
      .set({ createdAt: WEEK.startAt })
      .where(eq(activity.id, moves[1].id));

    const fake = fakeAiClient(output());
    const view = await generateDigestNow(svc(), runtime(fake), { project: p.key }, { now: NOW });
    const week = (fake.requests[0].messages[0].content as Array<{ text: string }>)[1].text;
    expect(week).toContain(`${p.ref(1)} (T0.2)`);
    expect(week).toMatch(/backlog → in_progress/);
    expect(week).not.toContain(`${p.ref(0)} (T0.1) Preparar o canteiro SEMANAW: backlog → todo`);
    expect(view.stats?.cardsMoved).toBe(1);
    // São Paulo has no DST now: the week starts at 03:00 UTC on Monday.
    expect(WEEK.startAt.toISOString()).toBe(`${WEEK.start}T03:00:00.000Z`);
  });

  it("counts manual cards as manual and plan cards out of the plan apart, never by title", async () => {
    const p = await project("CONTAGEM", true);
    await onlyThese(p.id);
    await createTask(svc(), { project: p.key, title: "Segredo MANUALQ" });
    await archiveTask(svc(), p.cards[1].id);
    const fake = fakeAiClient(output());
    await generateDigestNow(svc(), runtime(fake), { project: p.key }, { now: NOW });
    const week = (fake.requests[0].messages[0].content as Array<{ text: string }>)[1].text;
    const created = week.slice(
      week.indexOf("Cartões criados:"),
      week.indexOf("Cartões concluídos"),
    );
    expect(created).toContain(`- ${p.ref(0)} (T0.1)`);
    expect(created).toContain("- 1 cartão manual\n");
    expect(created).toContain("- 1 cartão do plano arquivado ou removido");
    expect(created).not.toContain("Comprar sementes");
    expect(week).not.toContain("MANUALQ");
  });

  it("names PRs merged in the week in the project's own repo", async () => {
    const p = await project("PRSV", true);
    await onlyThese(p.id);
    await testDb.db
      .update(projects)
      .set({ appRepo: "joao/horta-prs" })
      .where(eq(projects.id, p.id));
    const inside = new Date(WEEK.startAt.getTime() + DAY);
    await testDb.db.insert(repoPullRequests).values([
      {
        repo: "joao/horta-prs",
        number: 7,
        title: "Adubo",
        url: "https://github.com/joao/horta-prs/pull/7",
        state: "merged",
        openedAt: inside,
        closedAt: inside,
      },
      {
        repo: "joao/horta-prs",
        number: 6,
        title: "Antigo",
        url: "https://github.com/joao/horta-prs/pull/6",
        state: "merged",
        openedAt: new Date(WEEK.startAt.getTime() - 3 * DAY),
        closedAt: new Date(WEEK.startAt.getTime() - DAY),
      },
    ]);
    const fake = fakeAiClient(
      output({
        done: [
          {
            text: "Adubo entrou.",
            cards: [p.ref(0), "ZZZ-1"],
            // #6 is the app repo's but wasn't in the week sent: dropped too.
            pull_requests: ["joao/horta-prs#7", "joao/horta-prs#6", "outro/repo#1"],
          },
        ],
      }),
    );
    const view = await generateDigestNow(svc(), runtime(fake), { project: p.key }, { now: NOW });
    const week = (fake.requests[0].messages[0].content as Array<{ text: string }>)[1].text;
    expect(week).toContain("joao/horta-prs#7 Adubo");
    expect(week).not.toContain("Antigo");
    expect(view.stats).toMatchObject({ pullsOpened: 1, pullsMerged: 1 });
    // Citations not in what was sent are dropped.
    expect(view.content?.done[0].cards.map((c) => c.ref)).toEqual([p.ref(0)]);
    expect(view.content?.done[0].pullRequests).toEqual([
      {
        ref: "joao/horta-prs#7",
        href: "https://github.com/joao/horta-prs/pull/7",
        title: "Adubo",
      },
    ]);
  });
});

describe("stalled projects (data, no AI)", () => {
  it("more than 14 days without movement, counted in São Paulo days", async () => {
    const p = await project("PARADO", false);
    // The last movement: 2026-12-01 02:30 UTC, still 30/11 in São Paulo.
    const last = new Date("2026-12-01T02:30:00Z");
    await testDb.db.update(activity).set({ createdAt: last }).where(eq(activity.projectId, p.id));
    await testDb.db.update(projects).set({ createdAt: last }).where(eq(projects.id, p.id));
    const at = (iso: string) => stalledProjects(testDb.db, new Date(iso));
    const mine = (list: Awaited<ReturnType<typeof at>>) => list.find((s) => s.key === p.key);

    // 14/12 in São Paulo: 14 days, not stalled.
    expect(mine(await at("2026-12-14T23:00:00Z"))).toBeUndefined();
    // 15/12 (02:59 UTC is still 14/12 there).
    expect(mine(await at("2026-12-15T02:59:00Z"))).toBeUndefined();
    expect(mine(await at("2026-12-15T03:00:00Z"))).toEqual({
      key: p.key,
      name: p.name,
      days: 15,
    });

    // Reimporting the plan (titles changed) and commenting aren't movement.
    await importPlan(svc(), p.id, { markdown: PLAN("PARADO2"), source: "upload" });
    await addComment(svc(), p.cards[0].id, { bodyMd: "Só um comentário." });
    expect(mine(await at("2026-12-15T03:00:00Z"))).toMatchObject({ days: 15 });
    // A card changing status is.
    await p.move(0, "todo");
    expect(mine(await at("2026-12-15T03:00:00Z"))).toBeUndefined();

    // Archived projects never count.
    await archiveProject(svc(), p.id);
    expect(mine(await at("2026-12-20T12:00:00Z"))).toBeUndefined();
  });
});

describe("idempotency and resuming", () => {
  it("the schedule fills only what's missing; on demand replaces the row", async () => {
    const p = await project("IDEMPOT", true);
    await onlyThese(p.id);
    const fake = fakeAiClient(output({ summary: "Primeira." }));
    await runWeeklyDigests(svc(SYSTEM_ACTOR), runtime(fake), notConfiguredMailer, {
      now: NOW,
      baseUrl: BASE,
    });
    const again = await runWeeklyDigests(svc(SYSTEM_ACTOR), runtime(fake), notConfiguredMailer, {
      now: NOW,
      baseUrl: BASE,
    });
    expect(again.generated).toEqual([]);
    expect(again.emailed).toBe(0);
    expect(fake.requests).toHaveLength(2);

    const before = await listDigests(svc(), { week: WEEK.start });
    expect(before).toHaveLength(2);
    const second = fakeAiClient(output({ summary: "Segunda." }));
    const replaced = await generateDigestNow(
      svc(),
      runtime(second),
      { project: p.key },
      { now: NOW },
    );
    const after = await listDigests(svc(), { week: WEEK.start });
    expect(after).toHaveLength(2);
    expect(replaced.id).toBe(before.find((d) => d.project)!.id);
    expect(replaced.content?.summary).toBe("Segunda.");
    expect(replaced.aiRunIds).toHaveLength(1);
  });

  it("stops starting calls after the time budget; the next run finishes and e-mails once", async () => {
    const a = await project("RESUMEA", true);
    const b = await project("RESUMEB", true);
    await onlyThese(a.id, b.id);
    const fake = fakeAiClient(output());
    let t = 0;
    const { mailer, sent } = recording();
    const first = await runWeeklyDigests(svc(SYSTEM_ACTOR), runtime(fake), mailer, {
      now: NOW,
      baseUrl: BASE,
      timeBudgetMs: 100,
      clock: () => (t += 80),
    });
    expect(first.generated).toHaveLength(1);
    expect(first.remaining).toBe(2);
    expect(sent).toHaveLength(0);

    const second = await runWeeklyDigests(svc(SYSTEM_ACTOR), runtime(fake), mailer, {
      now: NOW,
      baseUrl: BASE,
    });
    expect(second.generated.map((g) => g.project)).toEqual([b.key, null]);
    expect(second.remaining).toBe(0);
    expect(second.emailed).toBe(3);
    expect(sent).toHaveLength(1);
    await runWeeklyDigests(svc(SYSTEM_ACTOR), runtime(fake), mailer, { now: NOW, baseUrl: BASE });
    expect(sent).toHaveLength(1);
  });

  it("takes over a digest whose run died, not one being made", async () => {
    const p = await project("MORTO", true);
    await onlyThese(p.id);
    await testDb.db.insert(digests).values({
      projectId: p.id,
      periodStart: WEEK.start,
      status: "running",
      updatedAt: NOW,
    });
    const fake = fakeAiClient(output());
    const busy = await runWeeklyDigests(svc(SYSTEM_ACTOR), runtime(fake), notConfiguredMailer, {
      now: NOW,
      baseUrl: BASE,
    });
    expect(busy.generated.map((g) => g.project)).toEqual([null]);
    expect(busy.remaining).toBe(1);
    await expect(
      generateDigestNow(svc(), runtime(fake), { project: p.key }, { now: NOW }),
    ).rejects.toMatchObject({ details: { reason: "digest_running" } });

    const later = new Date(NOW.getTime() + DIGEST_CLAIM_TTL_MS + 1_000);
    const resumed = await runWeeklyDigests(svc(SYSTEM_ACTOR), runtime(fake), notConfiguredMailer, {
      now: later,
      baseUrl: BASE,
    });
    expect(resumed.generated).toEqual([{ project: p.key, status: "ok" }]);
    expect(resumed.emailed).toBe(2);
  });
});

describe("budget", () => {
  it("a cap hit mid-batch marks the rest blocked, and the screen and e-mail say so", async () => {
    const a = await project("TETOA", true);
    const b = await project("TETOB", true);
    await onlyThese(a.id, b.id);
    await testDb.db.delete(aiRuns);
    // 10K input tokens at US$ 4/M = US$ 0.04: the second call finds the US$ 0.01 cap reached.
    const fake = fakeAiClient(output(), { usage: { input_tokens: 10_000 } });
    const { mailer, sent } = recording();
    const report = await runWeeklyDigests(svc(SYSTEM_ACTOR), runtime(fake, 0.01), mailer, {
      now: NOW,
      baseUrl: BASE,
    });
    expect(report.generated).toEqual([
      { project: a.key, status: "ok" },
      { project: b.key, status: "blocked_budget" },
      { project: null, status: "blocked_budget" },
    ]);
    expect(fake.requests).toHaveLength(1);
    const runs = await testDb.db.select().from(aiRuns);
    expect(runs.map((r) => r.status).sort()).toEqual(["blocked_budget", "ok"]);

    const views = await listDigests(svc(), { week: WEEK.start });
    const okView = views.find((v) => v.project?.key === a.key)!;
    // Plus 200 output tokens at US$ 20/M.
    expect(okView.costUsd).toBeCloseTo(0.044, 6);
    expect(okView.aiRunIds).toEqual([runs.find((r) => r.status === "ok")!.id]);
    const blockedView = views.find((v) => v.project?.key === b.key)!;
    expect(blockedView).toMatchObject({ status: "blocked_budget", content: null, costUsd: 0 });
    expect(blockedView.aiRunIds).toEqual([runs.find((r) => r.status === "blocked_budget")!.id]);
    expect(sent[0].text).toContain("Teto mensal de IA atingido");
  });
});

describe("time limits", () => {
  it("a call that outlives the invocation's time is aborted and recorded as ai_failed", async () => {
    const p = await project("LENTO", true);
    await onlyThese(p.id);
    const seen: Array<{ timeoutMs?: number; maxRetries?: number; aborted: boolean }> = [];
    const hanging: AiClient = {
      createMessage: (_request, options = {}) =>
        new Promise((_, reject) => {
          const entry = {
            timeoutMs: options.timeoutMs,
            maxRetries: options.maxRetries,
            aborted: false,
          };
          seen.push(entry);
          options.signal?.addEventListener("abort", () => {
            entry.aborted = true;
            reject(new Error("aborted"));
          });
        }),
    };
    const started = Date.now();
    const report = await runWeeklyDigests(
      svc(SYSTEM_ACTOR),
      runtime(hanging),
      notConfiguredMailer,
      {
        now: NOW,
        baseUrl: BASE,
        runLimitMs: 200,
      },
    );
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(report.generated).toEqual([
      { project: p.key, status: "error" },
      { project: null, status: "error" },
    ]);
    expect(seen).toHaveLength(2);
    for (const call of seen) {
      expect(call.timeoutMs).toBeLessThanOrEqual(200);
      expect(call.maxRetries).toBe(1);
      expect(call.aborted).toBe(true);
    }
    const views = await listDigests(svc(), { week: WEEK.start });
    expect(views.map((v) => v.error)).toEqual(["ai_failed", "ai_failed"]);
    const runs = await testDb.db
      .select()
      .from(aiRuns)
      .where(
        inArray(
          aiRuns.id,
          views.flatMap((v) => v.aiRunIds),
        ),
      );
    expect(runs).toHaveLength(2);
    for (const run of runs) {
      expect(run.status).toBe("error");
      expect(run.error).toMatch(/took longer than/);
    }
  });
});

describe("output", () => {
  it("invalid output: an error, no content and no suggestions", async () => {
    const p = await project("INVALIDO", true);
    await onlyThese(p.id);
    const fake = fakeAiClient({ summary: "", done: "não é lista" });
    const view = await generateDigestNow(svc(), runtime(fake), { project: p.key }, { now: NOW });
    expect(view).toMatchObject({
      status: "error",
      error: "ai_invalid_output",
      content: null,
      suggestions: [],
    });
    expect(view.aiRunIds).toHaveLength(1);
    const [run] = await testDb.db.select().from(aiRuns).where(eq(aiRuns.id, view.aiRunIds[0]));
    expect(run.status).toBe("error");
    expect(
      await testDb.db.select().from(suggestions).where(eq(suggestions.aiRunId, run.id)),
    ).toEqual([]);
  });

  it("suggestions become pending rows of origin digest; ones about cards outside the context are dropped", async () => {
    const p = await project("SUGEST", true);
    const other = await project("OUTRO", false);
    await onlyThese(p.id);
    const fake = fakeAiClient(
      output({
        suggestions: [
          {
            kind: "move_task",
            project_key: p.key,
            task_ref: p.ref(0),
            rationale: "Parado.",
            action: { status: "todo" },
          },
          {
            kind: "move_task",
            project_key: null,
            task_ref: other.ref(0),
            rationale: "Fora.",
            action: { status: "todo" },
          },
        ],
      }),
    );
    const view = await generateDigestNow(svc(), runtime(fake), { project: p.key }, { now: NOW });
    expect(view.suggestions).toEqual([
      { id: expect.any(String), kind: "move_task", rationale: "Parado.", projectKey: p.key },
    ]);
    const [row] = await testDb.db
      .select()
      .from(suggestions)
      .where(eq(suggestions.id, view.suggestions[0].id));
    expect(row).toMatchObject({ origin: "digest", state: "pending", aiRunId: view.aiRunIds[0] });

    // The same proposal again: no new row (fingerprint), and the digest still lists it.
    const again = await generateDigestNow(svc(), runtime(fake), { project: p.key }, { now: NOW });
    expect(again.suggestions.map((s) => s.id)).toEqual([view.suggestions[0].id]);
  });

  it("on demand is refused for a project with AI off, and for anyone but João", async () => {
    const off = await project("RECUSA", false);
    const fake = fakeAiClient(output());
    await expect(
      generateDigestNow(svc(), runtime(fake), { project: off.key }, { now: NOW }),
    ).rejects.toMatchObject({ code: "conflict", details: { reason: "ai_not_enabled" } });
    await expect(
      generateDigestNow(
        svc({ type: "agent", id: "t", name: "x", scope: "write" }),
        runtime(fake),
        { project: null },
        { now: NOW },
      ),
    ).rejects.toBeInstanceOf(DomainError);
    expect(fake.requests).toHaveLength(0);
  });

  it("no AI project: the general digest is skipped but still lists the stalled ones", async () => {
    await onlyThese();
    const fake = fakeAiClient(output());
    const report = await runWeeklyDigests(svc(SYSTEM_ACTOR), runtime(fake), notConfiguredMailer, {
      now: NOW,
      baseUrl: BASE,
    });
    expect(report.generated).toEqual([{ project: null, status: "skipped" }]);
    expect(fake.requests).toHaveLength(0);
    const general = await latestDigest(svc());
    expect(general).toMatchObject({ status: "skipped", error: "no_ai_projects" });
  });
});

describe("e-mail", () => {
  it("not configured: nothing is sent and every digest says not_configured", async () => {
    const p = await project("NAOCONF", true);
    await onlyThese(p.id);
    await runWeeklyDigests(
      svc(SYSTEM_ACTOR),
      runtime(fakeAiClient(output())),
      notConfiguredMailer,
      {
        now: NOW,
        baseUrl: BASE,
      },
    );
    const rows = await testDb.db.select().from(digests).where(eq(digests.periodStart, WEEK.start));
    expect(rows.map((r) => r.emailStatus)).toEqual(["not_configured", "not_configured"]);
    expect(rows.every((r) => r.emailedAt === null)).toBe(true);
  });

  it("configured: the week's digests go in one message, rendered from the stored digests", async () => {
    const p = await project("ENVIADO", true);
    await onlyThese(p.id);
    const { mailer, sent } = recording();
    await runWeeklyDigests(
      svc(SYSTEM_ACTOR),
      runtime(fakeAiClient(output({ summary: "Resumo ENVIADO." }))),
      mailer,
      { now: NOW, baseUrl: BASE },
    );
    expect(sent).toHaveLength(1);
    const views = await listDigests(svc(), { week: WEEK.start });
    expect(views.every((v) => v.emailStatus === "sent")).toBe(true);
    expect(sent[0]).toEqual(
      renderDigestEmail(
        views.map((v) => ({ ...v, emailStatus: null })),
        BASE,
      ),
    );
  });

  it("a provider failure is recorded as failed", async () => {
    const p = await project("FALHOU", true);
    await onlyThese(p.id);
    const failing: DigestMailer = {
      configured: true,
      async send() {
        throw new Error("provider down");
      },
    };
    await runWeeklyDigests(svc(SYSTEM_ACTOR), runtime(fakeAiClient(output())), failing, {
      now: NOW,
      baseUrl: BASE,
    });
    const views = await listDigests(svc(), { week: WEEK.start });
    expect(views.map((v) => v.emailStatus)).toEqual(["failed", "failed"]);
  });

  it("overlapping runs send the week's e-mail once", async () => {
    const p = await project("SOBREPOSTO", true);
    await onlyThese(p.id);
    const fake = fakeAiClient(output());
    // Every digest already made (on demand, which never e-mails), so both runs reach the e-mail.
    await generateDigestNow(svc(), runtime(fake), { project: p.key }, { now: NOW });
    const general = await generateDigestNow(svc(), runtime(fake), { project: null }, { now: NOW });
    expect(general.emailStatus).toBeNull();

    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let entered!: () => void;
    const inSend = new Promise<void>((resolve) => (entered = resolve));
    const sent: DigestEmail[] = [];
    const blocking: DigestMailer = {
      configured: true,
      async send(message) {
        sent.push(message);
        entered();
        await gate;
      },
    };
    const first = runWeeklyDigests(svc(SYSTEM_ACTOR), runtime(fake), blocking, {
      now: NOW,
      baseUrl: BASE,
    });
    await inSend;
    // The first run is inside send(): the rows are `pending`, and the second claims nothing.
    const second = await runWeeklyDigests(svc(SYSTEM_ACTOR), runtime(fake), blocking, {
      now: NOW,
      baseUrl: BASE,
    });
    expect(second.emailed).toBe(0);
    release();
    expect((await first).emailed).toBe(2);
    // And after it: the week's e-mail went.
    const third = await runWeeklyDigests(svc(SYSTEM_ACTOR), runtime(fake), blocking, {
      now: NOW,
      baseUrl: BASE,
    });
    expect(third.emailed).toBe(0);
    expect(sent).toHaveLength(1);
    const rows = await testDb.db.select().from(digests).where(eq(digests.periodStart, WEEK.start));
    expect(rows.map((r) => r.emailStatus)).toEqual(["sent", "sent"]);
    expect(fake.requests).toHaveLength(2);
  });

  it("once the e-mail claimed or sent a digest, generating it again is refused and nothing is re-sent", async () => {
    const p = await project("REENVIO", true);
    await onlyThese(p.id);
    const { mailer, sent } = recording();
    const fake = fakeAiClient(output({ summary: "Primeira REENVIO." }));
    await runWeeklyDigests(svc(SYSTEM_ACTOR), runtime(fake), mailer, { now: NOW, baseUrl: BASE });
    expect(sent).toHaveLength(1);

    const second = fakeAiClient(output({ summary: "Segunda REENVIO." }));
    await expect(
      generateDigestNow(svc(), runtime(second), { project: p.key }, { now: NOW }),
    ).rejects.toMatchObject({ code: "conflict", details: { reason: "digest_emailed" } });
    // Claimed but not sent yet (`pending`): refused too.
    await testDb.db
      .update(digests)
      .set({ emailStatus: "pending", emailClaimedAt: new Date() })
      .where(isNull(digests.projectId));
    await expect(
      generateDigestNow(svc(), runtime(second), { project: null }, { now: NOW }),
    ).rejects.toMatchObject({ details: { reason: "digest_emailed" } });
    expect(second.requests).toHaveLength(0);
    const [mine] = await listDigests(svc(), { project: p.key, week: WEEK.start });
    expect(mine.content?.summary).toBe("Primeira REENVIO.");
    await runWeeklyDigests(svc(SYSTEM_ACTOR), runtime(fake), mailer, { now: NOW, baseUrl: BASE });
    expect(sent).toHaveLength(1);
  });

  it("a claim left pending by a run that died is claimed again after 10 minutes", async () => {
    const p = await project("PENDENTE", true);
    await onlyThese(p.id);
    const fake = fakeAiClient(output());
    await generateDigestNow(svc(), runtime(fake), { project: p.key }, { now: NOW });
    await generateDigestNow(svc(), runtime(fake), { project: null }, { now: NOW });
    const claimedAt = new Date(Date.now() - DIGEST_EMAIL_CLAIM_TTL_MS + 60_000);
    await testDb.db
      .update(digests)
      .set({ emailStatus: "pending", emailClaimedAt: claimedAt })
      .where(eq(digests.periodStart, WEEK.start));

    const { mailer, sent } = recording();
    // Nine minutes after the claim: the other run may still be sending.
    const early = await runWeeklyDigests(svc(SYSTEM_ACTOR), runtime(fake), mailer, {
      now: NOW,
      baseUrl: BASE,
    });
    expect(early.emailed).toBe(0);
    expect(sent).toHaveLength(0);

    await testDb.db
      .update(digests)
      .set({ emailClaimedAt: new Date(Date.now() - DIGEST_EMAIL_CLAIM_TTL_MS - 1_000) })
      .where(eq(digests.periodStart, WEEK.start));
    const late = await runWeeklyDigests(svc(SYSTEM_ACTOR), runtime(fake), mailer, {
      now: NOW,
      baseUrl: BASE,
    });
    expect(late.emailed).toBe(2);
    expect(sent).toHaveLength(1);
    const rows = await testDb.db.select().from(digests).where(eq(digests.periodStart, WEEK.start));
    expect(rows.map((r) => r.emailStatus)).toEqual(["sent", "sent"]);
  });

  it("a send that hangs is given up on as failed", async () => {
    const p = await project("TRAVADO", true);
    await onlyThese(p.id);
    const fake = fakeAiClient(output());
    await generateDigestNow(svc(), runtime(fake), { project: p.key }, { now: NOW });
    await generateDigestNow(svc(), runtime(fake), { project: null }, { now: NOW });
    let aborted = false;
    const hanging: DigestMailer = {
      configured: true,
      send: (_message, options) =>
        new Promise(() => {
          options?.signal?.addEventListener("abort", () => (aborted = true));
        }),
    };
    const views = await deliverDigests(svc(SYSTEM_ACTOR), hanging, WEEK.start, BASE, {
      sendTimeoutMs: 50,
    });
    expect(views.map((v) => v.emailStatus)).toEqual(["failed", "failed"]);
    expect(aborted).toBe(true);
    const rows = await testDb.db.select().from(digests).where(eq(digests.periodStart, WEEK.start));
    expect(rows.map((r) => r.emailStatus)).toEqual(["failed", "failed"]);
  });

  it("the weekly e-mail carries the content the rows have when it goes", async () => {
    const p = await project("ATUAL", true);
    await onlyThese(p.id);
    // Made on demand before the schedule's run: the run only e-mails, with that content.
    await generateDigestNow(
      svc(),
      runtime(fakeAiClient(output({ summary: "Feito à mão ATUAL." }))),
      { project: p.key },
      { now: NOW },
    );
    const { mailer, sent } = recording();
    const fake = fakeAiClient(output({ summary: "Geral ATUAL." }));
    const report = await runWeeklyDigests(svc(SYSTEM_ACTOR), runtime(fake), mailer, {
      now: NOW,
      baseUrl: BASE,
    });
    expect(report.generated).toEqual([{ project: null, status: "ok" }]);
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toContain("Feito à mão ATUAL.");
    expect(sent[0].text).toContain("Geral ATUAL.");
  });
});

describe("the schedule's endpoint", () => {
  const SECRET = "s".repeat(32);
  const deps = (fake: ReturnType<typeof fakeAiClient>, secret: string | null = SECRET) => ({
    secret,
    db: () => testDb.db,
    ai: () => runtime(fake),
    mailer: () => notConfiguredMailer,
    baseUrl: BASE,
    now: NOW,
  });
  const req = (authorization?: string) =>
    new Request("http://localhost/api/digests/run", {
      method: "POST",
      headers: authorization ? { authorization } : {},
    });

  it("503 without CRON_SECRET, 401 without the right one, and nothing runs", async () => {
    const fake = fakeAiClient(output());
    expect((await digestJobResponse(req(`Bearer ${SECRET}`), deps(fake, null))).status).toBe(503);
    for (const header of [undefined, SECRET, `Bearer ${"t".repeat(32)}`]) {
      const res = await digestJobResponse(req(header), deps(fake));
      expect(res.status).toBe(401);
    }
    expect(fake.requests).toHaveLength(0);
  });

  it("runs the week with the right secret", async () => {
    const p = await project("AGENDA", true);
    await onlyThese(p.id);
    const fake = fakeAiClient(output());
    const res = await digestJobResponse(req(`Bearer ${SECRET}`), deps(fake));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ week: WEEK.start, remaining: 0, emailed: 2 });
    const [run] = await testDb.db
      .select()
      .from(aiRuns)
      .where(inArray(aiRuns.id, (await listDigests(svc(), { week: WEEK.start }))[0].aiRunIds));
    expect(run).toMatchObject({ purpose: "digest", actorType: "system" });
  });
});

describe("API and MCP (read-only)", () => {
  it("GET /digests and get_digest", async () => {
    const p = await project("APIMCP", true);
    await onlyThese(p.id);
    await runWeeklyDigests(
      svc(SYSTEM_ACTOR),
      runtime(
        fakeAiClient(
          output({
            summary: "Resumo APIMCP.",
            done: [{ text: "Canteiro pronto.", cards: [p.ref(0)], pull_requests: [] }],
          }),
        ),
      ),
      notConfiguredMailer,
      { now: NOW, baseUrl: BASE },
    );
    const { value } = await createAgentToken(svc(), { name: "leitor-digest", scope: "read" });
    const api = apiClient(() => testDb.db);
    const res = await api.call("GET", `/digests?project=${p.key}`, { token: value });
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0]).toMatchObject({
      project: { key: p.key },
      week_start: WEEK.start,
      status: "ok",
      email_status: "not_configured",
      content: {
        summary: "Resumo APIMCP.",
        done: [{ text: "Canteiro pronto.", cards: [{ ref: p.ref(0) }] }],
      },
    });
    expect((await api.call("GET", "/digests?week=2026-12-30", { token: value })).status).toBe(422);

    const client = await mcpClient(() => testDb.db, value);
    const general = await callTool(client, "get_digest", {});
    expect(general.isError).toBe(false);
    expect(general.text).toContain(`General digest, week of ${WEEK.start} [ok]`);
    const mine = await callTool(client, "get_digest", { project: p.key });
    expect(mine.text).toContain("- Canteiro pronto.");
  });
});

describe("T3.8: shared repos and brains, and each project's share", () => {
  const weekOf = (r: AiRequest) => (r.messages[0].content as Array<{ text: string }>)[1].text;
  const contextOf = (r: AiRequest) => (r.messages[0].content as Array<{ text: string }>)[0].text;

  it("a repo shared with an AI-off project, and a PR of that repo citing a card, stay out", async () => {
    const on = await project("REPOPARTILHA", true);
    const off = await project("REPOFECHADO", false);
    await onlyThese(on.id);
    await testDb.db
      .update(projects)
      .set({ appRepo: "Cliente/Comum" })
      .where(inArray(projects.id, [on.id, off.id]));
    const inside = new Date(WEEK.startAt.getTime() + DAY);
    await testDb.db.insert(repoPullRequests).values({
      repo: "cliente/comum",
      number: 3,
      title: "Do repo comum SEGREDOPR",
      url: "https://github.com/cliente/comum/pull/3",
      state: "merged",
      openedAt: inside,
      closedAt: inside,
    });
    // A PR in the AI-off project's repo citing this project's card (`citedCards` links it).
    await testDb.db.insert(taskLinks).values({
      taskId: on.cards[0].id,
      kind: "pr",
      repo: "Cliente/Comum",
      ref: "4",
      url: "https://github.com/cliente/comum/pull/4",
      title: `${on.ref(0)} citado SEGREDOLINK`,
      state: "merged",
      movesCard: true,
      eventAt: inside,
    });
    const fake = fakeAiClient(output());
    const view = await generateDigestNow(svc(), runtime(fake), { project: on.key }, { now: NOW });
    const sent = body(fake.requests[0]);
    for (const leak of ["SEGREDOPR", "SEGREDOLINK", "cliente/comum", "Cliente/Comum", off.key]) {
      expect(sent).not.toContain(leak);
    }
    expect(weekOf(fake.requests[0])).toContain("PRs mergeados: nenhum");
    expect(view.stats).toMatchObject({ pullsOpened: 0, pullsMerged: 0 });
  });

  it("a brain shared with an AI-off project on the same plan file: cards only counted, no questions", async () => {
    const on = await project("BRAINPARTILHA", true);
    const off = await project("BRAINFECHADO", false);
    await onlyThese(on.id);
    await testDb.db
      .update(projects)
      .set({ brainSource: "github", brainRepo: "cliente/brain", planPath: "produto/Plano.md" })
      .where(inArray(projects.id, [on.id, off.id]));
    await on.move(0, "todo");
    const fake = fakeAiClient(output());
    await generateDigestNow(svc(), runtime(fake), { project: on.key }, { now: NOW });
    const week = weekOf(fake.requests[0]);
    // The plan is the AI-off project's file: no title of it goes, in the week or the context.
    expect(body(fake.requests[0])).not.toContain("canteiro BRAINPARTILHA");
    expect(body(fake.requests[0])).not.toContain("sementes BRAINPARTILHA");
    expect(week).toMatch(
      /- \d+ cartões? \(texto omitido: brain compartilhado com projeto sem IA\)/,
    );
    expect(week).toContain("Perguntas do brain: omitidas");
    expect(contextOf(fake.requests[0])).toContain(PLAN_SHARED_NOTE);
    expect(contextOf(fake.requests[0])).toContain(BRAIN_SHARED_NOTE);
  });

  it("the general digest gives each project an even share of the context", async () => {
    const big = await project("GRANDEX", true);
    const small = await project("MIUDOX", true);
    await onlyThese(big.id, small.id);
    const long = Array.from(
      { length: 150 },
      (_, i) =>
        `### T1.${i + 1} — ${"Título comprido ".repeat(25)}${i}\n**Critérios de aceite:**\n- [ ] ${"critério longo ".repeat(19)}\n- [ ] ${"outro critério ".repeat(19)}\n`,
    ).join("\n");
    await importPlan(svc(), big.id, {
      markdown: `${PLAN("GRANDEX")}\n## FASE 1 — Muito\n\n${long}`,
      source: "upload",
    });
    const fake = fakeAiClient(output());
    await generateDigestNow(svc(), runtime(fake), { project: null }, { now: NOW });
    const context = contextOf(fake.requests[0]);
    const share = DIGEST_CONTEXT_MAX_CHARS / 2;
    const sections = context.split("\n\n<project");
    expect(sections).toHaveLength(2);
    for (const s of sections) expect(s.length).toBeLessThanOrEqual(share + 20);
    expect(context).toContain(CONTEXT_CUT_MARKER);
    // The small project's section went whole.
    expect(context).toContain("Comprar sementes MIUDOX");
    expect(JSON.stringify(fake.requests[0]).length).toBeLessThan(AI_MAX_INPUT_CHARS);
  });
});
