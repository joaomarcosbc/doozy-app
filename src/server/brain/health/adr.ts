/**
 * An ADR's header (brain pattern, `arquitetura/adr/NNNN-slug.md`): the `# ADR-0001 — Título` heading
 * and the `- **Status:** Aceito` / `- **Data:** 18/12/2026` lines. Pure; only the first lines matter,
 * so callers may pass just the head of the file.
 */
export type AdrHeader = {
  path: string;
  title: string | null;
  /** As written, e.g. `Aceito (20/12/2026, na T0.1)`. */
  status: string | null;
  /** `YYYY-MM-DD`, from `Data:`; null when absent or not `dd/mm/aaaa`. */
  date: string | null;
};

/** How much of an ADR the header can be in. */
export const ADR_HEAD_CHARS = 4_000;
/** ADRs read per brain (the folder's first ones by name). */
export const MAX_ADRS = 200;

/** `- **Status:** X`, `**Status**: X`, `Status: X`. */
function field(lines: string[], name: string): string | null {
  const re = new RegExp(
    `^\\s*(?:[-*]\\s+)?(?:\\*\\*)?${name}(?:\\*\\*)?\\s*:\\s*(?:\\*\\*)?\\s*(.+?)\\s*$`,
    "i",
  );
  for (const line of lines) {
    const m = re.exec(line);
    if (m) return m[1].replace(/\*\*/g, "").trim() || null;
  }
  return null;
}

/** `18/12/2026` → `2026-12-18`; anything else (or an impossible date) → null. */
export function brDate(text: string | null): string | null {
  const m = /(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(text ?? "");
  if (!m) return null;
  const [d, mo, y] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const iso = `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  const at = new Date(`${iso}T00:00:00Z`);
  return at.getUTCDate() === d && at.getUTCMonth() + 1 === mo ? iso : null;
}

export function parseAdrHeader(path: string, text: string): AdrHeader {
  const lines = text.slice(0, ADR_HEAD_CHARS).split(/\r?\n/).slice(0, 40);
  const heading = lines.find((l) => /^#\s+\S/.test(l));
  return {
    path,
    title: heading ? heading.replace(/^#\s+/, "").trim().slice(0, 200) : null,
    status: field(lines, "Status")?.slice(0, 200) ?? null,
    date: brDate(field(lines, "Data")),
  };
}

/** `Proposto`, `Proposta`, `Proposed`. */
export function isProposed(status: string | null): boolean {
  return /^propos/i.test(status ?? "");
}

/** ADR files: Markdown in the folder, not its README or index. */
export function isAdrFile(name: string): boolean {
  return /\.md$/i.test(name) && !/^(readme|index|template)/i.test(name);
}
