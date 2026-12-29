import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  not,
  notExists,
  notInArray,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";

import { daysBetween, todayISO } from "@/lib/dates";
import {
  isMonday,
  previousWeek,
  renderDigestEmail,
  type DigestEmail,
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
import { cutAtLine } from "@/server/ai/text";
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
import {
  aiBoundaries,
  brainShared,
  planShared,
  type AiBoundaries,
  type AiContext,
} from "./ai-context";
import { withTransaction, type ServiceContext } from "./context";
import { conflict, isDomainError, notFound } from "./errors";
import { findProject } from "./projects";
import { parseInput } from "./validation";

/**
 * The weekly digest (T3.3, RF-44, ideas D1, D2, D7). One per project with AI on (and not
 * archived) and one general, per week (Monday to Sunday in São Paulo, the week before the run).
 *
 * - **What goes to the model** (ADR-0004): the projects' AI context (`assembleAiContext`, through
 *   `runAi`: brain and GitHub only) and, after it, the week of those projects: plan cards created, moved and done (by ref and title), manual cards only as counts,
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
 * - **E-mail**: once a week, from the schedule only: when every scope of the week is done, the
 *   week's digests go to `DigestMailer` in one message rendered from the same data as the screen,
 *   with whatever content they have then. The rows are claimed first (`email_status` from null to
 *   `pending` in one statement), so overlapping runs send it once. "Gerar agora" never e-mails,
 *   and a digest generated again after the e-mail went keeps its `email_status` (not sent again).
 *   No provider yet: `not_configured`.
 */

export type Digest = typeof digests.$inferSelect;

/** A `running` row older than this belongs to a run that died: the next run takes it over. */
export const DIGEST_CLAIM_TTL_MS = 10 * 60_000;

/** The most `mailer.send` may take; past it the e-mail is `failed`. */
export const DIGEST_SEND_TIMEOUT_MS = 30_000;

/**
 * An e-mail claim (`pending`) older than this belongs to a run that died mid-send: a later run
 * claims those rows again. Well past `DIGEST_SEND_TIMEOUT_MS`, so a live send never overlaps.
 */
export const DIGEST_EMAIL_CLAIM_TTL_MS = 10 * 60_000;

/** The schedule starts no new model call after this much time in one invocation (300 s limit). */
export const DIGEST_TIME_BUDGET_MS = 150_000;

/**
 * What one invocation may take in all, under the route's `maxDuration` (300 s) with room to write
 * the rows: a call started at `elapsed` gets at most `DIGEST_RUN_LIMIT_MS - elapsed`.
 */
export const DIGEST_RUN_LIMIT_MS = 270_000;

/** The most one digest call may take (and its retries, at most `DIGEST_MAX_RETRIES`). */
export const DIGEST_CALL_TIMEOUT_MS = 120_000;
const DIGEST_MAX_RETRIES = 1;

/**
 * The request's share (T3.8): the context and the `<week>` blocks each have a total, split evenly
 * between the projects of a general digest; together they stay under `runAi`'s cap.
 */
export const DIGEST_CONTEXT_MAX_CHARS = 140_000;
export const DIGEST_WEEK_MAX_CHARS = 40_000;

const ITEM_LIMIT = 8;
const SUGGESTION_LIMIT = 5;
const LIST_LIMIT = 20;

// ---- stalled projects (data, no AI) ----

/**
 * Active projects without movement for more than `STALLED_DAYS` days (RF-44, D7). Movement is the
 * newest of: a card created (or triaged into the project), a card changing status (moved, done,
 * claimed), a commit on its app repo's default branch, a PR opened or closed on it, or the
 * project's creation. Edits, comments, links and plan reimports (`task.plan_updated`) don't
 * count: a brain push touching every card doesn't make a project move. Days are whole days
 * between those dates in São Paulo. All projects count, AI on or off: only data, no model.
 */
export async function stalledProjects(
  db: DbOrTx,
  now: Date = new Date(),
): Promise<StalledProject[]> {
  // Separate grouped queries: a correlated subquery in select fields would get its columns
  // unqualified (and resolve them against the wrong table).
  const active = await db
    .select({
      id: projects.id,
      key: projects.key,
      name: projects.name,
      createdAt: projects.createdAt,
      appRepo: projects.appRepo,
    })
    .from(projects)
    .where(isNull(projects.archivedAt));
  const cardMoves = await db
    .select({ projectId: activity.projectId, at: sql<string>`max(${activity.createdAt})` })
    .from(activity)
    .where(
      and(
        isNotNull(activity.taskId),
        or(
          inArray(activity.action, ["task.created", "task.triaged"]),
          and(
            inArray(activity.action, ["task.moved", "task.updated"]),
            sql`${activity.diff} -> 'status' is not null`,
          ),
        ),
      ),
    )
    .groupBy(activity.projectId);
  const commits = await db
    .select({ repo: repoCommits.repo, at: sql<string>`max(${repoCommits.committedAt})` })
    .from(repoCommits)
    .groupBy(repoCommits.repo);
  const pulls = await db
    .select({
      repo: repoPullRequests.repo,
      at: sql<string>`max(greatest(${repoPullRequests.openedAt}, ${repoPullRequests.closedAt}))`,
    })
    .from(repoPullRequests)
    .groupBy(repoPullRequests.repo);
  const lastCard = new Map(cardMoves.map((r) => [r.projectId, r.at]));
  const lastCommit = new Map(commits.map((r) => [r.repo, r.at]));
  const lastPull = new Map(pulls.map((r) => [r.repo, r.at]));
  const rows = active.map((p) => {
    const repo = p.appRepo?.toLowerCase();
    return {
      key: p.key,
      name: p.name,
      createdAt: p.createdAt,
      lastCard: lastCard.get(p.id) ?? null,
      lastCommit: repo ? (lastCommit.get(repo) ?? null) : null,
      lastPull: repo ? (lastPull.get(repo) ?? null) : null,
    };
  });
  const today = todayISO(now);
  const out: StalledProject[] = [];
  for (const r of rows) {
    const last = [r.createdAt, r.lastCard, r.lastCommit, r.lastPull]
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
  bounds: AiBoundaries,
  maxChars: number,
): Promise<ProjectWeek> {
  const own = new Set(
    [project.appRepo, project.brainRepo]
      .flatMap((r) => (r ? [r.toLowerCase()] : []))
      .filter((r) => !bounds.repos.has(r)),
  );
  // A brain shared with a closed project (T3.8): no question counts; and when the plan file is
  // that project's too, its cards go only as counts, like manual ones.
  const sharedBrain = brainShared(bounds, project);
  const hidePlan = sharedBrain && planShared(bounds, project);
  type Card = { source: string; planRemovedAt: Date | null; archivedAt: Date | null };
  // Plan cards still in the plan go by ref and title (they're in the context); manual cards only
  // as a count; plan cards archived or out of the plan as a count of their own.
  const named = (t: Card) => !hidePlan && t.source === "plan" && !t.planRemovedAt && !t.archivedAt;
  const manual = (t: Card) => t.source !== "plan" || hidePlan;

  const planCards = hidePlan
    ? []
    : await db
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
    const manuals = items.filter(manual).length;
    const outOfPlan = items.length - shown.length - manuals;
    if (items.length === 0) {
      lines.push(`${title}: nenhum`);
      return;
    }
    lines.push(`${title}:`);
    for (const item of shown.slice(0, LIST_LIMIT)) lines.push(`- ${show(item)}`);
    if (shown.length > LIST_LIMIT) lines.push(`- e mais ${shown.length - LIST_LIMIT} do plano`);
    if (manuals) {
      lines.push(
        hidePlan
          ? `- ${manuals} ${manuals === 1 ? "cartão" : "cartões"} (texto omitido: brain compartilhado com projeto sem IA)`
          : `- ${manuals} ${manuals === 1 ? "cartão manual" : "cartões manuais"}`,
      );
    }
    if (outOfPlan) {
      lines.push(
        `- ${outOfPlan} ${outOfPlan === 1 ? "cartão do plano arquivado ou removido" : "cartões do plano arquivados ou removidos"}`,
      );
    }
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
  // The model may cite only the PRs it was shown.
  const show = (title: string, list: typeof opened) => {
    lines.push(list.length ? `${title}:` : `${title}: nenhum`);
    for (const p of list.slice(0, LIST_LIMIT)) {
      lines.push(`- ${p.ref} ${oneLine(p.title)}`);
      known.pulls.set(p.ref, { ref: p.ref, href: p.url, title: p.title });
    }
    if (list.length > LIST_LIMIT) lines.push(`- e mais ${list.length - LIST_LIMIT}`);
  };
  show("PRs abertos", opened);
  show("PRs mergeados", merged);

  const [q] = await db
    .select({
      open: sql<number>`count(*) filter (where ${questions.state} = 'open')::int`,
      partial: sql<number>`count(*) filter (where ${questions.state} = 'partial')::int`,
      answered: sql<number>`count(*) filter (where ${questions.state} = 'answered')::int`,
    })
    .from(questions)
    .where(eq(questions.projectId, project.id));
  lines.push(
    sharedBrain
      ? "Perguntas do brain: omitidas (brain compartilhado com projeto sem IA)"
      : `Perguntas do brain (estado na última importação; o brain não data as respostas): ${q.open} abertas, ${q.partial} parciais, ${q.answered} respondidas`,
  );

  const open = `<week project="${project.key}" name="${escapeContextAttribute(oneLine(project.name))}" start="${week.start}" end="${week.end}">`;
  const body = cutAtLine(
    lines.map(escapeContextText).join("\n"),
    Math.max(0, maxChars - open.length - 10),
    "[… semana cortada no limite de tamanho]",
  );
  const text = [open, body, "</week>"].join("\n");
  return {
    text,
    known,
    stats: {
      cardsCreated: created.size,
      cardsDone: done.length,
      cardsMoved: moved.length,
      pullsOpened: opened.length,
      pullsMerged: merged.length,
      openQuestions: sharedBrain ? 0 : q.open + q.partial,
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
 * The instructions, the same for every digest. No cache breakpoint (`cache: false`): a digest's
 * prefix is read again a week later at the earliest, long after the cache expired, so a cache
 * write would only cost 1.25× the input.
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
 * The e-mail state stays, and `replace` refuses a row the week's e-mail claimed (`pending`) or
 * carried (`sent`): what was sent is what's stored.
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
      setWhere:
        mode === "replace"
          ? and(
              or(sql`${digests.status} <> 'running'`, stale),
              // A digest the week's e-mail claimed or carried stays as it went.
              or(isNull(digests.emailStatus), notInArray(digests.emailStatus, ["pending", "sent"])),
            )
          : stale,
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
  options: { now: Date; blocked?: boolean; timeoutMs?: number },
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

  // The weeks are built from the context `runAi` assembled, never from `allowed`: a project turned
  // off in between is in neither (T3.8). Each project gets an even share of the request.
  const share = (total: number) => Math.floor(total / allowed.length);
  let weeks: ProjectWeek[] = [];
  const weeksOf = async (ids: string[]) => {
    const bounds = await aiBoundaries(svc.db);
    const out: ProjectWeek[] = [];
    for (const p of allowed.filter((a) => ids.includes(a.id))) {
      out.push(await projectWeek(svc.db, p, week, bounds, share(DIGEST_WEEK_MAX_CHARS)));
    }
    return out;
  };
  const prompt = async (context: AiContext) => {
    weeks = await weeksOf(context.projects.map((p) => p.id));
    const keys = context.projects.map((p) => p.key).join(", ");
    return [
      ...weeks.map((w) => w.text),
      "",
      general
        ? `Escreva o resumo geral da semana de ${week.start} a ${week.end}, cobrindo os projetos ${keys}: o que importa no conjunto, sem repetir cada projeto inteiro.`
        : `Escreva o resumo da semana de ${week.start} a ${week.end} do projeto ${keys}.`,
    ].join("\n");
  };
  const knownOf = () => {
    const known: Known = { cards: new Map(), pulls: new Map() };
    for (const w of weeks) {
      for (const [k, v] of w.known.cards) known.cards.set(k, v);
      for (const [k, v] of w.known.pulls) known.pulls.set(k, v);
    }
    return known;
  };

  try {
    const { output, run, context } = await runAi(svc, runtime, {
      purpose: "digest",
      projectIds: allowed.map((p) => p.id),
      // A project's digest is about that project: refused if it went off meanwhile.
      strict: !general,
      context: { projectMaxChars: share(DIGEST_CONTEXT_MAX_CHARS) },
      system: DIGEST_SYSTEM,
      prompt,
      schema: digestOutput,
      effort: EFFORT,
      cache: false,
      timeoutMs: options.timeoutMs ?? DIGEST_CALL_TIMEOUT_MS,
      maxRetries: DIGEST_MAX_RETRIES,
      now: options.now,
    });
    const content = resolveDigestContent(output, knownOf());
    const stats = sumStats(weeks.map((w) => w.stats));
    return await withTransaction(svc, async ({ svc: inTx }) => {
      const saved = await saveAiSuggestions(inTx, output.suggestions, context, "digest", run);
      const keyOf = new Map(context.projects.map((p) => [p.id, p.key]));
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
    // Stored numbers only, never sent: from the weeks built, else from the projects still allowed.
    if (weeks.length === 0 && reason !== "ai_not_enabled") {
      weeks = await weeksOf(allowed.map((p) => p.id));
    }
    const stats = sumStats(weeks.map((w) => w.stats));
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

/** `send`, given up on (and aborted) after `ms`. */
async function sendWithin(mailer: DigestMailer, message: DigestEmail, ms: number): Promise<void> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`The e-mail took longer than ${ms} ms`));
      controller.abort();
    }, ms);
  });
  try {
    await Promise.race([mailer.send(message, { signal: controller.signal }), expired]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Sends the week's digests in one e-mail rendered from the screen's content (`renderDigestEmail`)
 * and records the result on each: `sent`, `failed`, or `not_configured` while no provider is
 * wired. Once per week: the rows are claimed first, in one statement (`email_status` null →
 * `pending`, with `email_claimed_at`), and only when the week has no digest being made and none
 * claimed before, so two runs that overlap send it once and a digest never goes out half made.
 * A claim older than `DIGEST_EMAIL_CLAIM_TTL_MS` (a run that died mid-send) is claimed again:
 * after such a crash the e-mail may go twice, never zero times. Returns what was sent.
 */
export async function deliverDigests(
  svc: ServiceContext,
  mailer: DigestMailer,
  week: string,
  baseUrl: string,
  options: { now?: Date; sendTimeoutMs?: number } = {},
): Promise<DigestView[]> {
  const now = options.now ?? new Date();
  const cutoff = new Date(now.getTime() - DIGEST_EMAIL_CLAIM_TTL_MS);
  const other = alias(digests, "other");
  const deadClaim = (t: typeof digests | typeof other) =>
    and(eq(t.emailStatus, "pending"), or(isNull(t.emailClaimedAt), lt(t.emailClaimedAt, cutoff)));
  const claimed = await svc.db
    .update(digests)
    .set({ emailStatus: "pending", emailClaimedAt: now })
    .where(
      and(
        eq(digests.periodStart, week),
        or(isNull(digests.emailStatus), deadClaim(digests)),
        ne(digests.status, "running"),
        notExists(
          svc.db
            .select({ id: other.id })
            .from(other)
            .where(
              and(
                eq(other.periodStart, week),
                or(
                  eq(other.status, "running"),
                  and(isNotNull(other.emailStatus), not(deadClaim(other)!)),
                ),
              ),
            ),
        ),
      ),
    )
    .returning({ id: digests.id });
  const ids = claimed.map((r) => r.id);
  if (ids.length === 0) return [];

  const views = await digestViews(svc.db, inArray(digests.id, ids));
  let status: "sent" | "failed" | "not_configured" = "not_configured";
  if (mailer.configured) {
    try {
      const message = renderDigestEmail(views, baseUrl);
      await sendWithin(mailer, message, options.sendTimeoutMs ?? DIGEST_SEND_TIMEOUT_MS);
      status = "sent";
    } catch {
      status = "failed";
    }
  }
  await withTransaction(svc, async ({ tx, record }) => {
    // Only rows still under this claim (a later run may have taken over a dead one).
    await tx
      .update(digests)
      .set({ emailStatus: status, emailedAt: status === "sent" ? new Date() : null })
      .where(
        and(
          inArray(digests.id, ids),
          eq(digests.emailStatus, "pending"),
          eq(digests.emailClaimedAt, now),
        ),
      );
    await record({
      action: "digest.emailed",
      entityType: "digest",
      diff: { status, count: ids.length, week },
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
 * Monday morning), it continues where the last one stopped. Each call gets a timeout that ends
 * it before `runLimitMs`. When every scope is done, the week's digests go out in one message,
 * once (`deliverDigests`).
 */
export async function runWeeklyDigests(
  svc: ServiceContext,
  runtime: AiRuntime,
  mailer: DigestMailer,
  options: {
    now?: Date;
    baseUrl: string;
    timeBudgetMs?: number;
    runLimitMs?: number;
    clock?: () => number;
  },
): Promise<DigestRunReport> {
  requireWrite(svc);
  const now = options.now ?? new Date();
  const clock = options.clock ?? Date.now;
  const started = clock();
  const budget = options.timeBudgetMs ?? DIGEST_TIME_BUDGET_MS;
  const limit = options.runLimitMs ?? DIGEST_RUN_LIMIT_MS;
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
    const timeoutMs = Math.min(DIGEST_CALL_TIMEOUT_MS, limit - (clock() - started));
    const done = await generate(svc, runtime, row, week, { now, blocked, timeoutMs });
    if (done.status === "blocked_budget") blocked = true;
    report.generated.push({ project: scope.key, status: done.status });
  }

  // Every scope has a finished row: the week's e-mail (once; `deliverDigests` claims it).
  const rows = await svc.db
    .select({ projectId: digests.projectId, status: digests.status })
    .from(digests)
    .where(eq(digests.periodStart, week.start));
  const finished = new Set(rows.filter((r) => r.status !== "running").map((r) => r.projectId));
  const pending = scopes.filter((s) => !finished.has(s.projectId)).length;
  report.remaining = Math.max(report.remaining, pending);
  if (pending === 0) {
    report.emailed = (await deliverDigests(svc, mailer, week.start, options.baseUrl)).length;
  }
  return report;
}

// ---- on demand ----

/**
 * "Gerar agora" (João only): makes the previous week's digest of one project (`project`: id or
 * key) or the general one (`project: null`) again, replacing the row. It doesn't e-mail: the
 * weekly e-mail goes from the schedule, once, with the content the rows have then. Refused
 * (`conflict`) for a project with AI off or archived, while that digest is being made
 * (`digest_running`), and once the week's e-mail claimed or sent it (`digest_emailed`).
 */
export async function generateDigestNow(
  svc: ServiceContext,
  runtime: AiRuntime,
  input: { project: string | null },
  options: { now?: Date } = {},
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
  if (!row) {
    const [current] = await svc.db
      .select({ emailStatus: digests.emailStatus })
      .from(digests)
      .where(
        and(
          projectId ? eq(digests.projectId, projectId) : isNull(digests.projectId),
          eq(digests.periodStart, week.start),
        ),
      );
    if (current?.emailStatus === "pending" || current?.emailStatus === "sent") {
      throw conflict("This week's e-mail already carries this digest", {
        reason: "digest_emailed",
      });
    }
    throw conflict("This digest is being generated now", { reason: "digest_running" });
  }
  const done = await generate(svc, runtime, row, week, { now });
  const [view] = await digestViews(svc.db, eq(digests.id, done.id));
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
