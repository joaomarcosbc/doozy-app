import { z } from "zod";

import { BRAIN_SOURCES, PROJECT_KEY_PATTERN } from "@/lib/domain";

/** Shared by forms, the API and MCP (ADR-0005: one schema, many entry points). */
export const projectKey = z
  .string()
  .trim()
  .toUpperCase()
  .regex(PROJECT_KEY_PATTERN, "A chave deve ter de 2 a 6 letras (A–Z)")
  // Inbox cards are cited as INBOX-N (PRD 5.3); a project with that key would be ambiguous.
  .refine((key) => key !== "INBOX", "INBOX é reservada para a Inbox");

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
    /** Changing the key keeps the old one resolving (PRD 5.3). */
    key: projectKey.optional(),
    name: fields.name.optional(),
    color: fields.color,
    icon: fields.icon,
    description: fields.description,
  })
  .strict();
export type UpdateProjectInput = z.input<typeof updateProjectInput>;

export const listProjectsInput = z
  .object({ archived: z.boolean().default(false) })
  .strict()
  .default({ archived: false });
export type ListProjectsInput = z.input<typeof listProjectsInput>;

/** `owner/name`, as GitHub spells it. */
const repoName = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/, "Repo no formato dono/nome");

/** A file inside the brain: relative to its root, forward slashes, no `..`. */
const brainPath = z
  .string()
  .trim()
  .min(1)
  .max(300)
  .refine(
    (p) =>
      !p.startsWith("/") &&
      !p.includes("\\") &&
      !p.split("/").some((part) => part === ".." || part === "." || part === ""),
    "Caminho relativo à raiz do brain (ex.: produto/Plano.md), sem .. nem / no começo",
  );

/**
 * The project's link to its repos and brain (PRD RF-21, 5.8). Sent whole: every field, every time.
 * Paths are kept even without a brain source, so switching the source off and on keeps them.
 */
export const projectLinkInput = z
  .object({
    appRepo: repoName.nullable(),
    brainSource: z.enum(BRAIN_SOURCES).nullable(),
    brainRepo: repoName.nullable(),
    planPath: brainPath.nullable(),
    questionsPath: brainPath.nullable(),
    decisionsPath: brainPath.nullable(),
    /** On João's machine (for the CLI and prompts, PRD 5.13): free text, `~` allowed. */
    brainLocalPath: z.string().trim().min(1).max(500).nullable(),
    automationEnabled: z.boolean(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.brainSource === "github" && !v.brainRepo) {
      ctx.addIssue({ code: "custom", path: ["brainRepo"], message: "Escolha o repo do brain" });
    }
    if (v.brainSource !== "github" && v.brainRepo) {
      ctx.addIssue({
        code: "custom",
        path: ["brainRepo"],
        message: "Repo do brain só vale com a fonte GitHub",
      });
    }
    if (v.brainSource && !v.planPath) {
      ctx.addIssue({ code: "custom", path: ["planPath"], message: "Informe o caminho do plano" });
    }
  });
export type ProjectLinkInput = z.input<typeof projectLinkInput>;

/** "Criar brain" (T3.7): the empty repo that gets the brain skeleton. */
export const createBrainInput = z.object({ repo: repoName }).strict();
export type CreateBrainInput = z.input<typeof createBrainInput>;
