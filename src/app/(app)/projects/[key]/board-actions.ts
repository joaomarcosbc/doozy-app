"use server";

import { revalidatePath } from "next/cache";

import { formValues, type FormState } from "@/lib/form-state";
import { userServiceContext } from "@/server/auth/service-context";
import { toFormState } from "@/server/http/form-errors";
import {
  createColumn,
  deleteColumn,
  reorderColumns,
  updateColumn,
} from "@/server/services/columns";

// Column management on the board. Each action checks the session, calls one service and returns
// PT-BR feedback; the board re-renders with the new state.

function done(message?: string): FormState {
  revalidatePath("/projects", "layout");
  return { ok: true, message };
}

export async function createColumnAction(
  projectId: string,
  _prev: FormState,
  formData: FormData,
): Promise<FormState> {
  const svc = await userServiceContext();
  const values = formValues(formData);
  try {
    await createColumn(svc, projectId, { name: values.name ?? "", status: values.status as never });
  } catch (error) {
    return { ...toFormState(error), values };
  }
  return done();
}

export async function renameColumnAction(
  columnId: string,
  version: number,
  _prev: FormState,
  formData: FormData,
): Promise<FormState> {
  const svc = await userServiceContext();
  const values = formValues(formData);
  try {
    await updateColumn(svc, columnId, { name: values.name ?? "" }, { expectedVersion: version });
  } catch (error) {
    return { ...toFormState(error), values };
  }
  return done();
}

export async function reorderColumnsAction(
  projectId: string,
  columnIds: string[],
): Promise<FormState> {
  const svc = await userServiceContext();
  try {
    await reorderColumns(svc, projectId, { columnIds });
  } catch (error) {
    const state = toFormState(error);
    // The list no longer matches the board: a column was added or removed elsewhere.
    if (state.fieldErrors?.columnIds) {
      return { message: "As colunas mudaram em outro lugar. Recarregue a página." };
    }
    return state;
  }
  return done();
}

export async function deleteColumnAction(columnId: string, version: number): Promise<FormState> {
  const svc = await userServiceContext();
  try {
    await deleteColumn(svc, columnId, { expectedVersion: version });
  } catch (error) {
    return toFormState(error);
  }
  return done();
}
