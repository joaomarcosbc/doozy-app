import { z } from "zod";

import { getProject } from "@/server/services/projects";
import type { ServiceContext } from "@/server/services/context";
import { notFound } from "@/server/services/errors";
import { getTask } from "@/server/services/tasks";

/** Query booleans: `true`/`false` (also 1/0, yes/no). */
export const queryBool = z.stringbool();
export const limit = z.coerce.number().int().min(1).max(200).default(50);
export const cursor = z.string().min(1).max(200).optional();

/** A column of the project in the URL; another project's column is `not_found` here. */
export async function columnOf(svc: ServiceContext, projectRef: string, columnId: string) {
  const project = await getProject(svc, projectRef);
  const column = project.columns.find((c) => c.id === columnId);
  if (!column) throw notFound("column", columnId);
  return { project, column };
}

/** A checklist item of the card in the URL. */
export async function checklistItemOf(svc: ServiceContext, taskRef: string, itemId: string) {
  const task = await getTask(svc, taskRef);
  const item = task.checklist.find((i) => i.id === itemId);
  if (!item) throw notFound("checklist_item", itemId);
  return { task, item };
}
