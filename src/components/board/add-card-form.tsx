"use client";

import { Plus } from "lucide-react";
import { useActionState, useEffect, useRef, useState } from "react";

import { createTaskAction } from "@/app/(app)/task-actions";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { INITIAL_FORM_STATE } from "@/lib/form-state";

/** "Adicionar cartão" at the bottom of a column: a title, Enter to save, Escape to close. */
export function AddCardForm({
  projectId,
  columnId,
  columnName,
}: {
  projectId: string;
  columnId: string;
  columnName: string;
}) {
  const [open, setOpen] = useState(false);
  const [state, formAction, pending] = useActionState(
    createTaskAction.bind(null, projectId, columnId),
    INITIAL_FORM_STATE,
  );
  const input = useRef<HTMLInputElement>(null);
  // After a card is added, keep the field open and focused for the next one.
  useEffect(() => {
    if (state.ok) input.current?.focus();
  }, [state]);

  if (!open) {
    return (
      <Button
        variant="ghost"
        size="sm"
        className="justify-start text-muted-foreground"
        onClick={() => setOpen(true)}
        aria-label={`Adicionar cartão em ${columnName}`}
      >
        <Plus aria-hidden />
        Adicionar cartão
      </Button>
    );
  }
  const error = state.fieldErrors?.title ?? (state.ok ? undefined : state.message);
  return (
    <form action={formAction} className="grid gap-1">
      <Input
        ref={input}
        name="title"
        aria-label={`Título do novo cartão em ${columnName}`}
        placeholder="Título do cartão"
        maxLength={200}
        required
        autoFocus
        disabled={pending}
        defaultValue={state.ok ? "" : state.values?.title}
        aria-invalid={!!error}
        onKeyDown={(e) => {
          if (e.key === "Escape") setOpen(false);
        }}
      />
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </form>
  );
}
