import { z } from "zod";

import { TASK_PRIORITIES, TASK_STATUSES } from "@/lib/domain";

/** Shared by forms, the API and MCP (ADR-0005). */

export const taskTitle = z.string().trim().min(1, "Informe um título").max(200);
const description = z.string().max(20_000, "Descrição longa demais");
const priority = z.enum(TASK_PRIORITIES);
const status = z.enum(TASK_STATUSES);
/** `YYYY-MM-DD`, or null to clear. */
const dueDate = z.iso.date("Data inválida").nullable();
const labelName = z.string().trim().min(1).max(40);
const labelNames = z
  .array(labelName)
  .max(20)
  .transform((names) => {
    // One label per name, case-insensitively, in the order given.
    const seen = new Set<string>();
    return names.filter((n) => {
      const k = n.toLowerCase();
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  });

export const createTaskInput = z
  .object({
    /** Project id, key or old key. Omitted = Inbox (PRD RF-11). */
    project: z.string().min(1).optional(),
    title: taskTitle,
    descriptionMd: description.optional(),
    priority: priority.optional(),
    dueDate: dueDate.optional(),
    /** Column to add the card to (at the end). Default: first column of `status`, or of backlog. */
    columnId: z.uuid().optional(),
    status: status.optional(),
    labels: labelNames.optional(),
  })
  .strict();
export type CreateTaskInput = z.input<typeof createTaskInput>;

export const updateTaskInput = z
  .object({
    title: taskTitle.optional(),
    descriptionMd: description.optional(),
    priority: priority.optional(),
    dueDate: dueDate.optional(),
    /** Moves the card to the first column with this status, at the end (PRD 5.1). */
    status: status.optional(),
    blocked: z.boolean().optional(),
    blockedReason: z.string().trim().max(500).nullable().optional(),
    /** Replaces the card's labels; missing ones are created in the project. */
    labels: labelNames.optional(),
  })
  .strict();
export type UpdateTaskInput = z.input<typeof updateTaskInput>;

/**
 * Where to put a card (PRD 5.2): a column of its project and, optionally, a neighbour there.
 * `afterId` = the card it goes right after; `beforeId` = the card it goes right before. `afterId`
 * is tried first; a neighbour that is no longer in that column (moved elsewhere) is skipped, and
 * with neither the card goes to the end. Moving also bumps the card's `version`.
 */
export const moveTaskInput = z
  .object({
    columnId: z.uuid(),
    afterId: z.uuid().nullish(),
    beforeId: z.uuid().nullish(),
  })
  .strict();
export type MoveTaskInput = z.input<typeof moveTaskInput>;

/** Triage (RF-11): an Inbox card goes to a project (id, key or old key). */
export const triageTaskInput = z.object({ project: z.string().min(1) }).strict();
export type TriageTaskInput = z.input<typeof triageTaskInput>;

/** Triage in batch: up to 100 Inbox cards to one project. */
export const triageTasksInput = z
  .object({ tasks: z.array(z.string().min(1)).min(1).max(100), project: z.string().min(1) })
  .strict();
export type TriageTasksInput = z.input<typeof triageTasksInput>;

export const checklistText = z.string().trim().min(1, "Escreva o item").max(500);

export const addChecklistItemInput = z.object({ text: checklistText }).strict();
export type AddChecklistItemInput = z.input<typeof addChecklistItemInput>;

export const updateChecklistItemInput = z
  .object({ text: checklistText.optional(), done: z.boolean().optional() })
  .strict();
export type UpdateChecklistItemInput = z.input<typeof updateChecklistItemInput>;

export const reorderChecklistInput = z.object({ itemIds: z.array(z.uuid()).min(1) }).strict();
export type ReorderChecklistInput = z.input<typeof reorderChecklistInput>;

/** Card lists (API `GET /tasks`, PRD 5.6), newest first, `cursor` from the previous page. */
export const listTasksInput = z
  .object({
    /** Project id, key or old key. */
    project: z.string().trim().min(1).optional(),
    /** Only Inbox cards. */
    inbox: z.boolean().optional(),
    status: status.optional(),
    priority: priority.optional(),
    /** Label name, case-insensitively. */
    label: labelName.optional(),
    /** Words, as in search (title, description, comments; accents ignored). */
    q: z.string().trim().max(200).optional(),
    /** Due on or before this date (`YYYY-MM-DD`). */
    dueBefore: z.iso.date("Data inválida").optional(),
    blocked: z.boolean().optional(),
    /** Archived cards: left out by default. */
    archived: z.enum(["include", "exclude", "only"]).default("exclude"),
    limit: z.int().min(1).max(200).default(50),
    cursor: z.string().max(200).optional(),
  })
  .strict();
export type ListTasksInput = z.input<typeof listTasksInput>;
