import { and, desc, eq, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import type { ActorType, SuggestionKind, SuggestionOrigin } from "@/lib/domain";
import { listActivityInput, type ListActivityInput } from "@/lib/schemas/comment";
import { activity, projects, suggestions, tasks } from "@/server/db/schema";

import type { ServiceContext } from "./context";
import { afterCursor, cursorStamp, encodeCursor } from "./cursor";
import { notFound } from "./errors";
import { findProject } from "./projects";
import { findTask, formatTaskRef } from "./tasks";
import { parseInput } from "./validation";

export type ActivityItem = {
  id: string;
  /** Dotted verb: `task.updated`, `comment.added`… */
  action: string;
  entityType: string;
  entityId: string | null;
  actor: { type: ActorType; id: string; name: string };
  /** Before → after per field (`{ from, to }`), or a snapshot for creations and deletions. */
  diff: Record<string, unknown> | null;
  createdAt: Date;
  /** The card it's about, as it's cited now (or, once deleted, as it was), if any. */
  task: { ref: string; href: string | null; title: string } | null;
  /** The suggestion the entry comes from (T3.1): an accepted one's change, or its decision. */
  suggestion: {
    id: string;
    kind: SuggestionKind;
    origin: SuggestionOrigin;
    /** The project's resolved suggestions, at this one. */
    href: string | null;
  } | null;
};

export type ActivityPage = { items: ActivityItem[]; nextCursor: string | null };

const taskProject = alias(projects, "task_project");
const suggestionProject = alias(projects, "suggestion_project");

async function page(
  svc: ServiceContext,
  scope: SQL,
  input: ListActivityInput | undefined,
): Promise<ActivityPage> {
  const { limit, cursor } = parseInput(listActivityInput, input ?? {});
  const rows = await svc.db
    .select({
      entry: activity,
      at: cursorStamp(activity.createdAt),
      task: {
        id: tasks.id,
        number: tasks.number,
        inboxNumber: tasks.inboxNumber,
        title: tasks.title,
      },
      projectKey: taskProject.key,
      suggestion: { id: suggestions.id, kind: suggestions.kind, origin: suggestions.origin },
      suggestionKey: suggestionProject.key,
    })
    .from(activity)
    .leftJoin(tasks, eq(tasks.id, activity.taskId))
    .leftJoin(taskProject, eq(taskProject.id, tasks.projectId))
    .leftJoin(suggestions, eq(suggestions.id, activity.suggestionId))
    .leftJoin(suggestionProject, eq(suggestionProject.id, suggestions.projectId))
    .where(and(scope, afterCursor(activity.createdAt, activity.id, cursor)))
    .orderBy(desc(activity.createdAt), desc(activity.id))
    .limit(limit + 1);

  const more = rows.length > limit;
  const shown = more ? rows.slice(0, limit) : rows;
  const items = shown.map(
    ({ entry, task, projectKey, suggestion, suggestionKey }): ActivityItem => {
      const diff = entry.diff ?? null;
      let about: ActivityItem["task"] = null;
      if (task) {
        about = {
          ref: formatTaskRef(task, projectKey),
          href: projectKey
            ? `/projects/${projectKey}/tasks/${task.number}`
            : `/inbox/${task.inboxNumber}`,
          title: task.title,
        };
      } else if (entry.action === "task.deleted" && typeof diff?.ref === "string") {
        about = {
          ref: diff.ref,
          href: null,
          title: typeof diff.title === "string" ? diff.title : "",
        };
      }
      return {
        id: entry.id,
        action: entry.action,
        entityType: entry.entityType,
        entityId: entry.entityId,
        actor: { type: entry.actorType, id: entry.actorId, name: entry.actorName },
        diff,
        createdAt: entry.createdAt,
        task: about,
        suggestion: suggestion
          ? {
              ...suggestion,
              href: suggestionKey
                ? `/projects/${suggestionKey}/suggestions?state=resolved#suggestion-${suggestion.id}`
                : null,
            }
          : null,
      };
    },
  );
  const last = shown.at(-1);
  return { items, nextCursor: more && last ? encodeCursor(last.at, last.entry.id) : null };
}

/** A card's history (RF-15), newest first: every change to it, its checklist and its comments. */
export async function listTaskActivity(
  svc: ServiceContext,
  taskRef: string,
  input?: ListActivityInput,
): Promise<ActivityPage> {
  const task = await findTask(svc.db, taskRef);
  if (!task) throw notFound("task", taskRef);
  return page(svc, eq(activity.taskId, task.id), input);
}

/** A project's history (RF-15), newest first: the project, its columns and its cards. */
export async function listProjectActivity(
  svc: ServiceContext,
  projectRef: string,
  input?: ListActivityInput,
): Promise<ActivityPage> {
  const project = await findProject(svc.db, projectRef);
  if (!project) throw notFound("project", projectRef);
  return page(svc, eq(activity.projectId, project.id), input);
}
