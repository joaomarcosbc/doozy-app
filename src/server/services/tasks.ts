import { and, asc, desc, eq, gt, inArray, isNull, lt, max, ne, sql } from "drizzle-orm";
import { generateKeyBetween } from "fractional-indexing";

import type { ActorType, TaskPriority, TaskStatus } from "@/lib/domain";
import {
  addChecklistItemInput,
  createTaskInput,
  moveTaskInput,
  reorderChecklistInput,
  triageTaskInput,
  triageTasksInput,
  updateChecklistItemInput,
  updateTaskInput,
  type AddChecklistItemInput,
  type CreateTaskInput,
  type MoveTaskInput,
  type ReorderChecklistInput,
  type TriageTaskInput,
  type TriageTasksInput,
  type UpdateChecklistItemInput,
  type UpdateTaskInput,
} from "@/lib/schemas/task";
import type { DbOrTx, Tx } from "@/server/db/client";
import {
  activity,
  agentTokens,
  checklistItems,
  columns,
  inboxNumberSeq,
  labels,
  projectKeyAliases,
  projects,
  taskLabels,
  tasks,
  users,
} from "@/server/db/schema";

import { firstColumnOf } from "./columns";
import { dependenciesOf, type Dependency } from "./dependencies";
import { linksOf, type TaskLink } from "./github-links";
import { withTransaction, type ServiceContext } from "./context";
import { clipText, diffFields } from "./diff";
import { conflict, notFound, validationFailed } from "./errors";
import { findProject } from "./projects";
import { parseInput } from "./validation";
import { updateVersioned } from "./versioning";

export type Task = typeof tasks.$inferSelect;
export type ChecklistItem = typeof checklistItems.$inferSelect;
export type Label = typeof labels.$inferSelect;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY_REF = /^([A-Za-z]{2,6})-(\d{1,9})$/;

/** How a card is cited (PRD 5.3): `KEY-N`, `INBOX-N` or its UUID. Case-insensitive. */
export type TaskRef =
  | { kind: "id"; id: string }
  | { kind: "inbox"; number: number }
  | { kind: "key"; key: string; number: number };

export function parseTaskRef(ref: string): TaskRef | null {
  const trimmed = ref.trim();
  if (UUID.test(trimmed)) return { kind: "id", id: trimmed.toLowerCase() };
  const match = KEY_REF.exec(trimmed);
  if (!match) return null;
  const key = match[1].toUpperCase();
  const number = Number(match[2]);
  return key === "INBOX" ? { kind: "inbox", number } : { kind: "key", key, number };
}

/** `ABC-42` or `INBOX-7`. */
export function formatTaskRef(
  task: Pick<Task, "number" | "inboxNumber">,
  projectKey?: string | null,
) {
  return projectKey && task.number !== null
    ? `${projectKey}-${task.number}`
    : `INBOX-${task.inboxNumber}`;
}

/** Resolves a ref; old project keys resolve too (aliases). */
export async function findTask(db: DbOrTx, ref: string): Promise<Task | undefined> {
  const parsed = parseTaskRef(ref);
  if (!parsed) return undefined;
  if (parsed.kind === "id") {
    const [row] = await db.select().from(tasks).where(eq(tasks.id, parsed.id));
    return row;
  }
  if (parsed.kind === "inbox") {
    const [row] = await db.select().from(tasks).where(eq(tasks.inboxNumber, parsed.number));
    return row;
  }
  const [row] = await db
    .select({ task: tasks })
    .from(projectKeyAliases)
    .innerJoin(tasks, eq(tasks.projectId, projectKeyAliases.projectId))
    .where(and(eq(projectKeyAliases.key, parsed.key), eq(tasks.number, parsed.number)));
  return row?.task;
}

async function requireTask(db: DbOrTx, ref: string): Promise<Task> {
  const task = await findTask(db, ref);
  if (!task) throw notFound("task", ref);
  return task;
}

/**
 * The card, locked and read again: decisions (status, block, archive) must use the row as it is
 * once the lock is granted, not as it was before another write finished.
 */
export async function lockTask(tx: Tx, ref: string): Promise<Task> {
  const found = await requireTask(tx, ref);
  const [row] = await tx.select().from(tasks).where(eq(tasks.id, found.id)).for("update");
  if (!row) throw notFound("task", ref);
  return row;
}

/**
 * Column changes lock the project row (columns.ts). Moving a card takes a shared lock on it, so a
 * concurrent column delete can't remove the column the card is moving into.
 */
async function shareProject(tx: Tx, projectId: string) {
  await tx
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.id, projectId))
    .for("share");
}

/** Rank after the last card of a column (PRD 5.2: new and moved cards go to the end). */
export async function endRank(tx: Tx, columnId: string): Promise<string> {
  const [last] = await tx
    .select({ rank: tasks.rank })
    .from(tasks)
    .where(eq(tasks.columnId, columnId))
    .orderBy(desc(tasks.rank))
    .limit(1);
  return generateKeyBetween(last?.rank ?? null, null);
}

async function labelNamesOf(db: DbOrTx, taskId: string): Promise<string[]> {
  const rows = await db
    .select({ name: labels.name })
    .from(taskLabels)
    .innerJoin(labels, eq(labels.id, taskLabels.labelId))
    .where(eq(taskLabels.taskId, taskId))
    .orderBy(asc(labels.name));
  return rows.map((r) => r.name);
}

/** Sets a card's labels by name, creating the project's missing labels (RF-06: "criar na hora"). */
async function setLabels(tx: Tx, task: Task, names: string[]) {
  const projectId = task.projectId!;
  if (names.length > 0) {
    await tx
      .insert(labels)
      // Sorted, so two writes creating the same new labels take their index locks in one order.
      .values(
        [...names]
          .sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()))
          .map((name) => ({ projectId, name })),
      )
      .onConflictDoNothing();
  }
  const wanted = names.length
    ? await tx
        .select({ id: labels.id })
        .from(labels)
        .where(
          and(
            eq(labels.projectId, projectId),
            inArray(
              sql`lower(${labels.name})`,
              names.map((n) => n.toLowerCase()),
            ),
          ),
        )
    : [];
  await tx.delete(taskLabels).where(eq(taskLabels.taskId, task.id));
  if (wanted.length > 0) {
    await tx.insert(taskLabels).values(wanted.map((l) => ({ taskId: task.id, labelId: l.id })));
  }
}

const sameNames = (a: string[], b: string[]) =>
  a.length === b.length &&
  [...a]
    .map((x) => x.toLowerCase())
    .sort()
    .join("\n") ===
    [...b]
      .map((x) => x.toLowerCase())
      .sort()
      .join("\n");

/**
 * Creates a card. In a project it gets the next number (atomic: the project row is locked by the
 * increment, so concurrent creates never share or skip a number) and goes to the end of its column.
 * Without a project it goes to the Inbox with the next `INBOX-N`.
 */
export async function createTask(svc: ServiceContext, input: CreateTaskInput): Promise<Task> {
  const data = parseInput(createTaskInput, input);
  return withTransaction(svc, async ({ tx, record }) => {
    let task: Task;
    let projectKey: string | null = null;
    if (data.project) {
      const found = await findProject(tx, data.project);
      if (!found) throw notFound("project", data.project);
      const [project] = await tx
        .update(projects)
        .set({ nextTaskNumber: sql`${projects.nextTaskNumber} + 1` })
        .where(eq(projects.id, found.id))
        .returning();
      // An archived project takes no new cards (checked on the row the increment locked).
      if (project.archivedAt) {
        throw conflict("The project is archived", { reason: "project_archived" });
      }
      const next = project.nextTaskNumber;
      projectKey = project.key;

      let column: typeof columns.$inferSelect | undefined;
      if (data.columnId) {
        [column] = await tx
          .select()
          .from(columns)
          .where(and(eq(columns.id, data.columnId), eq(columns.projectId, project.id)));
        if (!column) {
          throw validationFailed([{ path: ["columnId"], message: "Column not in this project" }]);
        }
        if (data.status && data.status !== column.status) {
          throw validationFailed([
            { path: ["status"], message: "Status differs from the column's" },
          ]);
        }
      } else {
        column = await firstColumnOf(tx, project.id, data.status ?? "backlog");
      }

      [task] = await tx
        .insert(tasks)
        .values({
          projectId: project.id,
          number: next - 1,
          title: data.title,
          descriptionMd: data.descriptionMd ?? "",
          priority: data.priority ?? "none",
          dueDate: data.dueDate ?? null,
          status: column!.status,
          columnId: column!.id,
          rank: await endRank(tx, column!.id),
          completedAt: column!.status === "done" ? new Date() : null,
        })
        .returning();
      if (data.labels?.length) await setLabels(tx, task, data.labels);
    } else {
      if (data.columnId || data.status || data.labels?.length) {
        throw validationFailed([
          { path: ["project"], message: "Columns, status and labels need a project" },
        ]);
      }
      [task] = await tx
        .insert(tasks)
        .values({
          inboxNumber: sql`nextval('${sql.raw(inboxNumberSeq.seqName!)}')`,
          title: data.title,
          descriptionMd: data.descriptionMd ?? "",
          priority: data.priority ?? "none",
          dueDate: data.dueDate ?? null,
        })
        .returning();
    }
    await record({
      action: "task.created",
      entityType: "task",
      entityId: task.id,
      projectId: task.projectId,
      taskId: task.id,
      diff: { ref: formatTaskRef(task, projectKey), title: task.title, status: task.status },
    });
    return task;
  });
}

export type TaskDetail = Task & {
  ref: string;
  project: { id: string; key: string; name: string } | null;
  column: { id: string; name: string } | null;
  labels: Array<{ id: string; name: string; color: string | null }>;
  checklist: ChecklistItem[];
  /** The cards it waits on (RF-25), from the plan and by hand. */
  dependencies: Dependency[];
  /** Branches, PRs and commits that cite it (T2.8), PRs first, with each PR's CI. */
  links: TaskLink[];
  /** Who took the card (`claim_task`, T2.10); null when nobody did. */
  assignee: Assignee | null;
};

/** A card's assignee, with the name it is shown under. */
export type Assignee = { type: ActorType; id: string; name: string };

/** The assignee's current name: the token's or the user's; the id when it's gone. */
export async function assigneeOf(
  db: DbOrTx,
  task: Pick<Task, "assigneeType" | "assigneeId">,
): Promise<Assignee | null> {
  const { assigneeType: type, assigneeId: id } = task;
  if (!type || !id) return null;
  let name: string | undefined;
  if (type === "agent") {
    [{ name } = { name: undefined }] = await db
      .select({ name: agentTokens.name })
      .from(agentTokens)
      .where(eq(agentTokens.id, id));
  } else if (type === "user") {
    [{ name } = { name: undefined }] = await db
      .select({ name: users.name })
      .from(users)
      .where(eq(users.id, id));
  } else {
    name = type === "github" ? "GitHub" : "Doozy";
  }
  return { type, id, name: name ?? id };
}

/** A card with everything the detail panel and the API show. */
export async function getTask(svc: ServiceContext, ref: string): Promise<TaskDetail> {
  const task = await requireTask(svc.db, ref);
  // One query at a time: inside a transaction they share one connection, which can't overlap.
  const projectRow = task.projectId
    ? (
        await svc.db
          .select({ id: projects.id, key: projects.key, name: projects.name })
          .from(projects)
          .where(eq(projects.id, task.projectId))
      )[0]
    : undefined;
  const columnRow = task.columnId
    ? (
        await svc.db
          .select({ id: columns.id, name: columns.name })
          .from(columns)
          .where(eq(columns.id, task.columnId))
      )[0]
    : undefined;
  const labelRows = await svc.db
    .select({ id: labels.id, name: labels.name, color: labels.color })
    .from(taskLabels)
    .innerJoin(labels, eq(labels.id, taskLabels.labelId))
    .where(eq(taskLabels.taskId, task.id))
    .orderBy(asc(labels.name));
  const checklist = await svc.db
    .select()
    .from(checklistItems)
    .where(eq(checklistItems.taskId, task.id))
    .orderBy(asc(checklistItems.position));
  const dependencies = await dependenciesOf(svc.db, task.id);
  const links = (await linksOf(svc.db, [task.id])).get(task.id) ?? [];
  const assignee = await assigneeOf(svc.db, task);
  return {
    ...task,
    dependencies,
    links,
    assignee,
    ref: formatTaskRef(task, projectRow?.key),
    project: projectRow ?? null,
    column: columnRow ?? null,
    labels: labelRows,
    checklist,
  };
}

/** The project's labels, for suggestions when tagging a card. */
export async function listLabels(svc: ServiceContext, projectRef: string): Promise<Label[]> {
  const project = await findProject(svc.db, projectRef);
  if (!project) throw notFound("project", projectRef);
  return svc.db
    .select()
    .from(labels)
    .where(eq(labels.projectId, project.id))
    .orderBy(asc(labels.name));
}

const TRACKED = ["title", "priority", "dueDate", "status", "blocked", "blockedReason"] as const;

/**
 * Edits a card (RF-06). Changing `status` moves it to the end of the first column with that status
 * and sets or clears `completed_at` (PRD 5.1). Blocking needs a reason; unblocking clears it.
 * `expectedVersion` (If-Match) → `version_conflict` with the current card.
 */
export async function updateTask(
  svc: ServiceContext,
  ref: string,
  input: UpdateTaskInput,
  options: { expectedVersion?: number } = {},
): Promise<Task> {
  const patch = parseInput(updateTaskInput, input);
  return withTransaction(svc, async ({ tx, record }) => {
    const found = await lockTask(tx, ref);
    const inInbox = found.projectId === null;
    if (inInbox && (patch.status || patch.labels)) {
      throw validationFailed([
        {
          path: [patch.status ? "status" : "labels"],
          message: "Triage the card into a project first",
        },
      ]);
    }

    // The brain owns a plan card's title (ADR-0003): reimporting would silently undo an edit made
    // here. A card gone from the plan is no longer kept in sync, so it can be renamed; if the task
    // comes back to the plan, the plan's title wins again.
    if (
      patch.title !== undefined &&
      patch.title !== found.title &&
      found.source === "plan" &&
      found.planRemovedAt === null
    ) {
      throw validationFailed([
        { path: ["title"], message: "O título vem do plano. Edite no brain e reimporte" },
      ]);
    }

    const values: Partial<typeof tasks.$inferInsert> = {
      title: patch.title,
      descriptionMd: patch.descriptionMd,
      priority: patch.priority,
      dueDate: patch.dueDate,
    };

    // Checked only when the patch touches blocking, so a row blocked without a reason (seed, script)
    // can still have its other fields edited.
    const touchesBlock = patch.blocked !== undefined || patch.blockedReason !== undefined;
    const blocked = patch.blocked ?? found.blocked;
    if (touchesBlock && blocked) {
      const reason = (
        patch.blockedReason !== undefined ? patch.blockedReason : found.blockedReason
      )?.trim();
      if (!reason) {
        throw validationFailed([
          { path: ["blockedReason"], message: "Diga por que está bloqueado" },
        ]);
      }
      values.blocked = true;
      values.blockedReason = reason;
    } else if (touchesBlock) {
      values.blocked = false;
      values.blockedReason = null;
    }

    let fromColumn: string | undefined;
    let toColumn: string | undefined;
    if (!inInbox && patch.status && patch.status !== found.status) {
      await shareProject(tx, found.projectId!);
      const target = await firstColumnOf(tx, found.projectId!, patch.status);
      // Moves only share the project lock; this one serializes moves into the same column, so
      // two of them can't both compute the same end rank.
      await tx
        .select({ id: columns.id })
        .from(columns)
        .where(eq(columns.id, target.id))
        .for("no key update");
      const [current] = await tx
        .select({ name: columns.name })
        .from(columns)
        .where(eq(columns.id, found.columnId!));
      fromColumn = current?.name;
      toColumn = target.name;
      values.status = patch.status;
      values.columnId = target.id;
      values.rank = await endRank(tx, target.id);
      values.completedAt = patch.status === "done" ? new Date() : null;
    }

    const labelsBefore = patch.labels ? await labelNamesOf(tx, found.id) : [];
    const labelsChanged = !!patch.labels && !sameNames(labelsBefore, patch.labels);
    // Labels live in another table; touching the row makes the change bump the card's version.
    // Strictly later than the stored one, or a write in the same millisecond would look like no change.
    if (labelsChanged) {
      values.updatedAt = new Date(Math.max(Date.now(), found.updatedAt.getTime() + 1));
    }

    const { before, after, changed } = await updateVersioned(tx, tasks, found.id, values, {
      entity: "task",
      expectedVersion: options.expectedVersion,
    });
    if (labelsChanged) await setLabels(tx, after, patch.labels!);
    if (!changed) return after;

    const diff: Record<string, unknown> = diffFields(before, after, TRACKED);
    if (before.descriptionMd !== after.descriptionMd) {
      diff.description = {
        from: clipText(before.descriptionMd),
        to: clipText(after.descriptionMd),
      };
    }
    if (fromColumn !== undefined) diff.column = { from: fromColumn, to: toColumn };
    if (labelsChanged) diff.labels = { from: labelsBefore, to: await labelNamesOf(tx, after.id) };
    if (Object.keys(diff).length > 0) {
      await record({
        action: "task.updated",
        entityType: "task",
        entityId: after.id,
        projectId: after.projectId,
        taskId: after.id,
        diff,
      });
    }
    return after;
  });
}

/**
 * Drag and drop (RF-05, PRD 5.2): puts the card in a column of its project, next to a neighbour.
 * Writes only the card's own row (rank, and column/status when it changes column). Changing column
 * is recorded in the activity; reordering within a column isn't.
 */
export async function moveTask(
  svc: ServiceContext,
  ref: string,
  input: MoveTaskInput,
  options: { expectedVersion?: number } = {},
): Promise<Task> {
  const target = parseInput(moveTaskInput, input);
  return withTransaction(svc, async ({ tx, record }) => {
    const found = await lockTask(tx, ref);
    if (found.projectId === null) {
      throw validationFailed([
        { path: ["columnId"], message: "Triage the card into a project first" },
      ]);
    }
    // Same lock order as every other card write: card, project (shared), target column.
    await shareProject(tx, found.projectId);
    const [column] = await tx
      .select()
      .from(columns)
      .where(and(eq(columns.id, target.columnId), eq(columns.projectId, found.projectId)))
      .for("no key update");
    if (!column) throw notFound("column", target.columnId);

    const rank = await rankBetweenNeighbours(tx, found, column.id, target);
    const values: Partial<typeof tasks.$inferInsert> = {};
    if (rank !== null) values.rank = rank;
    if (column.id !== found.columnId) {
      values.columnId = column.id;
      values.status = column.status;
      if (column.status !== found.status) {
        values.completedAt = column.status === "done" ? new Date() : null;
      }
    }
    const { after, changed } = await updateVersioned(tx, tasks, found.id, values, {
      entity: "task",
      expectedVersion: options.expectedVersion,
    });
    if (changed && column.id !== found.columnId) {
      const [from] = await tx
        .select({ name: columns.name })
        .from(columns)
        .where(eq(columns.id, found.columnId!));
      const diff: Record<string, unknown> = { column: { from: from?.name, to: column.name } };
      if (found.status !== after.status) diff.status = { from: found.status, to: after.status };
      await record({
        action: "task.moved",
        entityType: "task",
        entityId: after.id,
        projectId: after.projectId,
        taskId: after.id,
        diff,
      });
    }
    return after;
  });
}

/**
 * The rank for `task` in `columnId` next to the requested neighbour, computed against the
 * column as it is now (its lock is held), so two moves to "the same place" still get distinct
 * ranks. `null` = the card is already there.
 */
async function rankBetweenNeighbours(
  tx: Tx,
  task: Task,
  columnId: string,
  target: { afterId?: string | null; beforeId?: string | null },
): Promise<string | null> {
  const others = and(eq(tasks.columnId, columnId), ne(tasks.id, task.id));
  const rankOf = async (id: string | null | undefined) => {
    if (!id) return undefined;
    const [row] = await tx
      .select({ rank: tasks.rank })
      .from(tasks)
      .where(and(others, eq(tasks.id, id)));
    return row?.rank ?? undefined;
  };
  // Neighbours are hints: one moved or archived elsewhere since the caller looked falls back to
  // the other, then to the end of the column.
  const afterRank = await rankOf(target.afterId);
  const beforeRank = afterRank === undefined ? await rankOf(target.beforeId) : undefined;

  let prev: string | null;
  let next: string | null;
  if (afterRank !== undefined) {
    prev = afterRank;
    const [row] = await tx
      .select({ rank: tasks.rank })
      .from(tasks)
      .where(and(others, gt(tasks.rank, prev)))
      .orderBy(asc(tasks.rank))
      .limit(1);
    next = row?.rank ?? null;
  } else if (beforeRank !== undefined) {
    next = beforeRank;
    const [row] = await tx
      .select({ rank: tasks.rank })
      .from(tasks)
      .where(and(others, lt(tasks.rank, next)))
      .orderBy(desc(tasks.rank))
      .limit(1);
    prev = row?.rank ?? null;
  } else {
    const [row] = await tx
      .select({ rank: tasks.rank })
      .from(tasks)
      .where(others)
      .orderBy(desc(tasks.rank))
      .limit(1);
    prev = row?.rank ?? null;
    next = null;
  }

  const rank = task.rank!;
  const inPlace =
    task.columnId === columnId && (prev === null || prev < rank) && (next === null || rank < next);
  return inPlace ? null : generateKeyBetween(prev, next);
}

export type InboxItem = Pick<
  Task,
  "id" | "inboxNumber" | "title" | "priority" | "dueDate" | "blocked" | "version" | "createdAt"
> & { ref: string };

/** The Inbox (RF-11): cards without a project, oldest first. Archived ones are left out. */
export async function listInbox(svc: ServiceContext): Promise<InboxItem[]> {
  const rows = await svc.db
    .select({
      id: tasks.id,
      inboxNumber: tasks.inboxNumber,
      title: tasks.title,
      priority: tasks.priority,
      dueDate: tasks.dueDate,
      blocked: tasks.blocked,
      version: tasks.version,
      createdAt: tasks.createdAt,
    })
    .from(tasks)
    .where(and(isNull(tasks.projectId), isNull(tasks.archivedAt)))
    .orderBy(asc(tasks.inboxNumber));
  return rows.map((r) => ({ ...r, ref: `INBOX-${r.inboxNumber}` }));
}

/**
 * Triage (RF-11, PRD 5.3): an Inbox card joins a project. It gets the project's next `KEY-N`
 * (atomic, as in createTask) and goes to the end of the first backlog column. The activity keeps
 * where it came from (`INBOX-N`).
 */
export async function triageTask(
  svc: ServiceContext,
  ref: string,
  input: TriageTaskInput,
  options: { expectedVersion?: number } = {},
): Promise<Task> {
  const { project: projectRef } = parseInput(triageTaskInput, input);
  return withTransaction(svc, async ({ tx, record }) => {
    // Lock order as in every card write: card, project, column.
    const found = await lockTask(tx, ref);
    if (found.projectId !== null) {
      throw conflict("The card is not in the Inbox", { reason: "not_in_inbox" });
    }
    if (found.archivedAt) {
      throw conflict("The card is archived; unarchive it first", { reason: "task_archived" });
    }
    const resolved = await findProject(tx, projectRef);
    if (!resolved) throw notFound("project", projectRef);
    // Taking the number locks the project; its key and archived state are checked on that row,
    // as they are once the lock is granted.
    const [project] = await tx
      .update(projects)
      .set({ nextTaskNumber: sql`${projects.nextTaskNumber} + 1` })
      .where(eq(projects.id, resolved.id))
      .returning({
        id: projects.id,
        key: projects.key,
        archivedAt: projects.archivedAt,
        next: projects.nextTaskNumber,
      });
    if (project.archivedAt) {
      throw conflict("The project is archived", { reason: "project_archived" });
    }
    const next = project.next;
    const column = await firstColumnOf(tx, project.id, "backlog");
    await tx
      .select({ id: columns.id })
      .from(columns)
      .where(eq(columns.id, column.id))
      .for("no key update");

    const { after } = await updateVersioned(
      tx,
      tasks,
      found.id,
      {
        projectId: project.id,
        number: next - 1,
        inboxNumber: null,
        columnId: column.id,
        status: "backlog",
        rank: await endRank(tx, column.id),
        completedAt: null,
      },
      { entity: "task", expectedVersion: options.expectedVersion },
    );
    await record({
      action: "task.triaged",
      entityType: "task",
      entityId: after.id,
      projectId: project.id,
      taskId: after.id,
      diff: {
        ref: { from: formatTaskRef(found, null), to: formatTaskRef(after, project.key) },
        project: { from: null, to: project.key },
        ...(found.status !== after.status
          ? { status: { from: found.status, to: after.status } }
          : {}),
      },
    });
    // What happened in the Inbox (capture, edits, comments) now belongs to the project's feed.
    await tx
      .update(activity)
      .set({ projectId: project.id })
      .where(and(eq(activity.taskId, after.id), isNull(activity.projectId)));
    return after;
  });
}

/** Triage in batch: all or nothing, in one transaction; numbers follow the Inbox order. */
export async function triageTasks(svc: ServiceContext, input: TriageTasksInput): Promise<Task[]> {
  const data = parseInput(triageTasksInput, input);
  return withTransaction(svc, async ({ tx, svc: txSvc }) => {
    // One lookup at a time: a transaction has a single connection.
    const found: Task[] = [];
    for (const ref of data.tasks) found.push(await requireTask(tx, ref));
    const unique = [...new Map(found.map((t) => [t.id, t])).values()];
    // Numbered in Inbox order; the card locks are taken in id order first (no deadlocks).
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(
        inArray(
          tasks.id,
          unique.map((t) => t.id),
        ),
      )
      .orderBy(asc(tasks.id))
      .for("update");
    const ordered = [...unique].sort((a, b) => (a.inboxNumber ?? 0) - (b.inboxNumber ?? 0));
    const triaged: Task[] = [];
    for (const task of ordered) {
      triaged.push(await triageTask(txSvc, task.id, { project: data.project }));
    }
    return triaged;
  });
}

/** Archived cards leave the board and stay in search (RF-10). */
export async function archiveTask(
  svc: ServiceContext,
  ref: string,
  options: { expectedVersion?: number } = {},
) {
  return setTaskArchived(svc, ref, true, options);
}

export async function unarchiveTask(
  svc: ServiceContext,
  ref: string,
  options: { expectedVersion?: number } = {},
) {
  return setTaskArchived(svc, ref, false, options);
}

async function setTaskArchived(
  svc: ServiceContext,
  ref: string,
  archived: boolean,
  options: { expectedVersion?: number },
): Promise<Task> {
  return withTransaction(svc, async ({ tx, record }) => {
    const found = await lockTask(tx, ref);
    const already = (found.archivedAt !== null) === archived;
    const { after } = await updateVersioned(
      tx,
      tasks,
      found.id,
      already ? {} : { archivedAt: archived ? new Date() : null },
      { entity: "task", expectedVersion: options.expectedVersion },
    );
    if (!already) {
      await record({
        action: archived ? "task.archived" : "task.unarchived",
        entityType: "task",
        entityId: after.id,
        projectId: after.projectId,
        taskId: after.id,
        diff: { archived: { from: !archived, to: archived } },
      });
    }
    return after;
  });
}

/** Deletes a card for good (RF-10; the UI asks first). Its history keeps a snapshot. */
export async function deleteTask(
  svc: ServiceContext,
  ref: string,
  options: { expectedVersion?: number } = {},
): Promise<void> {
  await withTransaction(svc, async ({ tx, record }) => {
    const found = await lockTask(tx, ref);
    // Check the version through the shared helper (no values: nothing is written).
    await updateVersioned(
      tx,
      tasks,
      found.id,
      {},
      {
        entity: "task",
        expectedVersion: options.expectedVersion,
      },
    );
    const [project] = found.projectId
      ? await tx
          .select({ key: projects.key })
          .from(projects)
          .where(eq(projects.id, found.projectId))
      : [];
    await tx.delete(tasks).where(eq(tasks.id, found.id));
    await record({
      action: "task.deleted",
      entityType: "task",
      entityId: found.id,
      projectId: found.projectId,
      diff: { ref: formatTaskRef(found, project?.key), title: found.title },
    });
  });
}

// Checklist (RF-06). Each item has its own version; every change locks the card row first, so
// concurrent additions get distinct positions.

async function requireItem(tx: Tx, itemId: string) {
  if (!UUID.test(itemId)) throw notFound("checklist_item", itemId);
  const [item] = await tx.select().from(checklistItems).where(eq(checklistItems.id, itemId));
  if (!item) throw notFound("checklist_item", itemId);
  return item;
}

export async function addChecklistItem(
  svc: ServiceContext,
  taskRef: string,
  input: AddChecklistItemInput,
): Promise<ChecklistItem> {
  const { text } = parseInput(addChecklistItemInput, input);
  return withTransaction(svc, async ({ tx, record }) => {
    const task = await lockTask(tx, taskRef);
    const [{ last }] = await tx
      .select({ last: max(checklistItems.position) })
      .from(checklistItems)
      .where(eq(checklistItems.taskId, task.id));
    const [item] = await tx
      .insert(checklistItems)
      .values({ taskId: task.id, text, position: (last ?? -1) + 1 })
      .returning();
    await record({
      action: "checklist.added",
      entityType: "checklist_item",
      entityId: item.id,
      projectId: task.projectId,
      taskId: task.id,
      diff: { text },
    });
    return item;
  });
}

export async function updateChecklistItem(
  svc: ServiceContext,
  itemId: string,
  input: UpdateChecklistItemInput,
  options: { expectedVersion?: number } = {},
): Promise<ChecklistItem> {
  const patch = parseInput(updateChecklistItemInput, input);
  return withTransaction(svc, async ({ tx, record }) => {
    const item = await requireItem(tx, itemId);
    const task = await lockTask(tx, item.taskId);
    const { before, after, changed } = await updateVersioned(tx, checklistItems, item.id, patch, {
      entity: "checklist_item",
      expectedVersion: options.expectedVersion,
    });
    if (changed) {
      await record({
        action: "checklist.updated",
        entityType: "checklist_item",
        entityId: after.id,
        projectId: task.projectId,
        taskId: task.id,
        diff: { item: after.text, ...diffFields(before, after, ["text", "done"]) },
      });
    }
    return after;
  });
}

export async function removeChecklistItem(
  svc: ServiceContext,
  itemId: string,
  options: { expectedVersion?: number } = {},
): Promise<void> {
  await withTransaction(svc, async ({ tx, record }) => {
    const found = await requireItem(tx, itemId);
    const task = await lockTask(tx, found.taskId);
    // No values: locks the item and checks If-Match.
    const { before: item } = await updateVersioned(
      tx,
      checklistItems,
      found.id,
      {},
      {
        entity: "checklist_item",
        expectedVersion: options.expectedVersion,
      },
    );
    await tx.delete(checklistItems).where(eq(checklistItems.id, item.id));
    const rest = await tx
      .select({ id: checklistItems.id, position: checklistItems.position })
      .from(checklistItems)
      .where(eq(checklistItems.taskId, task.id))
      .orderBy(asc(checklistItems.position));
    for (const [position, row] of rest.entries()) {
      if (row.position !== position) {
        await tx.update(checklistItems).set({ position }).where(eq(checklistItems.id, row.id));
      }
    }
    await record({
      action: "checklist.removed",
      entityType: "checklist_item",
      entityId: item.id,
      projectId: task.projectId,
      taskId: task.id,
      diff: { text: item.text },
    });
  });
}

export async function reorderChecklist(
  svc: ServiceContext,
  taskRef: string,
  input: ReorderChecklistInput,
): Promise<ChecklistItem[]> {
  const { itemIds } = parseInput(reorderChecklistInput, input);
  return withTransaction(svc, async ({ tx, record }) => {
    const task = await lockTask(tx, taskRef);
    const current = await tx
      .select()
      .from(checklistItems)
      .where(eq(checklistItems.taskId, task.id))
      .orderBy(asc(checklistItems.position));
    const known = new Set(current.map((i) => i.id));
    if (new Set(itemIds).size !== itemIds.length) {
      throw validationFailed(
        [{ path: ["itemIds"], message: "List every checklist item exactly once" }],
        "Invalid checklist order",
      );
    }
    if (itemIds.length !== current.length || itemIds.some((id) => !known.has(id))) {
      // Another write added or removed an item since the caller read the list.
      throw conflict("The checklist changed; read it again", { reason: "checklist_changed" });
    }
    if (itemIds.every((id, i) => current[i].id === id)) return current;
    for (const [position, id] of itemIds.entries()) {
      await tx.update(checklistItems).set({ position }).where(eq(checklistItems.id, id));
    }
    const byId = new Map(current.map((i) => [i.id, i]));
    await record({
      action: "checklist.reordered",
      entityType: "task",
      entityId: task.id,
      projectId: task.projectId,
      taskId: task.id,
      diff: {
        order: { from: current.map((i) => i.text), to: itemIds.map((id) => byId.get(id)!.text) },
      },
    });
    return itemIds.map((id, position) => ({ ...byId.get(id)!, position }));
  });
}

export type { TaskPriority, TaskStatus };
