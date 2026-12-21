import type { TaskPriority, TaskStatus } from "./domain";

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
