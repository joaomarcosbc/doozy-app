import { notFound, redirect } from "next/navigation";
import { Suspense } from "react";

import { SessionTimeline } from "@/components/sessions/session-timeline";
import { loadCardExtras } from "@/components/tasks/card-extras";
import { TaskPanel } from "@/components/tasks/task-panel";
import { AI_ACTION_BLOCK_MESSAGES, type AiActionBlock } from "@/lib/ai-actions";
import { todayISO } from "@/lib/dates";
import { aiStatus } from "@/server/ai";
import { cardAiActionsBlock } from "@/server/services/ai-actions";
import { userServiceContext } from "@/server/auth/service-context";
import { listAgentSessions } from "@/server/services/agent-sessions";
import { DomainError } from "@/server/services/errors";
import { getReviewPanel } from "@/server/services/pr-reviews";
import { agentPromptFor, getTaskPlanContext } from "@/server/services/task-plan";
import { getTask, listLabels } from "@/server/services/tasks";

/** "Revisar critérios" waits for the model (T3.6): the panel's Server Actions get this long. */
export const maxDuration = 300;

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
  const [labels, extras, plan, aiBlocks, reviewPanel, sessions] = await Promise.all([
    task.project ? listLabels(svc, task.project.id) : [],
    loadCardExtras(svc, task.id, today),
    getTaskPlanContext(svc, task),
    cardAiActionsBlock(svc, aiStatus(), task),
    getReviewPanel(svc, task.id),
    listAgentSessions(svc, { task: task.id }),
  ]);
  const message = (block: AiActionBlock | null) => (block ? AI_ACTION_BLOCK_MESSAGES[block] : null);
  const agentPrompt = task.project
    ? agentPromptFor({ ...task, project: task.project }, plan)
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
      ai={{ split: message(aiBlocks.split), criteria: message(aiBlocks.criteria) }}
      review={{
        blocker: reviewPanel.blocker,
        reviews: reviewPanel.reviews.map((r) => ({
          id: r.id,
          repo: r.repo,
          prNumber: r.prNumber,
          headSha: r.headSha,
          status: r.status,
          error: r.error,
          verdicts: r.result?.criteria.map((c) => c.verdict) ?? [],
          at: r.finishedAt ?? r.createdAt,
        })),
      }}
      agentSessions={
        sessions.sessions.length > 0 ? (
          <ul className="grid grid-cols-[minmax(0,1fr)] gap-3">
            {sessions.sessions.map((s) => (
              <li key={s.agent.id}>
                <SessionTimeline session={s} />
              </li>
            ))}
          </ul>
        ) : null
      }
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
