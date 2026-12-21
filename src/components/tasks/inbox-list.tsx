"use client";

import { Ban, CalendarDays } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useId, useState, useTransition } from "react";

import { triageTaskAction, triageTasksAction } from "@/app/(app)/task-actions";
import type { CaptureProject } from "@/components/tasks/quick-capture";
import { Button } from "@/components/ui/button";
import { daysBetween, formatDate } from "@/lib/dates";
import { PRIORITY_LABELS } from "@/lib/labels";
import type { InboxItem } from "@/server/services/tasks";

const selectClass =
  "h-8 min-w-0 flex-1 rounded-lg border border-input bg-transparent px-2 text-sm disabled:opacity-50 sm:max-w-56 sm:flex-none dark:bg-input/30";

function ProjectSelect({
  id,
  label,
  value,
  onChange,
  projects,
  disabled,
}: {
  id?: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  projects: CaptureProject[];
  disabled?: boolean;
}) {
  return (
    <select
      id={id}
      aria-label={label}
      className={selectClass}
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
    >
      <option value="">Projeto…</option>
      {projects.map((p) => (
        <option key={p.id} value={p.id}>
          {p.key} · {p.name}
        </option>
      ))}
    </select>
  );
}

/** The Inbox with triage (RF-11): one card at a time, or the selected ones to one project. */
export function InboxList({
  items,
  projects,
  today,
}: {
  items: InboxItem[];
  projects: CaptureProject[];
  today: string;
}) {
  const router = useRouter();
  const uid = useId();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [batchProject, setBatchProject] = useState("");
  const [perCard, setPerCard] = useState<Record<string, string>>({});
  const [message, setMessage] = useState<{ text: string; error: boolean }>();
  const [pending, startTransition] = useTransition();
  // The list stays mounted when you leave: an old confirmation shouldn't greet you on return.
  useEffect(() => {
    if (!message || message.error) return;
    const timer = setTimeout(() => setMessage(undefined), 6000);
    return () => clearTimeout(timer);
  }, [message]);

  // Selection only of cards still listed (others were triaged meanwhile).
  const visible = new Set(items.map((i) => i.id));
  const chosen = [...selected].filter((id) => visible.has(id));
  const projectName = (id: string) => projects.find((p) => p.id === id)?.key ?? "";

  const triage = (ids: string[], projectId: string, one?: InboxItem) =>
    startTransition(async () => {
      const result = one
        ? await triageTaskAction(one.id, one.version, projectId)
        : await triageTasksAction(ids, projectId);
      if (result.ok) {
        setSelected((s) => new Set([...s].filter((id) => !ids.includes(id))));
        setMessage({
          text:
            ids.length === 1
              ? `${one?.ref ?? "Cartão"} foi para ${projectName(projectId)}${"ref" in result && result.ref ? ` como ${result.ref}` : ""}.`
              : `${ids.length} cartões foram para ${projectName(projectId)}.`,
          error: false,
        });
      } else {
        setMessage({ text: result.message ?? "Não foi possível mover.", error: true });
        router.refresh();
      }
    });

  if (items.length === 0) {
    return (
      <div className="grid gap-2">
        {message ? <p role="status">{message.text}</p> : null}
        <p className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">
          Inbox vazia.
        </p>
      </div>
    );
  }

  const allChosen = chosen.length === items.length;
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-3">
      <div
        role="group"
        aria-label="Triagem em lote"
        className="flex flex-wrap items-center gap-2 rounded-lg border p-2 text-sm"
      >
        <label className="flex items-center gap-2 px-1">
          <input
            type="checkbox"
            className="size-4"
            checked={allChosen}
            onChange={() => setSelected(allChosen ? new Set() : new Set(items.map((i) => i.id)))}
          />
          Selecionar todos
        </label>
        <span className="text-muted-foreground tabular-nums" aria-live="polite">
          {chosen.length} selecionado{chosen.length === 1 ? "" : "s"}
        </span>
        <div className="flex w-full items-center gap-2 sm:ml-auto sm:w-auto">
          <ProjectSelect
            id={`${uid}-batch`}
            label="Projeto dos selecionados"
            value={batchProject}
            onChange={setBatchProject}
            projects={projects}
            disabled={pending}
          />
          <Button
            size="sm"
            disabled={pending || chosen.length === 0 || !batchProject}
            onClick={() => triage(chosen, batchProject)}
          >
            Mover selecionados
          </Button>
        </div>
      </div>

      {message ? (
        <p
          role={message.error ? "alert" : "status"}
          className={message.error ? "text-sm text-destructive" : "text-sm"}
        >
          {message.text}
        </p>
      ) : null}

      <ul aria-label="Cartões da Inbox" className="grid grid-cols-[minmax(0,1fr)] gap-2">
        {items.map((item) => {
          const due = item.dueDate ? daysBetween(today, item.dueDate) : null;
          const target = perCard[item.id] ?? "";
          return (
            <li
              key={item.id}
              aria-label={`${item.ref}: ${item.title}`}
              className="flex flex-wrap items-center gap-3 rounded-lg border bg-card p-3 text-sm"
            >
              <input
                type="checkbox"
                className="size-4"
                aria-label={`Selecionar ${item.ref}`}
                checked={selected.has(item.id)}
                onChange={(e) =>
                  setSelected((s) => {
                    const next = new Set(s);
                    if (e.target.checked) next.add(item.id);
                    else next.delete(item.id);
                    return next;
                  })
                }
              />
              <Link
                href={`/inbox/${item.inboxNumber}`}
                scroll={false}
                className="flex min-w-0 flex-1 items-center gap-2 hover:underline"
              >
                <span className="font-mono text-xs text-muted-foreground">{item.ref}</span>
                <span className="truncate font-medium">{item.title}</span>
              </Link>
              <span className="flex items-center gap-2 text-xs text-muted-foreground">
                {item.priority !== "none" ? <span>{PRIORITY_LABELS[item.priority]}</span> : null}
                {item.blocked ? (
                  <span className="inline-flex items-center gap-1 text-destructive">
                    <Ban aria-hidden className="size-3" /> Bloqueado
                  </span>
                ) : null}
                {item.dueDate ? (
                  <span
                    className={`inline-flex items-center gap-1 ${due !== null && due < 0 ? "text-destructive" : ""}`}
                  >
                    <CalendarDays aria-hidden className="size-3" />
                    {formatDate(item.dueDate, today)}
                  </span>
                ) : null}
              </span>
              <span className="flex w-full items-center gap-2 sm:w-auto">
                <ProjectSelect
                  label={`Projeto para ${item.ref}`}
                  value={target}
                  onChange={(v) => setPerCard((m) => ({ ...m, [item.id]: v }))}
                  projects={projects}
                  disabled={pending}
                />
                <Button
                  size="sm"
                  variant="outline"
                  disabled={pending || !target}
                  aria-label={`Mover ${item.ref}`}
                  onClick={() => triage([item.id], target, item)}
                >
                  Mover
                </Button>
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
