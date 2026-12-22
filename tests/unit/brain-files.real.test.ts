import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { ME } from "@/lib/domain";
import { parseDecisions } from "@/server/brain/decisions-parser";
import { splitRow } from "@/server/brain/markdown-tables";
import { parseQuestions } from "@/server/brain/questions-parser";

// The real questions and decisions live in private brains on João's machine. This file holds only
// their paths, never their text, and skips each file that isn't there (CI). Expected counts come
// from the raw lines, so the test keeps passing as the brains grow.
const QUESTIONS = [
  { name: "SCA", path: "dev/sca/brain/operacao/perguntas-para-o-cliente.md" },
  { name: "Doozy", path: "dev/doozy/brain/operacao/perguntas-em-aberto.md" },
];
const DECISIONS = [
  { name: "SCA", path: "dev/sca/brain/decisoes.md" },
  { name: "Univet", path: "dev/univet/brain/decisoes.md" },
  { name: "Doozy", path: "dev/doozy/brain/decisoes.md" },
];

const read = (path: string) => readFileSync(join(homedir(), path), "utf8");
const exists = (path: string) => existsSync(join(homedir(), path));

describe("parseQuestions on the real brains", () => {
  for (const file of QUESTIONS) {
    it.skipIf(!exists(file.path))(`${file.name}: every question, by state`, () => {
      const markdown = read(file.path);
      const lines = markdown.split("\n");
      const { questions, warnings } = parseQuestions(markdown);

      const rows = lines.filter((l) => /^\|\s*\**P\d+\**\s*\|/.test(l));
      expect(questions.length).toBeGreaterThan(0);
      expect(questions).toHaveLength(rows.length);
      expect(warnings).toEqual([]);
      expect(questions.every((q) => q.group !== null && q.question.trim() !== "")).toBe(true);

      // Cross-check each row against its own table's header, read here by position.
      for (const q of questions) {
        let h = q.line - 1;
        while (h > 0 && !/^\|[\s:|-]+\|\s*$/.test(lines[h])) h--;
        const header = splitRow(lines[h - 1]);
        const cells = splitRow(lines[q.line - 1]);
        const answer = cells[header.indexOf("Resposta")] ?? "";
        const who = cells[header.indexOf("Quem")] ?? "";
        const expected = /^[\s—–-]*$/.test(answer)
          ? "open"
          : answer.startsWith("**Parcial")
            ? "partial"
            : "answered";
        expect(q.state, `${q.ref} state`).toBe(expected);
        expect(q.waitingOn.includes(ME), `${q.ref} waits on J`).toBe(
          who.split(/[^\p{L}\p{N}]+/u).includes(ME),
        );
      }
    });
  }

  it.skipIf(!exists(QUESTIONS[0].path))(
    "SCA: the open questions with J are in Precisa de mim; the answered ones aren't",
    () => {
      const { questions } = parseQuestions(read(QUESTIONS[0].path));
      const withMe = questions.filter((q) => q.waitingOn.includes(ME));
      const queue = withMe.filter((q) => q.state !== "answered");
      expect(queue.length).toBeGreaterThan(0);
      expect(withMe.some((q) => q.state === "answered")).toBe(true);
      expect(queue.every((q) => q.answer === null || /^\*\*Parcial/.test(q.answer))).toBe(true);
      // Others' questions never are.
      expect(questions.some((q) => !q.waitingOn.includes(ME) && q.state === "open")).toBe(true);
    },
  );
});

describe("parseDecisions on the real brains", () => {
  for (const file of DECISIONS) {
    it.skipIf(!exists(file.path))(`${file.name}: every row of the log`, () => {
      const markdown = read(file.path);
      const { decisions, warnings } = parseDecisions(markdown);
      const rows = markdown
        .split("\n")
        .filter(
          (l) => l.startsWith("|") && !/^\|\s*Data\s*\|/.test(l) && !/^\|[\s:|-]+\|\s*$/.test(l),
        );

      expect(decisions.length).toBeGreaterThan(0);
      expect(decisions).toHaveLength(rows.length);
      expect(decisions.every((d) => d.decision.trim() !== "")).toBe(true);
      // Dated rows get an ISO date; the others are warned about, one each.
      const dated = rows.filter((l) => /^\|\s*\d{2}\/\d{2}\/\d{4}\s*\|/.test(l)).length;
      expect(decisions.filter((d) => d.date !== null)).toHaveLength(dated);
      expect(warnings).toHaveLength(rows.length - dated);
      // Every ADR cell with a link has it parsed.
      for (const d of decisions) {
        if (d.adr?.includes("](")) expect(d.links.length).toBeGreaterThan(0);
      }
    });
  }
});
