/**
 * GitHub-flavoured Markdown tables, for the brain's questions and decisions files (PRD 5.10, 5.11).
 * Pure. A table is a row of cells followed by a delimiter row (`|---|:-:|`); it runs until a blank
 * line or a line without a `|`. Cells split on unescaped pipes (`\|` is a pipe inside a cell, as in
 * GFM). Code fences are opaque: a table inside one is text.
 */

export interface TableRow {
  cells: string[];
  /** 1-based. */
  line: number;
}

export interface MarkdownTable {
  /** Header cells as written (trimmed). */
  header: string[];
  rows: TableRow[];
  /** 1-based line of the header row. */
  line: number;
  /** The nearest `##` heading above the table, if any (a `#` heading clears it). */
  section: string | null;
}

/** Shape of a warning from the brain files' parsers; same as the plan's (`PlanImportWarning`). */
export interface BrainFileWarning {
  code: string;
  message: string;
  line: number;
  ref?: string;
}

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/;
const DELIMITER_CELL = /^:?-+:?$/;

export function readTables(markdown: string): MarkdownTable[] {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const tables: MarkdownTable[] = [];
  let section: string | null = null;
  let fence: string | null = null;

  for (let i = 0; i < lines.length; i++) {
    const text = lines[i];
    const fenceMatch = FENCE.exec(text);
    if (fence) {
      // A closing fence is only the marker (CommonMark).
      if (
        fenceMatch &&
        fenceMatch[1][0] === fence[0] &&
        fenceMatch[1].length >= fence.length &&
        fenceMatch[2].trim() === ""
      ) {
        fence = null;
      }
      continue;
    }
    // A backtick fence's info string can't hold a backtick: ```x``` is inline code, not a fence.
    if (fenceMatch && !(fenceMatch[1][0] === "`" && fenceMatch[2].includes("`"))) {
      fence = fenceMatch[1];
      continue;
    }
    const heading = HEADING.exec(text);
    if (heading) {
      const level = heading[1].length;
      if (level === 1) section = null;
      else if (level === 2) section = cleanHeading(heading[2] ?? "") || null;
      continue;
    }
    if (!text.includes("|") || i + 1 >= lines.length || !isDelimiterRow(lines[i + 1])) continue;

    const header = splitRow(text);
    const table: MarkdownTable = { header, rows: [], line: i + 1, section };
    let j = i + 2;
    for (; j < lines.length; j++) {
      const row = lines[j];
      if (row.trim() === "" || !row.includes("|")) break;
      table.rows.push({ cells: splitRow(row), line: j + 1 });
    }
    tables.push(table);
    i = j - 1;
  }
  return tables;
}

function isDelimiterRow(text: string): boolean {
  if (!text.includes("-")) return false;
  const cells = splitRow(text);
  return cells.length > 0 && cells.every((c) => DELIMITER_CELL.test(c.replace(/\s+/g, "")));
}

/** `| a | b \| c |` → `["a", "b | c"]`. Leading and trailing pipes are optional. */
export function splitRow(text: string): string[] {
  let s = text.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  const cells: string[] = [];
  let current = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "\\" && s[i + 1] === "|") {
      current += "|";
      i++;
    } else if (c === "|") {
      cells.push(current.trim());
      current = "";
    } else {
      current += c;
    }
  }
  cells.push(current.trim());
  return cells;
}

/** `## Title ##` → `Title`. */
function cleanHeading(text: string): string {
  return text.replace(/\s+#+\s*$/, "").trim();
}

/**
 * A header cell for matching: lowercase, without accents, emphasis or punctuation around it
 * (`**Decisão**` → `decisao`).
 */
export function foldHeader(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[*_`]/g, "")
    .replace(/[\s:.]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** The index of the first header cell `match` accepts, or -1. */
export function columnOf(header: string[], match: (folded: string) => boolean): number {
  return header.findIndex((h) => match(foldHeader(h)));
}

/** A cell that only says "nothing": empty, or a lone dash. */
export function isEmptyCell(text: string): boolean {
  return /^[\s—–-]*$/.test(text);
}
