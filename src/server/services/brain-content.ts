import { and, arrayContains, asc, desc, eq, inArray, isNotNull, isNull, ne } from "drizzle-orm";
import { z } from "zod";

import { questionRefs } from "@/lib/plan";
import { QUESTION_STATES, type QuestionState } from "@/lib/domain";
import type { BrainDecision } from "@/server/brain/decisions-parser";
import type { BrainQuestion } from "@/server/brain/questions-parser";
import type { Tx } from "@/server/db/client";
import { decisions, planImports, projects, questions, tasks } from "@/server/db/schema";

import type { ServiceContext } from "./context";
import { notFound } from "./errors";
import { findProject } from "./projects";
import { parseInput } from "./validation";

/**
 * The brain's questions and decisions (T2.7, PRD 5.10, 5.11): read with the plan, by the same import
 * (`importPlan`), and only read here. The brain owns them (ADR-0003), so an import that reads a file
 * replaces the project's copy whole.
 */

export type Question = typeof questions.$inferSelect;
export type Decision = typeof decisions.$inferSelect;

/** What an import changed in a project's questions; goes into the `plan.imported` history entry. */
export type QuestionsSummary = {
  total: number;
  open: number;
  partial: number;
  answered: number;
  added: number;
  removed: number;
  /** Kept refs whose text, `Quem`, answer or state changed. */
  changed: number;
};

export type DecisionsSummary = { total: number; added: number };

/** Replaces the project's questions with the parsed ones. Inside the import's transaction. */
export async function replaceQuestions(
  tx: Tx,
  projectId: string,
  parsed: BrainQuestion[],
): Promise<QuestionsSummary> {
  const before = await tx.select().from(questions).where(eq(questions.projectId, projectId));
  await tx.delete(questions).where(eq(questions.projectId, projectId));
  if (parsed.length > 0) {
    await tx.insert(questions).values(
      parsed.map((q) => ({
        projectId,
        ref: q.ref,
        number: q.number,
        groupTitle: q.group,
        questionMd: q.question,
        who: q.who,
        waitingOn: q.waitingOn,
        contextMd: q.context,
        answerMd: q.answer,
        state: q.state,
        position: q.position,
        line: q.line,
      })),
    );
  }
  const old = new Map(before.map((q) => [q.ref, q]));
  const refs = new Set(parsed.map((q) => q.ref));
  const count = (state: QuestionState) => parsed.filter((q) => q.state === state).length;
  return {
    total: parsed.length,
    open: count("open"),
    partial: count("partial"),
    answered: count("answered"),
    added: parsed.filter((q) => !old.has(q.ref)).length,
    removed: before.filter((q) => !refs.has(q.ref)).length,
    changed: parsed.filter((q) => {
      const o = old.get(q.ref);
      return (
        o !== undefined &&
        (o.questionMd !== q.question ||
          o.who !== q.who ||
          o.answerMd !== q.answer ||
          o.state !== q.state ||
          o.groupTitle !== q.group ||
          o.contextMd !== q.context)
      );
    }).length,
  };
}

/** Replaces the project's decisions with the parsed ones. Inside the import's transaction. */
export async function replaceDecisions(
  tx: Tx,
  projectId: string,
  parsed: BrainDecision[],
): Promise<DecisionsSummary> {
  const before = await tx
    .select({ dateText: decisions.dateText, decisionMd: decisions.decisionMd })
    .from(decisions)
    .where(eq(decisions.projectId, projectId));
  await tx.delete(decisions).where(eq(decisions.projectId, projectId));
  if (parsed.length > 0) {
    await tx.insert(decisions).values(
      parsed.map((d) => ({
        projectId,
        decidedOn: d.date,
        dateText: d.dateText,
        decisionMd: d.decision,
        adrMd: d.adr,
        adrLinks: d.links,
        position: d.position,
        line: d.line,
      })),
    );
  }
  const known = new Set(before.map((d) => `${d.dateText}\n${d.decisionMd}`));
  return {
    total: parsed.length,
    added: parsed.filter((d) => !known.has(`${d.dateText}\n${d.decision}`)).length,
  };
}

// ---- reads ----

export const QUESTION_FILTER_STATES = [...QUESTION_STATES, "unanswered", "all"] as const;

export const listQuestionsInput = z
  .object({
    /** A project key, old key or id; without it, every active project. */
    project: z.string().min(1).max(80).optional(),
    /** A word of `Quem` (`J`); case doesn't matter. */
    waitingOn: z.string().trim().min(1).max(40).optional(),
    /** `unanswered` = open or partial (PRD 5.10); the default. */
    state: z.enum(QUESTION_FILTER_STATES).default("unanswered"),
  })
  .strict();
export type ListQuestionsInput = z.input<typeof listQuestionsInput>;

export type QuestionItem = Question & {
  project: { id: string; key: string; name: string; icon: string | null };
  /** The project's plan cards whose pendencies cite this question. */
  citedBy: Array<{ id: string; ref: string; number: number; title: string }>;
};

/**
 * Questions across projects (or one), in project then file order. Without `project`, archived
 * projects are left out. "Precisa de mim" is `{ waitingOn: "J" }` (open or partial, the default).
 */
export async function listQuestions(
  svc: ServiceContext,
  input: ListQuestionsInput = {},
): Promise<QuestionItem[]> {
  const filter = parseInput(listQuestionsInput, input);
  const conditions = [];
  if (filter.project) {
    const project = await findProject(svc.db, filter.project);
    if (!project) throw notFound("project", filter.project);
    conditions.push(eq(questions.projectId, project.id));
  } else {
    conditions.push(isNull(projects.archivedAt));
  }
  if (filter.waitingOn) {
    conditions.push(arrayContains(questions.waitingOn, [filter.waitingOn.toUpperCase()]));
  }
  if (filter.state === "unanswered") conditions.push(ne(questions.state, "answered"));
  else if (filter.state !== "all") conditions.push(eq(questions.state, filter.state));

  const rows = await svc.db
    .select({
      question: questions,
      project: { id: projects.id, key: projects.key, name: projects.name, icon: projects.icon },
    })
    .from(questions)
    .innerJoin(projects, eq(projects.id, questions.projectId))
    .where(and(...conditions))
    .orderBy(asc(questions.position));

  const projectIds = [...new Set(rows.map((r) => r.project.id))];
  const cards =
    projectIds.length === 0
      ? []
      : await svc.db
          .select({
            id: tasks.id,
            projectId: tasks.projectId,
            number: tasks.number,
            title: tasks.title,
            planPendencies: tasks.planPendencies,
          })
          .from(tasks)
          .where(
            and(
              inArray(tasks.projectId, projectIds),
              isNotNull(tasks.planPendencies),
              isNull(tasks.archivedAt),
              isNull(tasks.planRemovedAt),
            ),
          )
          .orderBy(asc(tasks.number));
  const keyOf = new Map(rows.map((r) => [r.project.id, r.project.key]));
  const citing = new Map<string, QuestionItem["citedBy"]>();
  for (const card of cards) {
    const refs = new Set((card.planPendencies ?? []).flatMap(questionRefs));
    for (const ref of refs) {
      const k = `${card.projectId}:${ref}`;
      citing.set(k, [
        ...(citing.get(k) ?? []),
        {
          id: card.id,
          ref: `${keyOf.get(card.projectId!)}-${card.number}`,
          number: card.number!,
          title: card.title,
        },
      ]);
    }
  }

  const collator = new Intl.Collator("pt-BR", { sensitivity: "base" });
  return rows
    .map((r) => ({
      ...r.question,
      project: r.project,
      citedBy: citing.get(`${r.project.id}:${r.question.ref}`) ?? [],
    }))
    .sort(
      (a, b) =>
        collator.compare(a.project.name, b.project.name) ||
        a.project.key.localeCompare(b.project.key) ||
        a.position - b.position,
    );
}

/** A project's decisions, in file order (the log keeps the newest on top). */
export async function listDecisions(svc: ServiceContext, projectRef: string): Promise<Decision[]> {
  const project = await findProject(svc.db, projectRef);
  if (!project) throw notFound("project", projectRef);
  return svc.db
    .select()
    .from(decisions)
    .where(eq(decisions.projectId, project.id))
    .orderBy(asc(decisions.position));
}

/** When the project's questions or decisions were last read, and from where; null if never. */
export async function lastBrainRead(
  svc: ServiceContext,
  projectId: string,
  file: "questions" | "decisions",
): Promise<{ at: Date; path: string | null; commitSha: string | null } | null> {
  const count = file === "questions" ? planImports.questionCount : planImports.decisionCount;
  const path = file === "questions" ? planImports.questionsPath : planImports.decisionsPath;
  const [row] = await svc.db
    .select({ at: planImports.createdAt, path, commitSha: planImports.commitSha })
    .from(planImports)
    .where(and(eq(planImports.projectId, projectId), isNotNull(count)))
    .orderBy(desc(planImports.createdAt))
    .limit(1);
  return row ?? null;
}

/** The questions a card's pendencies cite (`P3`), by ref, from the card's project. */
export async function questionsCitedBy(
  svc: ServiceContext,
  task: { projectId: string | null; planPendencies: string[] | null },
): Promise<Array<Pick<Question, "ref" | "state" | "questionMd">>> {
  const refs = [...new Set((task.planPendencies ?? []).flatMap(questionRefs))];
  if (!task.projectId || refs.length === 0) return [];
  return svc.db
    .select({ ref: questions.ref, state: questions.state, questionMd: questions.questionMd })
    .from(questions)
    .where(and(eq(questions.projectId, task.projectId), inArray(questions.ref, refs)))
    .orderBy(asc(questions.number));
}
