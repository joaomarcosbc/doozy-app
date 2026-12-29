import { describe, expect, it } from "vitest";

import { describeActivity } from "@/lib/activity";

describe("describeActivity", () => {
  it("reads older entries that recorded a description edit without its text", () => {
    expect(
      describeActivity({ action: "task.updated", diff: { description: "changed" } }).changes,
    ).toEqual([{ field: "descrição" }]);
  });

  it("checklist ticks read as a sentence; text edits as before → after", () => {
    expect(
      describeActivity({
        action: "checklist.updated",
        diff: { item: "testar", done: { from: false, to: true } },
      }),
    ).toEqual({ summary: "marcou como feito: testar", changes: [] });
    expect(
      describeActivity({
        action: "checklist.updated",
        diff: { item: "b", text: { from: "a", to: "b" } },
      }).changes,
    ).toEqual([{ field: "texto", from: "a", to: "b" }]);
  });

  it("orders lists and unknown fields; unknown actions fall back to their name", () => {
    expect(
      describeActivity({
        action: "column.reordered",
        diff: { order: { from: ["A", "B"], to: ["B", "A"] } },
      }).changes,
    ).toEqual([{ field: "ordem", from: "A, B", to: "B, A" }]);
    expect(
      describeActivity({ action: "brain.synced", diff: { zeta: { from: 1, to: 2 } } }),
    ).toEqual({ summary: "brain.synced", changes: [{ field: "zeta", from: "1", to: "2" }] });
  });

  it("reads a created brain with its PR (T3.7)", () => {
    expect(
      describeActivity({
        action: "project.brain_created",
        diff: {
          brainRepo: { from: null, to: "acme/horta-brain" },
          repo: "acme/horta-brain",
          pull_request: { number: 4, url: "https://github.com/acme/horta-brain/pull/4" },
        },
      }),
    ).toEqual({
      summary: "criou o brain em acme/horta-brain (PR #4)",
      changes: [{ field: "repo do brain", from: "vazio", to: "acme/horta-brain" }],
    });
  });

  it("names the project's link fields in PT-BR", () => {
    expect(
      describeActivity({
        action: "project.updated",
        diff: {
          brainSource: { from: null, to: "upload" },
          automationEnabled: { from: true, to: false },
          planPath: { from: null, to: "produto/Plano.md" },
        },
      }).changes,
    ).toEqual(
      expect.arrayContaining([
        { field: "fonte do brain", from: "vazio", to: "envio (API ou CLI)" },
        { field: "automação de PR", from: "sim", to: "não" },
        { field: "caminho do plano", from: "vazio", to: "produto/Plano.md" },
      ]),
    );
  });

  it("plan imports read as counts; plan updates name the text fields that changed", () => {
    expect(
      describeActivity({
        action: "plan.imported",
        diff: { created: 3, updated: 1, removed: 0, unchanged: 2 },
      }).summary,
    ).toBe("importou o plano: 3 criadas, 1 atualizada, 0 removidas");
    expect(
      describeActivity({
        action: "plan.imported",
        diff: {
          created: 0,
          updated: 0,
          removed: 0,
          questions: { total: 24, open: 4, partial: 1, answered: 19 },
          decisions: { total: 1, added: 0 },
        },
      }).summary,
    ).toBe(
      "importou o plano: 0 criadas, 0 atualizadas, 0 removidas; 24 perguntas (5 sem resposta), 1 decisão",
    );
    expect(
      describeActivity({
        action: "task.plan_updated",
        diff: {
          title: { from: "T1.1 — A", to: "T1.1 — B" },
          planPrompt: "changed",
          planCriteria: "changed",
          planDone: { from: false, to: true },
        },
      }),
    ).toEqual({
      summary: "atualizou pelo plano: prompt, critérios",
      changes: [
        { field: "título", from: "T1.1 — A", to: "T1.1 — B" },
        { field: "feita no plano", from: "não", to: "sim" },
      ],
    });
  });
});
