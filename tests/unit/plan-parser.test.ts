import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { parsePlan, type ParsedPlan, type PlanTask } from "@/server/brain/plan-parser";

// Synthetic plans (tests/fixtures/plans/), written for these tests: none of it comes from a brain.
const fixture = (name: string) => readFileSync(`tests/fixtures/plans/${name}.md`, "utf8");

function task(plan: ParsedPlan, ref: string): PlanTask {
  const found = plan.tasks.find((t) => t.ref === ref);
  if (!found) throw new Error(`${ref} not parsed`);
  return found;
}

const codes = (plan: ParsedPlan, ref?: string) =>
  plan.warnings.filter((w) => ref === undefined || w.ref === ref).map((w) => w.code);

describe("parsePlan: the PRD 5.9 format", () => {
  const plan = parsePlan(fixture("canonical"));

  it("reads phases and tasks in order, ignoring sections and code outside phases", () => {
    expect(plan.errors).toEqual([]);
    expect(plan.phases).toEqual([
      { ref: "FASE 0", number: 0, title: "Fundação", notes: null, line: 22, position: 0 },
      { ref: "FASE 1", number: 1, title: "Canteiros", notes: null, line: 54, position: 1 },
    ]);
    expect(plan.tasks.map((t) => [t.ref, t.kind, t.phaseRef, t.position])).toEqual([
      ["T0.1", "task", "FASE 0", 0],
      ["T0.2", "task", "FASE 0", 1],
      ["S1.1", "spike", "FASE 1", 2],
      ["T1.1", "task", "FASE 1", 3],
      ["T1.10", "task", "FASE 1", 4],
    ]);
    expect(plan.warnings).toEqual([]);
  });

  it("reads a done task with its status, prompt and criteria", () => {
    expect(task(plan, "T0.1")).toEqual({
      ref: "T0.1",
      kind: "task",
      title: "T0.1 — Esqueleto do app",
      name: "Esqueleto do app",
      phaseRef: "FASE 0",
      position: 0,
      line: 24,
      endLine: 35,
      prompt:
        'Crie o esqueleto do app da horta com uma página inicial que diz "Olá, horta".\n' +
        "Configure lint, testes e CI.",
      criteria: [
        { text: "A página inicial abre.", done: true },
        { text: "A integração contínua passa.", done: true },
      ],
      dependsOn: [],
      dependsOnPhases: [],
      dependsText: null,
      pendencies: [],
      notes:
        "**Status:** FEITO 03/02/2026. PR #1. Notas:\n" +
        "- O app nasceu com o gerador padrão.\n" +
        "- O CI roda lint e testes.",
      done: true,
      doneAt: "2026-02-03",
    });
  });

  it("keeps the plan's checked state, notes in order and pendencies apart", () => {
    const t = task(plan, "T0.2");
    expect(t.done).toBe(false);
    expect(t.doneAt).toBeNull();
    expect(t.dependsOn).toEqual(["T0.1"]);
    expect(t.criteria).toEqual([
      { text: "O banco novo já nasce com as tabelas.", done: true },
      { text: "Um teste recusa rega sem canteiro.", done: false },
    ]);
    expect(t.notes).toBe(
      "**Como ficou:**\n- Regas guardam o volume em litros.\n- Plantas têm nome popular e científico.",
    );
    expect(t.pendencies).toEqual(["**PENDÊNCIA:** quem pode apagar um canteiro? Ver P3."]);
  });

  it("reads spikes, several dependencies, loose paragraphs and two-digit refs", () => {
    expect(task(plan, "S1.1").title).toBe("S1.1 — Spike: sensor de umidade");
    expect(task(plan, "S1.1").notes).toBe("**Origem:** pedido da reunião de vizinhos.");
    expect(task(plan, "T1.1").dependsOn).toEqual(["T0.1", "S1.1"]);
    expect(task(plan, "T1.1").notes).toBe("Um parágrafo solto vira nota.");
    expect(task(plan, "T1.10").dependsOn).toEqual(["T1.1"]);
    // The last task stops at the appendix heading.
    expect(task(plan, "T1.10").endLine).toBe(83);
  });

  it("gives every task with a prompt label a non-empty prompt", () => {
    for (const t of plan.tasks) expect(t.prompt?.length).toBeGreaterThan(0);
  });
});

describe("parsePlan: format variations", () => {
  const plan = parsePlan(fixture("variations"));

  it("never errors on the variations, and counts every task heading", () => {
    expect(plan.errors).toEqual([]);
    expect(plan.tasks.map((t) => t.ref)).toEqual([
      "T0.1",
      "T0.2",
      "T0.3",
      "T0.4",
      "T1.1",
      "T1.2",
      "T1.2b",
      "T2.1",
      "T2.2",
      "T2.3",
      "T2.4",
      "T8.1",
    ]);
  });

  it("reads done from the title suffix, with the first date", () => {
    const t = task(plan, "T0.1");
    expect(t).toMatchObject({ title: "T0.1 — Projeto base", done: true, doneAt: "2026-03-14" });
    expect(t.criteria).toEqual([{ text: "O projeto sobe.", done: true }]);
    expect(t.notes).toBe("**Como ficou** (anotado no fim):\n- O botão de entrar ficou azul.");
    expect(t.pendencies).toEqual(["**Pendência aberta (base):** falta escolher o ícone."]);
  });

  it("reads done from a lowercase status; other statuses are not done", () => {
    expect(task(plan, "T0.2")).toMatchObject({ done: true, doneAt: "2026-04-02" });
    expect(task(plan, "T0.3")).toMatchObject({ done: false, doneAt: null });
    expect(task(plan, "T0.3").notes).toBe("**Status:** PARCIAL 05/04/2026, esperando a P7.");
  });

  it("warns when the title and the status disagree, and keeps it done", () => {
    expect(task(plan, "T0.4")).toMatchObject({ done: true, doneAt: "2026-04-10" });
    expect(codes(plan, "T0.4")).toEqual(["done_conflict"]);
  });

  it("reads a prompt after a blank line, with empty quote lines and a list", () => {
    expect(task(plan, "T0.2").prompt).toBe(
      "Leia a configuração do ambiente.\n\n- Porta HTTP.\n- URL do banco.",
    );
  });

  it("reads a prompt without a blockquote, with a warning", () => {
    expect(task(plan, "T0.3").prompt).toBe(
      "Implemente login por e-mail com link mágico.\nSem senha.",
    );
    expect(task(plan, "T2.3").prompt).toBe(
      "Rode a lista de verificação inteira\ne escreva o relatório.",
    );
    expect(codes(plan, "T2.3")).toEqual(["prompt_without_blockquote"]);
  });

  it("reads wrapped criteria, criteria after a blank line and bullets without a box", () => {
    expect(task(plan, "T0.3").criteria).toEqual([
      { text: "Login por link funciona; o link vale por 15 minutos e só uma vez.", done: false },
      { text: "Logout apaga a sessão.", done: false },
      { text: "Item que vem depois de uma linha em branco.", done: false },
      { text: "Item sem caixa de marcar.", done: false },
    ]);
    expect(codes(plan, "T0.3")).toEqual([
      "prompt_without_blockquote",
      "criterion_without_checkbox",
    ]);
  });

  it("reads a pendency without a quote, with its question ref", () => {
    expect(task(plan, "T0.3").pendencies).toEqual([
      "**PENDÊNCIA P7:** qual serviço manda os links de entrada?",
    ]);
  });

  it("splits a pendency out of a longer quote, keeping its plain paragraphs", () => {
    const t = task(plan, "T1.1");
    expect(t.pendencies).toEqual([
      "**PENDÊNCIA:** a barraca pode ter dois donos?\nPergunta aberta com a associação.\n\n" +
        "Isto continua a pendência.",
    ]);
    expect(t.notes).toBe(
      [
        "> **Faltou olhar:** a tela no celular.",
        "> **Atualização (03/05/2026):** isto é uma nota.",
        "#### Detalhes",
        "Um subtítulo dentro da tarefa vira nota.",
        "```text\n### T9.1 — dentro de código\n**Prompt:**\n> também dentro de código\n```",
      ].join("\n\n"),
    );
  });

  it("keeps a phase's intro as its notes", () => {
    expect(plan.phases.map((p) => [p.ref, p.notes])).toEqual([
      ["FASE 0", null],
      [
        "FASE 1",
        "A fase das barracas começa depois da fundação.\n\n" +
          "**Resumo em 01/05/2026:** metade das telas pronta.",
      ],
      ["FASE 2", null],
    ]);
  });

  it("reads dependency variants", () => {
    const deps = (ref: string) => {
      const t = task(plan, ref);
      return { on: t.dependsOn, phases: t.dependsOnPhases, text: t.dependsText };
    };
    expect(deps("T0.2")).toEqual({ on: ["T0.1"], phases: [], text: "T0.1." });
    // A range, in plan order.
    expect(deps("T0.4")).toEqual({ on: ["T0.1", "T0.2", "T0.3"], phases: [], text: "T0.1–T0.3" });
    expect(deps("T1.1")).toEqual({ on: [], phases: ["FASE 0"], text: "Fase 0" });
    // Over two lines; a ref that isn't in the plan is dropped with a warning.
    expect(deps("T1.2")).toEqual({ on: ["T1.1", "T0.2"], phases: [], text: "T1.1, T0.2 e T7.7" });
    expect(plan.warnings).toContainEqual({
      code: "unknown_dependency",
      message: "T1.2 depende de T7.7, que não está no plano.",
      line: 99,
      ref: "T1.2",
    });
    // Extra text is kept for display only.
    expect(deps("T1.2b").on).toEqual(["T1.2"]);
    expect(deps("T2.1").phases).toEqual(["FASE 0", "FASE 1"]);
    expect(deps("T2.2").on).toEqual(["T2.1", "T1.2b"]);
    // `todas`: every phase up to the task's own.
    expect(deps("T2.3").phases).toEqual(["FASE 0", "FASE 1", "FASE 2"]);
    expect(deps("T2.4")).toEqual({ on: [], phases: [], text: "quando der" });
    expect(codes(plan, "T2.4")).toEqual(["unrecognized_dependency"]);
  });

  it("keeps a task without a prompt, with its other blocks as notes", () => {
    const t = task(plan, "T2.1");
    expect(t.prompt).toBeNull();
    expect(t.notes).toBe(
      "**O que fazer:** uma feira de teste num sábado; anotar o que deu errado.",
    );
    expect(plan.warnings).toContainEqual({
      code: "missing_prompt",
      message: "T2.1: sem prompt no plano.",
      line: 117,
      ref: "T2.1",
    });
  });

  it("warns about empty labels", () => {
    expect(task(plan, "T2.2")).toMatchObject({ prompt: null, criteria: [] });
    expect(codes(plan, "T2.2")).toEqual(["empty_prompt", "empty_criteria"]);
  });

  it("reads a quote prompt followed by a label with no blank line", () => {
    expect(task(plan, "T2.4").prompt).toBe("Algo.");
    expect(task(plan, "T2.4").criteria).toEqual([{ text: "Algo feito.", done: false }]);
  });

  it("keeps a task outside a phase, and flags headings that look like tasks", () => {
    expect(task(plan, "T8.1").phaseRef).toBeNull();
    expect(codes(plan, "T8.1")).toEqual(["task_outside_phase", "missing_criteria"]);
    expect(plan.warnings.filter((w) => w.code === "malformed_task_heading")).toMatchObject([
      { line: 151 },
      { line: 153 },
    ]);
  });

  it("returns warnings sorted by line", () => {
    const lines = plan.warnings.map((w) => w.line);
    expect(lines).toEqual([...lines].sort((a, b) => a - b));
  });
});

describe("parsePlan: errors", () => {
  it("reports a repeated task ref and phase with every line", () => {
    const plan = parsePlan(fixture("duplicate"));
    expect(plan.errors).toEqual([
      {
        code: "duplicate_phase_ref",
        message: "FASE 1 aparece mais de uma vez no plano (linhas 3, 21).",
        ref: "FASE 1",
        lines: [3, 21],
      },
      {
        code: "duplicate_task_ref",
        message: "T1.1 aparece mais de uma vez no plano (linhas 5, 23).",
        ref: "T1.1",
        lines: [5, 23],
      },
    ]);
  });
});

describe("parsePlan: robustness", () => {
  it("reads CRLF and a BOM like LF", () => {
    const lf = fixture("variations");
    expect(parsePlan(`﻿${lf.replace(/\n/g, "\r\n")}`)).toEqual(parsePlan(lf));
  });

  it("returns an empty plan for empty or unrelated text", () => {
    const empty = { phases: [], tasks: [], warnings: [], errors: [] };
    expect(parsePlan("")).toEqual(empty);
    expect(parsePlan("# Só um título\n\nE um parágrafo.\n")).toEqual(empty);
  });

  const phases = "## FASE 1 — A\n\n### T1.1 — B\n\n### T1.2 — C\n\n## FASE 2 — D\n\n";

  it("expands a phase range over the plan's phases only, whatever its span", () => {
    const started = performance.now();
    const plan = parsePlan(`${phases}### T2.1 — E\n**Depende de:** Fases 1–99999999\n`);
    expect(performance.now() - started).toBeLessThan(500);
    expect(task(plan, "T2.1").dependsOnPhases).toEqual(["FASE 1", "FASE 2"]);
    expect(plan.warnings.filter((w) => w.code === "unknown_phase")).toMatchObject([
      { message: "T2.1 depende da FASE 99999999, que não está no plano." },
    ]);
  });

  it("never reads a date after a phase as the end of a range", () => {
    const plan = parsePlan(`${phases}### T2.1 — E\n**Depende de:** Fase 1 — 20/12/2026\n`);
    expect(task(plan, "T2.1").dependsOnPhases).toEqual(["FASE 1"]);
    expect(codes(plan, "T2.1")).toEqual(["missing_prompt", "missing_criteria"]);
  });

  it("warns about a reversed range and keeps only its endpoints", () => {
    const plan = parsePlan(`${phases}### T2.1 — E\n**Depende de:** T1.2–T1.1, Fases 2–1\n`);
    expect(task(plan, "T2.1")).toMatchObject({
      dependsOn: ["T1.2", "T1.1"],
      dependsOnPhases: ["FASE 1", "FASE 2"],
    });
    expect(codes(plan, "T2.1").filter((c) => c === "invalid_range")).toHaveLength(2);
  });

  it("parses a 100 KB line of any shape in well under a second", () => {
    const long = 100_000;
    const lines = [
      `### T1.1 — ${" ".repeat(long)}x`,
      `## ${" ".repeat(long)}x`,
      `${"- ".repeat(long / 2)}x`,
      `**Depende de:** ${"— ".repeat(long / 2)}x`,
      `**${" ".repeat(long)}x`,
      `${"T1.1 ".repeat(long / 5)}`,
      `**Depende de:** Fase 1${" ".repeat(long)}x`,
    ];
    for (const line of lines) {
      const started = performance.now();
      parsePlan(`## FASE 1 — A\n\n### T1.2 — B\n${line}\n`);
      expect(performance.now() - started).toBeLessThan(500);
    }
  });

  it("ends the prompt at a pendency quoted right under it", () => {
    for (const between of ["", ">\n"]) {
      const plan = parsePlan(
        `## FASE 1 — A\n\n### T1.1 — B\n**Prompt:**\n> faça x\n${between}> ⚠️ **PENDÊNCIA:** y\n`,
      );
      expect(task(plan, "T1.1")).toMatchObject({
        prompt: "faça x",
        pendencies: ["**PENDÊNCIA:** y"],
      });
    }
  });

  it("ends the prompt at a quoted paragraph that starts with a bold label", () => {
    const plan = parsePlan(
      "## FASE 1 — A\n\n### T1.1 — B\n**Prompt:**\n> faça x\n> **também** isto\n>\n> **Nota:** z\n",
    );
    expect(task(plan, "T1.1")).toMatchObject({
      prompt: "faça x\n**também** isto",
      notes: "> **Nota:** z",
    });
  });

  it("only takes ✅ FEITA/FEITO in the title as done", () => {
    const plan = parsePlan("## FASE 1 — A\n\n### T1.1 — B — ✅ PARCIAL (01/02/2026)\n");
    expect(task(plan, "T1.1")).toMatchObject({
      done: false,
      doneAt: null,
      title: "T1.1 — B — ✅ PARCIAL (01/02/2026)",
    });
    expect(codes(plan, "T1.1")).toContain("unrecognized_done_marker");
  });

  it("keeps a pendency in a phase intro as part of the phase's notes", () => {
    const plan = parsePlan("## FASE 1 — A\n\n> ⚠️ **PENDÊNCIA:** algo da fase.\n\n### T1.1 — B\n");
    expect(plan.phases[0].notes).toBe("> ⚠️ **PENDÊNCIA:** algo da fase.");
    expect(task(plan, "T1.1").pendencies).toEqual([]);
  });

  it("warns about an unclosed code fence and keeps going", () => {
    const plan = parsePlan(
      "## FASE 1 — A\n\n### T1.1 — B\n**Prompt:**\n> c\n\n```\n### T1.2 — D\n",
    );
    expect(plan.tasks.map((t) => t.ref)).toEqual(["T1.1"]);
    expect(task(plan, "T1.1").notes).toBe("```\n### T1.2 — D");
    expect(codes(plan)).toContain("unclosed_code_fence");
  });

  it("a line starting with inline code isn't a fence; a closing fence is only the marker", () => {
    const plan = parsePlan(
      [
        "## FASE 1 — A",
        "",
        "### T1.1 — B",
        "```pnpm i``` antes.",
        "",
        "### T1.2 — C",
        "```js",
        "```js de novo não fecha",
        "```",
        "",
        "### T1.3 — D",
      ].join("\n"),
    );
    expect(plan.tasks.map((t) => t.ref)).toEqual(["T1.1", "T1.2", "T1.3"]);
    expect(codes(plan)).not.toContain("unclosed_code_fence");
  });

  it("warns about an invalid date and a self dependency", () => {
    const plan = parsePlan(
      "## FASE 1 — A\n\n### T1.1 — B — ✅ FEITA (31/02/2026)\n**Depende de:** T1.1\n",
    );
    expect(task(plan, "T1.1")).toMatchObject({ done: true, doneAt: null, dependsOn: [] });
    expect(codes(plan, "T1.1")).toEqual([
      "invalid_date",
      "missing_prompt",
      "missing_criteria",
      "self_dependency",
    ]);
  });

  it("never throws on scrambled plan lines", () => {
    const pieces = fixture("variations").split("\n");
    let seed = 7;
    const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let n = 0; n < 200; n++) {
      const lines = Array.from({ length: 40 }, () => pieces[Math.floor(random() * pieces.length)]);
      expect(() => parsePlan(lines.join("\n"))).not.toThrow();
    }
  });
});
