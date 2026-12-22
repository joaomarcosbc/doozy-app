import { asc, eq } from "drizzle-orm";

import type { BrainSource, TaskStatus } from "@/lib/domain";
import { epics, projects, taskDependencies, tasks } from "@/server/db/schema";

import type { ServiceContext } from "./context";
import { formatTaskRef } from "./tasks";

/** What the card panel shows around a card's plan content (T2.5). */
export type TaskPlanContext = {
  epic: { planRef: string; title: string } | null;
  /** "Depende de": the cards this one waits on, plan and manual. */
  dependencies: Array<{
    id: string;
    ref: string;
    number: number | null;
    /** The dependency's own project (a manual one may live elsewhere). */
    projectKey: string | null;
    title: string;
    status: TaskStatus;
    planRef: string | null;
    source: "plan" | "manual";
  }>;
  brain: {
    source: BrainSource | null;
    repo: string | null;
    planPath: string | null;
    localPath: string | null;
  };
};

/** Read-only; a card in the Inbox has no project, so no brain and no plan. */
export async function getTaskPlanContext(
  svc: ServiceContext,
  task: { id: string; projectId: string | null; epicId: string | null },
): Promise<TaskPlanContext> {
  // One query at a time: inside a transaction they share one connection.
  const project = task.projectId
    ? (
        await svc.db
          .select({
            key: projects.key,
            source: projects.brainSource,
            repo: projects.brainRepo,
            planPath: projects.planPath,
            localPath: projects.brainLocalPath,
          })
          .from(projects)
          .where(eq(projects.id, task.projectId))
      )[0]
    : undefined;
  const epic = task.epicId
    ? (
        await svc.db
          .select({ planRef: epics.planRef, title: epics.title })
          .from(epics)
          .where(eq(epics.id, task.epicId))
      )[0]
    : undefined;
  const deps = await svc.db
    .select({
      id: tasks.id,
      number: tasks.number,
      inboxNumber: tasks.inboxNumber,
      title: tasks.title,
      status: tasks.status,
      planRef: tasks.planRef,
      source: taskDependencies.source,
      projectKey: projects.key,
    })
    .from(taskDependencies)
    .innerJoin(tasks, eq(tasks.id, taskDependencies.dependsOnTaskId))
    .leftJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(taskDependencies.taskId, task.id))
    .orderBy(asc(tasks.number));
  return {
    epic: epic ?? null,
    dependencies: deps.map((d) => ({
      id: d.id,
      ref: formatTaskRef(d, d.projectKey),
      number: d.number,
      projectKey: d.projectKey,
      title: d.title,
      status: d.status,
      planRef: d.planRef,
      source: d.source,
    })),
    brain: {
      source: project?.source ?? null,
      repo: project?.repo ?? null,
      planPath: project?.planPath ?? null,
      localPath: project?.localPath ?? null,
    },
  };
}
