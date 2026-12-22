import { eq } from "drizzle-orm";

import type { BrainSource, QuestionState } from "@/lib/domain";
import { epics, projects } from "@/server/db/schema";

import { questionsCitedBy } from "./brain-content";
import type { ServiceContext } from "./context";

/** What the card panel shows around a card's plan content (T2.5): its phase and its brain. */
export type TaskPlanContext = {
  epic: { planRef: string; title: string } | null;
  brain: {
    source: BrainSource | null;
    repo: string | null;
    planPath: string | null;
    localPath: string | null;
  };
  /** The brain questions the card's pendencies cite (`P3`), as last imported (T2.7). */
  questions: Array<{ ref: string; state: QuestionState; questionMd: string }>;
};

/** Read-only; a card in the Inbox has no project, so no brain and no plan. */
export async function getTaskPlanContext(
  svc: ServiceContext,
  task: {
    id: string;
    projectId: string | null;
    epicId: string | null;
    planPendencies?: string[] | null;
  },
): Promise<TaskPlanContext> {
  // One query at a time: inside a transaction they share one connection.
  const project = task.projectId
    ? (
        await svc.db
          .select({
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
  const questions = await questionsCitedBy(svc, {
    projectId: task.projectId,
    planPendencies: task.planPendencies ?? null,
  });
  return {
    questions,
    epic: epic ?? null,
    brain: {
      source: project?.source ?? null,
      repo: project?.repo ?? null,
      planPath: project?.planPath ?? null,
      localPath: project?.localPath ?? null,
    },
  };
}
