"use client";

import { Check, Pencil, X } from "lucide-react";
import Link from "next/link";
import { useActionState, useId, useState } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { formatDateTime } from "@/lib/dates";
import { TASK_PRIORITIES, TASK_STATUSES } from "@/lib/domain";
import {
  PRIORITY_LABELS,
  STATUS_LABELS,
  SUGGESTION_KIND_LABELS,
  SUGGESTION_ORIGIN_LABELS,
  SUGGESTION_STATE_LABELS,
} from "@/lib/labels";
import { TASK_KINDS, type SuggestionAction } from "@/lib/schemas/suggestion";
import type { SuggestionFormState } from "@/app/(app)/suggestion-actions";
import type { SuggestionItem } from "@/server/services/suggestions";

const SELECT =
  "h-9 w-full min-w-0 rounded-lg border border-input bg-transparent px-2 text-sm dark:bg-input/30";

const INITIAL: SuggestionFormState = {};

type Props = {
  suggestion: SuggestionItem;
  /** Show the project's key (on /me, where suggestions of every project mix). */
  showProject?: boolean;
  accept: (state: SuggestionFormState, formData: FormData) => Promise<SuggestionFormState>;
  dismiss: (state: SuggestionFormState, formData: FormData) => Promise<SuggestionFormState>;
};

/**
 * One suggestion (T3.1, PRD 5.14): what it proposes and why, with "Aceitar" ("Ciente" for a
 * note, which applies nothing), "Editar" (then
 * "Aceitar edição") and "Descartar". A card that changed since asks for "Aceitar mesmo assim".
 */
export function SuggestionCard({ suggestion: s, showProject = false, accept, dismiss }: Props) {
  const [state, acceptAction, accepting] = useActionState(accept, INITIAL);
  const [dismissed, dismissAction, dismissing] = useActionState(dismiss, INITIAL);
  const [editing, setEditing] = useState(false);
  const pending = s.state === "pending";
  const busy = accepting || dismissing;
  const message = dismissed.message ?? state.message;
  const failed = state.ok === false || dismissed.ok === false;
  const stale = state.stale === true || (s.stale && !state.ok);
  const seenVersion = state.taskVersion ?? s.task?.version;
  // The card it was about was deleted: only dismissing is left.
  const gone = TASK_KINDS.has(s.kind) && s.task === null;
  const titleId = useId();

  return (
    <li
      id={`suggestion-${s.id}`}
      aria-labelledby={titleId}
      className="grid min-w-0 gap-2 rounded-lg border p-3"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm">
        <Badge variant="secondary" id={titleId}>
          {SUGGESTION_KIND_LABELS[s.kind]}
        </Badge>
        <span className="text-xs text-muted-foreground">{SUGGESTION_ORIGIN_LABELS[s.origin]}</span>
        {showProject && s.project ? (
          <Link
            href={`/projects/${s.project.key}/suggestions`}
            className="font-mono text-xs text-muted-foreground underline-offset-4 hover:underline"
            title={s.project.name}
          >
            {s.project.key}
          </Link>
        ) : null}
        {s.task ? (
          <Link
            href={s.task.href}
            className="min-w-0 font-mono text-xs underline-offset-4 hover:underline"
            title={s.task.title}
          >
            {s.task.ref}
          </Link>
        ) : null}
        {!pending ? (
          <Badge variant="outline">
            {/* Closed by Doozy, not João (T3.5): it no longer applied. */}
            {s.result?.obsolete ? "Obsoleta" : SUGGESTION_STATE_LABELS[s.state]}
          </Badge>
        ) : null}
        <time
          dateTime={new Date(s.createdAt).toISOString()}
          className="text-xs text-muted-foreground"
        >
          {formatDateTime(s.createdAt)}
        </time>
      </div>

      <ActionPreview suggestion={s} />
      <p className="text-sm break-words text-muted-foreground">
        <span className="font-medium text-foreground">Por quê: </span>
        {s.rationale}
      </p>
      {!pending && s.result && Array.isArray(s.result.tasks) && s.result.tasks.length > 0 ? (
        <p className="text-xs text-muted-foreground">
          Criou: {(s.result.tasks as string[]).join(", ")}
        </p>
      ) : null}

      {pending ? (
        <form action={acceptAction} className="grid gap-2">
          {gone ? <p className="text-sm text-muted-foreground">O cartão foi apagado.</p> : null}
          {editing && !gone ? <EditFields suggestion={s} values={state.values} /> : null}
          <input type="hidden" name="mode" value={editing ? "edit" : "accept"} />
          {/* Confirming is for the card as João sees it now: a newer change asks again. */}
          {stale && seenVersion !== undefined ? (
            <input type="hidden" name="task_version" value={seenVersion} />
          ) : null}
          <div className="flex flex-wrap gap-2">
            {gone ? null : (
              <Button type="submit" size="sm" disabled={busy}>
                <Check aria-hidden />
                {/* A note applies nothing: accepting it is acknowledging it. */}
                {s.kind === "note"
                  ? "Ciente"
                  : stale
                    ? "Aceitar mesmo assim"
                    : editing
                      ? "Aceitar edição"
                      : "Aceitar"}
              </Button>
            )}
            {s.kind !== "note" && !gone ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy}
                aria-pressed={editing}
                onClick={() => setEditing((e) => !e)}
              >
                <Pencil aria-hidden />
                {editing ? "Cancelar edição" : "Editar"}
              </Button>
            ) : null}
            <Button
              type="submit"
              variant="ghost"
              size="sm"
              disabled={busy}
              formAction={dismissAction}
            >
              <X aria-hidden />
              Descartar
            </Button>
          </div>
        </form>
      ) : null}
      <p
        role="status"
        aria-live="polite"
        className={`text-sm ${failed ? "text-destructive" : "text-muted-foreground"}`}
      >
        {message}
        {!message && stale ? "O cartão mudou depois desta sugestão: confira antes de aceitar." : ""}
      </p>
    </li>
  );
}

/** What the suggestion would do, in words. */
function ActionPreview({ suggestion: s }: { suggestion: SuggestionItem }) {
  const action = (s.appliedAction ?? s.action) as Record<string, unknown>;
  switch (s.kind) {
    case "create_task": {
      const a = action as SuggestionAction<"create_task">;
      return (
        <div className="grid min-w-0 gap-1 text-sm">
          <p className="font-medium break-words">{a.title}</p>
          <Details action={a} />
        </div>
      );
    }
    case "update_task": {
      const a = action as SuggestionAction<"update_task">;
      return (
        <ul className="grid gap-0.5 text-sm break-words">
          {a.title !== undefined ? <li>Título: {a.title}</li> : null}
          {a.priority ? <li>Prioridade: {PRIORITY_LABELS[a.priority]}</li> : null}
          {a.dueDate !== undefined ? <li>Prazo: {a.dueDate ?? "sem prazo"}</li> : null}
          {a.blocked !== undefined ? (
            <li>{a.blocked ? `Bloquear: ${a.blockedReason ?? ""}` : "Desbloquear"}</li>
          ) : null}
          {a.descriptionMd !== undefined ? (
            <li>
              <details>
                <summary className="cursor-pointer">Nova descrição</summary>
                <pre className="mt-1 max-h-48 overflow-auto rounded border p-2 text-xs whitespace-pre-wrap">
                  {a.descriptionMd}
                </pre>
              </details>
            </li>
          ) : null}
        </ul>
      );
    }
    case "move_task": {
      const a = action as SuggestionAction<"move_task">;
      return <p className="text-sm">Mover para {STATUS_LABELS[a.status]}</p>;
    }
    case "add_criteria":
      return <Criteria items={(action as SuggestionAction<"add_criteria">).criteria} />;
    case "split_task": {
      const a = action as SuggestionAction<"split_task">;
      return (
        <ol className="grid list-decimal gap-1 pl-5 text-sm break-words">
          {a.tasks.map((part, i) => (
            <li key={i}>
              <span className="font-medium">{part.title}</span>
              <Details action={part} />
            </li>
          ))}
        </ol>
      );
    }
    case "note":
      return (
        <p className="text-sm break-words whitespace-pre-wrap">
          {(action as SuggestionAction<"note">).text}
        </p>
      );
  }
}

function Details({ action: a }: { action: SuggestionAction<"create_task"> }) {
  const meta = [
    a.priority ? `Prioridade ${PRIORITY_LABELS[a.priority].toLowerCase()}` : null,
    a.status ? STATUS_LABELS[a.status] : null,
  ].filter(Boolean);
  return (
    <>
      {meta.length ? <p className="text-xs text-muted-foreground">{meta.join(" · ")}</p> : null}
      {a.descriptionMd ? (
        <details className="text-sm">
          <summary className="cursor-pointer text-muted-foreground">Descrição</summary>
          <pre className="mt-1 max-h-48 overflow-auto rounded border p-2 text-xs whitespace-pre-wrap">
            {a.descriptionMd}
          </pre>
        </details>
      ) : null}
      {a.criteria?.length ? <Criteria items={a.criteria} /> : null}
    </>
  );
}

function Criteria({ items }: { items: string[] }) {
  return (
    <ul aria-label="Critérios" className="grid gap-0.5 text-sm break-words">
      {items.map((c, i) => (
        <li key={i} className="flex gap-1.5">
          <span aria-hidden>☐</span>
          {c}
        </li>
      ))}
    </ul>
  );
}

/** "Editar": the action's fields, prefilled; the server rebuilds the action from them. */
function EditFields({
  suggestion: s,
  values,
}: {
  suggestion: SuggestionItem;
  values?: Record<string, string>;
}) {
  const uid = useId();
  const id = (name: string) => `${uid}-${name}`;
  const value = (name: string, fallback: string | undefined) => values?.[name] ?? fallback ?? "";
  const field = (name: string, label: string, initial: string | undefined, long = false) => (
    <div className="grid gap-1">
      <Label htmlFor={id(name)}>{label}</Label>
      {long ? (
        <Textarea id={id(name)} name={name} defaultValue={value(name, initial)} rows={4} />
      ) : (
        <Input id={id(name)} name={name} defaultValue={value(name, initial)} />
      )}
    </div>
  );
  const priority = (initial: string | undefined) => (
    <div className="grid gap-1">
      <Label htmlFor={id("priority")}>Prioridade</Label>
      <select
        id={id("priority")}
        name="priority"
        defaultValue={value("priority", initial ?? "none")}
        className={SELECT}
      >
        {TASK_PRIORITIES.map((p) => (
          <option key={p} value={p}>
            {PRIORITY_LABELS[p]}
          </option>
        ))}
      </select>
    </div>
  );
  const action = s.action as Record<string, unknown>;

  switch (s.kind) {
    case "create_task": {
      const a = action as SuggestionAction<"create_task">;
      return (
        <fieldset className="grid gap-2">
          <legend className="sr-only">Editar a sugestão</legend>
          {field("title", "Título", a.title)}
          {field("descriptionMd", "Descrição", a.descriptionMd, true)}
          {priority(a.priority)}
          {field("criteria", "Critérios (um por linha)", a.criteria?.join("\n"), true)}
        </fieldset>
      );
    }
    case "update_task": {
      const a = action as SuggestionAction<"update_task">;
      return (
        <fieldset className="grid gap-2">
          <legend className="sr-only">Editar a sugestão</legend>
          {a.title !== undefined ? field("title", "Título", a.title) : null}
          {a.descriptionMd !== undefined
            ? field("descriptionMd", "Descrição", a.descriptionMd, true)
            : null}
          {a.priority !== undefined ? priority(a.priority) : null}
        </fieldset>
      );
    }
    case "move_task": {
      const a = action as SuggestionAction<"move_task">;
      return (
        <div className="grid gap-1">
          <Label htmlFor={id("status")}>Mover para</Label>
          <select
            id={id("status")}
            name="status"
            defaultValue={value("status", a.status)}
            className={SELECT}
          >
            {TASK_STATUSES.map((st) => (
              <option key={st} value={st}>
                {STATUS_LABELS[st]}
              </option>
            ))}
          </select>
        </div>
      );
    }
    case "add_criteria": {
      const a = action as SuggestionAction<"add_criteria">;
      return field("criteria", "Critérios (um por linha)", a.criteria.join("\n"), true);
    }
    case "split_task": {
      const a = action as SuggestionAction<"split_task">;
      return (
        <fieldset className="grid gap-2">
          <legend className="text-sm font-medium">Partes</legend>
          {a.tasks.map((part, i) => (
            <div key={i} className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-2">
              <input
                type="checkbox"
                name={`keep_${i}`}
                defaultChecked={values ? values[`keep_${i}`] === "on" : true}
                aria-label={`Manter a parte ${i + 1}`}
              />
              <Input
                name={`title_${i}`}
                aria-label={`Título da parte ${i + 1}`}
                defaultValue={value(`title_${i}`, part.title)}
              />
            </div>
          ))}
        </fieldset>
      );
    }
    case "note":
      return null;
  }
}
