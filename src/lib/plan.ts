import type { TaskStatus } from "./domain";

/**
 * Plan × Doozy divergence (PRD RF-24): the plan says done and the card isn't, or the other way
 * round. Shown on the card with an offer to move it; never applied on its own. Cards not from a
 * plan, or gone from it, don't diverge.
 */
export type PlanDivergence = "done_in_plan" | "open_in_plan";

export function planDivergence(task: {
  planDone: boolean | null;
  planRemoved: boolean;
  status: TaskStatus;
}): PlanDivergence | null {
  if (task.planDone === null || task.planRemoved) return null;
  if (task.planDone && task.status !== "done") return "done_in_plan";
  if (!task.planDone && task.status === "done") return "open_in_plan";
  return null;
}

export const DIVERGENCE_LABELS: Record<PlanDivergence, string> = {
  done_in_plan: "Feita no plano",
  open_in_plan: "Aberta no plano",
};

/**
 * A plan card's title without its leading ref: "T2.5 — Cartão" → "Cartão". Titles that don't start
 * with the ref come back as they are.
 */
export function planTaskTitle(title: string, planRef: string): string {
  const escaped = planRef.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const stripped = title.replace(new RegExp(`^\\s*${escaped}\\s*(?:—|–|-|:)\\s*`), "");
  return stripped || title;
}

/** The brain questions a text cites (`P13`), once each, in order (PRD 5.10). */
export function questionRefs(text: string): string[] {
  return [...new Set(text.match(/\bP\d+\b/g) ?? [])];
}

/**
 * The plan file on GitHub, on the default branch (`HEAD`), for "editar no brain". Null for an
 * uploaded brain, which has no URL.
 */
export function brainFileUrl(project: {
  brainSource: string | null;
  brainRepo: string | null;
  planPath: string | null;
}): string | null {
  if (project.brainSource !== "github" || !project.brainRepo || !project.planPath) return null;
  const path = project.planPath.split("/").map(encodeURIComponent).join("/");
  return `https://github.com/${project.brainRepo}/blob/HEAD/${path}`;
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** "3 criadas, 1 atualizada, 0 removidas, 40 sem mudança": one import's counts in PT-BR. */
export function importCounts(i: {
  created: number;
  updated: number;
  removed: number;
  unchanged?: number;
}): string {
  const parts = [
    count(i.created, "criada", "criadas"),
    count(i.updated, "atualizada", "atualizadas"),
    count(i.removed, "removida", "removidas"),
  ];
  if (i.unchanged !== undefined) parts.push(`${i.unchanged} sem mudança`);
  return parts.join(", ");
}
