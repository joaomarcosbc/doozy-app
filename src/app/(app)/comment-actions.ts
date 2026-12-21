"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";

import type { FormState } from "@/lib/form-state";
import { userServiceContext } from "@/server/auth/service-context";
import { toFormState } from "@/server/http/form-errors";
import { addComment, deleteComment, updateComment } from "@/server/services/comments";

// Comments on the card panel (T1.8). Arguments come from the client: parse them, call one
// service, return PT-BR feedback. The service validates the body itself.

const id = z.uuid();
const version = z.int().positive();

async function run(fn: () => Promise<unknown>): Promise<FormState> {
  try {
    await fn();
  } catch (error) {
    return toFormState(error);
  }
  revalidatePath("/", "layout");
  return { ok: true };
}

export async function addCommentAction(taskId: string, bodyMd: string): Promise<FormState> {
  const svc = await userServiceContext();
  return run(() => addComment(svc, id.parse(taskId), { bodyMd }));
}

export async function updateCommentAction(
  commentId: string,
  expectedVersion: number,
  bodyMd: string,
): Promise<FormState> {
  const svc = await userServiceContext();
  return run(() =>
    updateComment(
      svc,
      id.parse(commentId),
      { bodyMd },
      { expectedVersion: version.parse(expectedVersion) },
    ),
  );
}

export async function deleteCommentAction(
  commentId: string,
  expectedVersion: number,
): Promise<FormState> {
  const svc = await userServiceContext();
  return run(() =>
    deleteComment(svc, id.parse(commentId), { expectedVersion: version.parse(expectedVersion) }),
  );
}
