"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";

import { formValues, type FormState } from "@/lib/form-state";
import type { UpdateChecklistItemInput, UpdateTaskInput } from "@/lib/schemas/task";
import { REVIEW_REASON_MESSAGES, reviewReasonMessage } from "@/lib/review";
import { userServiceContext } from "@/server/auth/service-context";
import { requestPrReview } from "@/server/github/pr-review";
import { reviewDepsFromEnv } from "@/server/review/runtime";
import { DomainError } from "@/server/services/errors";
import { addDependency, removeDependency } from "@/server/services/dependencies";
import { toFormState } from "@/server/http/form-errors";
import {
  addChecklistItem,
  archiveTask,
  createTask,
  deleteTask,
  getTask,
  moveTask,
  removeChecklistItem,
  reorderChecklist,
  triageTask,
  triageTasks,
  unarchiveTask,
  updateChecklistItem,
  updateTask,
} from "@/server/services/tasks";

// Card actions for the board and the detail panel (T1.3). They check the session, parse the
// arguments bound on the client (never trusted), call one service and return PT-BR feedback.
// The service validates the payloads themselves with the shared zod schemas.

const id = z.uuid();
const version = z.int().positive();

async function run(fn: () => Promise<unknown>): Promise<FormState> {
  try {
    await fn();
  } catch (error) {
    return toFormState(error);
  }
  // Cards show up on boards, the Inbox and Hoje: refresh them all.
  revalidatePath("/", "layout");
  return { ok: true };
}

export async function createTaskAction(
  projectId: string,
  columnId: string,
  _prev: FormState,
  formData: FormData,
): Promise<FormState> {
  const svc = await userServiceContext();
  const values = formValues(formData);
  const result = await run(() =>
    createTask(svc, {
      project: id.parse(projectId),
      columnId: id.parse(columnId),
      title: values.title ?? "",
    }),
  );
  return result.ok ? result : { ...result, values };
}

export async function updateTaskAction(
  taskId: string,
  expectedVersion: number,
  patch: UpdateTaskInput,
): Promise<FormState> {
  const svc = await userServiceContext();
  return run(() =>
    updateTask(svc, id.parse(taskId), patch, { expectedVersion: version.parse(expectedVersion) }),
  );
}

export async function setTaskArchivedAction(
  taskId: string,
  expectedVersion: number,
  archived: boolean,
): Promise<FormState> {
  const svc = await userServiceContext();
  const options = { expectedVersion: version.parse(expectedVersion) };
  return run(() =>
    z.boolean().parse(archived)
      ? archiveTask(svc, id.parse(taskId), options)
      : unarchiveTask(svc, id.parse(taskId), options),
  );
}

/**
 * Drag and drop (T1.4). No version: a drop says where the card goes, whatever else changed in it,
 * and the neighbours are resolved against the column as it is now.
 */
export async function moveTaskAction(
  taskId: string,
  columnId: string,
  afterId: string | null,
  beforeId: string | null,
): Promise<FormState> {
  const svc = await userServiceContext();
  return run(() =>
    moveTask(svc, id.parse(taskId), {
      columnId: id.parse(columnId),
      afterId: id.nullable().parse(afterId),
      beforeId: id.nullable().parse(beforeId),
    }),
  );
}

/** Deletes and goes back to the board. */
export async function deleteTaskAction(
  taskId: string,
  expectedVersion: number,
  projectKey: string,
): Promise<FormState> {
  // Checked before deleting: where to go next must not fail after the card is gone.
  const key = z.union([z.literal(""), z.string().regex(/^[A-Z]{2,6}$/)]).parse(projectKey);
  const svc = await userServiceContext();
  const result = await run(() =>
    deleteTask(svc, id.parse(taskId), { expectedVersion: version.parse(expectedVersion) }),
  );
  if (!result.ok) return result;
  redirect(key ? `/projects/${key}` : "/inbox");
}

export async function addChecklistItemAction(taskId: string, text: string): Promise<FormState> {
  const svc = await userServiceContext();
  return run(() => addChecklistItem(svc, id.parse(taskId), { text }));
}

export async function updateChecklistItemAction(
  itemId: string,
  expectedVersion: number,
  patch: UpdateChecklistItemInput,
): Promise<FormState> {
  const svc = await userServiceContext();
  return run(() =>
    updateChecklistItem(svc, id.parse(itemId), patch, {
      expectedVersion: version.parse(expectedVersion),
    }),
  );
}

export async function removeChecklistItemAction(itemId: string): Promise<FormState> {
  const svc = await userServiceContext();
  return run(() => removeChecklistItem(svc, id.parse(itemId)));
}

export async function reorderChecklistAction(
  taskId: string,
  itemIds: string[],
): Promise<FormState> {
  const svc = await userServiceContext();
  return run(() => reorderChecklist(svc, id.parse(taskId), { itemIds }));
}

export type CaptureState = FormState & { ref?: string; href?: string };

/**
 * Quick capture (RF-11): a title and, optionally, a project (id); without one it goes to the
 * Inbox. Returns where the new card lives, for "save and open".
 */
export async function quickCaptureAction(
  title: string,
  projectId: string | null,
): Promise<CaptureState> {
  const svc = await userServiceContext();
  let created: { ref: string; href: string } | undefined;
  const result = await run(async () => {
    const task = await createTask(svc, {
      title: z.string().parse(title),
      project: id.nullable().parse(projectId) ?? undefined,
    });
    const card = await getTask(svc, task.id);
    created = {
      ref: card.ref,
      href: card.project
        ? `/projects/${card.project.key}/tasks/${card.number}`
        : `/inbox/${card.inboxNumber}`,
    };
  });
  return result.ok ? { ...result, ...created } : result;
}

/** Triage one Inbox card into a project (id). Returns the card's new address. */
export async function triageTaskAction(
  taskId: string,
  expectedVersion: number,
  projectId: string,
): Promise<CaptureState> {
  const svc = await userServiceContext();
  let moved: { ref: string; href: string } | undefined;
  const result = await run(async () => {
    const task = await triageTask(
      svc,
      id.parse(taskId),
      { project: id.parse(projectId) },
      { expectedVersion: version.parse(expectedVersion) },
    );
    const card = await getTask(svc, task.id);
    moved = { ref: card.ref, href: `/projects/${card.project!.key}/tasks/${card.number}` };
  });
  return result.ok ? { ...result, ...moved } : result;
}

/** Triage several Inbox cards into one project, all or nothing. */
export async function triageTasksAction(taskIds: string[], projectId: string): Promise<FormState> {
  const svc = await userServiceContext();
  return run(() =>
    triageTasks(svc, { tasks: z.array(id).parse(taskIds), project: id.parse(projectId) }),
  );
}

/** "Bloqueada por" (RF-25): the card waits on `dependsOn` (KEY-N). */
export async function addDependencyAction(taskId: string, dependsOn: string): Promise<FormState> {
  const svc = await userServiceContext();
  return run(() => addDependency(svc, id.parse(taskId), { dependsOn: String(dependsOn) }));
}

export async function removeDependencyAction(
  taskId: string,
  dependsOnId: string,
): Promise<FormState> {
  const svc = await userServiceContext();
  return run(() => removeDependency(svc, id.parse(taskId), { dependsOn: id.parse(dependsOnId) }));
}

/**
 * "Revisar critérios" (T3.6, RF-48): reviews the card's PR now (or answers the review of its
 * current head). Waits for the model: up to a few minutes.
 */
export async function reviewCriteriaAction(taskId: string, pr?: number): Promise<FormState> {
  const svc = await userServiceContext();
  try {
    const { review, reused } = await requestPrReview(
      svc,
      id.parse(taskId),
      { pr: pr === undefined ? undefined : z.int().positive().parse(pr) },
      reviewDepsFromEnv(),
    );
    revalidatePath("/", "layout");
    if (review.status === "done") {
      return {
        ok: true,
        message: reused
          ? "Este commit do PR já foi revisado: o resultado está nos comentários."
          : "Revisão feita: o resultado está nos comentários.",
      };
    }
    return { message: reviewReasonMessage(review.error) || "A revisão não terminou." };
  } catch (error) {
    const reason = error instanceof DomainError ? error.details.reason : undefined;
    if (typeof reason === "string" && REVIEW_REASON_MESSAGES[reason]) {
      return { message: REVIEW_REASON_MESSAGES[reason] };
    }
    return toFormState(error);
  }
}
