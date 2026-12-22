import {
  Ban,
  CalendarDays,
  CheckSquare,
  GitCompareArrows,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  Link2,
} from "lucide-react";

import { CiBadge } from "@/components/tasks/ci-badge";

import { daysBetween, formatDate } from "@/lib/dates";
import type { TaskPriority } from "@/lib/domain";
import { PRIORITY_LABELS } from "@/lib/labels";
import { PR_STATE_LABELS } from "@/lib/github";
import { DIVERGENCE_LABELS, planDivergence } from "@/lib/plan";
import type { TaskCardSummary } from "@/server/services/board";

const PRIORITY_STYLES: Record<TaskPriority, string> = {
  urgent: "bg-red-500/15 text-red-700 dark:text-red-300",
  high: "bg-orange-500/15 text-orange-700 dark:text-orange-300",
  medium: "bg-yellow-500/15 text-yellow-800 dark:text-yellow-200",
  low: "bg-sky-500/15 text-sky-700 dark:text-sky-300",
  none: "",
};

/** Card summary on the board (T1.2). Pure (used by the client board too); `today` comes from the page. */
export function TaskCard({
  task,
  projectKey,
  today,
}: {
  task: TaskCardSummary;
  projectKey: string;
  today: string;
}) {
  // A finished card isn't late, whatever its date says.
  const due = task.dueDate && task.status !== "done" ? daysBetween(today, task.dueDate) : null;
  const dueLabel =
    due === null
      ? "Prazo"
      : due < 0
        ? "Atrasado, prazo"
        : due <= 3
          ? "Vence em breve, prazo"
          : "Prazo";
  const divergence = planDivergence(task);
  return (
    <article
      data-testid="task-card"
      className="grid gap-2 rounded-lg border bg-card p-3 text-sm shadow-xs"
      aria-label={`${projectKey}-${task.number}: ${task.title}`}
    >
      <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
        <span className="font-mono">
          {projectKey}-{task.number}
        </span>
        {task.priority !== "none" ? (
          <span className={`rounded px-1.5 py-0.5 font-medium ${PRIORITY_STYLES[task.priority]}`}>
            {PRIORITY_LABELS[task.priority]}
          </span>
        ) : null}
      </div>
      <p className="leading-snug font-medium break-words">{task.title}</p>
      {task.labels.length > 0 ? (
        <ul aria-label="Etiquetas" className="flex flex-wrap gap-1">
          {task.labels.map((label) => (
            <li
              key={label.id}
              className="rounded-full border px-2 py-0.5 text-xs"
              style={label.color ? { borderColor: label.color, color: label.color } : undefined}
            >
              {label.name}
            </li>
          ))}
        </ul>
      ) : null}
      {task.blocked ||
      task.dueDate ||
      task.checklist.total > 0 ||
      task.openDependencies > 0 ||
      task.pr ||
      divergence ||
      task.planRemoved ? (
        <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
          {divergence ? (
            <span className="inline-flex items-center gap-1 font-medium text-violet-700 dark:text-violet-300">
              <GitCompareArrows aria-hidden className="size-3.5" />
              {DIVERGENCE_LABELS[divergence]}
            </span>
          ) : null}
          {task.planRemoved ? <span className="italic">Removida do plano</span> : null}
          {task.pr ? (
            <span className="inline-flex items-center gap-1">
              {task.pr.state === "merged" ? (
                <GitMerge aria-hidden className="size-3.5 text-violet-600 dark:text-violet-300" />
              ) : task.pr.state === "closed" ? (
                <GitPullRequestClosed aria-hidden className="size-3.5" />
              ) : (
                <GitPullRequest
                  aria-hidden
                  className="size-3.5 text-emerald-600 dark:text-emerald-300"
                />
              )}
              <span className="sr-only">PR {PR_STATE_LABELS[task.pr.state ?? "open"] ?? ""}</span>#
              {task.pr.number}
              {task.pr.ci ? <CiBadge ci={task.pr.ci} compact /> : null}
            </span>
          ) : null}
          {task.openDependencies > 0 ? (
            <span className="inline-flex items-center gap-1 font-medium text-orange-700 dark:text-orange-300">
              <Link2 aria-hidden className="size-3.5" />
              {task.openDependencies === 1
                ? "Depende de 1 aberta"
                : `Depende de ${task.openDependencies} abertas`}
            </span>
          ) : null}
          {task.blocked ? (
            <span className="inline-flex items-center gap-1 font-medium text-destructive">
              <Ban aria-hidden className="size-3.5" />
              Bloqueado
            </span>
          ) : null}
          {task.dueDate ? (
            <span
              className={`inline-flex items-center gap-1 ${due === null ? "" : due < 0 ? "font-medium text-destructive" : due <= 3 ? "text-orange-700 dark:text-orange-300" : ""}`}
            >
              <CalendarDays aria-hidden className="size-3.5" />
              <span className="sr-only">{dueLabel}</span>
              {formatDate(task.dueDate, today)}
            </span>
          ) : null}
          {task.checklist.total > 0 ? (
            <span className="inline-flex items-center gap-1 tabular-nums">
              <CheckSquare aria-hidden className="size-3.5" />
              <span className="sr-only">Checklist</span>
              {task.checklist.done}/{task.checklist.total}
            </span>
          ) : null}
        </div>
      ) : null}
    </article>
  );
}
