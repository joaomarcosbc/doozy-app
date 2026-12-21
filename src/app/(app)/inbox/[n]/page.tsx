import { notFound } from "next/navigation";
import { Suspense } from "react";

import { loadCardExtras } from "@/components/tasks/card-extras";
import { TaskPanel } from "@/components/tasks/task-panel";
import { todayISO } from "@/lib/dates";
import { userServiceContext } from "@/server/auth/service-context";
import { DomainError } from "@/server/services/errors";
import { listProjects } from "@/server/services/projects";
import { getTask } from "@/server/services/tasks";

/** An Inbox card's panel: /inbox/N (INBOX-N). Once triaged, it lives on its project's board. */
export default function InboxTaskPage({ params }: PageProps<"/inbox/[n]">) {
  return (
    <Suspense>
      <Task params={params} />
    </Suspense>
  );
}

async function Task({ params }: Pick<PageProps<"/inbox/[n]">, "params">) {
  const { n } = await params;
  if (!/^\d+$/.test(n)) notFound();
  const svc = await userServiceContext();
  let task;
  try {
    task = await getTask(svc, `INBOX-${n}`);
  } catch (error) {
    if (error instanceof DomainError && error.code === "not_found") notFound();
    throw error;
  }
  const today = todayISO();
  const [projects, extras] = await Promise.all([
    listProjects(svc),
    loadCardExtras(svc, task.id, today),
  ]);
  return (
    <TaskPanel
      key={task.id}
      task={task}
      projectLabels={[]}
      today={today}
      comments={extras.comments}
      history={extras.history}
      projects={projects.map(({ id, key, name }) => ({ id, key, name }))}
    />
  );
}
