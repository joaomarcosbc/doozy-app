import type { SuggestionKind } from "@/lib/domain";
import type { SuggestionAction } from "@/lib/schemas/suggestion";

/**
 * João's edit of a suggestion's action ("editar e aceitar", T3.1), rebuilt from the card's form
 * fields over the original. Pure, shared by the Server Action and the tests.
 *
 * The form always renders its fields, so a blank one means "none", never an empty value: blank
 * criteria or description, or the default priority on an action that had none, become `undefined`
 * (an empty criteria list is invalid). Opening "Editar" and accepting unchanged gives back the
 * original, so the suggestion stays `accepted`. Textareas submit `\r\n`; it's read as `\n`.
 */
export function editedAction(
  kind: SuggestionKind,
  original: Record<string, unknown>,
  v: Record<string, string>,
): Record<string, unknown> {
  const text = (name: string) => (name in v ? v[name].replace(/\r\n?/g, "\n") : undefined);
  /** A blank field is "none". */
  const optional = (name: string) => {
    const t = text(name);
    return t === undefined ? undefined : t.trim() === "" ? null : t;
  };
  const lines = (name: string) =>
    (text(name) ?? "")
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
  switch (kind) {
    case "create_task": {
      const a = original as SuggestionAction<"create_task">;
      const description = optional("descriptionMd");
      const priority = text("priority");
      const criteria = "criteria" in v ? lines("criteria") : a.criteria;
      return withoutUndefined({
        ...a,
        title: text("title") ?? a.title,
        descriptionMd: description === null ? undefined : (description ?? a.descriptionMd),
        priority:
          !priority || (a.priority === undefined && priority === "none") ? a.priority : priority,
        criteria: criteria && criteria.length > 0 ? criteria : undefined,
      });
    }
    case "update_task": {
      const a = original as SuggestionAction<"update_task">;
      return withoutUndefined({
        ...a,
        // Only the fields the suggestion changes are in the form; a blank description clears it.
        ...(a.title !== undefined ? { title: text("title") ?? a.title } : {}),
        ...(a.descriptionMd !== undefined
          ? { descriptionMd: text("descriptionMd") ?? a.descriptionMd }
          : {}),
        ...(a.priority !== undefined ? { priority: text("priority") || a.priority } : {}),
      });
    }
    case "move_task":
      return { status: text("status") || (original as SuggestionAction<"move_task">).status };
    case "add_criteria":
      return { criteria: "criteria" in v ? lines("criteria") : original.criteria };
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

function withoutUndefined(o: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(o).filter(([, value]) => value !== undefined));
}
