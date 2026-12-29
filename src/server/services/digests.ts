import { and, asc, desc, eq, gte, inArray, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import { daysBetween, todayISO } from "@/lib/dates";
import {
  isMonday,
  previousWeek,
  renderDigestEmail,
  STALLED_DAYS,
  type DigestContent,
  type DigestItem,
  type DigestLink,
  type DigestStats,
  type DigestSuggestion,
  type DigestView,
  type DigestWeek,
  type StalledProject,
} from "@/lib/digest";
import type { DigestStatus } from "@/lib/domain";
import { aiSuggestionsOutput } from "@/lib/schemas/suggestion";
import { escapeContextAttribute, escapeContextText } from "@/server/ai/escape";
import type { DbOrTx } from "@/server/db/client";
import {
  activity,
  aiRuns,
  digests,
  projects,
  questions,
  repoCommits,
  repoPullRequests,
  taskLinks,
  tasks,
} from "@/server/db/schema";
import type { DigestMailer } from "@/server/email/mailer";

import { requireUserActor, requireWrite } from "./access";
import { runAi, saveAiSuggestions, type AiRuntime } from "./ai";
import { closedRepos } from "./ai-context";
import { withTransaction, type ServiceContext } from "./context";
import { conflict, isDomainError, notFound } from "./errors";
import { findProject } from "./projects";
import { parseInput } from "./validation";

/**
 * The weekly digest (T3.3, RF-44, ideas D1, D2, D7). One per project with AI on (and not
 * archived) and one general, per week (Monday to Sunday in São Paulo, the week before the run).
 *
 * - **What goes to the model** (ADR-0004): the projects' AI context (`assembleAiContext`, through
 *   `runAi`: brain and GitHub only, before the cache breakpoint) and, after it, the week of those
 *   projects: plan cards created, moved and done (by ref and title), manual cards only as counts,
 *   PRs opened and merged in their own repos, and the questions' counts. The general digest sends
 *   every AI-on project. A project with AI off never goes, not even its key.
 * - **Stalled projects** (more than `STALLED_DAYS` days without movement) are computed from data,
 *   for every active project, AI on or off, and never sent to the model: the list (key, name,
 *   days) is stored with the general digest and appended after the model's output.
 * - **Output** (zod): summary, done, blocked, next steps, risks, and suggestions. Citations of
 *   cards or PRs that weren't in what was sent are dropped; suggestions become pending rows of
 *   origin `digest` (`saveAiSuggestions`: fingerprints, cards checked against the context).
 * - **Idempotent per (scope, week)**: one row, replaced when generated again on demand; the
 *   schedule only fills scopes that have no row yet (or whose run died), so it is resumable:
 *   each invocation works within a time budget and the next one picks up the rest.
 * - **Cost**: each digest keeps its `ai_runs` ids and their cost. The cap is checked before every
 *   call (`runAi`); once a call is refused, the rest of the batch is marked `blocked_budget`
 *   without asking again.
 * - **E-mail**: once every scope of the week is done, the week's digests go to `DigestMailer` in
 *   one message rendered from the same data as the screen. No provider yet: `not_configured`.
 */

export type Digest = typeof digests.$inferSelect;

/** A `running` row older than this belongs to a run that died: the next run takes it over. */
export const DIGEST_CLAIM_TTL_MS = 10 * 60_000;

/** The schedule starts no new model call after this much time in one invocation (300 s limit). */
export const DIGEST_TIME_BUDGET_MS = 150_000;

const ITEM_LIMIT = 8;
const SUGGESTION_LIMIT = 5;
const LIST_LIMIT = 20;

// ---- stalled projects (data, no AI) ----

/**
 * Active projects without movement for more than `STALLED_DAYS` days (RF-44, D7). Movement is the
 * newest of: any history entry on one of its cards (created, moved, edited, commented, linked),
 * a commit on its app repo's default branch, or the project's creation. Days are whole days
 * between those dates in São Paulo. All projects count, AI on or off: only data, no model.
 */
export async function stalledProjects(
  db: DbOrTx,
  now: Date = new Date(),
): Promise<StalledProject[]> {
  const rows = await db
    .select({
      key: projects.key,
      name: projects.name,
      createdAt: projects.createdAt,
      lastCard: sql<
        string | null
      >`(select max(${activity.createdAt}) from ${activity} where ${activity.projectId} = ${projects.id} and ${activity.taskId} is not null)`,
      lastCommit: sql<
        string | null
      >`(select max(${repoCommits.committedAt}) from ${repoCommits} where ${repoCommits.repo} = lower(${projects.appRepo}))`,
    })
    .from(projects)
    .where(isNull(projects.archivedAt));
  const today = todayISO(now);
  const out: StalledProject[] = [];
  for (const r of rows) {
    const last = [r.createdAt, r.lastCard, r.lastCommit]
      .filter((d): d is Date | string => d !== null)
      .map((d) => new Date(d))
      .reduce((a, b) => (a > b ? a : b));
    const days = daysBetween(todayISO(last), today);
    if (days > STALLED_DAYS) out.push({ key: r.key, name: r.name, days });
  }
  return out.sort((a, b) => b.days - a.days || a.key.localeCompare(b.key));
}

// ---- the week, as sent ----

type Known = { cards: Map<string, DigestLink>; pulls: Map<string, DigestLink> };

type ProjectWeek = { text: string; stats: DigestStats; known: Known };

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
const inWeek = (column: Parameters<typeof gte>[0], week: DigestWeek) =>
  and(gte(column, week.startAt), lt(column, week.endAt));
const pullRef = (repo: string, number: string | number) => `${repo.toLowerCase()}#${number}`;

/**
 * One project's week, as the question after the context shows it, plus its numbers and the cards
 * and PRs the model may cite. Plan cards by ref and title (they are in the context already);
 * manual cards only counted. PRs only from the project's own repos, never from one a project
 * with AI off (or archived) uses. Escaped like the context.
 */
async function projectWeek(
  db: DbOrTx,
  project: typeof projects.$inferSelect,
  week: DigestWeek,
  closed: Set<string>,
): Promise<ProjectWeek> {
  const own = new Set(
    [project.appRepo, project.brainRepo]
      .flatMap((r) => (r ? [r.toLowerCase()] : []))
      .filter((r) => !closed.has(r)),
  );
  const named = (t: { source: string; planRemovedAt: Date | null; archivedAt: Date | null }) =>
    t.source === "plan" && !t.planRemovedAt && !t.archivedAt;

  const planCards = await db
    .select({ id: tasks.id, number: tasks.number, title: tasks.title })
    .from(tasks)
    .where(
      and(
        eq(tasks.projectId, project.id),
        eq(tasks.source, "plan"),
        isNull(tasks.archivedAt),
        isNull(tasks.planRemovedAt),
      ),
    );
  const known: Known = { cards: new Map(), pulls: new Map() };
  for (const c of planCards) {
    const ref = `${project.key}-${c.number}`;
    known.cards.set(ref, {
      ref,
      href: `/projects/${project.key}/tasks/${c.number}`,
      title: c.title,
    });
  }

  const events = await db
    .select({
      action: activity.action,
      diff: activity.diff,
      taskId: tasks.id,
      number: tasks.number,
      title: tasks.title,
      planRef: tasks.planRef,
      source: tasks.source,
      planRemovedAt: tasks.planRemovedAt,
      archivedAt: tasks.archivedAt,
    })
    .from(activity)
    .innerJoin(tasks, eq(tasks.id, activity.taskId))
    .where(
      and(
        eq(activity.projectId, project.id),
        eq(tasks.projectId, project.id),
        inArray(activity.action, ["task.created", "task.triaged", "task.moved"]),
        inWeek(activity.createdAt, week),
      ),
    )
    .orderBy(asc(activity.createdAt));
  const done = await db
    .select({
      taskId: tasks.id,
      number: tasks.number,
      title: tasks.title,
      planRef: tasks.planRef,
      source: tasks.source,
      planRemovedAt: tasks.planRemovedAt,
      archivedAt: tasks.archivedAt,
    })
    .from(tasks)
    .where(
      and(
        eq(tasks.projectId, project.id),
        eq(tasks.status, "done"),
        inWeek(tasks.completedAt, week),
      ),
    )
    .orderBy(asc(tasks.number));

  const label = (t: { number: number | null; planRef: string | null; title: string }) =>
    `${project.key}-${t.number}${t.planRef ? ` (${t.planRef})` : ""} ${oneLine(t.title)}`;

  const created = new Map<string, (typeof events)[number]>();
  const moves = new Map<string, { card: (typeof events)[number]; from: string; to: string }>();
  for (const e of events) {
    if (e.action === "task.moved") {
      const status = (e.diff?.status ?? null) as { from?: string; to?: string } | null;
      if (!status?.from || !status.to) continue;
      const seen = moves.get(e.taskId);
      moves.set(e.taskId, { card: e, from: seen?.from ?? status.from, to: status.to });
    } else if (!created.has(e.taskId)) {
      created.set(e.taskId, e);
    }
  }
  const moved = [...moves.values()].filter((m) => m.from !== m.to);

  const lines: string[] = [];
  const list = <T extends Parameters<typeof named>[0]>(
    title: string,
    items: T[],
    show: (item: T) => string,
  ) => {
    const shown = items.filter(named);
    const hidden = items.length - shown.length;
    if (items.length === 0) {
      lines.push(`${title}: nenhum`);
      return;
    }
    lines.push(`${title}:`);
    for (const item of shown.slice(0, LIST_LIMIT)) lines.push(`- ${show(item)}`);
    if (shown.length > LIST_LIMIT) lines.push(`- e mais ${shown.length - LIST_LIMIT} do plano`);
    if (hidden) lines.push(`- ${hidden} ${hidden === 1 ? "cartão manual" : "cartões manuais"}`);
  };
  list("Cartões criados", [...created.values()], label);
  list("Cartões concluídos (entraram em done)", done, label);
  list(
    "Cartões movidos (status no começo → no fim da semana)",
    moved.map((m) => ({ ...m.card, from: m.from, to: m.to })),
    (m) => `${label(m)}: ${m.from} → ${m.to}`,
  );

  // PRs: the app repo's (kept for 10 days after closing) and the plan cards' links in own repos.
  const pulls = new Map<
    string,
    { ref: string; title: string; url: string; opened: boolean; merged: boolean }
  >();
  if (project.appRepo && own.has(project.appRepo.toLowerCase())) {
    const rows = await db
      .select()
      .from(repoPullRequests)
      .where(eq(repoPullRequests.repo, project.appRepo.toLowerCase()));
    for (const p of rows) {
      const ref = pullRef(p.repo, p.number);
      known.pulls.set(ref, { ref, href: p.url, title: p.title });
      const opened = !!p.openedAt && p.openedAt >= week.startAt && p.openedAt < week.endAt;
      const merged =
        p.state === "merged" &&
        !!p.closedAt &&
        p.closedAt >= week.startAt &&
        p.closedAt < week.endAt;
      if (opened || merged) pulls.set(ref, { ref, title: p.title, url: p.url, opened, merged });
    }
  }
  if (planCards.length > 0 && own.size > 0) {
    const links = await db
      .select()
      .from(taskLinks)
      .where(
        and(
          eq(taskLinks.kind, "pr"),
          inArray(
            taskLinks.taskId,
            planCards.map((c) => c.id),
          ),
        ),
      );
    for (const l of links) {
      if (!own.has(l.repo.toLowerCase())) continue;
      const ref = pullRef(l.repo, l.ref);
      if (!known.pulls.has(ref)) known.pulls.set(ref, { ref, href: l.url, title: l.title ?? ref });
      const merged =
        l.state === "merged" && !!l.eventAt && l.eventAt >= week.startAt && l.eventAt < week.endAt;
      if (merged && !pulls.get(ref)?.merged) {
        pulls.set(ref, {
          ref,
          title: l.title ?? ref,
          url: l.url,
          opened: pulls.get(ref)?.opened ?? false,
          merged: true,
        });
      }
    }
  }
  const opened = [...pulls.values()].filter((p) => p.opened);
  const merged = [...pulls.values()].filter((p) => p.merged);
  lines.push(opened.length ? "PRs abertos:" : "PRs abertos: nenhum");
  for (const p of opened.slice(0, LIST_LIMIT)) lines.push(`- ${p.ref} ${oneLine(p.title)}`);
  lines.push(merged.length ? "PRs mergeados:" : "PRs mergeados: nenhum");
  for (const p of merged.slice(0, LIST_LIMIT)) lines.push(`- ${p.ref} ${oneLine(p.title)}`);

  const [q] = await db
    .select({
      open: sql<number>`count(*) filter (where ${questions.state} = 'open')::int`,
      partial: sql<number>`count(*) filter (where ${questions.state} = 'partial')::int`,
      answered: sql<number>`count(*) filter (where ${questions.state} = 'answered')::int`,
    })
    .from(questions)
    .where(eq(questions.projectId, project.id));
  lines.push(
    `Perguntas do brain (estado na última importação; o brain não data as respostas): ${q.open} abertas, ${q.partial} parciais, ${q.answered} respondidas`,
  );

  const text = [
    `<week project="${project.key}" name="${escapeContextAttribute(oneLine(project.name))}" start="${week.start}" end="${week.end}">`,
    ...lines.map(escapeContextText),
    "</week>",
  ].join("\n");
  return {
    text,
    known,
    stats: {
      cardsCreated: created.size,
      cardsDone: done.length,
      cardsMoved: moved.length,
      pullsOpened: opened.length,
      pullsMerged: merged.length,
      openQuestions: q.open + q.partial,
    },
  };
}

const sumStats = (all: DigestStats[]): DigestStats =>
  all.reduce(
    (a, s) => ({
      cardsCreated: a.cardsCreated + s.cardsCreated,
      cardsDone: a.cardsDone + s.cardsDone,
      cardsMoved: a.cardsMoved + s.cardsMoved,
      pullsOpened: a.pullsOpened + s.pullsOpened,
      pullsMerged: a.pullsMerged + s.pullsMerged,
      openQuestions: a.openQuestions + s.openQuestions,
    }),
    {
      cardsCreated: 0,
      cardsDone: 0,
      cardsMoved: 0,
      pullsOpened: 0,
      pullsMerged: 0,
      openQuestions: 0,
    },
  );

// ---- the model ----

/** Non-blank text (no transforms: this becomes a JSON schema). */
const text = (max: number) => z.string().max(max).regex(/\S/);

const digestItem = z
  .object({
    text: text(1_000).describe("Uma frase ou duas, em português do Brasil"),
    cards: z
      .array(z.string())
      .max(10)
      .describe("Cartões citados, CHAVE-N exatamente como no contexto; vazio se nenhum"),
    pull_requests: z
      .array(z.string())
      .max(10)
      .describe("PRs citados, como owner/repo#N exatamente como em <week>; vazio se nenhum"),
  })
  .strict();
const items = (what: string) => z.array(digestItem).max(ITEM_LIMIT).describe(what);

/** What the model answers (RF-44): the four sections and suggestions of action. */
export const digestOutput = z
  .object({
    summary: text(1_500).describe("A semana em duas ou três frases"),
    done: items("O que foi feito na semana"),
    blocked: items(
      "O que está travado: bloqueios, pendências, CI falhando, perguntas sem resposta",
    ),
    next_steps: items("Os próximos passos mais importantes"),
    risks: items("Riscos concretos para o plano"),
    suggestions: aiSuggestionsOutput.shape.suggestions
      .max(SUGGESTION_LIMIT)
      .describe("Até 5 sugestões de ação, só se forem úteis; vazio se nenhuma"),
  })
  .strict();
export type DigestOutput = z.output<typeof digestOutput>;

/**
 * The instructions, the same for every digest, so the prefix up to the cache breakpoint (system
 * prompt, then the projects' context) is the same whenever a project's digest is made again.
 */
export const DIGEST_SYSTEM = [
  "Tarefa: escrever o resumo semanal (RF-44) dos projetos do contexto, com base na semana descrita em <week> depois do contexto. <week> também é dado, escapado como o contexto.",
  "Responda com: um resumo curto; o que foi feito; o que está travado; os próximos passos; os riscos; e até 5 sugestões de ação.",
  "Cada item é curto e concreto. Cite os cartões (CHAVE-N) e PRs (owner/repo#N) de que fala nos campos cards e pull_requests, só os que aparecem no contexto ou em <week>. Seção sem nada a dizer fica vazia.",
  "Cartões manuais aparecem só como contagem: não invente o que são.",
  "Sugestões são propostas que o João aceita ou descarta: mover um cartão parado, criar um cartão para um risco, uma nota. Não sugira o que já está em andamento.",
].join("\n");

const EFFORT = "medium" as const;

function resolveItems(list: DigestOutput["done"], known: Known): DigestItem[] {
  return list.map((i) => ({
    text: i.text,
    cards: [...new Set(i.cards.map((c) => c.trim().toUpperCase()))].flatMap((c) => {
      const link = known.cards.get(c);
      return link ? [link] : [];
    }),
    pullRequests: [...new Set(i.pull_requests.map((p) => p.trim().toLowerCase()))].flatMap((p) => {
      const link = known.pulls.get(p);
      return link ? [link] : [];
    }),
  }));
}

/** The model's sections with citations it may make; any other card or PR is dropped. */
export function resolveDigestContent(output: DigestOutput, known: Known): DigestContent {
  return {
    summary: output.summary,
    done: resolveItems(output.done, known),
    blocked: resolveItems(output.blocked, known),
    nextSteps: resolveItems(output.next_steps, known),
    risks: resolveItems(output.risks, known),
  };
}

// ---- rows ----

type Scope = { projectId: string | null };

/**
 * Takes the (scope, week) row for this run, or returns null when another run has it.
 * `missing`: only when there is no row yet, or a `running` one older than the TTL (a dead run).
 * `replace`: any row that isn't being made right now (on demand: generating again replaces it).
 */
async function claimDigest(
  db: DbOrTx,
  scope: Scope,
  week: DigestWeek,
  mode: "missing" | "replace",
  now: Date,
): Promise<Digest | null> {
  const stale = sql`(${digests.status} = 'running' and ${digests.updatedAt} < ${new Date(now.getTime() - DIGEST_CLAIM_TTL_MS)})`;
  const reset = {
    status: "running" as const,
    content: null,
    stats: null,
    suggestions: [],
    aiRunIds: [],
    costUsd: "0",
    error: null,
    emailStatus: null,
    emailedAt: null,
    updatedAt: now,
  };
  const [row] = await db
    .insert(digests)
    .values({
      ...reset,
      projectId: scope.projectId,
      periodStart: week.start,
      stalled: [],
      createdAt: now,
    })
    .onConflictDoUpdate({
      target: [digests.projectId, digests.periodStart],
      set: { ...reset, createdAt: now },
      setWhere: mode === "replace" ? or(sql`${digests.status} <> 'running'`, stale) : stale,
    })
    .returning();
  return row ?? null;
}

const RUN_FAILURE: Record<string, Exclude<DigestStatus, "running">> = {
  ai_budget_reached: "blocked_budget",
  ai_not_configured: "skipped",
  ai_model_unpriced: "skipped",
  ai_not_enabled: "skipped",
};

type Outcome = {
  status: Exclude<DigestStatus, "running">;
  error?: string | null;
  content?: DigestContent | null;
  stats?: DigestStats | null;
  stalled?: StalledProject[];
  suggestions?: DigestSuggestion[];
  aiRunIds?: string[];
};

async function costOfRuns(db: DbOrTx, ids: string[]): Promise<number> {
  if (ids.length === 0) return 0;
  const [row] = await db
    .select({ total: sql<string>`coalesce(sum(${aiRuns.costUsd}), 0)` })
    .from(aiRuns)
    .where(inArray(aiRuns.id, ids));
  return Number(row.total);
}

/**
 * Makes one claimed digest: the week, the model call, the suggestions, the row. Never throws for
 * what the AI did (refused, failed, invalid): the row records it.
 */
async function generate(
  svc: ServiceContext,
  runtime: AiRuntime,
  row: Digest,
  week: DigestWeek,
  options: { now: Date; blocked?: boolean },
): Promise<Digest> {
  const general = row.projectId === null;
  const stalled = general ? await stalledProjects(svc.db, options.now) : [];
  const finish = (outcome: Outcome) => finishDigest(svc, row, { stalled, ...outcome });

  const scopeProjects = general
    ? await svc.db
        .select()
        .from(projects)
        .where(and(eq(projects.aiEnabled, true), isNull(projects.archivedAt)))
        .orderBy(asc(projects.key))
    : await svc.db.select().from(projects).where(eq(projects.id, row.projectId!));
  const allowed = scopeProjects.filter((p) => p.aiEnabled && !p.archivedAt);
  if (allowed.length === 0) {
    return finish({ status: "skipped", error: general ? "no_ai_projects" : "ai_not_enabled" });
  }
  if (options.blocked) return finish({ status: "blocked_budget", error: "ai_budget_reached" });

  const closed = await closedRepos(svc.db);
  const weeks = [];
  for (const p of allowed) weeks.push(await projectWeek(svc.db, p, week, closed));
  const known: Known = { cards: new Map(), pulls: new Map() };
  for (const w of weeks) {
    for (const [k, v] of w.known.cards) known.cards.set(k, v);
    for (const [k, v] of w.known.pulls) known.pulls.set(k, v);
  }
  const stats = sumStats(weeks.map((w) => w.stats));
  const keys = allowed.map((p) => p.key).join(", ");
  const prompt = [
    ...weeks.map((w) => w.text),
    "",
    general
      ? `Escreva o resumo geral da semana de ${week.start} a ${week.end}, cobrindo os projetos ${keys}: o que importa no conjunto, sem repetir cada projeto inteiro.`
      : `Escreva o resumo da semana de ${week.start} a ${week.end} do projeto ${keys}.`,
  ].join("\n");

  try {
    const { output, run, context } = await runAi(svc, runtime, {
      purpose: "digest",
      projectIds: allowed.map((p) => p.id),
      system: DIGEST_SYSTEM,
      prompt,
      schema: digestOutput,
      effort: EFFORT,
      now: options.now,
    });
    const content = resolveDigestContent(output, known);
    return await withTransaction(svc, async ({ svc: inTx }) => {
      const saved = await saveAiSuggestions(inTx, output.suggestions, context, "digest", run);
      const keyOf = new Map(allowed.map((p) => [p.id, p.key]));
      const pendingRepeats = saved.repeats.filter((r) => r.state === "pending");
      const suggestions: DigestSuggestion[] = [...saved.created, ...pendingRepeats].map((s) => ({
        id: s.id,
        kind: s.kind,
        rationale: s.rationale,
        projectKey: s.projectId ? (keyOf.get(s.projectId) ?? null) : null,
      }));
      return finishDigest(inTx, row, {
        status: "ok",
        content,
        stats,
        stalled,
        suggestions,
        aiRunIds: [run.id],
      });
    });
  } catch (error) {
    if (!isDomainError(error) || error.code !== "conflict") throw error;
    const reason = String(error.details?.reason ?? "ai_failed");
    const runId = error.details?.run_id;
    return finish({
      status: RUN_FAILURE[reason] ?? "error",
      error: reason,
      stats,
      aiRunIds: typeof runId === "string" ? [runId] : [],
    });
  }
}

async function finishDigest(svc: ServiceContext, row: Digest, outcome: Outcome): Promise<Digest> {
  return withTransaction(svc, async ({ tx, record }) => {
    const aiRunIds = outcome.aiRunIds ?? [];
    const cost = await costOfRuns(tx, aiRunIds);
    const [after] = await tx
      .update(digests)
      .set({
        status: outcome.status,
        error: outcome.error ?? null,
        content: outcome.content ?? null,
        stats: outcome.stats ?? null,
        stalled: outcome.stalled ?? [],
        suggestions: outcome.suggestions ?? [],
        aiRunIds,
        costUsd: cost.toFixed(6),
        updatedAt: new Date(),
      })
      .where(eq(digests.id, row.id))
      .returning();
    await record({
      action: "digest.generated",
      entityType: "digest",
      entityId: row.id,
      projectId: row.projectId,
      diff: {
        week: row.periodStart,
        status: outcome.status,
        ...(outcome.error ? { error: outcome.error } : {}),
        cost_usd: cost,
      },
    });
    return after;
  });
}

// ---- e-mail ----

/**
 * Sends these digests in one e-mail rendered from the screen's content (`renderDigestEmail`) and
 * records the result on each: `sent`, `failed`, or `not_configured` while no provider is wired.
 */
export async function deliverDigests(
  svc: ServiceContext,
  mailer: DigestMailer,
  ids: string[],
  baseUrl: string,
): Promise<DigestView[]> {
  if (ids.length === 0) return [];
  const views = await digestViews(svc.db, inArray(digests.id, ids));
  let status: "sent" | "failed" | "not_configured" = "not_configured";
  if (mailer.configured) {
    try {
      await mailer.send(renderDigestEmail(views, baseUrl));
      status = "sent";
    } catch {
      status = "failed";
    }
  }
  await withTransaction(svc, async ({ tx, record }) => {
    await tx
      .update(digests)
      .set({ emailStatus: status, emailedAt: status === "sent" ? new Date() : null })
      .where(inArray(digests.id, ids));
    await record({
      action: "digest.emailed",
      entityType: "digest",
      diff: { status, count: ids.length, week: views[0]?.periodStart ?? null },
    });
  });
  return views.map((v) => ({ ...v, emailStatus: status }));
}

// ---- the schedule ----

export type DigestRunReport = {
  week: string;
  generated: Array<{ project: string | null; status: DigestStatus }>;
  /** Scopes left for the next invocation (time budget) or held by another run. */
  remaining: number;
  emailed: number;
};

/**
 * The Monday job (Vercel Schedules, `/api/digests/run`): fills the previous week's digests that
 * don't exist yet, projects first (by key), the general one last, one model call at a time,
 * starting no new call after `timeBudgetMs`. Run again (the schedule repeats every 15 minutes on
 * Monday morning), it continues where the last one stopped. When every scope is done, the week's
 * digests not e-mailed yet go out in one message.
 */
export async function runWeeklyDigests(
  svc: ServiceContext,
  runtime: AiRuntime,
  mailer: DigestMailer,
  options: { now?: Date; baseUrl: string; timeBudgetMs?: number; clock?: () => number },
): Promise<DigestRunReport> {
  requireWrite(svc);
  const now = options.now ?? new Date();
  const clock = options.clock ?? Date.now;
  const started = clock();
  const budget = options.timeBudgetMs ?? DIGEST_TIME_BUDGET_MS;
  const week = previousWeek(now);

  const scopes: Array<{ projectId: string | null; key: string | null }> = [
    ...(
      await svc.db
        .select({ projectId: projects.id, key: projects.key })
        .from(projects)
        .where(and(eq(projects.aiEnabled, true), isNull(projects.archivedAt)))
        .orderBy(asc(projects.key))
    ).map((p) => ({ projectId: p.projectId as string | null, key: p.key as string | null })),
    { projectId: null, key: null },
  ];

  const report: DigestRunReport = { week: week.start, generated: [], remaining: 0, emailed: 0 };
  let blocked = false;
  for (const scope of scopes) {
    if (clock() - started > budget) {
      report.remaining++;
      continue;
    }
    const row = await claimDigest(svc.db, scope, week, "missing", now);
    if (!row) continue;
    const done = await generate(svc, runtime, row, week, { now, blocked });
    if (done.status === "blocked_budget") blocked = true;
    report.generated.push({ project: scope.key, status: done.status });
  }

  // Every scope has a finished row: e-mail what hasn't gone yet.
  const rows = await svc.db
    .select({
      id: digests.id,
      projectId: digests.projectId,
      status: digests.status,
      email: digests.emailStatus,
    })
    .from(digests)
    .where(eq(digests.periodStart, week.start));
  const finished = new Set(rows.filter((r) => r.status !== "running").map((r) => r.projectId));
  const pending = scopes.filter((s) => !finished.has(s.projectId)).length;
  report.remaining = Math.max(report.remaining, pending);
  if (pending === 0) {
    const ids = rows.filter((r) => r.email === null).map((r) => r.id);
    report.emailed = (await deliverDigests(svc, mailer, ids, options.baseUrl)).length;
  }
  return report;
}

// ---- on demand ----

/**
 * "Gerar agora" (João only): makes the previous week's digest of one project (`project`: id or
 * key) or the general one (`project: null`) again, replacing the row, and e-mails it. Refused
 * (`conflict`) for a project with AI off or archived, and while that digest is being made.
 */
export async function generateDigestNow(
  svc: ServiceContext,
  runtime: AiRuntime,
  mailer: DigestMailer,
  input: { project: string | null },
  options: { now?: Date; baseUrl: string },
): Promise<DigestView> {
  requireUserActor(svc);
  const now = options.now ?? new Date();
  const week = previousWeek(now);
  let projectId: string | null = null;
  if (input.project !== null) {
    const project = await findProject(svc.db, input.project);
    if (!project) throw notFound("project", input.project);
    if (project.archivedAt) {
      throw conflict(`${project.key} is archived`, { reason: "ai_project_archived" });
    }
    if (!project.aiEnabled) {
      throw conflict(`${project.key} doesn't allow AI analysis`, { reason: "ai_not_enabled" });
    }
    projectId = project.id;
  }
  const row = await claimDigest(svc.db, { projectId }, week, "replace", now);
  if (!row) throw conflict("This digest is being generated now", { reason: "digest_running" });
  const done = await generate(svc, runtime, row, week, { now });
  const [view] = await deliverDigests(svc, mailer, [done.id], options.baseUrl);
  return view;
}

// ---- read ----

async function digestViews(db: DbOrTx, where: SQL | undefined): Promise<DigestView[]> {
  const rows = await db
    .select({ d: digests, key: projects.key, name: projects.name })
    .from(digests)
    .leftJoin(projects, eq(projects.id, digests.projectId))
    .where(where)
    .orderBy(desc(digests.periodStart), sql`${digests.projectId} is not null`, asc(projects.key));
  return rows.map(({ d, key, name }) => ({
    id: d.id,
    project: d.projectId && key ? { key, name: name ?? key } : null,
    periodStart: d.periodStart,
    status: d.status,
    error: d.error,
    content: d.content,
    stalled: d.stalled,
    stats: d.stats,
    suggestions: d.suggestions,
    costUsd: Number(d.costUsd),
    aiRunIds: d.aiRunIds,
    emailStatus: d.emailStatus,
    generatedAt: d.updatedAt,
  }));
}

export const listDigestsInput = z
  .object({
    /** A project key or id; `null`/omitted = all. `general` = only the general digest. */
    project: z.string().min(1).max(80).optional(),
    /** A Monday (`YYYY-MM-DD`). */
    week: z.iso.date().refine(isMonday, "A week starts on a Monday").optional(),
    /** Weeks, newest first. */
    weeks: z.int().min(1).max(52).default(8),
  })
  .strict();
export type ListDigestsInput = z.input<typeof listDigestsInput>;

/** Digests of the newest weeks, general first in each week, then projects by key. Database only. */
export async function listDigests(
  svc: ServiceContext,
  input: ListDigestsInput = {},
): Promise<DigestView[]> {
  const { project, week, weeks } = parseInput(listDigestsInput, input);
  const conditions: SQL[] = [];
  if (project === "general") conditions.push(isNull(digests.projectId));
  else if (project) {
    const found = await findProject(svc.db, project);
    if (!found) throw notFound("project", project);
    conditions.push(eq(digests.projectId, found.id));
  }
  if (week) conditions.push(eq(digests.periodStart, week));
  else {
    const starts = await svc.db
      .selectDistinct({ start: digests.periodStart })
      .from(digests)
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(desc(digests.periodStart))
      .limit(weeks);
    if (starts.length === 0) return [];
    conditions.push(
      inArray(
        digests.periodStart,
        starts.map((s) => s.start),
      ),
    );
  }
  return digestViews(svc.db, and(...conditions));
}

/** The newest digest of a scope (`project` key, or none for the general one), or null. */
export async function latestDigest(
  svc: ServiceContext,
  input: { project?: string | null } = {},
): Promise<DigestView | null> {
  const [view] = await listDigests(svc, { project: input.project ?? "general", weeks: 1 });
  return view ?? null;
}

/** What the `/digests` page needs besides the digests: the week "Gerar agora" makes, and for whom. */
export async function digestTargets(svc: ServiceContext, now: Date = new Date()) {
  const week = previousWeek(now);
  const aiProjects = await svc.db
    .select({ id: projects.id, key: projects.key, name: projects.name })
    .from(projects)
    .where(and(eq(projects.aiEnabled, true), isNull(projects.archivedAt)))
    .orderBy(asc(projects.key));
  return { week: week.start, projects: aiProjects };
}
