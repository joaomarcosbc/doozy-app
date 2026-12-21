"use client";

import { ArrowDown, ArrowUp, Trash2 } from "lucide-react";
import { useId, useRef } from "react";

import {
  addChecklistItemAction,
  removeChecklistItemAction,
  reorderChecklistAction,
  updateChecklistItemAction,
} from "@/app/(app)/task-actions";
import { useMutation } from "@/components/tasks/use-mutation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { ChecklistItem } from "@/server/services/tasks";

/** Checklist (RF-06): add, check, rename, move up/down, remove. Each item has its own version. */
export function ChecklistEditor({ taskId, items }: { taskId: string; items: ChecklistItem[] }) {
  const uid = useId();
  const { pending, result, run } = useMutation();
  const addInput = useRef<HTMLInputElement>(null);
  const done = items.filter((i) => i.done).length;
  const ids = items.map((i) => i.id);
  const move = (index: number, offset: -1 | 1) => {
    const order = [...ids];
    const [moved] = order.splice(index, 1);
    order.splice(index + offset, 0, moved);
    run(() => reorderChecklistAction(taskId, order));
  };

  return (
    <section aria-labelledby={`${uid}-h`} className="grid gap-2">
      <h3 id={`${uid}-h`} className="text-sm font-medium">
        Checklist{" "}
        {items.length > 0 ? (
          <span className="font-normal text-muted-foreground tabular-nums">
            {done}/{items.length}
          </span>
        ) : null}
      </h3>
      {result.message && !result.ok ? (
        <p role="alert" className="text-xs text-destructive">
          {result.message}
        </p>
      ) : null}
      {items.length > 0 ? (
        <ul className="grid gap-1">
          {items.map((item, index) => (
            <li key={`${item.id}:${item.version}`} className="group flex items-center gap-2">
              <input
                type="checkbox"
                className="size-4"
                checked={item.done}
                disabled={pending}
                aria-label={item.text}
                onChange={(e) =>
                  run(() =>
                    updateChecklistItemAction(item.id, item.version, { done: e.target.checked }),
                  )
                }
              />
              <form
                className="flex-1"
                onSubmit={(e) => {
                  e.preventDefault();
                  const text = String(new FormData(e.currentTarget).get("text") ?? "").trim();
                  if (text && text !== item.text) {
                    run(() => updateChecklistItemAction(item.id, item.version, { text }));
                  }
                }}
              >
                <input
                  name="text"
                  defaultValue={item.text}
                  aria-label={`Texto do item ${index + 1}`}
                  maxLength={500}
                  disabled={pending}
                  className={`w-full rounded-md bg-transparent px-1 py-0.5 text-sm outline-none focus:bg-muted ${item.done ? "text-muted-foreground line-through" : ""}`}
                  onBlur={(e) => e.currentTarget.form?.requestSubmit()}
                />
              </form>
              <div className="flex opacity-60 group-focus-within:opacity-100 group-hover:opacity-100">
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={`Subir ${item.text}`}
                  disabled={pending || index === 0}
                  onClick={() => move(index, -1)}
                >
                  <ArrowUp aria-hidden />
                </Button>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={`Descer ${item.text}`}
                  disabled={pending || index === items.length - 1}
                  onClick={() => move(index, 1)}
                >
                  <ArrowDown aria-hidden />
                </Button>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={`Remover ${item.text}`}
                  disabled={pending}
                  onClick={() => run(() => removeChecklistItemAction(item.id))}
                >
                  <Trash2 aria-hidden />
                </Button>
              </div>
            </li>
          ))}
        </ul>
      ) : null}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const text = addInput.current?.value.trim();
          if (!text) return;
          run(
            () => addChecklistItemAction(taskId, text),
            () => {
              if (addInput.current) addInput.current.value = "";
              addInput.current?.focus();
            },
          );
        }}
      >
        <Input
          ref={addInput}
          aria-label="Novo item do checklist"
          placeholder="Novo item (Enter)"
          maxLength={500}
          disabled={pending}
        />
      </form>
    </section>
  );
}
