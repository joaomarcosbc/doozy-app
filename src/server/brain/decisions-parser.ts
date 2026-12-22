import { columnOf, isEmptyCell, readTables, type BrainFileWarning } from "./markdown-tables";

/**
 * Decisions log parser (PRD 5.11). A pure function: the brain's `decisoes.md` in, its entries out,
 * in file order (the log keeps the newest on top). It never throws on content.
 *
 * - A decisions table has a `Data` and a `Decisão` column, found by header; `ADR` is optional.
 * - The date is `dd/mm/aaaa`. Any other text (`ago/2026`) is kept as written, without a date, and
 *   warned about.
 * - The ADR cell may hold Markdown links (`[ADR-0003](arquitetura/adr/0003-….md)`); their targets are
 *   kept as written, relative to the decisions file. Empty or a lone dash = no ADR.
 */

export interface DecisionLink {
  label: string;
  href: string;
}

export interface BrainDecision {
  /** `YYYY-MM-DD`; null when the date isn't `dd/mm/aaaa`. */
  date: string | null;
  /** The date cell as written. */
  dateText: string;
  /** Markdown, as in the cell. */
  decision: string;
  /** The ADR cell's Markdown; null when empty. */
  adr: string | null;
  /** The links in the ADR cell. */
  links: DecisionLink[];
  /** 1-based line of the row. */
  line: number;
  /** Order in the file, from 0. */
  position: number;
}

export interface ParsedDecisions {
  decisions: BrainDecision[];
  warnings: BrainFileWarning[];
}

const DATE = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/;
const LINK = /\[([^\]]+)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g;

export function parseDecisions(markdown: string): ParsedDecisions {
  const decisions: BrainDecision[] = [];
  const warnings: BrainFileWarning[] = [];

  for (const table of readTables(markdown)) {
    const date = columnOf(table.header, (h) => h === "data" || h.startsWith("data "));
    const decision = columnOf(table.header, (h) => h.startsWith("decisao"));
    if (date < 0 || decision < 0) continue;
    const adr = columnOf(table.header, (h) => h === "adr" || h.startsWith("adr "));

    for (const row of table.rows) {
      const cell = (i: number) => (i >= 0 ? (row.cells[i] ?? "") : "");
      const text = cell(decision);
      if (isEmptyCell(text)) continue;
      const dateText = cell(date).replace(/[*_]/g, "").trim();
      const iso = toIsoDate(dateText);
      if (!iso) {
        warnings.push({
          code: "invalid_date",
          message: `Data fora do formato dd/mm/aaaa (“${dateText}”): a decisão entra sem data.`,
          line: row.line,
        });
      }
      const adrText = isEmptyCell(cell(adr)) ? null : cell(adr);
      decisions.push({
        date: iso,
        dateText,
        decision: text,
        adr: adrText,
        links: adrText ? linksOf(adrText) : [],
        line: row.line,
        position: decisions.length,
      });
    }
  }
  return { decisions, warnings };
}

function toIsoDate(text: string): string | null {
  const m = DATE.exec(text);
  if (!m) return null;
  const [day, month, year] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) {
    return null;
  }
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function linksOf(text: string): DecisionLink[] {
  return [...text.matchAll(LINK)].map((m) => ({ label: m[1].trim(), href: m[2] }));
}
