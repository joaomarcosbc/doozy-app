"use client";

import { ArrowLeft, ArrowRight, Ellipsis, Pencil, Trash2 } from "lucide-react";
import { useActionState, useEffect, useId, useState, useTransition } from "react";

import {
  deleteColumnAction,
  renameColumnAction,
  reorderColumnsAction,
} from "@/app/(app)/projects/[key]/board-actions";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import type { TaskStatus } from "@/lib/domain";
import { INITIAL_FORM_STATE, type FormState } from "@/lib/form-state";
import { STATUS_LABELS } from "@/lib/labels";

type ColumnInfo = { id: string; name: string; status: TaskStatus; version: number };

/**
 * Column title, card count and its menu: rename, move left/right, delete. The parent keys this
 * by column version, so a saved change remounts it and closes the rename field.
 */
export function ColumnHeader({
  column,
  count,
  projectId,
  columnIds,
}: {
  column: ColumnInfo;
  count: number;
  projectId: string;
  columnIds: string[];
}) {
  const [editing, setEditing] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [message, setMessage] = useState<string>();
  const [pending, startTransition] = useTransition();
  const index = columnIds.indexOf(column.id);
  const triggerId = useId();
  // Closing the rename field or the dialog would drop focus on <body>; put it back on the menu.
  const refocus = () => requestAnimationFrame(() => document.getElementById(triggerId)?.focus());

  const run = (action: () => Promise<FormState>) =>
    startTransition(async () => {
      const result = await action();
      setMessage(result.ok ? undefined : result.message);
    });

  const move = (offset: -1 | 1) => {
    const order = [...columnIds];
    order.splice(index, 1);
    order.splice(index + offset, 0, column.id);
    run(() => reorderColumnsAction(projectId, order));
  };

  return (
    <div className="grid gap-1">
      <div className="flex items-center justify-between gap-2">
        {editing ? (
          <RenameForm
            column={column}
            onClose={() => {
              setEditing(false);
              refocus();
            }}
          />
        ) : (
          <h2 className="min-w-0 truncate font-medium">
            {column.name}{" "}
            <span className="text-sm font-normal text-muted-foreground tabular-nums">{count}</span>
          </h2>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                id={triggerId}
                variant="ghost"
                size="icon-sm"
                aria-label={`Opções da coluna ${column.name}`}
                aria-busy={pending}
              />
            }
          >
            <Ellipsis aria-hidden />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-52">
            <DropdownMenuItem onClick={() => setEditing(true)}>
              <Pencil aria-hidden />
              Renomear
            </DropdownMenuItem>
            <DropdownMenuItem disabled={index <= 0} onClick={() => move(-1)}>
              <ArrowLeft aria-hidden />
              Mover para a esquerda
            </DropdownMenuItem>
            <DropdownMenuItem disabled={index >= columnIds.length - 1} onClick={() => move(1)}>
              <ArrowRight aria-hidden />
              Mover para a direita
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" onClick={() => setConfirmDelete(true)}>
              <Trash2 aria-hidden />
              Excluir coluna
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <p className="text-xs text-muted-foreground">{STATUS_LABELS[column.status]}</p>
      {message ? (
        <p role="alert" className="text-xs text-destructive">
          {message}
        </p>
      ) : null}
      <AlertDialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Excluir a coluna “{column.name}”?</AlertDialogTitle>
            <AlertDialogDescription>
              Só colunas vazias podem ser excluídas, e o projeto precisa manter pelo menos uma
              coluna de cada status.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <Button
              variant="destructive"
              onClick={() => {
                setConfirmDelete(false);
                refocus();
                run(() => deleteColumnAction(column.id, column.version));
              }}
            >
              Excluir
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function RenameForm({ column, onClose }: { column: ColumnInfo; onClose: () => void }) {
  const [state, formAction, pending] = useActionState(
    renameColumnAction.bind(null, column.id, column.version),
    INITIAL_FORM_STATE,
  );
  // Saved (a real rename remounts the header anyway; the same name changes nothing): close.
  useEffect(() => {
    if (state.ok) onClose();
  }, [state, onClose]);
  const error = state.fieldErrors?.name ?? (state.ok ? undefined : state.message);
  return (
    <form action={formAction} className="grid flex-1 gap-1">
      <Input
        name="name"
        aria-label="Nome da coluna"
        defaultValue={state.values?.name ?? column.name}
        maxLength={60}
        required
        autoFocus
        disabled={pending}
        aria-invalid={!!error}
        onKeyDown={(e) => {
          if (e.key === "Escape") onClose();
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
