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
