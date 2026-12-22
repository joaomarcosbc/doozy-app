import { eq } from "drizzle-orm";

import { buildAgentPrompt } from "@/lib/agent-prompt";
import type { BrainSource, QuestionState } from "@/lib/domain";
import { QUESTION_STATE_LABELS } from "@/lib/labels";
import { epics, projects } from "@/server/db/schema";

import { questionsCitedBy } from "./brain-content";
import type { ServiceContext } from "./context";
import { validationFailed } from "./errors";
import { getTask, type TaskDetail } from "./tasks";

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

/**
 * The agent prompt (PRD 5.13) of a project card, from its plan context: the card page's "Copiar
 * prompt para agente" and `get_task_prompt` both use this, so they give the same text.
 */
export function agentPromptFor(
  task: TaskDetail & { project: NonNullable<TaskDetail["project"]> },
  plan: TaskPlanContext,
): string {
  const states = new Map(plan.questions.map((q) => [q.ref, q.state]));
  return buildAgentPrompt({
    ...task,
    brain: plan.brain,
    questionState: (ref) => {
      const state = states.get(ref);
      return state ? QUESTION_STATE_LABELS[state].toLowerCase() : undefined;
    },
  });
}

/** `get_task_prompt` (T2.10): the card's agent prompt. An Inbox card has none. */
export async function getTaskPrompt(
  svc: ServiceContext,
  ref: string,
): Promise<{ task: TaskDetail; prompt: string }> {
  const task = await getTask(svc, ref);
  const { project } = task;
  if (!project) {
    throw validationFailed([
      { path: ["ref"], message: "An Inbox card has no prompt; triage it first" },
    ]);
  }
  const plan = await getTaskPlanContext(svc, task);
  return { task, prompt: agentPromptFor({ ...task, project }, plan) };
}
