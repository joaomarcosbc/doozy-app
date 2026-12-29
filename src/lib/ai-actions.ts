/**
 * The AI actions on a card and on a project (T3.5, RF-46, RF-47): when each one may run, as
 * reason codes, and what the screens say about them. Pure and client-safe; the services check the
 * same rules (`src/server/services/ai-actions.ts`).
 */

type CardFacts = {
  projectId: string | null;
  archivedAt: Date | string | null;
  status: string;
  planRef: string | null;
  planRemovedAt: Date | string | null;
  planCriteria: Array<{ text: string }> | null;
};

export type AiActionBlock =
  | "task_in_inbox"
  | "card_archived"
  | "card_done"
  | "criteria_in_plan"
  | "ai_not_configured"
  | "ai_model_unpriced"
  | "ai_not_enabled"
  | "ai_project_archived"
  | "ai_budget_reached"
  | "ai_brain_shared"
  | "gap_no_sources";

/** "O que está faltando" (T3.4) needs something to compare: a brain or an app repo. */
export function gapAnalysisBlock(project: {
  brainSource: string | null;
  appRepo: string | null;
}): AiActionBlock | null {
  return project.brainSource === null && project.appRepo === null ? "gap_no_sources" : null;
}

/** A card still in the plan whose plan has criteria: the brain owns them. */
export const criteriaFromPlan = (card: CardFacts) =>
  card.planRef !== null && card.planRemovedAt === null && (card.planCriteria?.length ?? 0) > 0;

/** "Quebrar em subtarefas": a project card, not archived, not done. */
export function splitBlock(card: CardFacts): AiActionBlock | null {
  if (card.projectId === null) return "task_in_inbox";
  if (card.archivedAt) return "card_archived";
  if (card.status === "done") return "card_done";
  return null;
}

/**
 * "Escrever critérios de aceite": a manual card, or a plan card whose plan has no criteria (or
 * that left the plan); not archived.
 */
export function criteriaBlock(card: CardFacts): AiActionBlock | null {
  if (card.projectId === null) return "task_in_inbox";
  if (card.archivedAt) return "card_archived";
  if (criteriaFromPlan(card)) return "criteria_in_plan";
  return null;
}

/** Why a button is off, in PT-BR. */
export const AI_ACTION_BLOCK_MESSAGES: Record<AiActionBlock, string> = {
  task_in_inbox: "Mande o cartão para um projeto antes.",
  card_archived: "O cartão está arquivado.",
  card_done: "O cartão já está feito.",
  criteria_in_plan: "Os critérios deste cartão vêm do plano do brain.",
  ai_not_configured: "A IA não está configurada neste servidor (falta ANTHROPIC_API_KEY).",
  ai_model_unpriced: "O modelo configurado em AI_MODEL não tem preço na tabela.",
  ai_not_enabled: "A análise por IA externa está desligada neste projeto.",
  ai_project_archived: "O projeto está arquivado.",
  ai_budget_reached: "O teto mensal de gasto com IA foi atingido.",
  ai_brain_shared:
    "Este cartão vem de um arquivo de plano que um projeto sem IA também usa: o texto dele não vai para a IA.",
  gap_no_sources: "Vincule um brain ou um repo do app nas configurações do projeto antes.",
};
