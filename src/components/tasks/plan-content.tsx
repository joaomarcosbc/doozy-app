"use client";

import { Check, Circle, ExternalLink, TriangleAlert } from "lucide-react";
import Link from "next/link";
import { useId } from "react";

import { MarkdownView } from "@/components/markdown";
import { Badge } from "@/components/ui/badge";
import { formatDate } from "@/lib/dates";
import { STATUS_LABELS } from "@/lib/labels";
import { brainFileUrl, planDivergence } from "@/lib/plan";
import type { TaskPlanContext } from "@/server/services/task-plan";
import type { TaskDetail } from "@/server/services/tasks";

/**
 * A plan card's content (T2.5, PRD 5.9): read-only, because the brain owns it (ADR-0003). Changing
 * it means editing the plan and reimporting; the link goes to the file on GitHub when it lives there.
 */
export function PlanContent({
  task,
  plan,
  today,
}: {
  task: TaskDetail;
  plan: TaskPlanContext;
  today: string;
}) {
  const uid = useId();
  const removed = task.planRemovedAt !== null;
  const diverges = planDivergence({ ...task, planRemoved: removed }) !== null;
  const url = brainFileUrl({
    brainSource: plan.brain.source,
    brainRepo: plan.brain.repo,
    planPath: plan.brain.planPath,
  });
  const criteria = task.planCriteria ?? [];
  const pendencies = task.planPendencies ?? [];

  return (
    <section
      aria-labelledby={`${uid}-plan`}
      className="grid grid-cols-[minmax(0,1fr)] gap-4 rounded-lg border bg-muted/20 p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id={`${uid}-plan`} className="text-sm font-medium">
          Do plano <span className="font-mono text-muted-foreground">{task.planRef}</span>
        </h3>
        <EditInBrain url={url} path={plan.brain.planPath} />
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {plan.epic ? (
          <Badge variant="secondary" className="max-w-full shrink" title={plan.epic.title}>
            <span className="truncate">{plan.epic.title}</span>
          </Badge>
        ) : null}
        {task.planDone ? (
          <Badge variant="outline">
            Feita no plano{task.planDoneAt ? ` · ${formatDate(task.planDoneAt, today)}` : ""}
          </Badge>
        ) : null}
        {removed ? <Badge variant="outline">Removida do plano</Badge> : null}
        {diverges ? (
          <Badge className="bg-violet-500/15 text-violet-800 dark:text-violet-200">
            Divergente
          </Badge>
        ) : null}
      </div>

      <PlanBlock title="Prompt">
        {task.planPrompt ? (
          <MarkdownView className="text-sm">{task.planPrompt}</MarkdownView>
        ) : (
          <p className="text-sm text-muted-foreground">Sem prompt no plano.</p>
        )}
      </PlanBlock>

      {criteria.length > 0 ? (
        <PlanBlock
          title="Critérios de aceite"
          hint="Estado no plano. O checklist do Doozy é outro."
        >
          <ul className="grid gap-1.5 text-sm" aria-label="Critérios de aceite do plano">
            {criteria.map((c, i) => (
              <li key={i} className="flex items-start gap-2">
                {c.done ? (
                  <Check
                    aria-label="Cumprido"
                    className="mt-0.5 size-4 shrink-0 text-emerald-600"
                  />
                ) : (
                  <Circle
                    aria-label="Em aberto"
                    className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                  />
                )}
                <MarkdownView className="min-w-0 flex-1">{c.text}</MarkdownView>
              </li>
            ))}
          </ul>
        </PlanBlock>
      ) : null}

      {pendencies.length > 0 ? (
        <PlanBlock title="Pendências">
          <ul className="grid gap-2 text-sm">
            {pendencies.map((p, i) => (
              <li
                key={i}
                className="flex items-start gap-2 rounded-md border border-orange-500/40 bg-orange-500/5 p-2"
              >
                <TriangleAlert
                  aria-hidden
                  className="mt-0.5 size-4 shrink-0 text-orange-600 dark:text-orange-300"
                />
                <MarkdownView className="min-w-0 flex-1">{p}</MarkdownView>
              </li>
            ))}
          </ul>
        </PlanBlock>
      ) : null}

      {task.planNotes ? (
        <PlanBlock title="Notas do plano">
          <MarkdownView className="text-sm">{task.planNotes}</MarkdownView>
        </PlanBlock>
      ) : null}

      {plan.dependencies.length > 0 ? (
        <PlanBlock title="Depende de">
          <ul className="grid gap-1 text-sm">
            {plan.dependencies.map((d) => (
              <li key={d.id} className="flex min-w-0 items-baseline gap-2">
                {d.projectKey && d.number !== null ? (
                  <Link
                    href={`/projects/${d.projectKey}/tasks/${d.number}`}
                    scroll={false}
                    className="min-w-0 truncate underline-offset-4 hover:underline"
                  >
                    <span className="font-mono text-muted-foreground">{d.ref}</span> {d.title}
                  </Link>
                ) : (
                  <span className="min-w-0 truncate">{d.title}</span>
                )}
                <span
                  className={`shrink-0 text-xs ${d.status === "done" ? "text-emerald-700 dark:text-emerald-300" : "text-muted-foreground"}`}
                >
                  {STATUS_LABELS[d.status]}
                </span>
              </li>
            ))}
          </ul>
        </PlanBlock>
      ) : null}
    </section>
  );
}

function PlanBlock({
  title,
  hint,
  children,
}: {
  title: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-1.5">
      <h4 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">{title}</h4>
      {hint ? <p className="-mt-1 text-xs text-muted-foreground">{hint}</p> : null}
      {children}
    </div>
  );
}

/** "Editar no brain": the plan text can't be changed here, only in the brain. */
function EditInBrain({ url, path }: { url: string | null; path: string | null }) {
  if (url) {
    return (
      <a
        href={url}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex items-center gap-1 text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
      >
        Editar no brain
        <ExternalLink aria-hidden className="size-3" />
      </a>
    );
  }
  return (
    <span className="text-xs text-muted-foreground">
      Editar no brain
      {path ? (
        <>
          {" "}
          (<code>{path}</code>)
        </>
      ) : null}
    </span>
  );
}
