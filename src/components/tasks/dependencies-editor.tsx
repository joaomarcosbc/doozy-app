"use client";

import { Link2, X } from "lucide-react";
import Link from "next/link";
import { useId, useRef, useState } from "react";

import { addDependencyAction, removeDependencyAction } from "@/app/(app)/task-actions";
import { useMutation } from "@/components/tasks/use-mutation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { STATUS_LABELS } from "@/lib/labels";
import type { Dependency } from "@/server/services/dependencies";

/**
 * "Bloqueada por" (RF-25): the cards this one waits on. Plan dependencies follow the brain and
 * can't be removed here; manual ones can. An open dependency is a warning, never a lock: the card
 * still moves.
 */
export function DependenciesEditor({
  taskId,
  dependencies,
}: {
  taskId: string;
  dependencies: Dependency[];
}) {
  const uid = useId();
  const { pending, result, run } = useMutation();
  const [adding, setAdding] = useState(false);
  // Focus goes back to "Adicionar dependência" after adding or cancelling, not to the page.
  const addButton = useRef<HTMLButtonElement>(null);
  const close = () => {
    setAdding(false);
    requestAnimationFrame(() => addButton.current?.focus());
  };
  const error = result.ok ? undefined : (result.fieldErrors?.dependsOn ?? result.message);
  const open = dependencies.filter((d) => d.status !== "done").length;

  return (
    <section aria-labelledby={`${uid}-deps`} className="grid min-w-0 gap-2">
      <div className="flex items-center justify-between gap-2">
        <h3 id={`${uid}-deps`} className="text-sm font-medium">
          Bloqueada por
        </h3>
        {open > 0 ? (
          <span className="text-xs text-orange-700 dark:text-orange-300">
            {open === 1 ? "1 aberta" : `${open} abertas`}
          </span>
        ) : null}
      </div>
      {dependencies.length > 0 ? (
        <ul className="grid grid-cols-[minmax(0,1fr)] gap-1 text-sm">
          {dependencies.map((d) => (
            <li key={d.id} className="flex min-w-0 items-center gap-2">
              {d.projectKey && d.number !== null ? (
                <Link
                  href={`/projects/${d.projectKey}/tasks/${d.number}`}
                  scroll={false}
                  className="min-w-0 flex-1 truncate underline-offset-4 hover:underline"
                >
                  <span className="font-mono text-muted-foreground">{d.ref}</span> {d.title}
                </Link>
              ) : (
                <span className="min-w-0 flex-1 truncate">{d.title}</span>
              )}
              <span
                className={`shrink-0 text-xs ${d.status === "done" ? "text-emerald-700 dark:text-emerald-300" : "text-muted-foreground"}`}
              >
                {STATUS_LABELS[d.status]}
              </span>
              {d.source === "plan" ? (
                <span className="shrink-0 text-xs text-muted-foreground">do plano</span>
              ) : (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`Remover dependência de ${d.ref}`}
                  disabled={pending}
                  onClick={() => run(() => removeDependencyAction(taskId, d.id))}
                >
                  <X aria-hidden />
                </Button>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted-foreground">Nenhuma.</p>
      )}
      {adding ? (
        <form
          className="flex flex-wrap items-start gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            const value = (new FormData(e.currentTarget).get("dependsOn") as string).trim();
            if (value) run(() => addDependencyAction(taskId, value), close);
          }}
        >
          <Input
            name="dependsOn"
            aria-label="Cartão de que este depende (CHAVE-N)"
            placeholder="CHAVE-N"
            maxLength={80}
            required
            autoFocus
            aria-invalid={!!error}
            aria-describedby={error ? `${uid}-error` : undefined}
            className="w-40 font-mono"
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                close();
              }
            }}
          />
          <Button type="submit" size="sm" disabled={pending}>
            Adicionar
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={close}>
            Cancelar
          </Button>
        </form>
      ) : (
        <div>
          <Button
            ref={addButton}
            variant="outline"
            size="sm"
            disabled={pending}
            onClick={() => setAdding(true)}
          >
            <Link2 aria-hidden />
            Adicionar dependência
          </Button>
        </div>
      )}
      {error ? (
        <p id={`${uid}-error`} role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </section>
  );
}
