"use client";

import { Check, Circle, ExternalLink, TriangleAlert } from "lucide-react";
import Link from "next/link";
import { useId } from "react";

import { MarkdownView } from "@/components/markdown";
import { Badge } from "@/components/ui/badge";
import { formatDate } from "@/lib/dates";
import { QUESTION_STATE_LABELS } from "@/lib/labels";
import { brainFileUrl, planDivergence, questionHref, questionRefs } from "@/lib/plan";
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
  const questions = new Map(plan.questions.map((q) => [q.ref, q]));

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
                <div className="grid min-w-0 flex-1 gap-1.5">
                  <MarkdownView className="min-w-0">{p}</MarkdownView>
                  <PendencyQuestions
                    refs={questionRefs(p)}
                    questions={questions}
                    projectKey={task.project?.key ?? null}
                  />
                </div>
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
    </section>
  );
}

const STATE_STYLES = {
  open: "border-orange-500/50 text-orange-800 dark:text-orange-200",
  partial: "border-amber-500/50 text-amber-800 dark:text-amber-200",
  answered: "border-emerald-500/50 text-emerald-800 dark:text-emerald-200",
} as const;

/** The state of each brain question a pendency cites (PRD 5.10), linking to it. */
function PendencyQuestions({
  refs,
  questions,
  projectKey,
}: {
  refs: string[];
  questions: Map<string, TaskPlanContext["questions"][number]>;
  projectKey: string | null;
}) {
  const known = refs.filter((r) => questions.has(r));
  if (known.length === 0) return null;
  return (
    <ul className="flex flex-wrap gap-1.5" aria-label="Perguntas citadas">
      {known.map((ref) => {
        const q = questions.get(ref)!;
        const label = `${ref}: ${QUESTION_STATE_LABELS[q.state].toLowerCase()}`;
        return (
          <li key={ref}>
            <Badge variant="outline" className={STATE_STYLES[q.state]} title={q.questionMd}>
              {projectKey ? (
                <Link href={questionHref(projectKey, ref, q.state)}>{label}</Link>
              ) : (
                label
              )}
            </Badge>
          </li>
        );
      })}
    </ul>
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
