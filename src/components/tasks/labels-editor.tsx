"use client";

import { X } from "lucide-react";
import { useId } from "react";

import { Input } from "@/components/ui/input";

/** The card's labels; typing a new name creates it in the project (RF-06). */
export function LabelsEditor({
  labels,
  suggestions,
  pending,
  onSave,
}: {
  labels: string[];
  suggestions: string[];
  pending: boolean;
  onSave: (labels: string[]) => void;
}) {
  const uid = useId();
  const has = (name: string) => labels.some((l) => l.toLowerCase() === name.toLowerCase());
  return (
    <section aria-labelledby={`${uid}-h`} className="grid gap-2">
      <h3 id={`${uid}-h`} className="text-sm font-medium">
        Etiquetas
      </h3>
      {labels.length > 0 ? (
        <ul className="flex flex-wrap gap-1.5">
          {labels.map((name) => (
            <li
              key={name}
              className="inline-flex items-center gap-1 rounded-full border py-0.5 pr-1 pl-2.5 text-xs"
            >
              {name}
              <button
                type="button"
                disabled={pending}
                aria-label={`Remover etiqueta ${name}`}
                className="rounded-full p-0.5 hover:bg-muted"
                onClick={() => onSave(labels.filter((l) => l !== name))}
              >
                <X aria-hidden className="size-3" />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const input = e.currentTarget.elements.namedItem("label") as HTMLInputElement;
          const name = input.value.trim();
          if (name && !has(name)) onSave([...labels, name]);
          input.value = "";
        }}
      >
        <Input
          name="label"
          list={`${uid}-suggestions`}
          aria-label="Adicionar etiqueta"
          placeholder="Adicionar etiqueta (Enter)"
          maxLength={40}
          disabled={pending}
          className="w-64"
        />
        <datalist id={`${uid}-suggestions`}>
          {suggestions
            .filter((s) => !has(s))
            .map((s) => (
              <option key={s} value={s} />
            ))}
        </datalist>
      </form>
    </section>
  );
}
