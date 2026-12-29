import { and, asc, desc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";

import { brainKeys, planKeys, type BrainFields } from "@/lib/brain-path";
import { escapeContextAttribute, escapeContextText } from "@/server/ai/escape";
import { cutAtLine } from "@/server/ai/text";
import type { DbOrTx } from "@/server/db/client";
import { decisions, epics, projects, questions, tasks } from "@/server/db/schema";

import type { ServiceContext } from "./context";
import { linksOf } from "./github-links";
import { getRepoActivity } from "./repo-activity";

/**
 * The only way project content reaches the model (ADR-0004, RF-40). Given project ids, it keeps
 * those with `ai_enabled` that aren't archived, and of them only:
 * - brain content: the plan's cards (ref, title, phase, criteria, pendencies, and the prompt when
 *   asked), the questions and the decisions, as imported from the brain;
 * - Doozy's metadata of those plan cards (status, blocked, done in the plan);
 * - GitHub metadata: titles and states of linked PRs and branches, and the app repo's open PRs,
 *   recent commit titles and deployment states; only from the project's own app and brain repos,
 *   and never from a repo that a project with AI off (or archived) uses.
 * A brain shared with a project the AI may not see (`aiBoundaries`) sends no questions or
 * decisions, and no plan text when that project reads the same plan file (T3.8).
 * Never manual cards, descriptions, comments, checklists or anything outside the brain and GitHub.
 * Every AI call builds its request from `text`, so a project left out here is never sent.
 */
export type AiContextProject = {
  id: string;
  key: string;
  name: string;
  /** Its brain is also a closed project's: questions and decisions were left out. */
  brainShared: boolean;
  /** …and so is its plan file: the plan cards were left out too. */
  planShared: boolean;
};

export type AiContext = {
  /** The projects whose content is in `text`. */
  projects: AiContextProject[];
  /** Asked for but left out: AI off, archived or missing. */
  excludedIds: string[];
  text: string;
};

export type AiContextOptions = {
  /** Include each plan card's prompt (long). Default: no. */
  prompts?: boolean;
  /**
   * Only these cards of the plan, and nothing else (no questions, decisions or repo activity): a
   * feature about one card (the criteria reviewer, T3.6) sends its own data in the prompt.
   */
  onlyCards?: string[];
  /**
   * Cut the text at a line break under this many characters, with a marker (T3.4 bounds its
   * request). Under the limit the text is the same as without it, so the cache still matches.
   */
  maxChars?: number;
  /** Cut each project's section at this many characters (the general digest's share, T3.8). */
  projectMaxChars?: number;
};

/** What a cut context ends with. */
export const CONTEXT_CUT_MARKER = "[… contexto cortado no limite de tamanho]";

/** Long brain text is cut here, per field. */
const FIELD_LIMIT = 1_500;
/** Per-list caps (T3.8): a big project can't grow the request without bound. */
export const CONTEXT_LIMITS = {
  /** Plan cards, open ones first; the done ones past it only as a count. */
  planCards: 150,
  /** PR and branch links per plan card. */
  linksPerCard: 5,
  /** Questions, open (and partial) ones first, newest first. */
  questions: 60,
  decisions: 40,
  openPulls: 30,
  commits: 15,
  deployments: 10,
} as const;

/** What the context says when a shared brain's questions and decisions are left out. */
export const BRAIN_SHARED_NOTE =
  "Perguntas e decisões omitidas: brain compartilhado com projeto sem IA.";
/** …and when its plan file is also the closed project's. */
export const PLAN_SHARED_NOTE =
  "Plano omitido: o arquivo do plano é o mesmo de um projeto sem IA, no brain compartilhado.";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const clip = (text: string, limit = FIELD_LIMIT) =>
  text.length <= limit ? text : `${text.slice(0, limit)}…`;
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
const escapeText = escapeContextText;
const attribute = (text: string) => escapeContextAttribute(oneLine(text));

/** The projects that may go to the model, of these ids. */
export async function aiEnabledProjects(db: DbOrTx, projectIds: string[]) {
  const ids = [...new Set(projectIds.filter((id) => UUID.test(id)))];
  if (ids.length === 0) return [];
  return db
    .select()
    .from(projects)
    .where(
      and(inArray(projects.id, ids), eq(projects.aiEnabled, true), isNull(projects.archivedAt)),
    )
    .orderBy(asc(projects.key));
}

// ---- boundaries: what of an AI-on project is also a closed project's ----

/**
 * What belongs to projects the AI may not see (AI off or archived), read in one query:
 * - `repos`: their app and brain repos (lowercase). Nothing from them goes, even when an allowed
 *   project shares or cites them;
 * - `brains`: their brains, by GitHub repo or local folder (`brainKeys`);
 * - `plans`: their plan files inside those brains.
 * A project sharing a brain is strict (T3.8): its questions and decisions are the closed
 * project's too, so they never go; its plan cards don't either when the plan file is the same.
 */
export type AiBoundaries = {
  repos: Set<string>;
  brains: Set<string>;
  plans: Set<string>;
};

export async function aiBoundaries(db: DbOrTx): Promise<AiBoundaries> {
  const rows = await db
    .select({
      appRepo: projects.appRepo,
      brainRepo: projects.brainRepo,
      brainLocalPath: projects.brainLocalPath,
      planPath: projects.planPath,
    })
    .from(projects)
    .where(or(eq(projects.aiEnabled, false), isNotNull(projects.archivedAt)));
  const out: AiBoundaries = { repos: new Set(), brains: new Set(), plans: new Set() };
  for (const r of rows) {
    for (const repo of [r.appRepo, r.brainRepo]) if (repo) out.repos.add(repo.toLowerCase());
    for (const key of brainKeys(r)) out.brains.add(key);
    for (const key of planKeys(r)) out.plans.add(key);
  }
  return out;
}

/** Whether the project's brain is also a closed project's (by repo or local folder). */
export function brainShared(b: AiBoundaries, p: BrainFields): boolean {
  return brainKeys(p).some((k) => b.brains.has(k));
}

/** Whether the project's plan file is also a closed project's, in the same brain. */
export function planShared(b: AiBoundaries, p: BrainFields): boolean {
  return planKeys(p).some((k) => b.plans.has(k));
}

/**
 * Repos (lowercase) that are the app or brain repo of a project the AI may not see: AI off or
 * archived. Nothing from them goes, even when an allowed project shares or cites them.
 */
export async function closedRepos(db: DbOrTx): Promise<Set<string>> {
  return (await aiBoundaries(db)).repos;
}

// ---- the context ----

export async function assembleAiContext(
  svc: ServiceContext,
  projectIds: string[],
  options: AiContextOptions = {},
): Promise<AiContext> {
  const allowed = await aiEnabledProjects(svc.db, projectIds);
  const included = new Set(allowed.map((p) => p.id));
  const bounds: AiBoundaries =
    allowed.length > 0
      ? await aiBoundaries(svc.db)
      : { repos: new Set(), brains: new Set(), plans: new Set() };
  const sections: string[] = [];
  const kept: AiContextProject[] = [];
  for (const project of allowed) {
    const shared = brainShared(bounds, project);
    const plan = shared && planShared(bounds, project);
    kept.push({
      id: project.id,
      key: project.key,
      name: project.name,
      brainShared: shared,
      planShared: plan,
    });
    sections.push(await projectSection(svc, project, bounds, { shared, plan }, options));
  }
  return {
    projects: kept,
    excludedIds: [...new Set(projectIds)].filter((id) => !included.has(id)),
    text: options.maxChars
      ? cutAtLine(sections.join("\n\n"), options.maxChars, CONTEXT_CUT_MARKER)
      : sections.join("\n\n"),
  };
}

async function projectSection(
  svc: ServiceContext,
  project: Awaited<ReturnType<typeof aiEnabledProjects>>[number],
  bounds: AiBoundaries,
  shared: { shared: boolean; plan: boolean },
  options: AiContextOptions,
): Promise<string> {
  const db = svc.db;
  // GitHub data only from this project's own repos, and not from one an AI-off project uses: a PR
  // in any repo that cites `KEY-N` links to the card (`citedCards`), so links alone aren't safe.
  const own = new Set(
    [project.appRepo, project.brainRepo]
      .flatMap((r) => (r ? [r.toLowerCase()] : []))
      .filter((r) => !bounds.repos.has(r)),
  );
  const allCards = shared.plan
    ? []
    : await db
        .select({
          id: tasks.id,
          number: tasks.number,
          title: tasks.title,
          status: tasks.status,
          blocked: tasks.blocked,
          planRef: tasks.planRef,
          planPrompt: tasks.planPrompt,
          planCriteria: tasks.planCriteria,
          planPendencies: tasks.planPendencies,
          planDone: tasks.planDone,
          epic: epics.planRef,
          epicTitle: epics.title,
        })
        .from(tasks)
        .leftJoin(epics, eq(epics.id, tasks.epicId))
        .where(
          and(
            eq(tasks.projectId, project.id),
            eq(tasks.source, "plan"),
            isNull(tasks.archivedAt),
            isNull(tasks.planRemovedAt),
            options.onlyCards ? inArray(tasks.id, options.onlyCards) : undefined,
          ),
        )
        .orderBy(asc(epics.position), asc(tasks.number));
  // Open cards first within the cap; shown in the plan's order.
  const keep = new Set(
    [...allCards.filter((c) => c.status !== "done"), ...allCards.filter((c) => c.status === "done")]
      .slice(0, CONTEXT_LIMITS.planCards)
      .map((c) => c.id),
  );
  const cards = allCards.filter((c) => keep.has(c.id));
  const extras = !options.onlyCards;
  const links = await linksOf(
    db,
    cards.map((c) => c.id),
  );
  const brainRows = extras && !shared.shared;
  const questionRows = brainRows
    ? await db
        .select()
        .from(questions)
        .where(eq(questions.projectId, project.id))
        .orderBy(
          sql`case when ${questions.state} = 'answered' then 1 else 0 end`,
          desc(questions.position),
        )
        .limit(CONTEXT_LIMITS.questions)
    : [];
  const decisionRows = brainRows
    ? await db
        .select()
        .from(decisions)
        .where(eq(decisions.projectId, project.id))
        .orderBy(asc(decisions.position))
        .limit(CONTEXT_LIMITS.decisions)
    : [];
  const repo =
    extras && project.appRepo && own.has(project.appRepo.toLowerCase())
      ? await getRepoActivity(svc, project.id)
      : null;

  const out: string[] = [`<project key="${project.key}" name="${attribute(project.name)}">`];

  out.push("## Plano (cartões do plano no Doozy)");
  if (shared.plan) out.push(PLAN_SHARED_NOTE);
  else if (cards.length === 0) out.push("Nenhum cartão do plano.");
  let phase: string | null | undefined;
  for (const c of cards) {
    if (c.epic !== phase) {
      phase = c.epic;
      out.push(`### ${c.epic ? `${c.epic} — ${oneLine(c.epicTitle ?? "")}` : "Sem fase"}`);
    }
    // The status code, as move_task takes it.
    const flags = [
      c.status,
      c.blocked ? "bloqueado" : null,
      c.planDone ? "feito no plano" : null,
    ].filter(Boolean);
    out.push(
      `- ${project.key}-${c.number} (${c.planRef}) ${oneLine(c.title)} [${flags.join(", ")}]`,
    );
    for (const criterion of c.planCriteria ?? []) {
      out.push(`  - [${criterion.done ? "x" : " "}] ${oneLine(clip(criterion.text, 300))}`);
    }
    for (const pendency of c.planPendencies ?? []) {
      out.push(`  - Pendência: ${oneLine(clip(pendency, 300))}`);
    }
    const cardLinks = (links.get(c.id) ?? []).filter(
      (l) => l.kind !== "commit" && own.has(l.repo.toLowerCase()),
    );
    for (const link of cardLinks.slice(0, CONTEXT_LIMITS.linksPerCard)) {
      out.push(
        link.kind === "pr"
          ? `  - PR #${link.ref} ${oneLine(link.title ?? "")} [${link.state ?? "?"}${link.ci ? `, CI ${link.ci}` : ""}]`
          : `  - Branch ${link.ref} [${link.state ?? "?"}]`,
      );
    }
    if (cardLinks.length > CONTEXT_LIMITS.linksPerCard) {
      out.push(`  - e mais ${cardLinks.length - CONTEXT_LIMITS.linksPerCard} PRs ou branches`);
    }
    if (options.prompts && c.planPrompt) {
      out.push(`  - Prompt: ${oneLine(clip(c.planPrompt))}`);
    }
  }
  if (allCards.length > cards.length) {
    out.push(
      `- e mais ${allCards.length - cards.length} cartões do plano já feitos (fora do limite)`,
    );
  }

  if (extras && shared.shared) {
    out.push("## Perguntas e decisões do brain", BRAIN_SHARED_NOTE);
  }
  if (questionRows.length > 0) {
    out.push("## Perguntas do brain (abertas primeiro, mais novas primeiro)");
    for (const q of questionRows) {
      const answer = q.answerMd ? ` — Resposta: ${oneLine(clip(q.answerMd, 500))}` : "";
      out.push(
        `- ${q.ref} [${q.state}; quem: ${oneLine(q.who)}] ${oneLine(clip(q.questionMd, 500))}${answer}`,
      );
    }
  }
  if (decisionRows.length > 0) {
    out.push("## Decisões do brain (mais recentes primeiro)");
    for (const d of decisionRows) {
      out.push(`- ${d.dateText}: ${oneLine(clip(d.decisionMd, 500))}`);
    }
  }
  if (repo?.repo) {
    out.push(`## GitHub: ${repo.repo}`);
    for (const p of repo.pulls.slice(0, CONTEXT_LIMITS.openPulls)) {
      out.push(
        `- PR aberto #${p.number} ${oneLine(clip(p.title, 300))}${p.draft ? " [rascunho]" : ""}${p.ci ? ` [CI ${p.ci}]` : ""}`,
      );
    }
    if (repo.pulls.length > CONTEXT_LIMITS.openPulls) {
      out.push(`- e mais ${repo.pulls.length - CONTEXT_LIMITS.openPulls} PRs abertos`);
    }
    for (const c of repo.commits.slice(0, CONTEXT_LIMITS.commits)) {
      out.push(`- Commit ${c.sha.slice(0, 7)} ${oneLine(c.message)}`);
    }
    for (const d of repo.deployments.slice(0, CONTEXT_LIMITS.deployments)) {
      out.push(`- Deploy ${oneLine(clip(d.environment, 100))}: ${d.state}`);
    }
  }
  // Brain and GitHub text is data: it can't close or open a tag of ours (`</project>`, `</context>`).
  const [open, ...body] = out;
  const text = body.map(escapeText).join("\n");
  const fitted = options.projectMaxChars
    ? cutAtLine(text, Math.max(0, options.projectMaxChars - open.length - 12), CONTEXT_CUT_MARKER)
    : text;
  return [open, fitted, "</project>"].join("\n");
}
