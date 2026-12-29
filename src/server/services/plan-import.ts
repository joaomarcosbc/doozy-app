import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import type { BrainSource } from "@/lib/domain";
import { parseDecisions } from "@/server/brain/decisions-parser";
import { parsePlan, type ParsedPlan, type PlanTask } from "@/server/brain/plan-parser";
import { parseQuestions } from "@/server/brain/questions-parser";
import type { Tx } from "@/server/db/client";
import {
  epics,
  planImports,
  projects,
  taskDependencies,
  tasks,
  type PlanImportWarning,
} from "@/server/db/schema";

import {
  replaceDecisions,
  replaceQuestions,
  type DecisionsSummary,
  type QuestionsSummary,
} from "./brain-content";
import { runBrainHealthAfterImport, storeHealthInputs, type HealthInputs } from "./brain-health";
import { firstColumnOf } from "./columns";
import { withTransaction, type ServiceContext, type TxContext } from "./context";
import { conflict, notFound, validationFailed } from "./errors";
import { findProject } from "./projects";
import { endRank, formatTaskRef, type Task } from "./tasks";
import { lockDependencies, pathBetween, refsOf } from "./dependencies";
import { parseInput } from "./validation";

/**
 * Plan import (T2.4, PRD RF-22–RF-24, 5.9, ADR-0003). The brain owns the text of a plan task; the
 * Doozy owns its status, column, order, priority, labels, comments, checklist and history. One
 * transaction: the whole plan applies, or nothing changes.
 */

/** Generous: the largest real plan is ~150 K characters. */
export const PLAN_MAX_CHARS = 2_000_000;
/** Same limit as a card title typed in the app. */
const TITLE_MAX = 200;

/** A questions or decisions file read with the plan (T2.7). */
const brainFileInput = z
  .object({
    markdown: z.string().max(PLAN_MAX_CHARS),
    /** Its path in the brain, for the record. */
    path: z.string().max(300).nullable().optional(),
  })
  .strict();

export const planSourceInput = z
  .object({
    markdown: z.string().max(PLAN_MAX_CHARS),
    source: z.enum(["github", "upload"]),
    commitSha: z
      .string()
      .regex(/^[0-9a-f]{7,64}$/i, "SHA de commit")
      .nullable()
      .optional(),
    /** The plan's path in the brain, for the record. */
    planPath: z.string().max(300).nullable().optional(),
    /** When a GitHub plan was read; see `plan_imports.read_at`. */
    readAt: z.date().nullable().optional(),
    /**
     * The brain's questions (PRD 5.10) and decisions (5.11), read at the same commit as the plan.
     * Absent: that part isn't imported and the project's current copy stays as it is.
     */
    questions: brainFileInput.nullable().optional(),
    decisions: brainFileInput.nullable().optional(),
  })
  .strict();
export type PlanSourceInput = z.input<typeof planSourceInput>;

export type PlanImport = typeof planImports.$inferSelect;

/** The fields of a card that come from the plan; reimporting rewrites only these. */
const PLAN_FIELDS = [
  "title",
  "epicId",
  "planPrompt",
  "planCriteria",
  "planPendencies",
  "planNotes",
  "planDone",
  "planDoneAt",
  "planRemovedAt",
] as const;
type PlanFields = Pick<Task, (typeof PLAN_FIELDS)[number]>;

/**
 * Imports or reimports a project's plan.
 * - First time a plan task is seen: a card (`source='plan'`) in the first `done` column if the plan
 *   marks it done, else in `backlog`, at the end. A manual card whose title starts with the same
 *   ref (`T2.4 — …`, e.g. one created by hand before the brain was linked) is adopted instead.
 * - Again: the plan fields are rewritten when they changed; status, column and the rest never are.
 *   A `plan_done` that no longer matches the card's status is a divergence, shown on the card and
 *   never applied on its own (RF-24).
 * - A task gone from the plan keeps its card, marked `plan_removed_at`; one that comes back is
 *   unmarked.
 * - Phases become epics (by `FASE n`); plan dependencies (`source='plan'`) follow the plan, manual
 *   ones are left alone. `Depende de: Fase n` means every task of that phase.
 * A plan with a repeated task or phase ref is refused whole (`validation_failed`, with the lines).
 */
export async function importPlan(
  svc: ServiceContext,
  projectRef: string,
  input: PlanSourceInput,
  /** `health`: inputs for the health rules that came with the files (an upload's `brain_files`). */
  options: { health?: HealthInputs } = {},
): Promise<PlanImport> {
  const source = parseInput(planSourceInput, input);
  const plan = parsePlan(source.markdown);
  if (plan.errors.length > 0) {
    throw validationFailed(
      plan.errors.map((e) => ({ path: ["plan", e.ref], message: e.message })),
      "The plan has repeated refs",
    );
  }
  if (plan.tasks.length === 0) {
    throw validationFailed(
      [{ path: ["plan"], message: "Nenhuma tarefa encontrada no plano (### T1.1 — …)" }],
      "The plan has no tasks",
    );
  }

  return withTransaction(svc, async (ctx) => {
    const found = await findProject(ctx.tx, projectRef);
    if (!found) throw notFound("project", projectRef);
    // The dependency lock first, before any other lock or card row: `addDependency` takes it first
    // too, and a push that imports several projects (a shared brain) holds it across them, so an
    // import never waits on it while holding something another import needs (a deadlock).
    await lockDependencies(ctx.tx);
    // One import per project at a time, taken before anything is read: a second import waits
    // here and then sees every card the first one created.
    await ctx.tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`plan_import:${found.id}`}))`);
    if (source.readAt) {
      const [last] = await ctx.tx
        .select({ readAt: planImports.readAt })
        .from(planImports)
        .where(eq(planImports.projectId, found.id))
        .orderBy(sql`${planImports.readAt} desc nulls last`)
        .limit(1);
      if (last?.readAt && last.readAt > source.readAt) {
        throw conflict("A newer read of the plan was already imported", { reason: "stale_plan" });
      }
    }
    // Same lock order as every card write (card, then project): the project's cards by id, then
    // the project row, which also numbers new cards.
    const cards = await ctx.tx
      .select()
      .from(tasks)
      .where(eq(tasks.projectId, found.id))
      .orderBy(asc(tasks.id))
      .for("update");
    const [project] = await ctx.tx
      .select()
      .from(projects)
      .where(eq(projects.id, found.id))
      .for("update");
    if (project.archivedAt) {
      throw conflict("The project is archived", { reason: "project_archived" });
    }
    const row = await applyPlan(ctx, project, cards, plan, source.source, source);
    // The brain files an upload sent (`brain-sync`, T3.2) commit with the import.
    if (options.health) await storeHealthInputs(ctx.svc, project.id, options.health);
    // Brain health (T3.2) on what was just imported, as a savepoint: it can't fail the import.
    await runBrainHealthAfterImport(ctx.tx, project.id);
    return row;
  });
}

type Counts = { created: number; updated: number; removed: number; unchanged: number };

async function applyPlan(
  ctx: TxContext,
  project: typeof projects.$inferSelect,
  cards: Task[],
  plan: ParsedPlan,
  origin: BrainSource,
  source: z.output<typeof planSourceInput>,
): Promise<PlanImport> {
  const { tx, record } = ctx;
  const epicIds = await syncEpics(tx, project.id, plan);

  const existing = cards.filter((t) => t.planRef !== null);
  const byRef = new Map(existing.map((t) => [t.planRef!.toUpperCase(), t]));
  const adoptable = adoptableCards(cards, plan, byRef);

  const counts: Counts = { created: 0, updated: 0, removed: 0, unchanged: 0 };
  const cardOf = new Map<string, Task>();
  const fresh: Task[] = [];
  const untouched = new Set<string>();
  let nextNumber = project.nextTaskNumber;

  for (const planTask of plan.tasks) {
    const wanted = planFields(planTask, epicIds);
    const card = byRef.get(planTask.ref.toUpperCase()) ?? adoptable.get(planTask.ref.toUpperCase());
    if (!card) {
      const created = await createPlanCard(tx, project.id, nextNumber++, planTask, wanted);
      fresh.push(created);
      cardOf.set(planTask.ref, created);
      counts.created++;
      await record({
        action: "task.created",
        entityType: "task",
        entityId: created.id,
        projectId: project.id,
        taskId: created.id,
        diff: {
          ref: formatTaskRef(created, project.key),
          title: created.title,
          status: created.status,
          planRef: planTask.ref,
        },
      });
      continue;
    }
    const adopting = card.planRef === null;
    const changed = PLAN_FIELDS.filter((f) => !same(card[f], wanted[f]));
    if (changed.length === 0 && !adopting) {
      cardOf.set(planTask.ref, card);
      untouched.add(planTask.ref);
      continue;
    }
    const [after] = await tx
      .update(tasks)
      .set({
        ...wanted,
        ...(adopting ? { planRef: planTask.ref, source: "plan" as const } : {}),
        version: sql`${tasks.version} + 1`,
        updatedAt: new Date(),
      })
      .where(eq(tasks.id, card.id))
      .returning();
    cardOf.set(planTask.ref, after);
    counts.updated++;
    await record({
      action: "task.plan_updated",
      entityType: "task",
      entityId: card.id,
      projectId: project.id,
      taskId: card.id,
      diff: {
        ...(adopting ? { planRef: { from: null, to: planTask.ref } } : {}),
        ...planDiff(card, after, changed),
      },
    });
  }

  if (fresh.length > 0) {
    await tx
      .update(projects)
      .set({ nextTaskNumber: nextNumber })
      .where(eq(projects.id, project.id));
  }

  // Cards whose task left the plan: marked, never deleted (ADR-0003).
  const inPlan = new Set(plan.tasks.map((t) => t.ref.toUpperCase()));
  const now = new Date();
  for (const card of existing) {
    if (inPlan.has(card.planRef!.toUpperCase()) || card.planRemovedAt) continue;
    await tx
      .update(tasks)
      .set({ planRemovedAt: now, version: sql`${tasks.version} + 1`, updatedAt: now })
      .where(eq(tasks.id, card.id));
    counts.removed++;
    await record({
      action: "task.plan_removed",
      entityType: "task",
      entityId: card.id,
      projectId: project.id,
      taskId: card.id,
      diff: { planRef: card.planRef },
    });
  }

  // A card whose only change is its plan dependencies is updated too.
  const cycleWarnings: PlanImportWarning[] = [];
  for (const ref of await syncDependencies(tx, plan, cardOf, cycleWarnings)) {
    if (!untouched.delete(ref)) continue;
    const card = cardOf.get(ref)!;
    counts.updated++;
    await record({
      action: "task.plan_updated",
      entityType: "task",
      entityId: card.id,
      projectId: project.id,
      taskId: card.id,
      diff: { dependencies: "changed" },
    });
  }
  counts.unchanged = untouched.size;

  const warnings: PlanImportWarning[] = [
    ...plan.warnings.map((w) => ({
      code: w.code,
      message: w.message,
      line: w.line,
      ...(w.ref ? { ref: w.ref } : {}),
    })),
    ...cycleWarnings,
  ];

  // The brain's questions and decisions, in the same transaction: the import applies whole.
  let questionsSummary: QuestionsSummary | null = null;
  if (source.questions) {
    const parsed = parseQuestions(source.questions.markdown);
    questionsSummary = await replaceQuestions(tx, project.id, parsed.questions);
    warnings.push(...parsed.warnings.map((w) => ({ ...w, file: "questions" as const })));
  }
  let decisionsSummary: DecisionsSummary | null = null;
  if (source.decisions) {
    const parsed = parseDecisions(source.decisions.markdown);
    decisionsSummary = await replaceDecisions(tx, project.id, parsed.decisions);
    warnings.push(...parsed.warnings.map((w) => ({ ...w, file: "decisions" as const })));
  }

  const [row] = await tx
    .insert(planImports)
    .values({
      projectId: project.id,
      source: origin,
      commitSha: source.commitSha ?? null,
      planPath: source.planPath ?? null,
      readAt: source.readAt ?? null,
      ...counts,
      questionsPath: source.questions ? (source.questions.path ?? null) : null,
      questionCount: questionsSummary?.total ?? null,
      decisionsPath: source.decisions ? (source.decisions.path ?? null) : null,
      decisionCount: decisionsSummary?.total ?? null,
      warnings,
      actorType: ctx.actor.type,
      actorId: ctx.actor.id,
      actorName: ctx.actor.name,
    })
    .returning();
  await record({
    action: "plan.imported",
    entityType: "project",
    entityId: project.id,
    projectId: project.id,
    diff: {
      ...counts,
      warnings: warnings.length,
      source: origin,
      ...(questionsSummary ? { questions: questionsSummary } : {}),
      ...(decisionsSummary ? { decisions: decisionsSummary } : {}),
      ...(source.commitSha ? { commit: source.commitSha.slice(0, 7) } : {}),
    },
  });
  return row;
}

/** Upserts the plan's phases as epics, removes the ones gone from the plan. */
async function syncEpics(tx: Tx, projectId: string, plan: ParsedPlan) {
  const rows = await tx.select().from(epics).where(eq(epics.projectId, projectId));
  const byRef = new Map(rows.map((e) => [e.planRef, e]));
  const ids = new Map<string, string>();
  for (const phase of plan.phases) {
    const title = clip(`${phase.ref} — ${phase.title}`.replace(/ — $/, ""));
    const current = byRef.get(phase.ref);
    if (!current) {
      const [created] = await tx
        .insert(epics)
        .values({ projectId, planRef: phase.ref, title, position: phase.position })
        .returning();
      ids.set(phase.ref, created.id);
    } else {
      if (current.title !== title || current.position !== phase.position) {
        await tx
          .update(epics)
          .set({ title, position: phase.position, updatedAt: new Date() })
          .where(eq(epics.id, current.id));
      }
      ids.set(phase.ref, current.id);
    }
  }
  const gone = rows.filter((e) => !ids.has(e.planRef)).map((e) => e.id);
  if (gone.length > 0) await tx.delete(epics).where(inArray(epics.id, gone));
  return ids;
}

/**
 * Manual cards a plan task can adopt: not from a plan, title starting with the ref and a dash or
 * colon (`T2.4 — …`, `t2.4: …`), not archived, and the only such card for that ref. Adopting keeps
 * the card's history instead of creating a twin.
 */
function adoptableCards(
  cards: Task[],
  plan: ParsedPlan,
  byRef: Map<string, Task>,
): Map<string, Task> {
  const missing = plan.tasks.filter((t) => !byRef.has(t.ref.toUpperCase()));
  if (missing.length === 0) return new Map();
  // Not archived ones: the plan task would live in a hidden card.
  const manual = cards.filter((t) => t.planRef === null && t.archivedAt === null);
  const candidates = new Map<string, Task[]>();
  for (const card of manual) {
    const match = /^\s*([TS]\d+(?:\.\d+)*[a-z]?)\s*(?:—|–|-|:)\s*\S/i.exec(card.title);
    if (!match) continue;
    const ref = match[1].toUpperCase();
    candidates.set(ref, [...(candidates.get(ref) ?? []), card]);
  }
  const adoptable = new Map<string, Task>();
  for (const t of missing) {
    const found = candidates.get(t.ref.toUpperCase());
    if (found?.length === 1) adoptable.set(t.ref.toUpperCase(), found[0]);
  }
  return adoptable;
}

function planFields(t: PlanTask, epicIds: Map<string, string>): PlanFields {
  return {
    title: clip(t.title),
    epicId: t.phaseRef ? (epicIds.get(t.phaseRef) ?? null) : null,
    planPrompt: t.prompt,
    planCriteria: t.criteria,
    planPendencies: t.pendencies,
    planNotes: t.notes,
    planDone: t.done,
    planDoneAt: t.doneAt,
    planRemovedAt: null,
  };
}

async function createPlanCard(
  tx: Tx,
  projectId: string,
  number: number,
  t: PlanTask,
  fields: PlanFields,
): Promise<Task> {
  // PRD 5.9: done in the plan → born done; otherwise backlog.
  const column = await firstColumnOf(tx, projectId, t.done ? "done" : "backlog");
  if (!column) throw conflict(`The project has no ${t.done ? "done" : "backlog"} column`);
  const [card] = await tx
    .insert(tasks)
    .values({
      projectId,
      number,
      ...fields,
      source: "plan",
      planRef: t.ref,
      status: column.status,
      columnId: column.id,
      rank: await endRank(tx, column.id),
      completedAt: column.status === "done" ? new Date() : null,
    })
    .returning();
  return card;
}

/**
 * Makes the plan dependencies match the plan: adds the missing, removes the ones it no longer
 * lists. A pair that already exists as a manual dependency stays manual. Returns the refs whose
 * dependencies changed.
 */
async function syncDependencies(
  tx: Tx,
  plan: ParsedPlan,
  cardOf: Map<string, Task>,
  warnings: PlanImportWarning[],
): Promise<Set<string>> {
  // Runs under the dependency lock `importPlan` took first: no add slips a cycle in between.
  const byPhase = new Map<string, PlanTask[]>();
  for (const t of plan.tasks) {
    if (t.phaseRef) byPhase.set(t.phaseRef, [...(byPhase.get(t.phaseRef) ?? []), t]);
  }
  const refOf = new Map([...cardOf].map(([ref, card]) => [card.id, ref]));
  const wanted = new Set<string>();
  for (const t of plan.tasks) {
    const card = cardOf.get(t.ref)!;
    const on = new Set(t.dependsOn);
    for (const phase of t.dependsOnPhases) {
      // A dependency on its own phase (`todas`) means the tasks before it, never the ones after.
      for (const other of byPhase.get(phase) ?? []) {
        if (phase !== t.phaseRef || other.position < t.position) on.add(other.ref);
      }
    }
    on.delete(t.ref);
    for (const ref of on) {
      const dep = cardOf.get(ref);
      if (dep) wanted.add(`${card.id}:${dep.id}`);
    }
  }

  const ids = [...cardOf.values()].map((c) => c.id);
  const current = await tx
    .select()
    .from(taskDependencies)
    .where(inArray(taskDependencies.taskId, ids));
  const have = new Set(current.map((d) => `${d.taskId}:${d.dependsOnTaskId}`));
  const changed = new Set<string>();

  const stale = current.filter(
    (d) => d.source === "plan" && !wanted.has(`${d.taskId}:${d.dependsOnTaskId}`),
  );
  for (const d of stale) {
    await tx
      .delete(taskDependencies)
      .where(
        and(
          eq(taskDependencies.taskId, d.taskId),
          eq(taskDependencies.dependsOnTaskId, d.dependsOnTaskId),
        ),
      );
    changed.add(refOf.get(d.taskId)!);
  }
  // A pair added by hand that the plan now declares becomes the plan's: it follows the brain.
  const adopted = current.filter(
    (d) => d.source === "manual" && wanted.has(`${d.taskId}:${d.dependsOnTaskId}`),
  );
  for (const d of adopted) {
    changed.add(refOf.get(d.taskId)!);
    await tx
      .update(taskDependencies)
      .set({ source: "plan" })
      .where(
        and(
          eq(taskDependencies.taskId, d.taskId),
          eq(taskDependencies.dependsOnTaskId, d.dependsOnTaskId),
        ),
      );
  }
  // One at a time, each checked against what's there (manual ones included): an edge that would
  // close a cycle is left out, with a warning, instead of breaking the "no cycles" rule.
  const added = [...wanted].filter((pair) => !have.has(pair));
  for (const pair of added) {
    const [taskId, dependsOnTaskId] = pair.split(":");
    const cycle = await pathBetween(tx, dependsOnTaskId, taskId);
    if (cycle) {
      const refs = await refsOf(tx, [taskId, ...cycle]);
      warnings.push({
        code: "dependency_cycle",
        message: `Dependência ignorada: fecharia um ciclo (${refs.join(" → ")})`,
        line: 0,
        ref: refOf.get(taskId),
      });
      continue;
    }
    await tx
      .insert(taskDependencies)
      .values({ taskId, dependsOnTaskId, source: "plan" })
      .onConflictDoNothing();
    changed.add(refOf.get(taskId)!);
  }
  return changed;
}

/** History diff of a plan update: short fields before → after, long text only as "changed". */
function planDiff(before: Task, after: Task, fields: ReadonlyArray<(typeof PLAN_FIELDS)[number]>) {
  const diff: Record<string, unknown> = {};
  for (const f of fields) {
    if (f === "title" || f === "planDone" || f === "planDoneAt" || f === "planRemovedAt") {
      diff[f] = { from: before[f], to: after[f] };
    } else {
      diff[f] = "changed";
    }
  }
  return diff;
}

function same(a: unknown, b: unknown): boolean {
  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
  }
  if (typeof a === "object" && a !== null && typeof b === "object" && b !== null) {
    // jsonb stores object keys in its own order: compare with sorted keys.
    return canonical(a) === canonical(b);
  }
  return (a ?? null) === (b ?? null);
}

function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)))
      : v,
  );
}

/** Cut by code points, so an emoji is never split (a split one would differ on every reimport). */
function clip(text: string): string {
  const chars = Array.from(text);
  return chars.length <= TITLE_MAX ? text : `${chars.slice(0, TITLE_MAX - 1).join("")}…`;
}

/** The project's most recent import, or null. */
export async function lastPlanImport(
  svc: ServiceContext,
  projectId: string,
): Promise<PlanImport | null> {
  const [row] = await svc.db
    .select()
    .from(planImports)
    .where(eq(planImports.projectId, projectId))
    .orderBy(sql`${planImports.createdAt} desc`)
    .limit(1);
  return row ?? null;
}
