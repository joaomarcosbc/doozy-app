import { z } from "zod";

import { REVIEW_VERDICTS, type ReviewVerdict } from "@/lib/domain";
import type { PrReviewResult, ReviewCriterionResult } from "@/server/db/schema";

/**
 * The criteria reviewer's answer (T3.6): the model's structured output, its checks, and the
 * comments made from it. Pure.
 */

/** The structured output. No numeric bounds: the checks below hold the rules instead. */
export const reviewOutput = z
  .object({
    summary: z.string(),
    criteria: z.array(
      z
        .object({
          criterion: z.number(),
          verdict: z.enum(REVIEW_VERDICTS),
          reason: z.string(),
          evidence: z.array(
            z.object({ file: z.string(), line: z.number().nullable(), note: z.string() }).strict(),
          ),
        })
        .strict(),
    ),
  })
  .strict();
export type ReviewOutput = z.output<typeof reviewOutput>;

/**
 * Why the output can't be used, or null: one verdict per criterion, numbered 1..n once each.
 * Evidence outside the diff doesn't fail the review; `reviewResult` drops it.
 */
export function reviewOutputError(output: ReviewOutput, criteriaCount: number): string | null {
  if (output.criteria.length !== criteriaCount) return "criteria_count";
  const seen = new Set<number>();
  for (const c of output.criteria) {
    if (!Number.isInteger(c.criterion) || c.criterion < 1 || c.criterion > criteriaCount) {
      return "criteria_numbers";
    }
    if (seen.has(c.criterion)) return "criteria_numbers";
    seen.add(c.criterion);
  }
  return null;
}

/**
 * The stored result: the model's verdicts with the criteria's text, in the card's order. Evidence
 * naming a file or a line the diff didn't show is dropped (counted in `droppedEvidence`); a
 * `met` left with none becomes `unverifiable`.
 */
export function reviewResult(
  output: ReviewOutput,
  criteria: string[],
  diff: { truncated: boolean; files: number; lines: Map<string, Set<number>> },
): PrReviewResult {
  const byNumber = new Map(output.criteria.map((c) => [c.criterion, c]));
  let dropped = 0;
  const inDiff = (e: { file: string; line: number | null }) => {
    const shown = diff.lines.get(e.file);
    return !!shown && (e.line === null || (Number.isInteger(e.line) && shown.has(e.line)));
  };
  return {
    summary: output.summary.trim(),
    criteria: criteria.map((text, i): ReviewCriterionResult => {
      const c = byNumber.get(i + 1)!;
      const evidence = c.evidence.filter(inDiff);
      dropped += c.evidence.length - evidence.length;
      const unsupported = c.verdict === "met" && evidence.length === 0;
      return {
        criterion: i + 1,
        text,
        verdict: unsupported ? "unverifiable" : c.verdict,
        reason: unsupported
          ? `${c.reason.trim()} (Sem evidência no diff: conta como não verificável.)`.trim()
          : c.reason.trim(),
        evidence: evidence.map((e) => ({ file: e.file, line: e.line, note: e.note.trim() })),
      };
    }),
    truncated: diff.truncated,
    files: diff.files,
    ...(dropped > 0 ? { droppedEvidence: dropped } : {}),
  };
}

export const VERDICT_ICONS: Record<ReviewVerdict, string> = {
  met: "✅",
  not_met: "❌",
  unverifiable: "❔",
};

export const VERDICT_LABELS: Record<ReviewVerdict, string> = {
  met: "Atendido",
  not_met: "Não atendido",
  unverifiable: "Não verificável",
};

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
/**
 * The model's text (which may echo a fork's diff) shown as plain text: no `@login` pings anyone,
 * no `#N` or `owner/repo#N` cross-references another issue or PR, and `[`, `]`, `!` can't make
 * links or images. A zero-width space breaks mentions and references; brackets and `!` get
 * Markdown's backslash escape. The links built here (evidence, the PR) don't go through it.
 */
const quiet = (text: string) =>
  oneLine(text)
    .replace(/([@#])(?=[A-Za-z0-9])/g, "$1\u200b")
    .replace(/[[\]!]/g, "\\$&");
const clip = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max)}…`);

/** Evidence links shown per criterion (the stored result keeps them all). */
const MAX_EVIDENCE = 5;

/** A link to the file (and line) at the reviewed commit. */
export function fileUrl(repo: string, sha: string, file: string, line: number | null) {
  const path = file.split("/").map(encodeURIComponent).join("/");
  return `https://github.com/${repo}/blob/${sha}/${path}${line ? `#L${line}` : ""}`;
}

export type ReviewCommentInput = {
  repo: string;
  prNumber: number;
  prUrl: string;
  headSha: string;
  result: PrReviewResult;
  /** A line about the PR comment (posted, off, no permission), on the card's comment only. */
  note?: string | null;
  /** The card, cited in the PR's comment. */
  cardRef?: string;
};

/** The review as Markdown, in PT-BR: one item per criterion with its verdict and evidence. */
export function reviewMarkdown(input: ReviewCommentInput): string {
  const { result } = input;
  const met = result.criteria.filter((c) => c.verdict === "met").length;
  const out = [
    `**Revisão dos critérios**${input.cardRef ? ` de ${input.cardRef}` : ""} no PR [#${input.prNumber}](${input.prUrl}), commit \`${input.headSha.slice(0, 7)}\`: ${met} de ${result.criteria.length} atendido(s).`,
    "",
  ];
  if (result.summary) out.push(clip(quiet(result.summary), 1_000), "");
  for (const c of result.criteria) {
    out.push(
      `${c.criterion}. ${VERDICT_ICONS[c.verdict]} **${VERDICT_LABELS[c.verdict]}**: ${clip(quiet(c.text), 300)}`,
    );
    if (c.reason) out.push(`   ${clip(quiet(c.reason), 800)}`);
    for (const e of c.evidence.slice(0, MAX_EVIDENCE)) {
      const where = `${e.file}${e.line ? `:${e.line}` : ""}`;
      out.push(
        `   - [\`${where.replace(/`/g, "")}\`](${fileUrl(input.repo, input.headSha, e.file, e.line)})${e.note ? `: ${clip(quiet(e.note), 300)}` : ""}`,
      );
    }
  }
  out.push("");
  if (result.truncated) {
    out.push(
      `_O diff era grande e foi cortado (${result.files} arquivos): o que ficou de fora conta como não verificável._`,
    );
  }
  if (result.droppedEvidence) {
    out.push(`_${result.droppedEvidence} evidência(s) citada(s) fora do diff foram descartadas._`);
  }
  if (input.note) out.push(`_${input.note}_`);
  out.push("_Revisão automática por IA (Doozy): confira antes de mover o cartão._");
  return out.join("\n");
}
