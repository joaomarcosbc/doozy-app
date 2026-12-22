import { aliasedTable, and, asc, count, eq, inArray, isNull, ne, sql } from "drizzle-orm";

import type { CiState, TaskPriority, TaskStatus } from "@/lib/domain";
import {
  checklistItems,
  epics,
  labels,
  taskDependencies,
  taskLabels,
  tasks,
} from "@/server/db/schema";

import type { Database } from "@/server/db/client";

import type { ServiceContext } from "./context";
import { linksOf, type TaskLink } from "./github-links";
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
  /** The plan phase (epic) it belongs to, if any. */
  epicId: string | null;
  /** Dependencies not done yet (RF-25): a warning on the card, never a lock. */
  openDependencies: number;
  /** Its most recent PR (T2.8): the board's icon. */
  pr: { number: string; state: string | null; ci: CiState | null } | null;
  labels: Array<{ id: string; name: string; color: string | null }>;
  checklist: { done: number; total: number };
};

export type BoardEpic = { id: string; planRef: string; title: string };

export type Board = {
  project: Project;
  columns: Array<Column & { tasks: TaskCardSummary[] }>;
  /** The plan's phases, in order, for the phase filter and lanes (T2.6). */
  epics: BoardEpic[];
};

/**
 * A project's board: columns in order, each with its non-archived cards by rank (PRD 5.2).
 * Seven queries whatever the size of the board, in one read-only snapshot, so a card can't point at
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
      epicId: tasks.epicId,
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

  const dep = aliasedTable(tasks, "dep");
  const openRows =
    ids.length === 0
      ? []
      : await svc.db
          .select({ taskId: taskDependencies.taskId, open: count() })
          .from(taskDependencies)
          .innerJoin(dep, eq(dep.id, taskDependencies.dependsOnTaskId))
          .where(
            and(
              inArray(taskDependencies.taskId, ids),
              ne(dep.status, "done"),
              isNull(dep.archivedAt),
            ),
          )
          .groupBy(taskDependencies.taskId);
  const epicRows = await svc.db
    .select({ id: epics.id, planRef: epics.planRef, title: epics.title })
    .from(epics)
    .where(eq(epics.projectId, project.id))
    .orderBy(asc(epics.position));

  const openByTask = new Map(openRows.map((r) => [r.taskId, r.open]));
  const links = await linksOf(svc.db, ids);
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
      openDependencies: openByTask.get(row.id) ?? 0,
      pr: prOf(links.get(row.id)),
      labels: labelsByTask.get(row.id) ?? [],
      checklist: { done: checklist?.done ?? 0, total: checklist?.total ?? 0 },
    });
    tasksByColumn.set(columnId!, list);
  }
  return {
    project,
    columns: columns.map((c) => ({ ...c, tasks: tasksByColumn.get(c.id) ?? [] })),
    epics: epicRows,
  };
}

/** The newest PR among a card's links, open ones first. */
function prOf(links: TaskLink[] | undefined): TaskCardSummary["pr"] {
  const prs = (links ?? []).filter((l) => l.kind === "pr");
  const pr = prs.find((l) => l.state === "open") ?? prs[0];
  return pr ? { number: pr.ref, state: pr.state, ci: pr.ci } : null;
}
