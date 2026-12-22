import { notFound, redirect } from "next/navigation";
import { Suspense } from "react";

import { loadCardExtras } from "@/components/tasks/card-extras";
import { TaskPanel } from "@/components/tasks/task-panel";
import { buildAgentPrompt } from "@/lib/agent-prompt";
import { QUESTION_STATE_LABELS } from "@/lib/labels";
import { todayISO } from "@/lib/dates";
import { userServiceContext } from "@/server/auth/service-context";
import { DomainError } from "@/server/services/errors";
import { getTaskPlanContext } from "@/server/services/task-plan";
import { getTask, listLabels } from "@/server/services/tasks";

/** The card's detail panel over the board (RF-08). Shareable URL: /projects/KEY/tasks/N. */
export default function TaskPage({ params }: PageProps<"/projects/[key]/tasks/[n]">) {
  return (
    <Suspense>
      <Task params={params} />
    </Suspense>
  );
}

async function Task({ params }: Pick<PageProps<"/projects/[key]/tasks/[n]">, "params">) {
  const { key, n } = await params;
  const svc = await userServiceContext();
  let task;
  try {
    task = await getTask(svc, `${safeDecode(key)}-${n}`);
  } catch (error) {
    if (error instanceof DomainError && error.code === "not_found") notFound();
    throw error;
  }
  // An old or lowercase key: show the card under the current one.
  if (task.project && (task.project.key !== key || String(task.number) !== n)) {
    redirect(`/projects/${task.project.key}/tasks/${task.number}`);
  }
  const today = todayISO();
  const [labels, extras, plan] = await Promise.all([
    task.project ? listLabels(svc, task.project.id) : [],
    loadCardExtras(svc, task.id, today),
    getTaskPlanContext(svc, task),
  ]);
  const states = new Map(plan.questions.map((q) => [q.ref, q.state]));
  const agentPrompt = task.project
    ? buildAgentPrompt({
        ...task,
        project: task.project,
        brain: plan.brain,
        questionState: (ref) => {
          const state = states.get(ref);
          return state ? QUESTION_STATE_LABELS[state].toLowerCase() : undefined;
        },
      })
    : undefined;
  // Keyed by card, not version: a conflict re-read keeps the panel and its warning, while
  // uncontrolled fields re-key on the values they show.
  return (
    <TaskPanel
      key={task.id}
      task={task}
      projectLabels={labels.map((l) => l.name)}
      today={today}
      comments={extras.comments}
      history={extras.history}
      plan={plan}
      agentPrompt={agentPrompt}
    />
  );
}

/** A malformed %-escape in the URL is a missing page, not a crash. */
function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    notFound();
  }
}
