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
 * Agent work (T2.10, PRD 5.7, RF-32): `claim_task` and `next_task`. A claimed card is the
 * claimer's until it has been idle (no activity at all) for this long; then anyone may take it.
 */
export const CLAIM_IDLE_MS = 24 * 60 * 60 * 1000;

/** When the card last changed: its row, or the newest entry of its history (comments included). */
async function lastTouched(db: DbOrTx, cards: Task[]): Promise<Map<string, Date>> {
  const out = new Map(cards.map((c) => [c.id, c.updatedAt]));
  if (cards.length === 0) return out;
  const rows = await db
    .select({ taskId: activity.taskId, at: max(activity.createdAt) })
    .from(activity)
    .where(
      inArray(
        activity.taskId,
        cards.map((c) => c.id),
      ),
    )
    .groupBy(activity.taskId);
  for (const r of rows) {
    const current = out.get(r.taskId!);
    if (r.at && (!current || r.at > current)) out.set(r.taskId!, r.at);
  }
  return out;
}

const sameActor = (
  card: Pick<Task, "assigneeType" | "assigneeId">,
  a: { type: string; id: string },
) => card.assigneeType === a.type && card.assigneeId === a.id;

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
 * Refused (`conflict`) when the card is done, archived or blocked, and when someone else has it
 * and it has had any activity in the last 24 h. João's session (`user`) may take a card from an
 * agent at any time: it's his board. Claiming a card you already have in progress changes nothing.
 * The card's row is locked first, so of two claims at the same time one wins and the other sees
 * the winner and gets `conflict`.
 */
export async function claimTask(svc: ServiceContext, ref: string): Promise<ClaimResult> {
  return withTransaction(svc, async ({ tx, actor, record, svc: inner }) => {
    const card = await lockTask(tx, ref);
    const cardRef = await refOf(tx, card);
    if (!card.projectId) {
      throw validationFailed([{ path: ["ref"], message: "Triage the card into a project first" }]);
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

    let takenFrom: Assignee | null = null;
    let idleSince: Date | null = null;
    if (card.assigneeType && !mine) {
      const previous = (await assigneeOf(tx, card))!;
      const lastAt = (await lastTouched(tx, [card])).get(card.id)!;
      const idle = Date.now() - lastAt.getTime() > CLAIM_IDLE_MS;
      if (idle) idleSince = lastAt;
      if (!idle && actor.type !== "user") {
        throw conflict(`${previous.name} already claimed ${cardRef}`, {
          reason: "claimed",
          assignee: previous,
          last_activity_at: lastAt.toISOString(),
          free_after: new Date(lastAt.getTime() + CLAIM_IDLE_MS).toISOString(),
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
    if (changed && !mine) {
      await record({
        action: "task.claimed",
        entityType: "task",
        entityId: card.id,
        projectId: card.projectId,
        taskId: card.id,
        diff: { assignee: { from: takenFrom?.name ?? null, to: actor.name } },
      });
    }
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

async function refOf(db: DbOrTx, card: Task): Promise<string> {
  if (!card.projectId) return formatTaskRef(card);
  const [p] = await db
    .select({ key: projects.key })
    .from(projects)
    .where(eq(projects.id, card.projectId));
  return formatTaskRef(card, p?.key);
}

export type NextTaskSkip = { ref: string; planRef: string | null; title: string; why: string[] };

export type NextTask = {
  task: TaskDetail | null;
  /** Why this card (or why none), in a sentence. */
  reason: string;
  /** Cards that come before the pick (or every open card, when there's none), and why not them. */
  skipped: NextTaskSkip[];
};

/** `T2.10` → 10; `T3.1b` → 1. Manual cards (no plan ref) go after every plan card. */
function planNumber(planRef: string | null): number {
  const m = planRef ? /^[A-Z]+\d+\.(\d+)/i.exec(planRef) : null;
  return m ? Number(m[1]) : Number.POSITIVE_INFINITY;
}

/** Shown in `skipped`: at most this many, the first ones in order. */
const MAX_SKIPPED = 50;

/**
 * `next_task` (PRD 5.7): the card an agent should take next in a project, by rule, no AI.
 *
 * Candidates: the project's cards not done, not archived, not gone from the plan. In order: lowest
 * phase (the epic's position in the plan; cards without a phase last), then lowest task number in
 * the phase (`T2.10` → 10), then card number. The first one that passes every check wins:
 * - not blocked;
 * - every card it depends on (plan or manual) is done;
 * - no open pendency: a pendency that cites no question (`P<n>`) is open, and so is one citing a
 *   question that is open, partial, or not in the imported questions; it's clear only when every
 *   question it cites is answered;
 * - not in review (the work is done, waiting on João);
 * - not taken: someone else's claim with activity in the last 24 h, or in progress with no
 *   assignee (João moved it there by hand), means someone is on it. The caller's own claim is fine.
 * Read-only: it doesn't claim the card; call `claimTask` for that.
 */
export async function nextTask(svc: ServiceContext, projectRef: string): Promise<NextTask> {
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
      planNumber(a.task.planRef) - planNumber(b.task.planRef) ||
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
            key: projects.key,
          })
          .from(taskDependencies)
          .innerJoin(tasks, eq(tasks.id, taskDependencies.dependsOnTaskId))
          .leftJoin(projects, eq(projects.id, tasks.projectId))
          .where(inArray(taskDependencies.taskId, ids));
  const openDeps = new Map<string, string[]>();
  for (const d of deps) {
    if (d.status === "done") continue;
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
  const claimed = rows.map((r) => r.task).filter((t) => t.assigneeType && !sameActor(t, svc.actor));
  const touched = await lastTouched(svc.db, claimed);

  const skipped: NextTaskSkip[] = [];
  for (const { task, phase } of rows) {
    const why: string[] = [];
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
    if (task.assigneeType && !sameActor(task, svc.actor)) {
      const last = touched.get(task.id)!;
      if (Date.now() - last.getTime() <= CLAIM_IDLE_MS) {
        const who = await assigneeOf(svc.db, task);
        why.push(`claimed by ${who?.name ?? task.assigneeId} (active ${formatDateTime(last)})`);
      }
    } else if (task.status === "in_progress" && !task.assigneeType) {
      why.push("in progress, with no claim (someone is on it)");
    }

    const ref = `${project.key}-${task.number}`;
    if (why.length === 0) {
      const done = deps
        .filter((d) => d.taskId === task.id)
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
      if (sameActor(task, svc.actor)) facts.push("you already claimed it");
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

/** A pendency on one line, without its bold lead-in. */
function oneLine(text: string, max = 120): string {
  const line = text
    .replace(/\*\*[^*]*\*\*\s*:?\s*/, "")
    .replace(/\s+/g, " ")
    .trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}
