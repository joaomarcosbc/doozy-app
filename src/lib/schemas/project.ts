import { z } from "zod";

import { PROJECT_KEY_PATTERN } from "@/lib/domain";

/** Shared by forms, the API and MCP (ADR-0005: one schema, many entry points). */
export const projectKey = z
  .string()
  .trim()
  .toUpperCase()
  .regex(PROJECT_KEY_PATTERN, "A chave deve ter de 2 a 6 letras (A–Z)");

const fields = {
  name: z.string().trim().min(1, "Informe um nome").max(80),
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/, "Cor no formato #rrggbb")
    .nullable()
    .optional(),
  icon: z.string().trim().max(16).nullable().optional(),
  description: z.string().max(5000).nullable().optional(),
};

export const createProjectInput = z.object({ key: projectKey, ...fields });
export type CreateProjectInput = z.input<typeof createProjectInput>;

export const updateProjectInput = z
  .object({
    name: fields.name.optional(),
    color: fields.color,
    icon: fields.icon,
    description: fields.description,
  })
  .strict();
export type UpdateProjectInput = z.input<typeof updateProjectInput>;
