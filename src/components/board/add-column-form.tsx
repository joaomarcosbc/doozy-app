"use client";

import { Plus } from "lucide-react";
import { useActionState, useId } from "react";

import { createColumnAction } from "@/app/(app)/projects/[key]/board-actions";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { TASK_STATUSES } from "@/lib/domain";
import { INITIAL_FORM_STATE } from "@/lib/form-state";
import { STATUS_LABELS } from "@/lib/labels";

export function AddColumnForm({ projectId }: { projectId: string }) {
  const [state, formAction, pending] = useActionState(
    createColumnAction.bind(null, projectId),
    INITIAL_FORM_STATE,
  );
  const id = useId();
  const error =
    state.fieldErrors?.name ?? state.fieldErrors?.status ?? (state.ok ? undefined : state.message);
  return (
    <form
      action={formAction}
      aria-label="Nova coluna"
      className="grid w-64 shrink-0 content-start gap-2 rounded-lg border border-dashed p-3"
    >
      <Label htmlFor={`${id}-name`}>Nova coluna</Label>
      <Input
        id={`${id}-name`}
        name="name"
        placeholder="Nome"
        maxLength={60}
        required
        defaultValue={state.values?.name}
      />
      <Label htmlFor={`${id}-status`} className="sr-only">
        Status
      </Label>
      <select
        id={`${id}-status`}
        name="status"
        defaultValue={state.values?.status ?? "todo"}
        className="h-8 rounded-lg border border-input bg-transparent px-2 text-sm dark:bg-input/30"
      >
        {TASK_STATUSES.map((status) => (
          <option key={status} value={status}>
            Status: {STATUS_LABELS[status]}
          </option>
        ))}
      </select>
      <Button type="submit" variant="outline" size="sm" disabled={pending}>
        <Plus aria-hidden />
        Adicionar coluna
      </Button>
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </form>
  );
}
