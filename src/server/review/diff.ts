/**
 * The PR diff as the criteria reviewer sends it (T3.6, PRD RF-48). Pure, so the limits and the
 * line numbers are tested without GitHub.
 *
 * GitHub's "list pull request files" gives each file's unified-diff `patch` (absent for binary
 * files and very large diffs). The model gets each file with the new file's line number in front
 * of every added or context line, so it can cite `file:line`; removed lines carry no number. The
 * text is limited: at most `maxFiles` patches and `maxChars` characters in all (`maxFileChars`
 * per file). Past a limit, every file is still listed with its stats, the patches are cut (or
 * left out), and the text says so. Lockfiles and generated migration snapshots are listed
 * without their patch: they only use up the limit.
 */

export type PullRequestFile = {
  filename: string;
  /** `added`, `modified`, `removed`, `renamed`… */
  status: string;
  additions: number;
  deletions: number;
  /** Null: binary, or too large for GitHub to include. */
  patch: string | null;
};

/** A PR as the reviewer reads it from GitHub. */
export type PullRequestDiff = {
  number: number;
  state: "open" | "closed" | "merged";
  draft: boolean;
  headSha: string;
  /** The head branch's repo (`owner/name`): another one for a fork; null when the fork is gone. */
  headRepo: string | null;
  /** GitHub's `author_association` (`OWNER`, `MEMBER`, `COLLABORATOR`, `CONTRIBUTOR`, …). */
  authorAssociation: string | null;
  /** The PR's page, `https://github.com/owner/repo/pull/N`. */
  url: string;
  files: PullRequestFile[];
  /** False when the PR has more files than were read (GitHub lists at most 3000). */
  filesComplete: boolean;
};

export type DiffLimits = { maxFiles: number; maxChars: number; maxFileChars: number };

export const DIFF_LIMITS: DiffLimits = { maxFiles: 60, maxChars: 60_000, maxFileChars: 12_000 };

/** Files whose diff says nothing about the criteria and is often huge. */
const GENERATED =
  /(^|\/)(pnpm-lock\.yaml|package-lock\.json|yarn\.lock|bun\.lockb?|Cargo\.lock|poetry\.lock|go\.sum)$|(^|\/)drizzle\/meta\/.+\.json$/;

export type ReviewDiff = {
  /** What goes to the model, inside `<diff>` (escaped by the caller). */
  text: string;
  truncated: boolean;
  /** Every file of the PR (as read), and the new-file line numbers the text shows for it. */
  lines: Map<string, Set<number>>;
};

const HUNK = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/**
 * A patch with the new file's line numbers: `+   12 | text` for an added line, `    13 | text`
 * for context, `-      | text` for a removed one. Hunk headers are kept as they are.
 */
export function numberPatch(patch: string): { text: string; lines: number[] } {
  const out: string[] = [];
  const lines: number[] = [];
  let next = 0;
  const raws = patch.split("\n");
  for (const [i, raw] of raws.entries()) {
    const hunk = HUNK.exec(raw);
    if (hunk) {
      next = Number(hunk[1]);
      out.push(raw);
      continue;
    }
    if (raw.startsWith("\\")) continue; // "\ No newline at end of file"
    const mark = raw[0];
    const body = raw.slice(1);
    if (mark === "-") {
      out.push(`-${"".padStart(6)} | ${body}`);
    } else if (mark === "+" || mark === " ") {
      out.push(`${mark === "+" ? "+" : " "}${String(next).padStart(6)} | ${body}`);
      lines.push(next);
      next++;
    } else if (raw === "") {
      // An empty string is either the split's leftover after a final "\n" (nothing to number)
      // or, inside a hunk, a blank context line whose leading space was stripped on the way
      // (editors and some tools trim it). The second still takes a line in the new file:
      // skipping it would shift every number after it.
      if (i === raws.length - 1 || next === 0) continue;
      out.push(` ${String(next).padStart(6)} | `);
      lines.push(next);
      next++;
    } else {
      out.push(raw);
    }
  }
  return { text: out.join("\n"), lines };
}

/** Cuts numbered patch text at a line boundary, keeping only the lines that stay. */
function cut(text: string, lines: number[], max: number): { text: string; lines: number[] } {
  if (text.length <= max) return { text, lines };
  const kept: string[] = [];
  const shown: number[] = [];
  let size = 0;
  for (const line of text.split("\n")) {
    if (size + line.length + 1 > max) break;
    kept.push(line);
    size += line.length + 1;
    const n = /^[+ ]\s*(\d+) \| /.exec(line);
    if (n) shown.push(Number(n[1]));
  }
  return { text: kept.join("\n"), lines: lines.filter((l) => shown.includes(l)) };
}

export function buildReviewDiff(pr: PullRequestDiff, limits: DiffLimits = DIFF_LIMITS): ReviewDiff {
  const lines = new Map<string, Set<number>>();
  const sections: string[] = [];
  let used = 0;
  let patches = 0;
  let truncated = !pr.filesComplete;

  for (const file of pr.files) {
    lines.set(file.filename, new Set());
    const head = `### ${file.filename} (${file.status}, +${file.additions} −${file.deletions})`;
    if (!file.patch) {
      sections.push(`${head}\n[sem patch: arquivo binário ou grande demais para o GitHub]`);
      continue;
    }
    if (GENERATED.test(file.filename)) {
      sections.push(`${head}\n[arquivo gerado: patch omitido]`);
      continue;
    }
    const left = limits.maxChars - used;
    if (patches >= limits.maxFiles || left < 200) {
      truncated = true;
      sections.push(`${head}\n[patch omitido: limite do diff atingido]`);
      continue;
    }
    const numbered = numberPatch(file.patch);
    const max = Math.min(limits.maxFileChars, left);
    const shown = cut(numbered.text, numbered.lines, max);
    const wasCut = shown.text.length < numbered.text.length;
    if (wasCut) truncated = true;
    for (const l of shown.lines) lines.get(file.filename)!.add(l);
    sections.push(
      `${head}\n${shown.text}${wasCut ? "\n[patch cortado aqui: limite do diff atingido]" : ""}`,
    );
    used += shown.text.length;
    patches++;
  }

  const header = [
    `PR #${pr.number}, commit ${pr.headSha.slice(0, 12)}, ${pr.files.length} arquivo(s)${pr.filesComplete ? "" : " (lista incompleta: o PR tem mais arquivos)"}.`,
    truncated
      ? "ATENÇÃO: o diff foi cortado (limite de tamanho). Arquivos sem patch ou com patch cortado não podem servir de evidência; um critério que dependa deles é não verificável."
      : "O diff está completo.",
    "Cada linha adicionada (+) ou de contexto tem o número da linha no arquivo novo; linhas removidas (-) não têm número.",
  ].join("\n");
  return { text: `${header}\n\n${sections.join("\n\n")}`, truncated, lines };
}
