import { adrBrainRepo } from "./adr-0001";
import { agents } from "./agents";
import type { BrainTemplateContext } from "./context";
import { decisions } from "./decisions";
import { glossary } from "./glossary";
import { plan } from "./plan";
import { questions } from "./questions";
import { readme } from "./readme";

export type { BrainTemplateContext } from "./context";
export { placeholderReadme } from "./readme";

/**
 * Where the skeleton puts the files Doozy reads; the project is linked to these paths when the
 * brain is created (T3.7). The questions file is the brain pattern's `perguntas-em-aberto.md`.
 */
export const SKELETON_PATHS = {
  planPath: "produto/Plano-Implementacao.md",
  questionsPath: "operacao/perguntas-em-aberto.md",
  decisionsPath: "decisoes.md",
} as const;

export interface SkeletonFile {
  path: string;
  content: string;
}

/**
 * The brain skeleton (PRD RF-51, ideia B7): the brain pattern's files, filled with the project's
 * name, key and date. Fixed templates, no AI. Pure.
 */
export function renderBrainSkeleton(ctx: BrainTemplateContext): SkeletonFile[] {
  return [
    { path: "README.md", content: readme(ctx) },
    { path: "AGENTS.md", content: agents(ctx) },
    { path: SKELETON_PATHS.decisionsPath, content: decisions(ctx) },
    { path: "arquitetura/adr/0001-brain-repo.md", content: adrBrainRepo(ctx) },
    { path: SKELETON_PATHS.questionsPath, content: questions() },
    { path: "dominio/glossario.md", content: glossary() },
    { path: SKELETON_PATHS.planPath, content: plan(ctx) },
  ];
}

/**
 * A repo holding any of these already has a brain (or part of one): creating one there is
 * refused. A README (GitHub's auto-generated one) or a LICENSE doesn't count.
 */
export const SKELETON_BLOCKERS: readonly string[] = renderBrainSkeleton({
  name: "",
  key: "",
  date: "",
  brainRepo: "",
  appRepo: null,
})
  .map((f) => f.path)
  .filter((p) => p !== "README.md");
