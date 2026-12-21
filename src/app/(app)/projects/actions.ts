"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";

import { formValues, type FormState } from "@/lib/form-state";
import { userServiceContext } from "@/server/auth/service-context";
import { toFormState } from "@/server/http/form-errors";
import {
  archiveProject,
  createProject,
  unarchiveProject,
  updateProject,
} from "@/server/services/projects";

// Server Actions only parse the form, call a service and translate the result (CLAUDE.md).
// userServiceContext() checks the session in every action, not just on the page.

/** Optional text fields: an empty input means "no value". */
const orNull = (value: string | undefined) => (value?.trim() ? value.trim() : null);

function projectFields(values: Record<string, string>) {
  return {
    name: values.name ?? "",
    color: orNull(values.color),
    icon: orNull(values.icon),
    description: orNull(values.description),
  };
}

export async function createProjectAction(
  _prev: FormState,
  formData: FormData,
): Promise<FormState> {
  const svc = await userServiceContext();
  const values = formValues(formData);
  let key: string;
  try {
    const project = await createProject(svc, { key: values.key ?? "", ...projectFields(values) });
    key = project.key;
  } catch (error) {
    return { ...toFormState(error), values };
  }
  revalidatePath("/projects", "layout");
  redirect(`/projects/${key}`);
}

export async function updateProjectAction(
  ref: string,
  version: number,
  _prev: FormState,
  formData: FormData,
): Promise<FormState> {
  const svc = await userServiceContext();
  const values = formValues(formData);
  let key: string;
  try {
    const project = await updateProject(
      svc,
      ref,
      { key: values.key, ...projectFields(values) },
      { expectedVersion: version },
    );
    key = project.key;
  } catch (error) {
    return { ...toFormState(error), values };
  }
  revalidatePath("/projects", "layout");
  // The URL carries the key; after a rename, move to the new one.
  redirect(`/projects/${key}/settings?saved=1`);
}

export async function setProjectArchivedAction(
  ref: string,
  version: number,
  archived: boolean,
): Promise<FormState> {
  const svc = await userServiceContext();
  try {
    await (archived ? archiveProject : unarchiveProject)(svc, ref, { expectedVersion: version });
  } catch (error) {
    return toFormState(error);
  }
  revalidatePath("/projects", "layout");
  return { ok: true, message: archived ? "Projeto arquivado." : "Projeto desarquivado." };
}
