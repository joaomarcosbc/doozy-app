import { and, desc, eq, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import type { ActorType } from "@/lib/domain";
import { listActivityInput, type ListActivityInput } from "@/lib/schemas/comment";
import { activity, projects, tasks } from "@/server/db/schema";

import type { ServiceContext } from "./context";
import { notFound, validationFailed } from "./errors";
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
};

export type ActivityPage = { items: ActivityItem[]; nextCursor: string | null };

const taskProject = alias(projects, "task_project");

/** Cursor = the last item's exact timestamp (microseconds, as Postgres has it) and id. */
function encodeCursor(at: string, id: string): string {
  return Buffer.from(`${at}|${id}`).toString("base64url");
}

function decodeCursor(cursor: string): { at: string; id: string } {
  const [at, id] = Buffer.from(cursor, "base64url").toString().split("|");
  const valid =
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(at ?? "") &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id ?? "");
  // A real instant too (the pattern lets "2026-13-45" through; Postgres would refuse it).
  const ms = valid ? Date.parse(`${at!.slice(0, 23)}Z`) : NaN;
  const real = !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 23) === at!.slice(0, 23);
  if (!real) throw validationFailed([{ path: ["cursor"], message: "Invalid cursor" }]);
  return { at: at!, id: id! };
}

async function page(
  svc: ServiceContext,
  scope: SQL,
  input: ListActivityInput | undefined,
): Promise<ActivityPage> {
  const { limit, cursor } = parseInput(listActivityInput, input ?? {});
  const after = cursor ? decodeCursor(cursor) : null;
  const rows = await svc.db
    .select({
      entry: activity,
      at: sql<string>`to_char(${activity.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
      task: {
        id: tasks.id,
        number: tasks.number,
        inboxNumber: tasks.inboxNumber,
        title: tasks.title,
      },
      projectKey: taskProject.key,
    })
    .from(activity)
    .leftJoin(tasks, eq(tasks.id, activity.taskId))
    .leftJoin(taskProject, eq(taskProject.id, tasks.projectId))
    .where(
      and(
        scope,
        after
          ? sql`(${activity.createdAt}, ${activity.id}) < (${after.at}::timestamptz, ${after.id}::uuid)`
          : undefined,
      ),
    )
    .orderBy(desc(activity.createdAt), desc(activity.id))
    .limit(limit + 1);

  const more = rows.length > limit;
  const shown = more ? rows.slice(0, limit) : rows;
  const items = shown.map(({ entry, task, projectKey }): ActivityItem => {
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
    };
  });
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
