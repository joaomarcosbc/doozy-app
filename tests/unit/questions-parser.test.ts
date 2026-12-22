import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { parseQuestions, wordsOf } from "@/server/brain/questions-parser";

const fixture = (name: string) => readFileSync(join("tests/fixtures/brain", name), "utf8");
const withoutLines = <T extends { line: number }>(items: T[]) =>
  items.map((item) => ({ ...item, line: 0 }));

describe("parseQuestions", () => {
  const parsed = parseQuestions(fixture("questions.md"));
  const byRef = new Map(parsed.questions.map((q) => [q.ref, q]));

  it("reads every P<n> row of the questions tables, once each, in file order", () => {
    expect(parsed.questions.map((q) => q.ref)).toEqual(["P1", "P2", "P3", "P4", "P5", "P6", "P7"]);
    expect(parsed.questions.map((q) => q.position)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(byRef.get("P5")).toMatchObject({ number: 5, line: 21 });
  });

  it("keeps the cells' Markdown, with escaped pipes as pipes", () => {
    expect(byRef.get("P1")).toMatchObject({
      question: "Qual o tamanho de cada **canteiro** (em m²)?",
      who: "A",
      context: "Define a planta do terreno",
      answer: null,
    });
    expect(byRef.get("P7")!.question).toBe("Precisa de alvará? Com | sem taxa?");
  });

  it("states: empty or a dash = open, **Parcial = partial, anything else = answered", () => {
    expect(byRef.get("P1")!.state).toBe("open");
    expect(byRef.get("P5")).toMatchObject({ state: "open", answer: null });
    expect(byRef.get("P2")!.state).toBe("answered");
    expect(byRef.get("P3")).toMatchObject({
      state: "partial",
      answer: "**Parcial (12/11/2026):** a Ana, falta o reserva",
    });
    expect(parseQuestions(table("| P1 | x | J | **parcial:** quase |")).questions[0].state).toBe(
      "partial",
    );
    // Partial only at the start: a mention later in the answer is an answer.
    expect(
      parseQuestions(table("| P1 | x | J | Sim (não é **Parcial**) |")).questions[0].state,
    ).toBe("answered");
  });

  it("groups by the ## heading above the table", () => {
    expect(byRef.get("P1")!.group).toBe("Bloqueiam o primeiro canteiro");
    expect(byRef.get("P4")!.group).toBe("Bloqueiam o primeiro canteiro");
    expect(byRef.get("P5")!.group).toBe("Antes da colheita");
    expect(parseQuestions(table("| P1 | x | J | |")).questions[0].group).toBeNull();
    // A # heading clears the group; a ### one doesn't replace it.
    const nested = ["## Grupo", "", "### Sub", "", table("| P1 | x | J | |")].join("\n");
    expect(parseQuestions(nested).questions[0].group).toBe("Grupo");
    const cleared = ["## Grupo", "# Outro arquivo", "", table("| P1 | x | J | |")].join("\n");
    expect(parseQuestions(cleared).questions[0].group).toBeNull();
  });

  it("J is a word of Quem, never a letter inside another word", () => {
    const waiting = parsed.questions.filter((q) => q.waitingOn.includes("J")).map((q) => q.ref);
    // P4 (JARDIM) and P6 (Jota) don't wait on J.
    expect(waiting).toEqual(["P2", "P3", "P5", "P7"]);
    expect(wordsOf("J/M")).toEqual(["J", "M"]);
    expect(wordsOf("A/vizinhos")).toEqual(["A", "VIZINHOS"]);
    expect(wordsOf("JMC")).toEqual(["JMC"]);
    expect(wordsOf("**J**, M e J")).toEqual(["J", "M", "E"]);
    expect(wordsOf("")).toEqual([]);
  });

  it("finds the columns by header: another column order gives the same questions", () => {
    const reordered = parseQuestions(fixture("questions-reordered.md"));
    expect(withoutLines(reordered.questions)).toEqual(withoutLines(parsed.questions));
  });

  it("every permutation of the columns gives the same result", () => {
    const header = ["#", "Pergunta", "Quem", "Por que importa", "Resposta"];
    const row = ["P9", "Qual cor?", "J/A", "Placa", "**Parcial:** verde"];
    const base = parseQuestions(markdownTable(header, [row])).questions;
    for (const order of permutations([0, 1, 2, 3, 4])) {
      const md = markdownTable(
        order.map((i) => header[i]),
        [order.map((i) => row[i])],
      );
      expect(parseQuestions(md).questions, order.join(",")).toEqual(base);
    }
    expect(base[0]).toMatchObject({ ref: "P9", state: "partial", waitingOn: ["J", "A"] });
  });

  it("ignores tables without a Pergunta column, rows without a P ref and code blocks", () => {
    expect(byRef.has("P8")).toBe(false);
    expect(byRef.has("P9")).toBe(false);
    const md = table("| P1 | x | J | |\n| nota | solta | | |\n| PX | y | J | |");
    expect(parseQuestions(md).questions.map((q) => q.ref)).toEqual(["P1"]);
  });

  it("a repeated ref keeps the first row, with a warning", () => {
    expect(byRef.get("P3")!.question).toBe("Quem guarda a chave do portão?");
    expect(parsed.warnings).toEqual([
      expect.objectContaining({ code: "duplicate_question", ref: "P3", line: 24 }),
    ]);
  });

  it("without Quem or Resposta columns: warned; nobody waits, everything is open", () => {
    const md = markdownTable(["#", "Pergunta"], [["P1", "Sem dono"]]);
    const result = parseQuestions(md);
    expect(result.questions[0]).toMatchObject({ who: "", waitingOn: [], state: "open" });
    expect(result.warnings.map((w) => w.code)).toEqual([
      "missing_who_column",
      "missing_answer_column",
    ]);
  });

  it("a table without a # column takes the refs from the first free column", () => {
    const md = markdownTable(["Pergunta", "Ref.", "Quem", "Resposta"], [["Qual?", "P2", "J", ""]]);
    expect(parseQuestions(md).questions[0]).toMatchObject({ ref: "P2", question: "Qual?" });
    const noRef = markdownTable(["Código", "Pergunta", "Quem", "Resposta"], [["P4", "x", "J", ""]]);
    expect(parseQuestions(noRef).questions[0].ref).toBe("P4");
  });

  it("never throws on odd input", () => {
    for (const md of ["", "|", "| # |\n|---|", "| a | b |\n|---|---|\n| P1 |", "\r\n|x|\r\n"]) {
      expect(() => parseQuestions(md)).not.toThrow();
    }
    // Short rows read missing cells as empty; CRLF files work.
    const crlf = table("| P1 | Curta |").replace(/\n/g, "\r\n");
    expect(parseQuestions(crlf).questions[0]).toMatchObject({ question: "Curta", state: "open" });
  });
});

function table(...rows: string[]): string {
  return ["| # | Pergunta | Quem | Resposta |", "|---|---|---|---|", ...rows].join("\n");
}

function markdownTable(header: string[], rows: string[][]): string {
  return [header, header.map(() => "---"), ...rows].map((r) => `| ${r.join(" | ")} |`).join("\n");
}

function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items];
  return items.flatMap((item, i) =>
    permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]),
  );
}
