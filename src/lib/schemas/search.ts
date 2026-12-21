import { z } from "zod";

import { TASK_PRIORITIES, TASK_STATUSES } from "@/lib/domain";

/** Global search (PRD RF-13). Shared by the screen, the API and MCP. */
export const searchInput = z
  .object({
    /** Words (accents and case don't matter; the last one may be a prefix) or `KEY-N`/`INBOX-N`. */
    q: z.string().trim().max(200).default(""),
    /** Project id, key or old key. */
    project: z.string().trim().min(1).optional(),
    status: z.enum(TASK_STATUSES).optional(),
    priority: z.enum(TASK_PRIORITIES).optional(),
    /** Label name (any project's label with that name, case-insensitively). */
    label: z.string().trim().min(1).max(40).optional(),
    /** Archived cards stay in search (RF-10): included by default. */
    archived: z.enum(["include", "exclude", "only"]).default("include"),
    limit: z.int().min(1).max(100).default(20),
  })
  .strict();
export type SearchInput = z.input<typeof searchInput>;

/** Highlight markers in a result's `snippet` (unlikely in card text; the UI turns them into <mark>). */
export const MATCH_START = "⟦";
export const MATCH_END = "⟧";
