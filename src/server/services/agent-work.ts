import { and, eq, inArray, isNull, max, ne } from "drizzle-orm";

import { formatDateTime } from "@/lib/dates";
import { questionRefs } from "@/lib/plan";
import type { DbOrTx } from "@/server/db/client";
import { activity, epics, projects, questions, taskDependencies, tasks } from "@/server/db/schema";

import { addComment } from "./comments";
import { withTransaction, type ServiceContext } from "./context";
import { conflict, notFound, validationFailed } from "./errors";
import { findProject } from "./projects";
import {
  assigneeOf,
  formatTaskRef,
  getTask,
  lockTask,
  updateTask,
  type Assignee,
  type Task,
  type TaskDetail,
} from "./tasks";
import { updateVersioned } from "./versioning";

/**
 * Agent work (T2.10, PRD 5.7, RF-32): `claim_task` and `next_task`.
 *
 * A card is taken (claimed) only while it is `in_progress` with an assignee who has done something
 * on it in the last 24 h. Out of `in_progress` (done, reopened, moved back by João) the assignee
 * stays as a record but holds nothing. The clock counts the claimant's own history entries on the
 * card only: João commenting on an agent's card doesn't keep other agents out.
 */
export const CLAIM_IDLE_MS = 24 * 60 * 60 * 1000;

/** The newest history entry of each card's assignee on that card; absent when there is none. */
async function claimantActivity(db: DbOrTx, cards: Task[]): Promise<Map<string, Date>> {
  const out = new Map<string, Date>();
  const claimed = cards.filter((c) => c.assigneeType && c.assigneeId);
  if (claimed.length === 0) return out;
  const rows = await db
    .select({ taskId: activity.taskId, at: max(activity.createdAt) })
    .from(activity)
    .innerJoin(tasks, eq(tasks.id, activity.taskId))
    .where(
      and(
        inArray(
          activity.taskId,
          claimed.map((c) => c.id),
        ),
        eq(activity.actorType, tasks.assigneeType),
        eq(activity.actorId, tasks.assigneeId),
      ),
    )
    .groupBy(activity.taskId);
  for (const r of rows) if (r.at) out.set(r.taskId!, r.at);
  return out;
}

const sameActor = (
  card: Pick<Task, "assigneeType" | "assigneeId">,
  a: { type: string; id: string },
) => card.assigneeType === a.type && card.assigneeId === a.id;

/** Someone else's claim: in progress, assigned to another, its claimant active in the last 24 h. */
type Hold = { active: boolean; lastAt: Date | null };
function holdOf(card: Task, caller: { type: string; id: string }, last: Map<string, Date>): Hold {
  if (card.status !== "in_progress" || !card.assigneeType || sameActor(card, caller)) {
    return { active: false, lastAt: null };
  }
  const lastAt = last.get(card.id) ?? null;
  return { active: !!lastAt && Date.now() - lastAt.getTime() <= CLAIM_IDLE_MS, lastAt };
}

export type ClaimResult = {
  task: TaskDetail;
  /** False when the caller already had it, in progress: nothing changed. */
  claimed: boolean;
  /** Who had it: an idle claim (24 h without activity), or any claim when João takes it. */
  takenFrom: Assignee | null;
};

/**
 * `claim_task`: the card goes to in progress (the end of its first column, as any status change)
 * with the caller as its assignee, and the caller comments that it took it, all in one transaction.
 *
 * Refused (`conflict`) when the card or its project is archived, the card is done or blocked, or
 * someone else holds it: in progress, assigned to them, and they did something on it in the last
 * 24 h. João's session (`user`) may take a card from an agent at any time: it's his board.
 * Claiming a card you already have in progress changes nothing. The card's row is locked first,
 * so of two claims at the same time one wins and the other sees the winner and gets `conflict`.
 */
export async function claimTask(svc: ServiceContext, ref: string): Promise<ClaimResult> {
  return withTransaction(svc, async ({ tx, actor, record, svc: inner }) => {
    const card = await lockTask(tx, ref);
    if (!card.projectId) {
      throw validationFailed([{ path: ["ref"], message: "Triage the card into a project first" }]);
    }
    const [project] = await tx
      .select({ key: projects.key, archivedAt: projects.archivedAt })
      .from(projects)
      .where(eq(projects.id, card.projectId));
    const cardRef = formatTaskRef(card, project.key);
    if (project.archivedAt) {
      throw conflict(`The project of ${cardRef} is archived`, { reason: "project_archived" });
    }
    if (card.archivedAt) throw conflict(`${cardRef} is archived`, { reason: "archived" });
    if (card.status === "done") throw conflict(`${cardRef} is done`, { reason: "done" });
    if (card.blocked) {
      throw conflict(`${cardRef} is blocked: ${card.blockedReason ?? "no reason given"}`, {
        reason: "blocked",
      });
    }

    const mine = sameActor(card, actor);
    if (mine && card.status === "in_progress") {
      return { task: await getTask(inner, card.id), claimed: false, takenFrom: null };
    }

    const previous = mine ? null : await assigneeOf(tx, card);
    const hold = holdOf(card, actor, await claimantActivity(tx, [card]));
    let takenFrom: Assignee | null = null;
    if (card.status === "in_progress" && previous) {
      if (hold.active && actor.type !== "user") {
        throw conflict(`${previous.name} already claimed ${cardRef}`, {
          reason: "claimed",
          assignee: previous,
          last_activity_at: hold.lastAt!.toISOString(),
          free_after: new Date(hold.lastAt!.getTime() + CLAIM_IDLE_MS).toISOString(),
        });
      }
      takenFrom = previous;
    }

    if (card.status !== "in_progress") await updateTask(inner, card.id, { status: "in_progress" });
    const { changed } = await updateVersioned(
      tx,
      tasks,
      card.id,
      { assigneeType: actor.type, assigneeId: actor.id },
      { entity: "task" },
    );
    if (changed) {
      await record({
        action: "task.claimed",
        entityType: "task",
        entityId: card.id,
        projectId: card.projectId,
        taskId: card.id,
        diff: { assignee: { from: previous?.name ?? null, to: actor.name } },
      });
    }
    const idleSince = takenFrom && !hold.active ? hold.lastAt : null;
    await addComment(inner, card.id, {
      bodyMd: takenFrom
        ? `Assumi este cartão (claim_task). Estava com ${takenFrom.name}${idleSince ? `, sem atividade desde ${formatDateTime(idleSince)}` : ""}.`
        : mine
          ? "Voltei a trabalhar neste cartão (claim_task)."
          : "Peguei este cartão (claim_task) e comecei a trabalhar nele.",
    });
    return { task: await getTask(inner, card.id), claimed: true, takenFrom };
  });
}

export type NextTaskSkip = { ref: string; planRef: string | null; title: string; why: string[] };

export type NextTask = {
  task: TaskDetail | null;
  /** Why this card (or why none), in a sentence. */
  reason: string;
  /** Cards that come before the pick (or every open card, when there's none), and why not them. */
  skipped: NextTaskSkip[];
};

/** `T2.10` → [2, 10]; `T3.1b` → [3, 1]. Manual cards (no plan ref) go after every plan card. */
function planNumber(planRef: string | null): [number, number] {
  const m = planRef ? /^[A-Z]+(\d+)\.(\d+)/i.exec(planRef) : null;
  return m ? [Number(m[1]), Number(m[2])] : [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
}

/** Shown in `skipped`: at most this many, the first ones in order. */
const MAX_SKIPPED = 50;

/**
 * `next_task` (PRD 5.7): the card an agent should take next in a project, by rule, no AI.
 *
 * Candidates: the project's cards not done, not archived, not gone from the plan. In order: lowest
 * phase (the epic's position in the plan; cards without a phase last), then the plan ref's phase
 * and task numbers (`T2.10` → 2, 10), then card number. The first one that passes every check wins:
 * - not done in the plan (`plan_done` with an open card is a divergence, for João to settle);
 * - not blocked;
 * - every card it depends on (plan or manual) is done, in Doozy or in the plan, or archived;
 * - no open pendency: a pendency that cites no question (`P<n>`) is open, and so is one citing a
 *   question that is open, partial, or not in the imported questions; it's clear only when every
 *   question it cites is answered;
 * - not in review (the work is done, waiting on João);
 * - not taken: in progress with someone else as assignee who did something on it in the last
 *   24 h, or in progress with no assignee (João moved it there by hand). The caller's own claim is
 *   fine, and an assignee outside in progress holds nothing.
 * Read-only: it doesn't claim the card; call `claimTask` for that.
 */
export async function nextTask(svc: ServiceContext, projectRef: string): Promise<NextTask> {
  const { project, rows, deps } = await evaluateOpenCards(svc, projectRef);
  const skipped: NextTaskSkip[] = [];
  for (const { task, phase, why } of rows) {
    const ref = `${project.key}-${task.number}`;
    if (why.length === 0) {
      const done = deps
        .filter((d) => d.taskId === task.id && !d.archivedAt)
        .map((d) => d.planRef ?? formatTaskRef(d, d.key));
      const name = task.planRef ? `${task.planRef} (${ref})` : ref;
      const order = phase
        ? `in plan order (lowest phase, ${phase}, then lowest task number)`
        : task.planRef
          ? "in plan order (no phase: after every phase, by task number)"
          : "by card number (not from the plan: after the plan's cards)";
      const facts = [
        done.length ? `every dependency is done (${done.join(", ")})` : "it has no dependencies",
        task.planPendencies?.length ? "its pendencies are answered" : "no open pendency",
      ];
      if (task.status === "in_progress" && sameActor(task, svc.actor)) {
        facts.push("you already claimed it");
      }
      const before = skipped.length
        ? ` ${skipped.length} card${skipped.length === 1 ? "" : "s"} before it ${skipped.length === 1 ? "isn't" : "aren't"} ready (see skipped).`
        : "";
      const reason = `${name} is the first ready card ${order}: ${facts.join("; ")}.${before}`;
      return { task: await getTask(svc, task.id), reason, skipped };
    }
    if (skipped.length < MAX_SKIPPED) {
      skipped.push({ ref, planRef: task.planRef, title: task.title, why });
    }
  }
  return {
    task: null,
    reason:
      rows.length === 0
        ? `${project.key} has no open cards.`
        : `No card of ${project.key} is ready: each open one is blocked, waits on a dependency, has an open pendency, is in review or is taken (see skipped).`,
    skipped,
  };
}

/** A card `next_task` would give, in its order (T3.5's candidates). */
export type ReadyTask = {
  task: Task;
  /** The epic's plan ref (`FASE 2`), if any. */
  phase: string | null;
  /**
   * The cards it depends on, all done (archived ones left out), with their project: a card may
   * depend on another project's card, which the AI may not be allowed to see.
   */
  dependencies: Array<{
    /** Plan ref, else `KEY-N`. */
    name: string;
    projectId: string | null;
    /** Its project allows AI analysis and isn't archived. */
    projectAiOpen: boolean;
  }>;
};

/**
 * The first `limit` ready cards of a project, in `next_task`'s order and by its rule: the first
 * one is `next_task`'s pick. "Próxima tarefa (IA)" (T3.5) lets the model choose among them.
 */
export async function readyTasks(
  svc: ServiceContext,
  projectRef: string,
  limit: number,
): Promise<{ project: { id: string; key: string }; ready: ReadyTask[] }> {
  const { project, rows, deps } = await evaluateOpenCards(svc, projectRef);
  const ready = rows
    .filter((r) => r.why.length === 0)
    .slice(0, limit)
    .map(({ task, phase }) => ({
      task,
      phase,
      dependencies: deps
        .filter((d) => d.taskId === task.id && !d.archivedAt)
        .map((d) => ({
          name: d.planRef ?? formatTaskRef(d, d.key),
          projectId: d.projectId,
          projectAiOpen: d.projectAiEnabled === true && d.projectArchivedAt === null,
        })),
    }));
  return { project: { id: project.id, key: project.key }, ready };
}

/**
 * Every open card of the project in `next_task`'s order, each with why it isn't ready (empty:
 * ready). Read-only.
 */
async function evaluateOpenCards(svc: ServiceContext, projectRef: string) {
  const project = await findProject(svc.db, projectRef);
  if (!project) throw notFound("project", projectRef);

  const rows = await svc.db
    .select({ task: tasks, phase: epics.planRef, phasePosition: epics.position })
    .from(tasks)
    .leftJoin(epics, eq(epics.id, tasks.epicId))
    .where(
      and(
        eq(tasks.projectId, project.id),
        ne(tasks.status, "done"),
        isNull(tasks.archivedAt),
        isNull(tasks.planRemovedAt),
      ),
    );
  rows.sort(
    (a, b) =>
      (a.phasePosition ?? Number.POSITIVE_INFINITY) -
        (b.phasePosition ?? Number.POSITIVE_INFINITY) ||
      planNumber(a.task.planRef)[0] - planNumber(b.task.planRef)[0] ||
      planNumber(a.task.planRef)[1] - planNumber(b.task.planRef)[1] ||
      a.task.number! - b.task.number!,
  );
  const ids = rows.map((r) => r.task.id);

  const deps =
    ids.length === 0
      ? []
      : await svc.db
          .select({
            taskId: taskDependencies.taskId,
            status: tasks.status,
            number: tasks.number,
            inboxNumber: tasks.inboxNumber,
            planRef: tasks.planRef,
            planDone: tasks.planDone,
            archivedAt: tasks.archivedAt,
            key: projects.key,
            projectId: tasks.projectId,
            projectAiEnabled: projects.aiEnabled,
            projectArchivedAt: projects.archivedAt,
          })
          .from(taskDependencies)
          .innerJoin(tasks, eq(tasks.id, taskDependencies.dependsOnTaskId))
          .leftJoin(projects, eq(projects.id, tasks.projectId))
          .where(inArray(taskDependencies.taskId, ids));
  const openDeps = new Map<string, string[]>();
  // Done in Doozy or in the plan (a divergence is still the work done); archived ones don't
  // block either, as on the board.
  const depDone = (d: (typeof deps)[number]) =>
    d.status === "done" || d.planDone === true || d.archivedAt !== null;
  for (const d of deps) {
    if (depDone(d)) continue;
    const ref = formatTaskRef(d, d.key);
    const name = d.planRef ? `${d.planRef} (${ref}, ${d.status})` : `${ref} (${d.status})`;
    openDeps.set(d.taskId, [...(openDeps.get(d.taskId) ?? []), name]);
  }

  const questionState = new Map(
    (
      await svc.db
        .select({ ref: questions.ref, state: questions.state })
        .from(questions)
        .where(eq(questions.projectId, project.id))
    ).map((q) => [q.ref, q.state]),
  );
  const touched = await claimantActivity(
    svc.db,
    rows.map((r) => r.task).filter((t) => t.status === "in_progress"),
  );

  const evaluated: Array<{ task: Task; phase: string | null; why: string[] }> = [];
  for (const { task, phase } of rows) {
    const why: string[] = [];
    if (task.planDone === true) {
      why.push(`done in the plan, but the card is ${task.status} (a divergence: João decides)`);
    }
    if (task.blocked) why.push(`blocked: ${task.blockedReason ?? "no reason given"}`);
    const waits = openDeps.get(task.id);
    if (waits) why.push(`waits on ${waits.join(", ")}`);
    for (const p of task.planPendencies ?? []) {
      const refs = questionRefs(p);
      if (refs.length === 0) {
        why.push(`open pendency: ${oneLine(p)}`);
        continue;
      }
      const open = refs.filter((r) => questionState.get(r) !== "answered");
      if (open.length > 0) {
        why.push(
          `open pendency: ${open.map((r) => `${r} ${questionState.get(r) ?? "not imported"}`).join(", ")}`,
        );
      }
    }
    if (task.status === "review") why.push("in review");
    const hold = holdOf(task, svc.actor, touched);
    if (hold.active) {
      const who = await assigneeOf(svc.db, task);
      why.push(
        `claimed by ${who?.name ?? task.assigneeId} (active ${formatDateTime(hold.lastAt!)})`,
      );
    } else if (task.status === "in_progress" && !task.assigneeType) {
      why.push("in progress, with no claim (someone is on it)");
    }
    evaluated.push({ task, phase, why });
  }
  return { project, rows: evaluated, deps };
}

/** A pendency on one line, without its bold lead-in. */
function oneLine(text: string, max = 120): string {
  const line = text
    .replace(/\*\*[^*]*\*\*\s*:?\s*/, "")
    .replace(/\s+/g, " ")
    .trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}
