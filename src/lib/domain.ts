/** Fixed task statuses (PRD 5.1). Columns map to these; nothing decides by a column's name. */
export const TASK_STATUSES = ["backlog", "todo", "in_progress", "review", "done"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const TASK_PRIORITIES = ["urgent", "high", "medium", "low", "none"] as const;
export type TaskPriority = (typeof TASK_PRIORITIES)[number];

export const ACTOR_TYPES = ["user", "agent", "github", "system"] as const;
export type ActorType = (typeof ACTOR_TYPES)[number];

export const TOKEN_SCOPES = ["read", "write"] as const;
export type TokenScope = (typeof TOKEN_SCOPES)[number];

export const TASK_SOURCES = ["manual", "plan"] as const;
export const DEPENDENCY_SOURCES = ["plan", "manual"] as const;
export type DependencySource = (typeof DEPENDENCY_SOURCES)[number];
export const BRAIN_SOURCES = ["github", "upload"] as const;
/** What a card is linked to on GitHub (PRD 5.12, T2.8). */
export const LINK_KINDS = ["branch", "pr", "commit"] as const;
export type LinkKind = (typeof LINK_KINDS)[number];
/** Aggregated CI of a commit (RF-29): passou, falhou, rodando. */
export const CI_STATES = ["pending", "success", "failure"] as const;
export type CiState = (typeof CI_STATES)[number];
export type BrainSource = (typeof BRAIN_SOURCES)[number];

/** Where the brain pattern keeps its files (PRD 5.8); the project form starts with these. */
export const DEFAULT_BRAIN_PATHS = {
  planPath: "produto/Plano-Implementacao.md",
  questionsPath: "operacao/perguntas-para-o-cliente.md",
  decisionsPath: "decisoes.md",
} as const;

/** A brain question's state (PRD 5.10): no answer, an answer starting with `**Parcial`, or answered. */
export const QUESTION_STATES = ["open", "partial", "answered"] as const;
export type QuestionState = (typeof QUESTION_STATES)[number];

/**
 * João in a question's `Quem` column (PRD 5.10): "Precisa de mim" lists the open or partial
 * questions whose `Quem` has this word.
 */
export const ME = "J";

/** Project key: 2–6 uppercase letters (RF-01). Mirrored by a CHECK constraint in the DB. */
export const PROJECT_KEY_PATTERN = /^[A-Z]{2,6}$/;

/** Default board for a new project (RF-03), in display order. */
export const DEFAULT_COLUMNS: ReadonlyArray<{ name: string; status: TaskStatus }> = [
  { name: "Backlog", status: "backlog" },
  { name: "A fazer", status: "todo" },
  { name: "Fazendo", status: "in_progress" },
  { name: "Revisão", status: "review" },
  { name: "Feito", status: "done" },
];

// Phase 3 (T3.1, PRD 5.14, ADR-0004): AI suggestions and their cost.

/** What a suggestion proposes (PRD 5.14). `note` is text only: accepting it applies nothing. */
export const SUGGESTION_KINDS = [
  "create_task",
  "update_task",
  "move_task",
  "add_criteria",
  "split_task",
  "note",
] as const;
export type SuggestionKind = (typeof SUGGESTION_KINDS)[number];

/** What produced it. `brain_health` is rules, no AI (T3.2); the others call the model. */
export const SUGGESTION_ORIGINS = [
  "digest",
  "gap_analysis",
  "next_task",
  "split",
  "review",
  "brain_health",
] as const;
export type SuggestionOrigin = (typeof SUGGESTION_ORIGINS)[number];

/** `edited` = accepted after João changed the action. */
export const SUGGESTION_STATES = ["pending", "accepted", "edited", "dismissed"] as const;
export type SuggestionState = (typeof SUGGESTION_STATES)[number];

/** An AI call's purpose (`ai_runs.purpose`): the suggestion origins that use the model. */
export const AI_PURPOSES = ["digest", "gap_analysis", "next_task", "split", "review"] as const;
export type AiPurpose = (typeof AI_PURPOSES)[number];

/** `blocked_budget`: refused before any request left, the month's cap was reached (RF-50). */
export const AI_RUN_STATUSES = ["ok", "error", "blocked_budget"] as const;
export type AiRunStatus = (typeof AI_RUN_STATUSES)[number];

// T3.6 (PRD RF-48): the criteria reviewer.

/**
 * A review of a PR's diff against a card's criteria (`pr_reviews`). `pending`: queued (webhook or
 * a retry); `running`: claimed by a worker; `done`: commented on the card; `failed`: gave up
 * (`error` says why); `skipped`: nothing to review any more (the head moved, the card lost its
 * criteria, AI turned off).
 */
export const PR_REVIEW_STATUSES = ["pending", "running", "done", "failed", "skipped"] as const;
export type PrReviewStatus = (typeof PR_REVIEW_STATUSES)[number];

/** A criterion's verdict. */
export const REVIEW_VERDICTS = ["met", "not_met", "unverifiable"] as const;
export type ReviewVerdict = (typeof REVIEW_VERDICTS)[number];

// T3.3 (RF-44): the weekly digest.

/**
 * A digest's state. `running`: claimed by a run that hasn't finished (a run that died leaves it,
 * and the next one takes it over after `DIGEST_CLAIM_TTL_MS`). `blocked_budget`: the month's AI cap
 * was reached, nothing was sent. `skipped`: nothing to send (AI not configured, no AI project).
 */
export const DIGEST_STATUSES = ["running", "ok", "error", "blocked_budget", "skipped"] as const;
export type DigestStatus = (typeof DIGEST_STATUSES)[number];

/** The digest's e-mail: `not_configured` until an e-mail provider is wired (docs/ai.md). */
export const DIGEST_EMAIL_STATUSES = ["pending", "sent", "failed", "not_configured"] as const;
export type DigestEmailStatus = (typeof DIGEST_EMAIL_STATUSES)[number];
