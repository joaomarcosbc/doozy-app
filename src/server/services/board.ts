import { and, asc, count, eq, inArray, isNull, sql } from "drizzle-orm";

import type { TaskPriority, TaskStatus } from "@/lib/domain";
import { checklistItems, labels, taskLabels, tasks } from "@/server/db/schema";

import type { Database } from "@/server/db/client";

import type { ServiceContext } from "./context";
import { getProject, type Column, type Project } from "./projects";

export type TaskCardSummary = {
  id: string;
  number: number;
  title: string;
  status: TaskStatus;
  priority: TaskPriority;
  dueDate: string | null;
  blocked: boolean;
  version: number;
  /** From the plan (T2.4): null for cards not imported from one. */
  planRef: string | null;
  planDone: boolean | null;
  planRemoved: boolean;
  labels: Array<{ id: string; name: string; color: string | null }>;
  checklist: { done: number; total: number };
};

export type Board = {
  project: Project;
  columns: Array<Column & { tasks: TaskCardSummary[] }>;
};

/**
 * A project's board: columns in order, each with its non-archived cards by rank (PRD 5.2).
 * Five queries whatever the size of the board, in one read-only snapshot, so a card can't point at
 * a column the board didn't see.
 */
export async function getBoard(svc: ServiceContext, projectRef: string): Promise<Board> {
  return (svc.db as Database).transaction((tx) => readBoard({ ...svc, db: tx }, projectRef), {
    isolationLevel: "repeatable read",
    accessMode: "read only",
  });
}

async function readBoard(svc: ServiceContext, projectRef: string): Promise<Board> {
  const { columns, ...project } = await getProject(svc, projectRef);
  const rows = await svc.db
    .select({
      id: tasks.id,
      columnId: tasks.columnId,
      number: tasks.number,
      title: tasks.title,
      status: tasks.status,
      priority: tasks.priority,
      dueDate: tasks.dueDate,
      blocked: tasks.blocked,
      version: tasks.version,
      planRef: tasks.planRef,
      planDone: tasks.planDone,
      planRemovedAt: tasks.planRemovedAt,
    })
    .from(tasks)
    .where(and(eq(tasks.projectId, project.id), isNull(tasks.archivedAt)))
    .orderBy(asc(tasks.rank), asc(tasks.number));

  const ids = rows.map((r) => r.id);
  // One query at a time: this runs in a transaction, on one connection.
  const labelRows =
    ids.length === 0
      ? []
      : await svc.db
          .select({
            taskId: taskLabels.taskId,
            id: labels.id,
            name: labels.name,
            color: labels.color,
          })
          .from(taskLabels)
          .innerJoin(labels, eq(labels.id, taskLabels.labelId))
          .where(inArray(taskLabels.taskId, ids))
          .orderBy(asc(labels.name));
  const checklistRows =
    ids.length === 0
      ? []
      : await svc.db
          .select({
            taskId: checklistItems.taskId,
            total: count(),
            done: sql<number>`count(*) filter (where ${checklistItems.done})::int`,
          })
          .from(checklistItems)
          .where(inArray(checklistItems.taskId, ids))
          .groupBy(checklistItems.taskId);

  const labelsByTask = new Map<string, TaskCardSummary["labels"]>();
  for (const { taskId, ...label } of labelRows) {
    const list = labelsByTask.get(taskId) ?? [];
    list.push(label);
    labelsByTask.set(taskId, list);
  }
  const checklistByTask = new Map(checklistRows.map((c) => [c.taskId, c]));
  const tasksByColumn = new Map<string, TaskCardSummary[]>();
  for (const { columnId, number, planRemovedAt, ...row } of rows) {
    const checklist = checklistByTask.get(row.id);
    const list = tasksByColumn.get(columnId!) ?? [];
    list.push({
      ...row,
      number: number!,
      planRemoved: planRemovedAt !== null,
      labels: labelsByTask.get(row.id) ?? [],
      checklist: { done: checklist?.done ?? 0, total: checklist?.total ?? 0 },
    });
    tasksByColumn.set(columnId!, list);
  }
  return {
    project,
    columns: columns.map((c) => ({ ...c, tasks: tasksByColumn.get(c.id) ?? [] })),
  };
}
