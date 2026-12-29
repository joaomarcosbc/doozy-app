import { describe, expect, it } from "vitest";

import { formatDuration } from "@/lib/dates";
import { buildReviewDiff, numberPatch, type PullRequestDiff } from "@/server/review/diff";
import {
  fileUrl,
  reviewMarkdown,
  reviewOutputError,
  reviewResult,
  type ReviewOutput,
} from "@/server/review/output";

// T3.6: the criteria reviewer's pure parts. Synthetic patches only.

const PATCH = [
  "@@ -1,3 +1,4 @@",
  " import { a } from './a';",
  "-const old = 1;",
  "+const novo = 2;",
  "+const outro = 3;",
  " export { a };",
  "@@ -20,2 +21,2 @@ function f() {",
  "-  return 1;",
  "+  return 2;",
  " }",
  "\\ No newline at end of file",
].join("\n");

const pr = (files: PullRequestDiff["files"], complete = true): PullRequestDiff => ({
  number: 7,
  state: "open",
  draft: false,
  headSha: "a".repeat(40),
  headRepo: "exemplo/app",
  authorAssociation: "OWNER",
  url: "https://github.com/exemplo/app/pull/7",
  files,
  filesComplete: complete,
});

const file = (filename: string, patch: string | null) => ({
  filename,
  status: "modified",
  additions: 2,
  deletions: 1,
  patch,
});

describe("numberPatch", () => {
  it("numbers added and context lines with the new file's line, removed ones not", () => {
    const { text, lines } = numberPatch(PATCH);
    expect(lines).toEqual([1, 2, 3, 4, 21, 22]);
    expect(text).toContain("+     2 | const novo = 2;");
    expect(text).toContain("      4 | export { a };");
    expect(text).toContain("-       | const old = 1;");
    expect(text).toContain("+    21 |   return 2;");
    expect(text).not.toContain("No newline");
  });

  it("a blank context line stripped of its space still takes its line; a final newline doesn't", () => {
    const { text, lines } = numberPatch(["@@ -1,3 +1,3 @@", " a", "", "+c", ""].join("\n"));
    expect(lines).toEqual([1, 2, 3]);
    expect(text).toContain("+     3 | c");
  });
});

describe("buildReviewDiff", () => {
  it("a small PR goes whole, with every file's shown lines", () => {
    const diff = buildReviewDiff(pr([file("src/a.ts", PATCH)]));
    expect(diff.truncated).toBe(false);
    expect(diff.text).toContain("O diff está completo.");
    expect(diff.text).toContain("### src/a.ts (modified, +2 −1)");
    expect([...diff.lines.get("src/a.ts")!]).toEqual([1, 2, 3, 4, 21, 22]);
  });

  it("past the limits: every file listed, patches cut or left out, and it says so", () => {
    const big = [
      "@@ -1,1 +1,400 @@",
      ...Array.from({ length: 400 }, (_, i) => `+linha ${i + 1}`),
    ].join("\n");
    const diff = buildReviewDiff(
      pr([file("src/grande.ts", big), file("src/b.ts", PATCH), file("src/c.ts", PATCH)]),
      { maxFiles: 2, maxChars: 4_000, maxFileChars: 2_000 },
    );
    expect(diff.truncated).toBe(true);
    expect(diff.text).toContain("ATENÇÃO: o diff foi cortado");
    expect(diff.text).toContain("[patch cortado aqui");
    expect(diff.text).toContain("### src/c.ts");
    expect(diff.text).toContain("[patch omitido: limite do diff atingido]");
    const shown = diff.lines.get("src/grande.ts")!;
    expect(shown.has(1)).toBe(true);
    expect(shown.has(400)).toBe(false);
    expect(diff.lines.get("src/c.ts")!.size).toBe(0);
    expect(diff.text.length).toBeLessThan(6_000);
  });

  it("lockfiles and binaries are listed without a patch; an incomplete list is truncated", () => {
    const diff = buildReviewDiff(
      pr(
        [
          file("pnpm-lock.yaml", PATCH),
          file("logo.png", null),
          file("drizzle/meta/0001_snapshot.json", PATCH),
        ],
        false,
      ),
    );
    expect(diff.truncated).toBe(true);
    expect(diff.text).toContain(
      "### pnpm-lock.yaml (modified, +2 −1)\n[arquivo gerado: patch omitido]",
    );
    expect(diff.text).toContain("### logo.png (modified, +2 −1)\n[sem patch");
    expect(diff.text).toContain("lista incompleta");
    expect(diff.lines.has("logo.png")).toBe(true);
  });
});

const output = (over: Partial<ReviewOutput["criteria"][number]>[] = [{}, {}]): ReviewOutput => ({
  summary: "Bom PR.",
  criteria: over.map((o, i) => ({
    criterion: i + 1,
    verdict: "met",
    reason: "Feito.",
    evidence: [{ file: "src/a.ts", line: 2, note: "aqui" }],
    ...o,
  })),
});

describe("reviewOutputError", () => {
  it("accepts one verdict per criterion, numbered once each", () => {
    expect(reviewOutputError(output(), 2)).toBeNull();
    // Evidence outside the diff isn't an error: reviewResult drops it.
    expect(
      reviewOutputError(output([{}, { evidence: [{ file: "src/z.ts", line: 1, note: "" }] }]), 2),
    ).toBeNull();
  });
  it("refuses a wrong count, repeated or out-of-range numbers", () => {
    expect(reviewOutputError(output([{}]), 2)).toBe("criteria_count");
    expect(reviewOutputError(output([{}, { criterion: 1 }]), 2)).toBe("criteria_numbers");
    expect(reviewOutputError(output([{}, { criterion: 3 }]), 2)).toBe("criteria_numbers");
  });
});

describe("reviewResult", () => {
  const lines = new Map([["src/a.ts", new Set([1, 2, 3])]]);
  it("drops evidence outside the diff; a met left with none is unverifiable", () => {
    const result = reviewResult(
      output([
        { evidence: [{ file: "src/z.ts", line: 1, note: "inventado" }] },
        {
          verdict: "not_met",
          evidence: [
            { file: "src/a.ts", line: 99, note: "linha fora" },
            { file: "src/a.ts", line: 3, note: "ok" },
            { file: "src/a.ts", line: null, note: "o arquivo" },
          ],
        },
      ]),
      ["Um", "Dois"],
      { truncated: false, files: 1, lines },
    );
    expect(result.criteria[0]).toMatchObject({ verdict: "unverifiable", evidence: [] });
    expect(result.criteria[0].reason).toContain("Sem evidência no diff");
    expect(result.criteria[1].verdict).toBe("not_met");
    expect(result.criteria[1].evidence.map((e) => e.line)).toEqual([3, null]);
    expect(result.droppedEvidence).toBe(2);
    expect(
      reviewMarkdown({ repo: "o/r", prNumber: 1, prUrl: "u", headSha: "abc1234", result }),
    ).toContain("2 evidência(s) citada(s) fora do diff foram descartadas");
  });
});

describe("reviewMarkdown", () => {
  it("one item per criterion with its icon and evidence links at the head commit", () => {
    const result = reviewResult(
      output([
        {},
        { verdict: "not_met", evidence: [] },
        { verdict: "unverifiable", evidence: [], reason: "Precisa rodar @joao" },
      ]),
      ["Critério um", "Critério dois", "Critério três"],
      { truncated: true, files: 9, lines: new Map([["src/a.ts", new Set([2])]]) },
    );
    const md = reviewMarkdown({
      repo: "exemplo/app",
      prNumber: 7,
      prUrl: "https://github.com/exemplo/app/pull/7",
      headSha: "b".repeat(40),
      result,
      note: "Não comentei no PR.",
    });
    expect(md).toContain("1 de 3 atendido(s)");
    expect(md).toContain("1. ✅ **Atendido**: Critério um");
    expect(md).toContain("2. ❌ **Não atendido**: Critério dois");
    expect(md).toContain("3. ❔ **Não verificável**: Critério três");
    expect(md).toContain(
      `[\`src/a.ts:2\`](https://github.com/exemplo/app/blob/${"b".repeat(40)}/src/a.ts#L2): aqui`,
    );
    expect(md).toContain("foi cortado (9 arquivos)");
    expect(md).toContain("_Não comentei no PR._");
    expect(md).not.toContain("@joao");
  });

  it("the model's text can't mention, cross-reference, link or embed", () => {
    const result = reviewResult(
      output([
        {
          reason:
            "Veja @joao, #12, exemplo/outro#3 e [aqui](https://mal.example) ![x](https://mal.example/i.png)",
        },
      ]),
      ["Critério"],
      { truncated: false, files: 1, lines: new Map([["src/a.ts", new Set([2])]]) },
    );
    const md = reviewMarkdown({
      repo: "exemplo/app",
      prNumber: 7,
      prUrl: "https://github.com/exemplo/app/pull/7",
      headSha: "b".repeat(40),
      result,
    });
    expect(md).not.toMatch(/@joao|#12|outro#3|[^\\]\]\(https:\/\/mal|[^\\]!\\?\[/);
    expect(md).toContain("@\u200bjoao");
    expect(md).toContain("exemplo/outro#\u200b3");
    expect(md).toContain("\\[aqui\\](https://mal.example)");
    // The links built here stay links.
    expect(md).toContain("[#7](https://github.com/exemplo/app/pull/7)");
    expect(md).toContain(`(https://github.com/exemplo/app/blob/${"b".repeat(40)}/src/a.ts#L2)`);
  });

  it("encodes paths in links", () => {
    expect(fileUrl("o/r", "abc", "docs/a b#.md", null)).toBe(
      "https://github.com/o/r/blob/abc/docs/a%20b%23.md",
    );
  });
});

describe("formatDuration", () => {
  it("shows the two largest units", () => {
    expect(formatDuration(30_000)).toBe("< 1 min");
    expect(formatDuration(45 * 60_000)).toBe("45 min");
    expect(formatDuration(135 * 60_000)).toBe("2 h 15 min");
    expect(formatDuration(2 * 3_600_000)).toBe("2 h");
    expect(formatDuration((3 * 24 + 4) * 3_600_000 + 5 * 60_000)).toBe("3 d 4 h");
  });
});
