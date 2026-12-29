import type { PrReviewStatus } from "./domain";

/**
 * Why a criteria review (T3.6) can't run, or stopped, in PT-BR: the panel shows a review row's
 * `error`, and form feedback a refused request's `details.reason`.
 */
export const REVIEW_REASON_MESSAGES: Record<string, string> = {
  no_project: "Cartões da Inbox não têm repo para revisar.",
  archived: "O cartão está arquivado.",
  project_archived: "O projeto está arquivado.",
  ai_not_enabled: "A análise por IA externa está desligada neste projeto (Configurações → IA).",
  not_app_repo: "O PR não é do repo do app do projeto: o diff só vai para a IA vindo dele.",
  repo_closed:
    "O repo também é usado por um projeto sem IA (ou arquivado): nada dele vai para a IA.",
  no_criteria: "O cartão não tem critérios de aceite (do plano ou do checklist).",
  manual_card:
    'Cartão manual: a revisão automática só roda em cartões do plano. Peça "Revisar critérios" para revisá-lo.',
  brain_shared:
    "O cartão vem de um arquivo de plano que um projeto sem IA também usa: o texto dele não vai para a IA.",
  ai_request_too_large: "O pedido à IA ficou grande demais (acima do limite de caracteres).",
  no_pull_request: "O cartão não tem PR ligado (pelo título, pela branch ou à mão).",
  ai_not_configured: "A IA não está configurada neste servidor (falta ANTHROPIC_API_KEY).",
  github_not_configured: "A GitHub App não está configurada neste servidor.",
  no_access: "A GitHub App não tem acesso ao repo do PR.",
  pr_not_found: "O GitHub não encontrou o PR.",
  head_moved: "O PR recebeu commits novos antes da revisão. Peça de novo para revisar o atual.",
  read_failed: "Não deu para ler o PR no GitHub. Tenta de novo sozinho em até 15 minutos.",
  ai_budget_reached: "O teto mensal de gasto com IA foi atingido.",
  ai_failed: "A chamada à IA falhou.",
  ai_invalid_output: "A resposta da IA não servia (veredito faltando ou evidência fora do diff).",
  stuck: "A revisão travou e foi abandonada.",
};

export function reviewReasonMessage(reason: string | null): string {
  if (!reason) return "";
  return REVIEW_REASON_MESSAGES[reason.split(":")[0]] ?? reason;
}

export const REVIEW_STATUS_LABELS: Record<PrReviewStatus, string> = {
  pending: "Na fila",
  running: "Revisando",
  done: "Feita",
  failed: "Falhou",
  skipped: "Não feita",
};
