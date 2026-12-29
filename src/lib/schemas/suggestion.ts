import { z } from "zod";

import {
  SUGGESTION_KINDS,
  SUGGESTION_ORIGINS,
  SUGGESTION_STATES,
  TASK_PRIORITIES,
  TASK_STATUSES,
  type SuggestionKind,
} from "@/lib/domain";

import { checklistText, taskTitle } from "./task";

/**
 * What each kind of suggestion proposes (PRD 5.14), validated when it is made, when João edits it
 * and again when it is applied. Shared by the services, the AI's structured output and the screens.
 */

const description = z.string().max(20_000, "Descrição longa demais");
const criteria = z.array(checklistText).min(1, "Escreva pelo menos um critério").max(20);

const newCard = z
  .object({
    title: taskTitle,
    descriptionMd: description.optional(),
    /** Become the card's checklist. */
    criteria: criteria.optional(),
  })
  .strict();

export const createTaskAction = newCard
  .extend({
    priority: z.enum(TASK_PRIORITIES).optional(),
    status: z.enum(TASK_STATUSES).optional(),
  })
  .strict();

export const updateTaskAction = z
  .object({
    title: taskTitle.optional(),
    descriptionMd: description.optional(),
    priority: z.enum(TASK_PRIORITIES).optional(),
    dueDate: z.iso.date("Data inválida").nullable().optional(),
    blocked: z.boolean().optional(),
    blockedReason: z.string().trim().max(500).nullable().optional(),
  })
  .strict()
  .refine((a) => Object.values(a).some((v) => v !== undefined), "Nada para mudar");

export const moveTaskAction = z.object({ status: z.enum(TASK_STATUSES) }).strict();

export const addCriteriaAction = z.object({ criteria }).strict();

/** 2–6 new cards in the card's project (RF-47); the original stays. */
export const splitTaskAction = z
  .object({ tasks: z.array(newCard).min(2, "Pelo menos duas partes").max(6) })
  .strict();

export const noteAction = z.object({ text: z.string().trim().min(1).max(5_000) }).strict();

export const SUGGESTION_ACTIONS = {
  create_task: createTaskAction,
  update_task: updateTaskAction,
  move_task: moveTaskAction,
  add_criteria: addCriteriaAction,
  split_task: splitTaskAction,
  note: noteAction,
} as const satisfies Record<SuggestionKind, z.ZodType>;

export type SuggestionAction<K extends SuggestionKind = SuggestionKind> = z.output<
  (typeof SUGGESTION_ACTIONS)[K]
>;

/** Kinds that are about an existing card (`task` is required). */
export const TASK_KINDS: ReadonlySet<SuggestionKind> = new Set([
  "update_task",
  "move_task",
  "add_criteria",
  "split_task",
]);

const rationale = z.string().trim().min(1, "Diga por quê").max(2_000);

/**
 * A suggestion as a source hands it to `createSuggestions` (rules, the AI's output). `project` and
 * `task` are refs (id, key, `KEY-N`); a card kind needs `task`, `create_task` without `project` goes
 * to the Inbox. The action is checked against the kind's schema.
 */
export const newSuggestionInput = z
  .object({
    kind: z.enum(SUGGESTION_KINDS),
    origin: z.enum(SUGGESTION_ORIGINS),
    project: z.string().min(1).nullish(),
    task: z.string().min(1).nullish(),
    rationale,
    action: z.record(z.string(), z.unknown()),
  })
  .strict()
  .superRefine((s, ctx) => {
    if (TASK_KINDS.has(s.kind) && !s.task) {
      ctx.addIssue({ code: "custom", path: ["task"], message: "Diga de que cartão é" });
    }
    // A note may name the card it is about (T3.5: "Próxima tarefa" on a card already in todo); it
    // still applies nothing.
    if (!TASK_KINDS.has(s.kind) && s.kind !== "note" && s.task) {
      ctx.addIssue({ code: "custom", path: ["task"], message: "Este tipo não é sobre um cartão" });
    }
    const parsed = SUGGESTION_ACTIONS[s.kind].safeParse(s.action);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        ctx.addIssue({ code: "custom", path: ["action", ...issue.path], message: issue.message });
      }
    }
  });
export type NewSuggestionInput = z.input<typeof newSuggestionInput>;

export const listSuggestionsInput = z
  .object({
    /** Project id, key or old key. */
    project: z.string().min(1).optional(),
    /** `resolved` = accepted, edited or dismissed. */
    state: z.enum([...SUGGESTION_STATES, "resolved", "all"]).default("pending"),
    limit: z.int().min(1).max(200).default(100),
  })
  .strict();
export type ListSuggestionsInput = z.input<typeof listSuggestionsInput>;

/**
 * The structured output asked of the model for suggestions (T3.1): a list of suggestions, each
 * citing cards and projects by ref, never by id. Kept to what JSON-schema structured outputs
 * support: no transforms, no recursion.
 */
const aiItem = <K extends SuggestionKind, A extends z.ZodType>(kind: K, action: A) =>
  z
    .object({
      kind: z.literal(kind),
      project_key: z
        .string()
        .nullable()
        .describe("The project's key, as in the context; null only for a cross-project note"),
      task_ref: z
        .string()
        .nullable()
        .describe("The card it is about, KEY-N as in the context; null for new cards and notes"),
      rationale: z.string().describe("Why, in one or two sentences, in Portuguese (pt-BR)"),
      action: action,
    })
    .strict();

const aiNewCard = z
  .object({
    title: z.string(),
    descriptionMd: z.string().optional(),
    criteria: z.array(z.string()).optional(),
  })
  .strict();

export const aiSuggestionsOutput = z
  .object({
    suggestions: z.array(
      z.discriminatedUnion("kind", [
        aiItem(
          "create_task",
          aiNewCard
            .extend({
              priority: z.enum(TASK_PRIORITIES).optional(),
              status: z.enum(TASK_STATUSES).optional(),
            })
            .strict(),
        ),
        aiItem(
          "update_task",
          z
            .object({
              title: z.string().optional(),
              descriptionMd: z.string().optional(),
              priority: z.enum(TASK_PRIORITIES).optional(),
            })
            .strict(),
        ),
        aiItem("move_task", moveTaskAction),
        aiItem("add_criteria", z.object({ criteria: z.array(z.string()) }).strict()),
        aiItem("split_task", z.object({ tasks: z.array(aiNewCard) }).strict()),
        aiItem("note", z.object({ text: z.string() }).strict()),
      ]),
    ),
  })
  .strict();
export type AiSuggestionsOutput = z.output<typeof aiSuggestionsOutput>;
