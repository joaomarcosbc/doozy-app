/**
 * Brain health and plan × code divergence (T3.2, PRD RF-42, RF-43, 5.15): rules, no AI. Shared by
 * the rules (`src/server/brain/health/`), the service that stores their results and the panel.
 */

export const HEALTH_RULES = [
  "missing_files",
  "plan_missing_criteria",
  "plan_unknown_dependency",
  "open_question_pendency",
  "adr_proposed_stale",
  "decisions_stale",
  "plan_divergence",
  "done_without_pr",
  "merged_pr_without_task",
  "stale_branch",
] as const;
export type HealthRuleId = (typeof HEALTH_RULES)[number];

export type HealthSeverity = "warning" | "error";
/** A rule's light: verde, amarelo, vermelho, or sem dados (it couldn't be evaluated). */
export type HealthStatus = "ok" | HealthSeverity | "no_data";

/** What a finding points at, with a link when there is one. */
export type HealthTarget =
  | { type: "task"; id: string; ref: string; href: string }
  | { type: "file"; path: string; url: string | null }
  | { type: "pr"; number: number; url: string }
  | { type: "branch"; name: string; url: string | null }
  | { type: "question"; ref: string; href: string }
  | { type: "project" };

/**
 * What the finding proposes, as a suggestion (PRD 5.14, origin `brain_health`): a note, or a
 * move when the fix is moving the card. The note's text is the fingerprint, so it never carries a
 * count that changes from day to day.
 */
export type HealthProposal =
  { kind: "note"; text: string } | { kind: "move_task"; taskId: string; status: "done" };

export type HealthFinding = {
  rule: HealthRuleId;
  severity: HealthSeverity;
  /** PT-BR, shown in the panel. */
  message: string;
  target: HealthTarget;
  proposal?: HealthProposal;
};

export type HealthRuleResult = {
  rule: HealthRuleId;
  status: HealthStatus;
  findings: HealthFinding[];
  /** PT-BR: why there's no data, or a limit of what was checked. */
  note?: string;
};

export type HealthTrigger = "import" | "schedule" | "manual";

export const HEALTH_RULE_LABELS: Record<HealthRuleId, { title: string; severity: HealthSeverity }> =
  {
    missing_files: {
      title: "Arquivos esperados do brain (AGENTS.md, README.md, decisoes.md, plano)",
      severity: "error",
    },
    plan_missing_criteria: {
      title: "Tarefas do plano com critérios de aceite",
      severity: "warning",
    },
    plan_unknown_dependency: { title: "Dependências que existem no plano", severity: "error" },
    open_question_pendency: {
      title: "Pendências de tarefas em andamento sem pergunta aberta",
      severity: "error",
    },
    adr_proposed_stale: { title: "ADRs propostos há menos de 30 dias", severity: "warning" },
    decisions_stale: { title: "decisoes.md com entrada nos últimos 30 dias", severity: "warning" },
    plan_divergence: {
      title: "Plano e quadro de acordo sobre o que está feito",
      severity: "warning",
    },
    done_without_pr: { title: "Cartões feitos com PR ligado", severity: "warning" },
    merged_pr_without_task: { title: "PRs mergeados que citam um cartão", severity: "warning" },
    stale_branch: { title: "Branches com commit nos últimos 14 dias", severity: "warning" },
  };

export const HEALTH_STATUS_LABELS: Record<HealthStatus, string> = {
  ok: "verde",
  warning: "amarelo",
  error: "vermelho",
  no_data: "sem dados",
};

/** The worst light of a set of rules; `no_data` counts only when nothing was evaluated. */
export function overallStatus(results: Array<{ status: HealthStatus }>): HealthStatus {
  if (results.some((r) => r.status === "error")) return "error";
  if (results.some((r) => r.status === "warning")) return "warning";
  if (results.some((r) => r.status === "ok")) return "ok";
  return "no_data";
}
