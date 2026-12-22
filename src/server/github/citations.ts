/**
 * What a branch name, PR title/body or commit message cites (PRD 5.12). Pure, so it's tested on
 * its own; the service decides which citations count for which repo.
 *
 * - `KEY-N` (e.g. `SCA-42`), any case: a card of any project, in any linked repo.
 * - A plan ref as a word (`T2.4`, `t1.1-upload`, `feat/t0.2-banco`), any case: only in the app repo
 *   of a project with a plan, because `T1.1` exists in many plans.
 */
export type Citations = {
  /** `KEY-N`, the key uppercased. */
  keys: Array<{ key: string; number: number }>;
  /** Plan refs as plans write them: `T2.4`, `S1.1`, `T3.1b`. */
  planRefs: string[];
};

// Not after a letter, digit or `-` (`XSCA-1`, `A-B-1`), not followed by a digit or letter.
const KEY_REF = /(?<![\p{L}\p{N}-])([a-z]{2,6})-(\d{1,9})(?![\p{L}\p{N}])/giu;
// A word: not after a letter, digit or `.`; not followed by a letter, digit, or `.digit` (so
// `T1.1` is not found in `T1.10` or `T1.1.2`). An optional one-letter suffix (`T3.1b`).
const PLAN_REF = /(?<![\p{L}\p{N}.])([ts]\d+(?:\.\d+)*)([a-z]?)(?![\p{L}\p{N}]|\.\d)/giu;

export function findCitations(...texts: Array<string | null | undefined>): Citations {
  const keys = new Map<string, { key: string; number: number }>();
  const planRefs = new Set<string>();
  for (const text of texts) {
    if (!text) continue;
    for (const m of text.matchAll(KEY_REF)) {
      const key = m[1].toUpperCase();
      const number = Number(m[2]);
      if (number > 0) keys.set(`${key}-${number}`, { key, number });
    }
    for (const m of text.matchAll(PLAN_REF)) {
      planRefs.add(m[1].toUpperCase() + m[2].toLowerCase());
    }
  }
  return { keys: [...keys.values()], planRefs: [...planRefs] };
}
