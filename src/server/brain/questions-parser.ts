import { QUESTION_STATES, type QuestionState } from "@/lib/domain";

import { columnOf, isEmptyCell, readTables, type BrainFileWarning } from "./markdown-tables";

export { QUESTION_STATES, type QuestionState };

/**
 * Open questions parser (PRD 5.10). A pure function: the brain's questions file (Markdown tables) in,
 * the questions out. It never throws on content.
 *
 * - A question is a table row whose ref cell is `P<n>` (bold or not). The ref cell is the column
 *   headed `#` (or `Ref`, `ID`, `Nº`); without one, the first column.
 * - The other columns are found by their header, never by position: `Pergunta` (required: a table
 *   without it isn't a questions table), `Quem`, `Resposta` and, optionally, `Por que importa`.
 * - Empty answer (or a lone dash) = open. An answer starting with `**Parcial` = partial, still waiting.
 *   Anything else = answered.
 * - The `##` heading above the table is the question's group.
 * - `waitingOn` holds the words of `Quem`, uppercased: `J/M` → `["J", "M"]`. "Precisa de mim" is
 *   `waitingOn` containing `J` (the word, never a letter inside another word).
 * - A ref seen twice keeps its first row, with a warning.
 */

export interface BrainQuestion {
  /** `P12`. */
  ref: string;
  number: number;
  /** The `##` heading above the table. */
  group: string | null;
  /** Markdown, as in the cell. */
  question: string;
  /** `Quem` as written, e.g. `J/M`; empty when the table has no such column. */
  who: string;
  /** The words of `who`, uppercased and once each. */
  waitingOn: string[];
  /** `Por que importa`, when the table has it and the cell isn't empty. */
  context: string | null;
  answer: string | null;
  state: QuestionState;
  /** 1-based line of the row. */
  line: number;
  /** Order in the file, from 0. */
  position: number;
}

export interface ParsedQuestions {
  questions: BrainQuestion[];
  warnings: BrainFileWarning[];
}

const REF_HEADERS = new Set(["#", "ref", "id", "n", "no", "nº", "n.º", "numero"]);
/** Up to 9 digits: the number is an `integer` column; a longer ref isn't a question. */
const REF = /^P(\d{1,9})$/i;
const PARTIAL = /^\*\*\s*parcial/i;
const WORD = /[\p{L}\p{N}]+/gu;

export function parseQuestions(markdown: string): ParsedQuestions {
  const questions: BrainQuestion[] = [];
  const warnings: BrainFileWarning[] = [];
  const seen = new Map<string, number>();

  for (const table of readTables(markdown)) {
    const question = columnOf(table.header, (h) => h.startsWith("pergunta"));
    if (question < 0) continue;
    const who = columnOf(table.header, (h) => h === "quem" || h.startsWith("quem "));
    const answer = columnOf(table.header, (h) => h.startsWith("resposta"));
    const context = columnOf(table.header, (h) => h.startsWith("por que"));
    let ref = columnOf(table.header, (h) => REF_HEADERS.has(h));
    if (ref < 0)
      ref = table.header.findIndex((_, i) => ![question, who, answer, context].includes(i));
    if (ref < 0) continue;

    const rows = table.rows.filter((r) => REF.test(cleanRef(r.cells[ref] ?? "")));
    if (rows.length > 0 && who < 0) {
      warnings.push({
        code: "missing_who_column",
        message: "Tabela de perguntas sem a coluna “Quem”: ninguém aparece como responsável.",
        line: table.line,
      });
    }
    if (rows.length > 0 && answer < 0) {
      warnings.push({
        code: "missing_answer_column",
        message: "Tabela de perguntas sem a coluna “Resposta”: todas ficam em aberto.",
        line: table.line,
      });
    }

    for (const row of rows) {
      const match = REF.exec(cleanRef(row.cells[ref]))!;
      const number = Number(match[1]);
      const refText = `P${number}`;
      const first = seen.get(refText);
      if (first !== undefined) {
        warnings.push({
          code: "duplicate_question",
          message: `${refText} aparece de novo (a primeira, na linha ${first}, vale).`,
          line: row.line,
          ref: refText,
        });
        continue;
      }
      seen.set(refText, row.line);
      const cell = (i: number) => (i >= 0 ? (row.cells[i] ?? "") : "");
      const whoText = cell(who);
      const answerText = isEmptyCell(cell(answer)) ? null : cell(answer);
      const questionText = cell(question);
      if (isEmptyCell(questionText)) {
        warnings.push({
          code: "empty_question",
          message: `${refText} sem texto na coluna “Pergunta”.`,
          line: row.line,
          ref: refText,
        });
      }
      questions.push({
        ref: refText,
        number,
        group: table.section,
        question: questionText,
        who: whoText,
        waitingOn: wordsOf(whoText),
        context: isEmptyCell(cell(context)) ? null : cell(context),
        answer: answerText,
        state: answerText === null ? "open" : PARTIAL.test(answerText) ? "partial" : "answered",
        line: row.line,
        position: questions.length,
      });
    }
  }
  return { questions, warnings };
}

/** `**P3**` → `P3`. */
function cleanRef(cell: string): string {
  return cell.replace(/[*_`]/g, "").trim();
}

/** `J/M` → `["J", "M"]`; `JMC` stays one word. */
export function wordsOf(text: string): string[] {
  return [...new Set((text.match(WORD) ?? []).map((w) => w.toUpperCase()))];
}
