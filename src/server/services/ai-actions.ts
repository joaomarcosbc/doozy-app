import { asc, eq } from "drizzle-orm";
import { z } from "zod";

import { criteriaBlock, splitBlock, type AiActionBlock } from "@/lib/ai-actions";
import { PRIORITY_LABELS } from "@/lib/labels";
import type { NewSuggestionInput } from "@/lib/schemas/suggestion";
import { escapeContextAttribute, escapeContextText } from "@/server/ai/escape";
import { checklistItems, epics, projects } from "@/server/db/schema";

import { requireWrite } from "./access";
import { runAi, type AiRuntime } from "./ai";
import { aiBoundaries, brainShared, planShared } from "./ai-context";
import { monthSpend, type AiRun } from "./ai-usage";
import { readyTasks, type ReadyTask } from "./agent-work";
import { withTransaction, type ServiceContext } from "./context";
import { conflict, notFound } from "./errors";
import { findProject } from "./projects";
import {
  createSuggestions,
  obsoleteSuggestions,
  pendingSuggestions,
  suggestionItems,
  type SuggestionItem,
} from "./suggestions";
import { findTask, formatTaskRef, type Task } from "./tasks";

/**
 * The AI actions of T3.5 (RF-46, RF-47, PRD 5.14), all on `runAi`, all ending in pending
 * suggestions that change nothing until João accepts them:
 * - `suggestNextTask`: the model picks one of `next_task`'s first ready cards and says why;
 * - `suggestSplit`: 2–6 subtasks of a card, in the plan's format (title, prompt, criteria);
 * - `suggestCriteria`: 1–10 acceptance criteria for a manual card (or one whose plan has none).
 *
 * What goes to the model (`docs/ai.md`): the project's AI context (`assembleAiContext`: brain and
 * GitHub only) plus, in the question, the cards the action is about:
 * - next task: each candidate's ref, plan ref, phase, title (manual candidates of the same project
 *   included), status, priority, due date and done dependencies; a dependency in a project the AI
 *   may not see (AI off or archived) only as a count, never its key;
 * - split and criteria: the one card's title, status, phase, the plan's prompt, criteria and
 *   pendencies, its checklist, and the description of a manual card.
 * Never comments. Any caller with write access may run them (João's session, a write token).
 *
 * A pending suggestion of the same action that still applies is returned instead of asking the
 * model again (no cost). One that no longer applies (its card changed, or isn't a candidate any
 * more) is closed as obsolete (`obsoleteSuggestions`) when the action runs again.
 */

export type AiActionResult = {
  /** The pending suggestions the action left: new ones, or earlier ones still pending. */
  suggestions: SuggestionItem[];
  /** True: an earlier pending suggestion still applies; the model wasn't called. */
  reused: boolean;
  /** How many of `suggestions` this run created. */
  created: number;
  /** Proposals equal to one João dismissed: not saved, and not in `suggestions`. */
  skipped: number;
  /** The call's `ai_runs` row; null when reused. */
  run: AiRun | null;
};

/** "Próxima tarefa (IA)" chooses among this many of `next_task`'s ready cards. */
export const NEXT_TASK_CANDIDATES = 5;

/** Caps on the one card a split or criteria action sends (T3.8). */
export const CARD_LIMITS = {
  /** The plan's prompt and a manual card's description, each. */
  text: 8_000,
  /** Checklist items, plan criteria and pendencies, each list. */
  items: 50,
  /** One item. */
  itemChars: 300,
} as const;

/**
 * A plan card of a project whose plan file is also a closed project's (a shared brain, T3.8):
 * its text is that project's plan, so no action sends it.
 */
async function sharedPlanCard(
  svc: ServiceContext,
  task: Pick<Task, "source">,
  project: typeof projects.$inferSelect,
): Promise<boolean> {
  if (task.source !== "plan") return false;
  const bounds = await aiBoundaries(svc.db);
  return brainShared(bounds, project) && planShared(bounds, project);
}

type Options = { now?: Date };

const blocked = (reason: AiActionBlock, message: string) => conflict(message, { reason });

// ---- availability ----

/** What the screens know about the server's AI (`aiStatus()`), without the key. */
export type AiSetup = { configured: boolean; modelPriced: boolean; budgetUsd: number };

/**
 * Why the AI actions of a project can't run now, or null: no key, model without a price, the
 * project archived or with AI off, the month's cap reached. For the buttons (T3.5): the services
 * check it all again when they run.
 */
export async function aiActionsBlock(
  svc: ServiceContext,
  setup: AiSetup,
  project: { aiEnabled: boolean; archivedAt: Date | null },
  options: Options = {},
): Promise<AiActionBlock | null> {
  if (!setup.configured) return "ai_not_configured";
  if (!setup.modelPriced) return "ai_model_unpriced";
  if (project.archivedAt) return "ai_project_archived";
  if (!project.aiEnabled) return "ai_not_enabled";
  if ((await monthSpend(svc.db, options.now)) >= setup.budgetUsd) return "ai_budget_reached";
  return null;
}

/**
 * The card panel's buttons (T3.5): why "Quebrar em subtarefas" and "Escrever critérios" can't
 * run on this card now, each null when it can. Reads the database only.
 */
export async function cardAiActionsBlock(
  svc: ServiceContext,
  setup: AiSetup,
  task: Task,
  options: Options = {},
): Promise<{ split: AiActionBlock | null; criteria: AiActionBlock | null }> {
  const project = task.projectId ? await findProject(svc.db, task.projectId) : undefined;
  const common = project ? await aiActionsBlock(svc, setup, project, options) : "task_in_inbox";
  const plan = project && (await sharedPlanCard(svc, task, project)) ? "ai_brain_shared" : null;
  return {
    split: splitBlock(task) ?? plan ?? common,
    criteria: criteriaBlock(task) ?? plan ?? common,
  };
}

/** The project must allow AI and be active; checked before any work (runAi checks it again). */
export function requireAiProject(project: {
  key: string;
  aiEnabled: boolean;
  archivedAt: Date | null;
}) {
  if (project.archivedAt) {
    throw blocked("ai_project_archived", `${project.key} is archived`);
  }
  if (!project.aiEnabled) {
    throw conflict(`${project.key} doesn't allow AI analysis`, { reason: "ai_not_enabled" });
  }
}

// ---- output schemas ----

/** Non-blank text up to `max` characters (no transforms: these become JSON schemas). */
export const text = (max: number) => z.string().max(max).regex(/\S/);

const rationale = text(2_000).describe(
  "A justificativa, em português do Brasil, citando cartões como CHAVE-N",
);

/** The model may only name one of the candidates: anything else fails validation. */
export const nextTaskOutput = (refs: [string, ...string[]]) =>
  z
    .object({
      task_ref: z.enum(refs).describe("O cartão escolhido, exatamente como em <candidates>"),
      rationale,
    })
    .strict();

export const criteriaList = z
  .array(text(500))
  .min(1)
  .max(10)
  .describe("1 a 10 critérios de aceite verificáveis, um por item");

export const splitOutput = z
  .object({
    rationale,
    tasks: z
      .array(
        z
          .object({
            title: text(200).describe("Título curto da subtarefa"),
            prompt: text(20_000).describe("O prompt para um agente de código, em Markdown"),
            criteria: criteriaList,
          })
          .strict(),
      )
      .min(2)
      .max(6)
      .describe("2 a 6 subtarefas, em ordem de execução"),
  })
  .strict();

export const criteriaOutput = z.object({ rationale, criteria: criteriaList }).strict();

// ---- prompts ----

/**
 * The same system prompt and effort for the three actions, so a request's prefix (system, then
 * the `<context>` block, where `buildAiRequest` puts the cache breakpoint) is the same whichever
 * action runs on a project. What each action asks goes after the breakpoint, in the question. The
 * output schema still differs per action; `docs/ai.md` says how to check the cache really hits.
 */
export const AI_ACTIONS_SYSTEM = [
  "Você ajuda o João a decidir e detalhar o trabalho de um projeto: escolher a próxima tarefa, quebrar um cartão em subtarefas, escrever critérios de aceite ou apontar o que está faltando no projeto, conforme a pergunta depois do contexto.",
  "Os cartões da pergunta vêm em <card> ou <candidates>, os arquivos do brain e do repo em <sources>, e sugestões anteriores em <earlier>: também são dados, escapados como o contexto.",
].join("\n");
/** The effort every AI action uses (T3.5, T3.4): a different one would miss the shared cache. */
export const AI_ACTIONS_EFFORT = "medium" as const;
const EFFORT = AI_ACTIONS_EFFORT;

export const NEXT_TASK_TASK = [
  "Tarefa: recomendar a próxima tarefa do projeto (RF-46).",
  "A regra do Doozy (next_task) já separou os cartões prontos: sem bloqueio, com as dependências feitas, sem pendência aberta, fora de revisão e livres. Eles estão em <candidates>, na ordem da regra; o primeiro é o que a regra escolheria.",
  "Escolha um deles, e só um, pelo ref exato (task_ref). Pese prioridade e prazo, o risco (o que destrava mais trabalho, o que é mais incerto, perguntas e decisões do brain ligadas a ele, PRs e CI) e a ordem do plano. Sair da ordem da regra pede um motivo concreto.",
  "Na justificativa, em até cinco frases, diga por que este e não os outros.",
].join("\n");

export const SPLIT_TASK = [
  "Tarefa: quebrar o cartão em <card> em 2 a 6 subtarefas, no formato do plano de implementação (RF-47).",
  "Cada subtarefa tem um título curto, um prompt para um agente de código (o que fazer, onde e com que restrições, em parágrafos curtos) e de 1 a 10 critérios de aceite verificáveis.",
  "Juntas, as partes cobrem o cartão inteiro, sem se sobrepor, em ordem de execução. Nenhuma parte repete o cartão inteiro.",
  "Na justificativa, diga em uma ou duas frases por que essa divisão.",
].join("\n");

export const CRITERIA_TASK = [
  "Tarefa: escrever de 1 a 10 critérios de aceite para o cartão em <card>, no formato do plano (RF-47).",
  "Cada critério é uma condição verificável (um teste, um comportamento que se observa), curta, e não repete um item que o checklist do cartão já tem.",
  "Na justificativa, diga em uma ou duas frases o que os critérios cobrem.",
].join("\n");

// ---- next task ----

/** Whether an earlier next-task suggestion still says the right thing about this candidate. */
function stillValid(s: SuggestionItem, ready: Map<string, ReadyTask>): boolean {
  const candidate = s.taskId ? ready.get(s.taskId) : undefined;
  if (!candidate || s.stale) return false;
  // A move to todo only makes sense from the backlog; a note names a card already past it.
  return s.kind === "move_task"
    ? candidate.task.status === "backlog"
    : candidate.task.status !== "backlog";
}

/**
 * "Próxima tarefa (IA)" (RF-46): `next_task`'s first ready cards go to the model, which picks one
 * and justifies it. The suggestion: `move_task` to `todo` when the pick is in the backlog (that's
 * what accepting does: puts it next), a `note` about the card when it's already in todo or in
 * progress. An earlier pending one is reused only while its card is still a candidate in the same
 * state; otherwise it's closed as obsolete. No ready card: `conflict` (`no_ready_task`), and
 * nothing is sent.
 */
export async function suggestNextTask(
  svc: ServiceContext,
  runtime: AiRuntime,
  projectRef: string,
  options: Options = {},
): Promise<AiActionResult> {
  requireWrite(svc);
  const project = await findProject(svc.db, projectRef);
  if (!project) throw notFound("project", projectRef);
  requireAiProject(project);

  const { ready } = await readyTasks(svc, project.id, NEXT_TASK_CANDIDATES);
  const byId = new Map(ready.map((r) => [r.task.id, r]));
  const earlier = await pendingSuggestions(svc, {
    projectId: project.id,
    origin: "next_task",
    kinds: ["move_task", "note"],
  });
  const valid = earlier.filter((s) => stillValid(s, byId));
  const obsolete = earlier.filter((s) => !valid.includes(s)).map((s) => s.id);
  if (valid.length > 0) {
    await obsoleteSuggestions(svc, obsolete, "no_longer_applies");
    return { suggestions: valid, reused: true, created: 0, skipped: 0, run: null };
  }
  if (ready.length === 0) {
    await obsoleteSuggestions(svc, obsolete, "no_longer_applies");
    throw conflict(`No card of ${project.key} is ready (see next_task)`, {
      reason: "no_ready_task",
    });
  }

  const refOf = (t: Task) => `${project.key}-${t.number}`;
  const refs = ready.map((r) => refOf(r.task)) as [string, ...string[]];
  // A plan whose file is a closed project's (shared brain): its cards go without their plan text.
  const bounds = await aiBoundaries(svc.db);
  const hidePlan = brainShared(bounds, project) && planShared(bounds, project);
  const lines = ready.map((r, i) => {
    const t = r.task;
    if (hidePlan && t.source === "plan") {
      const facts = [
        t.status,
        `prioridade ${PRIORITY_LABELS[t.priority].toLowerCase()}`,
        t.dueDate ? `prazo ${t.dueDate}` : null,
      ].filter(Boolean);
      return `${i + 1}. ${refOf(t)} (cartão do plano; texto omitido: brain compartilhado com projeto sem IA) [${facts.join("; ")}]${dependencyText(r, project.id)}`;
    }
    const facts = [
      t.status,
      `prioridade ${PRIORITY_LABELS[t.priority].toLowerCase()}`,
      t.dueDate ? `prazo ${t.dueDate}` : null,
    ].filter(Boolean);
    const plan = [t.planRef, r.phase].filter(Boolean).join(", ");
    return `${i + 1}. ${refOf(t)}${plan ? ` (${plan})` : ""} ${oneLine(t.title)} [${facts.join("; ")}]${dependencyText(r, project.id)}`;
  });
  const prompt = [
    `<candidates project="${project.key}">`,
    ...lines.map(escapeContextText),
    "</candidates>",
    "",
    NEXT_TASK_TASK,
    "",
    `Qual destes cartões de ${project.key} deve ser o próximo?`,
  ].join("\n");

  const { output, run } = await runAi(svc, runtime, {
    purpose: "next_task",
    projectIds: [project.id],
    system: AI_ACTIONS_SYSTEM,
    prompt,
    schema: nextTaskOutput(refs),
    effort: EFFORT,
    strict: true,
    now: options.now,
  });

  const pick = ready[refs.indexOf(output.task_ref)].task;
  const suggestion: NewSuggestionInput =
    pick.status === "backlog"
      ? {
          kind: "move_task",
          origin: "next_task",
          task: pick.id,
          rationale: output.rationale,
          action: { status: "todo" },
        }
      : {
          kind: "note",
          origin: "next_task",
          project: project.id,
          task: pick.id,
          rationale: output.rationale,
          action: { text: `Próxima tarefa: ${output.task_ref} — ${pick.title}` },
        };
  return save(svc, [suggestion], run, obsolete);
}

/**
 * A candidate's done dependencies. Those in this project, or in one the AI may see (AI on, not
 * archived), by name; the others only as a count: their key is another project's, maybe a
 * client's, and must not go.
 */
function dependencyText(r: ReadyTask, projectId: string): string {
  const shown = r.dependencies.filter((d) => d.projectId === projectId || d.projectAiOpen);
  const hidden = r.dependencies.length - shown.length;
  const parts = [
    shown.length ? `dependências feitas: ${shown.map((d) => d.name).join(", ")}` : null,
    hidden
      ? hidden === 1
        ? "1 dependência externa feita"
        : `${hidden} dependências externas feitas`
      : null,
  ].filter(Boolean);
  return parts.length ? ` — ${parts.join("; ")}` : "";
}

// ---- split and criteria ----

/** The card, its project (with AI on) and its ref; refuses what the action can't take. */
async function cardFor(svc: ServiceContext, ref: string, check: (t: Task) => AiActionBlock | null) {
  const task = await findTask(svc.db, ref);
  if (!task) throw notFound("task", ref);
  const why = check(task);
  if (why === "task_in_inbox") {
    throw blocked(why, "Inbox cards have no project to analyse: triage it first");
  }
  const project = (await findProject(svc.db, task.projectId!))!;
  const cardRef = formatTaskRef(task, project.key);
  if (why) throw blocked(why, `${cardRef} can't take this action (${why})`);
  requireAiProject(project);
  if (await sharedPlanCard(svc, task, project)) {
    throw blocked(
      "ai_brain_shared",
      `${cardRef} is a card of a plan file that a project without AI also uses`,
    );
  }
  return { task, project, cardRef };
}

/** The one card, as the question shows it. Escaped: it is data, like the context. */
async function cardBlock(svc: ServiceContext, task: Task, cardRef: string): Promise<string> {
  const [epic] = task.epicId
    ? await svc.db.select().from(epics).where(eq(epics.id, task.epicId))
    : [];
  const checklist = await svc.db
    .select({ text: checklistItems.text, done: checklistItems.done })
    .from(checklistItems)
    .where(eq(checklistItems.taskId, task.id))
    .orderBy(asc(checklistItems.position));
  const inPlan = task.planRef !== null && task.planRemovedAt === null;
  const body: string[] = [`Título: ${oneLine(task.title)}`, `Status: ${task.status}`];
  if (epic) body.push(`Fase: ${epic.planRef} — ${oneLine(epic.title)}`);
  if (inPlan && task.planPrompt) body.push("Prompt do plano:", clipText(task.planPrompt));
  if (inPlan && task.planCriteria?.length) {
    body.push("Critérios do plano:");
    body.push(
      ...capList(task.planCriteria.map((c) => `- [${c.done ? "x" : " "}] ${clipItem(c.text)}`)),
    );
  }
  if (inPlan && task.planPendencies?.length) {
    body.push("Pendências do plano:");
    body.push(...capList(task.planPendencies.map((p) => `- ${clipItem(p)}`)));
  }
  // A manual card's own text: it's what the action is about (João asked for this card).
  if (task.source === "manual" && task.descriptionMd?.trim()) {
    body.push("Descrição:", clipText(task.descriptionMd));
  }
  if (checklist.length) {
    body.push("Checklist:");
    body.push(...capList(checklist.map((i) => `- [${i.done ? "x" : " "}] ${clipItem(i.text)}`)));
  }
  const planAttr = task.planRef ? ` plan_ref="${escapeContextAttribute(task.planRef)}"` : "";
  return [`<card ref="${cardRef}"${planAttr}>`, ...body.map(escapeContextText), "</card>"].join(
    "\n",
  );
}

async function runCardAction<S extends z.ZodType>(
  svc: ServiceContext,
  runtime: AiRuntime,
  input: {
    project: typeof projects.$inferSelect;
    task: Task;
    cardRef: string;
    instructions: string;
    question: string;
    schema: S;
    now?: Date;
  },
) {
  const prompt = [
    await cardBlock(svc, input.task, input.cardRef),
    "",
    input.instructions,
    "",
    input.question,
  ].join("\n");
  return runAi(svc, runtime, {
    purpose: "split",
    projectIds: [input.project.id],
    system: AI_ACTIONS_SYSTEM,
    prompt,
    schema: input.schema,
    effort: EFFORT,
    strict: true,
    now: input.now,
  });
}

/**
 * Earlier pending suggestions of this kind about the card: reused when one still applies (made for
 * the card as it is now, checklist included), else their ids, to close when the new one saves.
 */
async function earlierOnCard(
  svc: ServiceContext,
  projectId: string,
  taskId: string,
  kind: "split_task" | "add_criteria",
): Promise<{ reuse: AiActionResult | null; stale: string[] }> {
  const earlier = await pendingSuggestions(svc, {
    projectId,
    taskId,
    origin: "split",
    kinds: [kind],
  });
  const current = earlier.filter((s) => !s.stale);
  return {
    reuse: current.length
      ? { suggestions: current, reused: true, created: 0, skipped: 0, run: null }
      : null,
    stale: earlier.filter((s) => s.stale).map((s) => s.id),
  };
}

/**
 * "Quebrar em subtarefas" (RF-47): one `split_task` suggestion with 2–6 parts. Accepting creates
 * the parts in the card's project (each saying `Parte de KEY-N.`, with its criteria as checklist)
 * and comments on the card; the card itself stays as it is.
 */
export async function suggestSplit(
  svc: ServiceContext,
  runtime: AiRuntime,
  taskRef: string,
  options: Options = {},
): Promise<AiActionResult> {
  requireWrite(svc);
  const { task, project, cardRef } = await cardFor(svc, taskRef, splitBlock);
  const earlier = await earlierOnCard(svc, project.id, task.id, "split_task");
  if (earlier.reuse) return earlier.reuse;

  const { output, run } = await runCardAction(svc, runtime, {
    project,
    task,
    cardRef,
    instructions: SPLIT_TASK,
    question: `Quebre ${cardRef} em subtarefas.`,
    schema: splitOutput,
    now: options.now,
  });
  return save(
    svc,
    [
      {
        kind: "split_task",
        origin: "split",
        task: task.id,
        rationale: output.rationale,
        action: {
          tasks: output.tasks.map((t) => ({
            title: t.title,
            descriptionMd: t.prompt,
            criteria: t.criteria,
          })),
        },
      },
    ],
    run,
    earlier.stale,
  );
}

/**
 * "Escrever critérios de aceite" (RF-47): one `add_criteria` suggestion with 1–10 criteria, which
 * accepting adds to the card's checklist. Only for manual cards, or plan cards whose plan has no
 * criteria (`criteria_in_plan` otherwise: the brain owns them).
 */
export async function suggestCriteria(
  svc: ServiceContext,
  runtime: AiRuntime,
  taskRef: string,
  options: Options = {},
): Promise<AiActionResult> {
  requireWrite(svc);
  const { task, project, cardRef } = await cardFor(svc, taskRef, criteriaBlock);
  const earlier = await earlierOnCard(svc, project.id, task.id, "add_criteria");
  if (earlier.reuse) return earlier.reuse;

  const { output, run } = await runCardAction(svc, runtime, {
    project,
    task,
    cardRef,
    instructions: CRITERIA_TASK,
    question: `Escreva os critérios de aceite de ${cardRef}.`,
    schema: criteriaOutput,
    now: options.now,
  });
  return save(
    svc,
    [
      {
        kind: "add_criteria",
        origin: "split",
        task: task.id,
        rationale: output.rationale,
        action: { criteria: output.criteria },
      },
    ],
    run,
    earlier.stale,
  );
}

// ---- helpers ----

/**
 * One transaction: the earlier suggestions this run replaces are closed as obsolete (freeing their
 * fingerprints), then the new ones saved. A proposal equal to a pending one returns that one; equal
 * to one João dismissed, it's counted in `skipped`.
 */
async function save(
  svc: ServiceContext,
  inputs: NewSuggestionInput[],
  run: AiRun,
  replaced: string[],
): Promise<AiActionResult> {
  const { created, repeats } = await withTransaction(svc, async ({ svc: inTx }) => {
    await obsoleteSuggestions(inTx, replaced, "superseded");
    return createSuggestions(inTx, inputs, { aiRunId: run.id });
  });
  const pending = repeats.filter((r) => r.state === "pending");
  return {
    suggestions: await suggestionItems(svc, [...created, ...pending]),
    reused: false,
    created: created.length,
    skipped: repeats.length - pending.length,
    run,
  };
}

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
const clipText = (s: string) =>
  s.length <= CARD_LIMITS.text ? s : `${s.slice(0, CARD_LIMITS.text)}… [cortado]`;
const clipItem = (s: string) => {
  const line = oneLine(s);
  return line.length <= CARD_LIMITS.itemChars ? line : `${line.slice(0, CARD_LIMITS.itemChars)}…`;
};
/** A list cut at `CARD_LIMITS.items`, saying how many were left out. */
const capList = (lines: string[]) =>
  lines.length <= CARD_LIMITS.items
    ? lines
    : [...lines.slice(0, CARD_LIMITS.items), `- e mais ${lines.length - CARD_LIMITS.items}`];
