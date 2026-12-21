"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";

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

// Bound arguments travel from the client unencrypted: parse them like any other input.
const boundRef = z.object({ ref: z.uuid(), version: z.int().positive() });
const parseBound = (ref: unknown, version: unknown) => boundRef.parse({ ref, version });

/** Optional text fields: an empty input means "no value". */
const orNull = (value: string | undefined) => (value?.trim() ? value.trim() : null);

function projectFields(values: Record<string, string>) {
  return {
    name: values.name ?? "",
    // The color input always submits a value; the "Sem cor" checkbox clears it.
    color: values.noColor === "on" ? null : orNull(values.color),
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
  revalidatePath("/", "layout"); // projects show in the header capture and the Inbox too
  redirect(`/projects/${key}`);
}

export async function updateProjectAction(
  ref: string,
  version: number,
  _prev: FormState,
  formData: FormData,
): Promise<FormState> {
  const svc = await userServiceContext();
  const bound = parseBound(ref, version);
  const values = formValues(formData);
  let key: string;
  try {
    const project = await updateProject(
      svc,
      bound.ref,
      { key: values.key, ...projectFields(values) },
      { expectedVersion: bound.version },
    );
    key = project.key;
  } catch (error) {
    return { ...toFormState(error), values };
  }
  revalidatePath("/", "layout"); // projects show in the header capture and the Inbox too
  // The URL carries the key; after a rename, move to the new one.
  redirect(`/projects/${key}/settings?saved=1`);
}

export async function setProjectArchivedAction(
  ref: string,
  version: number,
  archived: boolean,
): Promise<FormState> {
  const svc = await userServiceContext();
  const bound = parseBound(ref, version);
  const archive = z.boolean().parse(archived);
  try {
    await (archive ? archiveProject : unarchiveProject)(svc, bound.ref, {
      expectedVersion: bound.version,
    });
  } catch (error) {
    return toFormState(error);
  }
  revalidatePath("/", "layout"); // projects show in the header capture and the Inbox too
  return { ok: true, message: archive ? "Projeto arquivado." : "Projeto desarquivado." };
}
