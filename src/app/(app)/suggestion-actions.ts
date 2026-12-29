"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";

import { formValues, type FormState } from "@/lib/form-state";
import type { SuggestionAction } from "@/lib/schemas/suggestion";
import { userServiceContext } from "@/server/auth/service-context";
import { DomainError } from "@/server/services/errors";
import { toFormState } from "@/server/http/form-errors";
import {
  acceptSuggestion,
  dismissSuggestion,
  getSuggestion,
  type SuggestionItem,
} from "@/server/services/suggestions";

// Server Actions only parse the form, call a service and translate the result (CLAUDE.md).

/**
 * What the suggestion card shows after an accept: `stale` asks "aceitar mesmo assim?", for the
 * card at `taskVersion` (sent back on confirming; a newer change asks again).
 */
export type SuggestionFormState = FormState & { stale?: boolean; taskVersion?: number };

const lines = (text: string | undefined) =>
  (text ?? "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

/**
 * João's edit of the action ("editar e aceitar"), from the card's form, over the original: fields
 * the form doesn't have keep their value. The service validates the result.
 */
function editedAction(s: SuggestionItem, v: Record<string, string>): Record<string, unknown> {
  const original = s.action as Record<string, unknown>;
  const text = (name: string) => (name in v ? v[name] : undefined);
  switch (s.kind) {
    case "create_task": {
      const a = original as SuggestionAction<"create_task">;
      return {
        ...a,
        title: text("title") ?? a.title,
        descriptionMd: text("descriptionMd") ?? a.descriptionMd,
        priority: text("priority") || a.priority,
        criteria: "criteria" in v ? lines(v.criteria) : a.criteria,
      };
    }
    case "update_task": {
      const a = original as SuggestionAction<"update_task">;
      return {
        ...a,
        ...(a.title !== undefined ? { title: text("title") ?? a.title } : {}),
        ...(a.descriptionMd !== undefined
          ? { descriptionMd: text("descriptionMd") ?? a.descriptionMd }
          : {}),
        ...(a.priority !== undefined ? { priority: text("priority") || a.priority } : {}),
      };
    }
    case "move_task":
      return { status: text("status") || (original as SuggestionAction<"move_task">).status };
    case "add_criteria":
      return { criteria: lines(text("criteria")) };
    case "split_task": {
      const a = original as SuggestionAction<"split_task">;
      return {
        // Unchecked parts are dropped; the others keep their description and criteria.
        tasks: a.tasks.flatMap((part, i) =>
          v[`keep_${i}`] === "on" ? [{ ...part, title: text(`title_${i}`) ?? part.title }] : [],
        ),
      };
    }
    case "note":
      return original;
  }
}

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
    const action = values.mode === "edit" ? editedAction(suggestion, values) : undefined;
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
