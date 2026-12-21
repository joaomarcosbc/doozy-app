import { z } from "zod";

import { TASK_STATUSES } from "@/lib/domain";

const name = z.string().trim().min(1, "Informe um nome").max(60);
export const taskStatus = z.enum(TASK_STATUSES);

export const createColumnInput = z.object({ name, status: taskStatus }).strict();
export type CreateColumnInput = z.input<typeof createColumnInput>;

/** Changing the status is only allowed for an empty column that isn't the last of its status. */
export const updateColumnInput = z
  .object({ name: name.optional(), status: taskStatus.optional() })
  .strict();
export type UpdateColumnInput = z.input<typeof updateColumnInput>;

/** Every column of the project, in the new order. */
export const reorderColumnsInput = z.object({ columnIds: z.array(z.uuid()).min(1) }).strict();
export type ReorderColumnsInput = z.input<typeof reorderColumnsInput>;
