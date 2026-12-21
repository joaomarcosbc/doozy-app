import { and, asc, desc, eq, inArray, isNotNull, isNull, lte, sql, type SQL } from "drizzle-orm";

import { listTasksInput, type ListTasksInput } from "@/lib/schemas/task";
import { labels, projects, taskLabels, tasks } from "@/server/db/schema";

import type { ServiceContext } from "./context";
import { afterCursor, cursorStamp, encodeCursor } from "./cursor";
import { notFound } from "./errors";
import { findProject } from "./projects";
import { taskTextMatch } from "./search";
import { formatTaskRef, type Task } from "./tasks";
import { parseInput } from "./validation";

/** A card in a list: the row plus how it's cited, its project and its label names. */
export type TaskListItem = Task & {
  ref: string;
  project: { id: string; key: string; name: string } | null;
  labels: string[];
};

export type TaskListPage = { items: TaskListItem[]; nextCursor: string | null };

/**
 * Cards with filters (API `GET /tasks`, PRD 5.6): project or Inbox, status, priority, label,
 * words (as search), due on or before a date, blocked, archived. Newest first, by cursor.
 */
export async function listTasks(
  svc: ServiceContext,
  input?: ListTasksInput,
): Promise<TaskListPage> {
  const data = parseInput(listTasksInput, input ?? {});
  const filters: Array<SQL | undefined> = [];
  if (data.project) {
    const project = await findProject(svc.db, data.project);
    if (!project) throw notFound("project", data.project);
    filters.push(eq(tasks.projectId, project.id));
  }
  if (data.inbox === true) filters.push(isNull(tasks.projectId));
  if (data.inbox === false) filters.push(isNotNull(tasks.projectId));
  if (data.status) filters.push(eq(tasks.status, data.status));
  if (data.priority) filters.push(eq(tasks.priority, data.priority));
  if (data.blocked !== undefined) filters.push(eq(tasks.blocked, data.blocked));
  if (data.dueBefore) filters.push(lte(tasks.dueDate, data.dueBefore));
  if (data.label) {
    filters.push(
      sql`exists (select 1 from ${taskLabels} join ${labels} on ${labels.id} = ${taskLabels.labelId}
        where ${taskLabels.taskId} = ${tasks.id} and lower(${labels.name}) = lower(${data.label}))`,
    );
  }
  if (data.q) filters.push(taskTextMatch(data.q) ?? undefined);
  if (data.archived === "exclude") filters.push(isNull(tasks.archivedAt));
  if (data.archived === "only") filters.push(isNotNull(tasks.archivedAt));
  filters.push(afterCursor(tasks.createdAt, tasks.id, data.cursor));

  const rows = await svc.db
    .select({
      task: tasks,
      at: cursorStamp(tasks.createdAt),
      project: { id: projects.id, key: projects.key, name: projects.name },
    })
    .from(tasks)
    .leftJoin(projects, eq(projects.id, tasks.projectId))
    .where(and(...filters))
    .orderBy(desc(tasks.createdAt), desc(tasks.id))
    .limit(data.limit + 1);

  const more = rows.length > data.limit;
  const shown = more ? rows.slice(0, data.limit) : rows;
  const names = shown.length
    ? await svc.db
        .select({ taskId: taskLabels.taskId, name: labels.name })
        .from(taskLabels)
        .innerJoin(labels, eq(labels.id, taskLabels.labelId))
        .where(
          inArray(
            taskLabels.taskId,
            shown.map((r) => r.task.id),
          ),
        )
        .orderBy(asc(labels.name))
    : [];
  const items = shown.map(({ task, project }) => ({
    ...task,
    ref: formatTaskRef(task, project?.key),
    project: project?.id ? project : null,
    labels: names.filter((l) => l.taskId === task.id).map((l) => l.name),
  }));
  const last = shown.at(-1);
  return { items, nextCursor: more && last ? encodeCursor(last.at, last.task.id) : null };
}
