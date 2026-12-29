import { and, asc, eq, inArray, isNotNull, isNull, or } from "drizzle-orm";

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
 * Never manual cards, descriptions, comments, checklists or anything outside the brain and GitHub.
 * Every AI call builds its request from `text`, so a project left out here is never sent.
 */
export type AiContextProject = { id: string; key: string; name: string };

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
};

/** What a cut context ends with. */
export const CONTEXT_CUT_MARKER = "[… contexto cortado no limite de tamanho]";

/** Long brain text is cut here, per field. */
const FIELD_LIMIT = 1_500;
const DECISION_LIMIT = 40;
const COMMIT_LIMIT = 15;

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

/**
 * Repos (lowercase) that are the app or brain repo of a project the AI may not see: AI off or
 * archived. Nothing from them goes, even when an allowed project shares or cites them.
 */
export async function closedRepos(db: DbOrTx): Promise<Set<string>> {
  const rows = await db
    .select({ appRepo: projects.appRepo, brainRepo: projects.brainRepo })
    .from(projects)
    .where(or(eq(projects.aiEnabled, false), isNotNull(projects.archivedAt)));
  return new Set(
    rows.flatMap((r) => [r.appRepo, r.brainRepo]).flatMap((r) => (r ? [r.toLowerCase()] : [])),
  );
}

export async function assembleAiContext(
  svc: ServiceContext,
  projectIds: string[],
  options: AiContextOptions = {},
): Promise<AiContext> {
  const allowed = await aiEnabledProjects(svc.db, projectIds);
  const included = new Set(allowed.map((p) => p.id));
  const closed = allowed.length > 0 ? await closedRepos(svc.db) : new Set<string>();
  const sections: string[] = [];
  for (const project of allowed) {
    sections.push(await projectSection(svc, project, closed, options));
  }
  return {
    projects: allowed.map(({ id, key, name }) => ({ id, key, name })),
    excludedIds: [...new Set(projectIds)].filter((id) => !included.has(id)),
    text: options.maxChars
      ? cutAtLine(sections.join("\n\n"), options.maxChars, CONTEXT_CUT_MARKER)
      : sections.join("\n\n"),
  };
}

async function projectSection(
  svc: ServiceContext,
  project: Awaited<ReturnType<typeof aiEnabledProjects>>[number],
  closed: Set<string>,
  options: AiContextOptions,
): Promise<string> {
  const db = svc.db;
  // GitHub data only from this project's own repos, and not from one an AI-off project uses: a PR
  // in any repo that cites `KEY-N` links to the card (`citedCards`), so links alone aren't safe.
  const own = new Set(
    [project.appRepo, project.brainRepo]
      .flatMap((r) => (r ? [r.toLowerCase()] : []))
      .filter((r) => !closed.has(r)),
  );
  const cards = await db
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
  const extras = !options.onlyCards;
  const links = await linksOf(
    db,
    cards.map((c) => c.id),
  );
  const questionRows = extras
    ? await db
        .select()
        .from(questions)
        .where(eq(questions.projectId, project.id))
        .orderBy(asc(questions.position))
    : [];
  const decisionRows = extras
    ? await db
        .select()
        .from(decisions)
        .where(eq(decisions.projectId, project.id))
        .orderBy(asc(decisions.position))
        .limit(DECISION_LIMIT)
    : [];
  const repo =
    extras && project.appRepo && own.has(project.appRepo.toLowerCase())
      ? await getRepoActivity(svc, project.id)
      : null;

  const out: string[] = [`<project key="${project.key}" name="${attribute(project.name)}">`];

  out.push("## Plano (cartões do plano no Doozy)");
  if (cards.length === 0) out.push("Nenhum cartão do plano.");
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
    for (const link of links.get(c.id) ?? []) {
      if (link.kind === "commit" || !own.has(link.repo.toLowerCase())) continue;
      out.push(
        link.kind === "pr"
          ? `  - PR #${link.ref} ${oneLine(link.title ?? "")} [${link.state ?? "?"}${link.ci ? `, CI ${link.ci}` : ""}]`
          : `  - Branch ${link.ref} [${link.state ?? "?"}]`,
      );
    }
    if (options.prompts && c.planPrompt) {
      out.push(`  - Prompt: ${oneLine(clip(c.planPrompt))}`);
    }
  }

  if (questionRows.length > 0) {
    out.push("## Perguntas do brain");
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
    for (const p of repo.pulls) {
      out.push(
        `- PR aberto #${p.number} ${oneLine(p.title)}${p.draft ? " [rascunho]" : ""}${p.ci ? ` [CI ${p.ci}]` : ""}`,
      );
    }
    for (const c of repo.commits.slice(0, COMMIT_LIMIT)) {
      out.push(`- Commit ${c.sha.slice(0, 7)} ${oneLine(c.message)}`);
    }
    for (const d of repo.deployments) {
      out.push(`- Deploy ${d.environment}: ${d.state}`);
    }
  }
  // Brain and GitHub text is data: it can't close or open a tag of ours (`</project>`, `</context>`).
  const [open, ...body] = out;
  return [open, ...body.map(escapeText), "</project>"].join("\n");
}
