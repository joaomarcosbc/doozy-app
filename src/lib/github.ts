import { daysBetween, todayISO } from "./dates";
import type { CiState } from "./domain";

/** A PR's state, in PT-BR (T2.8). */
export const PR_STATE_LABELS: Record<string, string> = {
  open: "aberto",
  merged: "mergeado",
  closed: "fechado",
};

/** RF-29: passou · falhou · rodando. */
export const CI_LABELS: Record<CiState, string> = {
  success: "CI passou",
  failure: "CI falhou",
  pending: "CI rodando",
};

/** A deployment status (T2.9), in PT-BR. */
export const DEPLOY_STATE_LABELS: Record<string, string> = {
  success: "no ar",
  failure: "falhou",
  error: "erro",
  in_progress: "em andamento",
  queued: "na fila",
  pending: "pendente",
  inactive: "substituído",
};

/** The tone of a deployment status: passed, failed or running, like the CI's. */
export function deployTone(state: string): CiState {
  if (state === "success" || state === "inactive") return "success";
  if (state === "failure" || state === "error") return "failure";
  return "pending";
}

export type CommitDay<T> = { day: string; label: string; commits: T[] };

const WEEKDAY = new Intl.DateTimeFormat("pt-BR", {
  weekday: "long",
  day: "numeric",
  month: "short",
  timeZone: "UTC",
});

/**
 * Commits grouped by day in João's time zone (T2.9, RF-30), in the order given (newest first):
 * "Hoje", "Ontem", then "segunda-feira, 14 de dez.".
 */
export function groupCommitsByDay<T extends { committedAt: Date }>(
  commits: T[],
  now: Date = new Date(),
): CommitDay<T>[] {
  const today = todayISO(now);
  const days: CommitDay<T>[] = [];
  for (const commit of commits) {
    const day = todayISO(commit.committedAt);
    const last = days.at(-1);
    if (last?.day === day) {
      last.commits.push(commit);
      continue;
    }
    const ago = daysBetween(day, today);
    const label =
      ago === 0 ? "Hoje" : ago === 1 ? "Ontem" : WEEKDAY.format(new Date(`${day}T00:00:00Z`));
    days.push({ day, label, commits: [commit] });
  }
  return days;
}
