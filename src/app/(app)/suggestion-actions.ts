"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";

import { formValues, type FormState } from "@/lib/form-state";
import { editedAction } from "@/lib/suggestion-edit";
import { userServiceContext } from "@/server/auth/service-context";
import { DomainError } from "@/server/services/errors";
import { toFormState } from "@/server/http/form-errors";
import { acceptSuggestion, dismissSuggestion, getSuggestion } from "@/server/services/suggestions";

// Server Actions only parse the form, call a service and translate the result (CLAUDE.md).

/**
 * What the suggestion card shows after an accept: `stale` asks "aceitar mesmo assim?", for the
 * card at `taskVersion` (sent back on confirming; a newer change asks again).
 */
export type SuggestionFormState = FormState & { stale?: boolean; taskVersion?: number };

const STALE_MESSAGE =
  "O cartão mudou depois da sugestão. Confira o cartão e aceite de novo para aplicar mesmo assim.";

/** "Aceitar" / "Editar e aceitar" (T3.1): applies the suggestion as the system, citing it. */
export async function acceptSuggestionAction(
  id: string,
  _prev: SuggestionFormState,
  formData: FormData,
): Promise<SuggestionFormState> {
  const svc = await userServiceContext();
  const ref = z.uuid().parse(id);
  const values = formValues(formData);
  try {
    const suggestion = await getSuggestion(svc, ref);
    const action =
      values.mode === "edit" ? editedAction(suggestion.kind, suggestion.action, values) : undefined;
    const seen = /^\d+$/.test(values.task_version ?? "") ? Number(values.task_version) : undefined;
    const done = await acceptSuggestion(svc, ref, { action, taskVersion: seen });
    revalidatePath("/", "layout");
    const made = (done.result?.tasks as string[] | undefined) ?? [];
    return {
      ok: true,
      message: made.length ? `Sugestão aceita: ${made.join(", ")}.` : "Sugestão aceita.",
    };
  } catch (error) {
    if (error instanceof DomainError && error.details.reason === "suggestion_stale") {
      const current = error.details.task_version;
      return {
        ok: false,
        stale: true,
        taskVersion: typeof current === "number" ? current : undefined,
        message: STALE_MESSAGE,
        values,
      };
    }
    if (error instanceof DomainError && error.details.reason === "suggestion_resolved") {
      revalidatePath("/", "layout");
      return { ok: false, message: "Essa sugestão já foi resolvida." };
    }
    return { ...toFormState(error), ok: false, values };
  }
}

/** "Descartar": keeps the fingerprint, so the same suggestion isn't made again. */
export async function dismissSuggestionAction(id: string): Promise<SuggestionFormState> {
  const svc = await userServiceContext();
  const ref = z.uuid().parse(id);
  try {
    await dismissSuggestion(svc, ref);
  } catch (error) {
    if (error instanceof DomainError && error.details.reason === "suggestion_resolved") {
      revalidatePath("/", "layout");
      return { ok: false, message: "Essa sugestão já foi resolvida." };
    }
    return { ...toFormState(error), ok: false };
  }
  revalidatePath("/", "layout");
  return { ok: true, message: "Sugestão descartada." };
}
