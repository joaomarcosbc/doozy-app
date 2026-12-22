import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { parseDecisions } from "@/server/brain/decisions-parser";

const fixture = readFileSync(join("tests/fixtures/brain", "decisions.md"), "utf8");

describe("parseDecisions", () => {
  const { decisions, warnings } = parseDecisions(fixture);

  it("reads every row, in file order, with the date as ISO", () => {
    expect(decisions.map((d) => d.date)).toEqual([
      "2026-11-20",
      "2026-11-12",
      "2026-11-05",
      null,
      null,
    ]);
    expect(decisions[0]).toMatchObject({
      dateText: "20/11/2026",
      decision: "**Gotejamento** em todos os canteiros",
      position: 0,
      line: 7,
    });
  });

  it("keeps the ADR cell and its links; a dash or an empty cell is no ADR", () => {
    expect(decisions[0]).toMatchObject({
      adr: "[ADR-0002](arquitetura/adr/0002-rega.md)",
      links: [{ label: "ADR-0002", href: "arquitetura/adr/0002-rega.md" }],
    });
    expect(decisions[1]).toMatchObject({ adr: null, links: [] });
    expect(decisions[2].links).toEqual([
      { label: "ADR-0001", href: "arquitetura/adr/0001-placa.md" },
      { label: "nota", href: "dominio/placa.md" },
    ]);
    expect(decisions[3].adr).toBeNull();
    // An ADR named without a link is kept as text.
    expect(decisions[4]).toMatchObject({ adr: "ADR-0000", links: [] });
  });

  it("a date that isn't dd/mm/aaaa (or doesn't exist) is kept as text, with a warning", () => {
    expect(decisions[3]).toMatchObject({ date: null, dateText: "out/2026" });
    expect(decisions[4]).toMatchObject({ date: null, dateText: "31/02/2026" });
    expect(warnings.map((w) => [w.code, w.line])).toEqual([
      ["invalid_date", 10],
      ["invalid_date", 11],
    ]);
  });

  it("finds the columns by header, in any order; ADR is optional", () => {
    const md = [
      "| ADR | Decisão | Data |",
      "|---|---|---|",
      "| [ADR-1](a.md) | Uma | 01/02/2026 |",
      "",
      "| Decisão | Data |",
      "|---|---|",
      "| Outra | 1/2/2026 |",
    ].join("\n");
    expect(parseDecisions(md).decisions).toEqual([
      expect.objectContaining({
        date: "2026-02-01",
        decision: "Uma",
        links: [{ label: "ADR-1", href: "a.md" }],
      }),
      expect.objectContaining({ date: "2026-02-01", decision: "Outra", adr: null, position: 1 }),
    ]);
  });

  it("ignores other tables, empty rows and code blocks", () => {
    const md = [
      "| Item | Valor |",
      "|---|---|",
      "| 01/01/2026 | x |",
      "",
      "| Data | Decisão | ADR |",
      "|---|---|---|",
      "| 02/01/2026 | | — |",
      "",
      "```",
      "| Data | Decisão | ADR |",
      "|---|---|---|",
      "| 03/01/2026 | Dentro do código | — |",
      "```",
    ].join("\n");
    expect(parseDecisions(md).decisions).toEqual([]);
  });

  it("never throws on odd input", () => {
    for (const md of ["", "| Data | Decisão |\n|---|---|\n|", "| Data | Decisão |\n|---|"]) {
      expect(() => parseDecisions(md)).not.toThrow();
    }
  });
});
