import type {
  QuestionState,
  SuggestionKind,
  SuggestionOrigin,
  SuggestionState,
  TaskPriority,
  TaskStatus,
} from "./domain";

/** PT-BR names for the fixed statuses (PRD 5.1). Columns have their own, editable names. */
export const STATUS_LABELS: Record<TaskStatus, string> = {
  backlog: "Backlog",
  todo: "A fazer",
  in_progress: "Fazendo",
  review: "Revisão",
  done: "Feito",
};

export const PRIORITY_LABELS: Record<TaskPriority, string> = {
  urgent: "Urgente",
  high: "Alta",
  medium: "Média",
  low: "Baixa",
  none: "Nenhuma",
};

/** Why a card is on Hoje (RF-12). Mirrors `TodayReason` in the today service. */
export const TODAY_REASON_LABELS = {
  overdue: "Atrasado",
  due_soon: "Vence em breve",
  blocked: "Bloqueado",
  in_progress: "Fazendo",
  inbox: "Inbox",
} as const;

/** A brain question's state (PRD 5.10). */
export const QUESTION_STATE_LABELS: Record<QuestionState, string> = {
  open: "Aberta",
  partial: "Parcial",
  answered: "Respondida",
};

/** What a suggestion proposes (PRD 5.14). */
export const SUGGESTION_KIND_LABELS: Record<SuggestionKind, string> = {
  create_task: "Novo cartão",
  update_task: "Editar cartão",
  move_task: "Mover cartão",
  add_criteria: "Critérios de aceite",
  split_task: "Quebrar cartão",
  note: "Nota",
};

/** Where a suggestion came from: `brain_health` is rules, the others the AI. */
export const SUGGESTION_ORIGIN_LABELS: Record<SuggestionOrigin, string> = {
  digest: "Resumo semanal",
  gap_analysis: "O que está faltando",
  next_task: "Próxima tarefa",
  split: "Quebrar cartão",
  review: "Revisão de critérios",
  brain_health: "Saúde do brain",
};

export const SUGGESTION_STATE_LABELS: Record<SuggestionState, string> = {
  pending: "Pendente",
  accepted: "Aceita",
  edited: "Editada e aceita",
  dismissed: "Descartada",
};
