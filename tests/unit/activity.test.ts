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
});
