import { z } from "zod";

/** A comment's Markdown body (RF-09). */
export const commentBody = z
  .string()
  .max(20_000, "Comentário longo demais")
  .refine((s) => s.trim().length > 0, "Escreva o comentário");

export const commentInput = z.object({ bodyMd: commentBody }).strict();
export type CommentInput = z.input<typeof commentInput>;

/** History pages (RF-15): newest first, `cursor` from the previous page. */
export const listActivityInput = z
  .object({
    limit: z.int().min(1).max(200).default(50),
    cursor: z.string().max(200).optional(),
  })
  .strict();
export type ListActivityInput = z.input<typeof listActivityInput>;
