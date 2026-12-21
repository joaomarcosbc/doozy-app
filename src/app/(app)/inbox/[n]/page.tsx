import { notFound } from "next/navigation";
import { Suspense } from "react";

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
  const projects = await listProjects(svc);
  return (
    <TaskPanel
      key={task.id}
      task={task}
      projectLabels={[]}
      today={todayISO()}
      projects={projects.map(({ id, key, name }) => ({ id, key, name }))}
    />
  );
}
