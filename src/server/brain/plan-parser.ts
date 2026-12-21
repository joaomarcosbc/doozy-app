/**
 * Implementation plan parser (PRD 5.9). A pure function: Markdown in, structure out. It never throws
 * on content: what it doesn't recognise becomes a note, ambiguities become `warnings`, and what must
 * stop an import (a repeated task or phase ref) becomes `errors`.
 *
 * - `## FASE 0 — Title` opens a phase (an epic). Any other `#`/`##` heading closes it; sections
 *   outside phases (`## 0. Como usar…`, appendices) are ignored.
 * - `### T1.2 — Title`, `### S1.1 — …` (spike), `### T3.1b — …` open a task, which runs until the next
 *   heading of level 1 to 3. A `— ✅ FEITA (dd/mm/aaaa, …)` suffix marks it done in the plan.
 * - Inside a task, a line starting with one of these bold labels opens a block: `**Status:**` (done
 *   when it starts with `FEITO`/`FEITA`; the block is kept as a note), `**Depende de:**`,
 *   `**Prompt:**` (then a blockquote), `**Critérios de aceite:**` (then `- [ ]`/`- [x]` items). A
 *   pendency is a paragraph or quote starting with `⚠️ **PENDÊNCIA…**` (or `**Pendência…**`). Every
 *   other paragraph, list or quote is a note, in document order.
 * - Code fences are opaque: a heading or label inside one is text.
 */

export type PlanTaskKind = "task" | "spike";

export interface PlanPhase {
  /** `FASE 0`: the epic's `plan_ref`. */
  ref: string;
  number: number;
  title: string;
  /** Markdown between the phase heading and the next heading, if any. */
  notes: string | null;
  /** 1-based line of the heading. */
  line: number;
  position: number;
}

/** Same shape as `tasks.plan_criteria`. */
export interface PlanCriterion {
  text: string;
  done: boolean;
}

export interface PlanTask {
  /** `T1.2`, `S1.1`, `T3.1b`: the card's `plan_ref`. */
  ref: string;
  kind: PlanTaskKind;
  /** Card title: `T1.2 — Title`, without the done suffix. */
  title: string;
  /** The title without the ref. */
  name: string;
  phaseRef: string | null;
  position: number;
  /** 1-based lines of the heading and of the task's last non-blank line. */
  line: number;
  endLine: number;
  /** Markdown without the `> ` markers; null when the plan has no prompt. */
  prompt: string | null;
  criteria: PlanCriterion[];
  /** Task refs this task depends on, ranges expanded; only refs that exist in the plan. */
  dependsOn: string[];
  /**
   * Phase refs this task depends on (`Depende de: Fase 2`). `todas` lists every phase up to the task's
   * own, so whoever resolves phases into tasks must leave the task itself out.
   */
  dependsOnPhases: string[];
  /** The `**Depende de:**` text as written, for display; null when absent or `—`. */
  dependsText: string | null;
  /** Markdown of each pendency, without the quote markers and the leading ⚠️. */
  pendencies: string[];
  /** Every other block, in document order, as Markdown (the `**Status:**` block included). */
  notes: string | null;
  done: boolean;
  /** `YYYY-MM-DD`, from the title suffix or else the status line. */
  doneAt: string | null;
}

export type PlanWarningCode =
  | "missing_prompt"
  | "empty_prompt"
  | "prompt_without_blockquote"
  | "duplicate_block"
  | "missing_criteria"
  | "empty_criteria"
  | "criterion_without_checkbox"
  | "unknown_dependency"
  | "self_dependency"
  | "unrecognized_dependency"
  | "unknown_phase"
  | "task_outside_phase"
  | "malformed_task_heading"
  | "missing_title"
  | "done_conflict"
  | "invalid_date"
  | "unclosed_code_fence";

/** Messages are PT-BR: they are shown to João on the import. */
export interface PlanWarning {
  code: PlanWarningCode;
  message: string;
  line: number;
  ref?: string;
}

export interface PlanError {
  code: "duplicate_task_ref" | "duplicate_phase_ref";
  message: string;
  ref: string;
  /** Every line where the ref appears, in order. */
  lines: number[];
}

export interface ParsedPlan {
  phases: PlanPhase[];
  tasks: PlanTask[];
  warnings: PlanWarning[];
  /** Non-empty means the plan must not be imported. */
  errors: PlanError[];
}

interface Line {
  text: string;
  /** 1-based. */
  no: number;
}

interface Block {
  /** Index of the block's first line in the body: notes are sorted by it. */
  at: number;
  text: string;
}

type Warn = (code: PlanWarningCode, message: string, line: number, ref?: string) => void;

// A ref can't run into more digits or letters, so `T1.10` is never read as `T1.1` (a full stop
// after it is fine: `Depende de: T1.1.`).
const REF = "[TS]\\d+\\.\\d+[a-z]?(?!\\w|\\.\\d)";
const TASK_HEADING = new RegExp(`^(${REF})\\s*(.*)$`, "i");
const LOOKS_LIKE_TASK = /^[TS]\d/i;
const PHASE_HEADING = /^fase\s+(\d+)(?!\d)\s*(.*)$/i;
const HEADING = /^ {0,3}(#{1,6})(?:\s+(.*?))?\s*$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const RULE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE = /^ {0,3}> ?/;
const LABEL = /^\*\*([^*]+?)\*\*\s*(.*)$/;
const BOLD_START = /^(?:[\u26A0\u2705]\uFE0F?\s*)?\*\*[^*]+\*\*/;
const PENDENCY = /^(?:\u26A0\uFE0F?\s*)?\*\*\s*(?:\u26A0\uFE0F?\s*)?pend/i;
const WARNING_SIGN = /^\u26A0\uFE0F?\s*/;
const CHECKBOX = /^\s*[-*+]\s+\[([ xX])\]\s*(.*)$/;
const BULLET = /^ {0,3}(?:[-*+]|\d+[.)])\s+(.*)$/;
const DATE = /(\d{1,2})\/(\d{1,2})\/(\d{4})/;
const DONE = /^(?:\u2705\uFE0F?\s*)?feit[oa](?![a-z])/i;
const EDGE_SEPARATORS = /^[\s\u2014\u2013:-]+|[\s\u2014\u2013:-]+$/g;

const DEP_RANGE = new RegExp(
  `(${REF})(?:\\s*[\\u2013\\u2014-]\\s*|\\s+(?:a|at\\u00e9)\\s+)(${REF})`,
  "gi",
);
const DEP_REF = new RegExp(`(${REF})`, "gi");
const DEP_PHASES = /\bfases?\s+(\d+(?:(?:\s*[,/\u2013\u2014-]\s*|\s+(?:e|a)\s+)\d+)*)/gi;
const DEP_ALL = /(?:^|[^A-Za-z\u00C0-\u00FF])todas(?![A-Za-z\u00C0-\u00FF])/i;
const DEP_NONE = /^(?:[\u2014\u2013-]+|nenhuma?|n\/a)?\.?$/i;

type LabelKind = "status" | "depends" | "prompt" | "criteria";

function fold(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[:\s]+$/, "")
    .trim();
}

function labelOf(text: string): { kind: LabelKind; rest: string } | null {
  const m = LABEL.exec(text);
  if (!m) return null;
  const name = fold(m[1]);
  let kind: LabelKind | null = null;
  if (name === "status") kind = "status";
  else if (/^(depende( de)?|dependencias)$/.test(name)) kind = "depends";
  else if (name === "prompt") kind = "prompt";
  else if (/^criterios?( de aceite)?$/.test(name)) kind = "criteria";
  return kind ? { kind, rest: m[2].replace(/^:\s*/, "").trim() } : null;
}

const isBlank = (s: string) => s.trim() === "";
const isQuote = (s: string) => QUOTE.test(s);
const unquote = (s: string) => s.replace(QUOTE, "");
const isPendency = (s: string) => PENDENCY.test(s.trim());

/** A line that starts a block of its own, so it ends the paragraph before it. */
function isBlockStart(s: string): boolean {
  return labelOf(s) !== null || isPendency(s) || isQuote(s) || FENCE.test(s);
}

/**
 * Whether a line continues the label line above it. Any bold start ends it, so `**O que fazer:**`
 * right under `**Depende de:**` is a note of its own.
 */
function continuesLabel(s: string): boolean {
  return !isBlank(s) && !isBlockStart(s) && !BOLD_START.test(s) && !RULE.test(s);
}

function closesFence(text: string, marker: string): boolean {
  const m = FENCE.exec(text);
  return !!m && m[1][0] === marker[0] && m[1].length >= marker.length;
}

function toIsoDate(text: string): { date: string | null; invalid: boolean } {
  const m = DATE.exec(text);
  if (!m) return { date: null, invalid: false };
  const [day, month, year] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) {
    return { date: null, invalid: true };
  }
  const pad = (n: number) => String(n).padStart(2, "0");
  return { date: `${year}-${pad(month)}-${pad(day)}`, invalid: false };
}

/** `t3.1B` → `T3.1b`. */
function normalizeRef(ref: string): string {
  return ref.charAt(0).toUpperCase() + ref.slice(1).toLowerCase();
}

function joinBlocks(blocks: Block[]): string | null {
  const text = [...blocks]
    .sort((a, b) => a.at - b.at)
    .map((b) => b.text.replace(/\s+$/, ""))
    .filter((t) => t.trim() !== "")
    .join("\n\n");
  return text === "" ? null : text;
}

const linesText = (lines: Line[]) => lines.map((l) => l.text).join("\n");

interface TaskState {
  task: PlanTask;
  body: Line[];
  hasPrompt: boolean;
  hasCriteria: boolean;
  /** Resolved once every task is known. */
  depends: { text: string; line: number } | null;
}

export function parsePlan(markdown: string): ParsedPlan {
  const lines = markdown.replace(/^\uFEFF/, "").split(/\r\n|\r|\n/);
  const warnings: PlanWarning[] = [];
  const warn: Warn = (code, message, line, ref) =>
    warnings.push(ref ? { code, message, line, ref } : { code, message, line });

  const phases: PlanPhase[] = [];
  const phaseBodies: Line[][] = [];
  const states: TaskState[] = [];
  let phase: PlanPhase | null = null;
  // Where body lines go: the open task, the open phase's intro, or nowhere.
  let sink: Line[] | null = null;
  let fence: { marker: string; line: number } | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line: Line = { text: lines[i], no: i + 1 };

    if (fence) {
      if (closesFence(line.text, fence.marker)) fence = null;
      sink?.push(line);
      continue;
    }
    const open = FENCE.exec(line.text);
    if (open) fence = { marker: open[1], line: line.no };

    const heading = open ? null : HEADING.exec(line.text);
    if (!heading || heading[1].length > 3) {
      sink?.push(line);
      continue;
    }

    const level = heading[1].length;
    const title = (heading[2] ?? "").replace(/\s+#+$/, "").trim();
    sink = null;

    if (level <= 2) {
      phase = null;
      const m = level === 2 ? PHASE_HEADING.exec(title) : null;
      if (m) {
        const number = Number(m[1]);
        phase = {
          ref: `FASE ${number}`,
          number,
          title: m[2].replace(EDGE_SEPARATORS, ""),
          notes: null,
          line: line.no,
          position: phases.length,
        };
        phases.push(phase);
        sink = [];
        phaseBodies.push(sink);
      } else if (TASK_HEADING.test(title)) {
        warn(
          "malformed_task_heading",
          `"${title}" parece uma tarefa, mas tarefa é título de nível 3 (###).`,
          line.no,
        );
      }
      continue;
    }

    const m = TASK_HEADING.exec(title);
    if (!m) {
      if (LOOKS_LIKE_TASK.test(title)) {
        warn(
          "malformed_task_heading",
          `"${title}" parece uma tarefa, mas não segue o formato "T1.2 — Título".`,
          line.no,
        );
      }
      continue;
    }

    const task = newTask(normalizeRef(m[1]), m[2], phase, states.length, line.no, warn);
    sink = [];
    states.push({ task, body: sink, hasPrompt: false, hasCriteria: false, depends: null });
  }

  if (fence) warn("unclosed_code_fence", "Bloco de código sem fechamento.", fence.line);

  phases.forEach((p, n) => {
    const notes: Block[] = [];
    walkBody(phaseBodies[n], notes, null, () => null);
    p.notes = joinBlocks(notes);
  });
  for (const state of states) parseTaskBody(state, warn);
  resolveDependencies(states, phases, warn);

  for (const { task, hasPrompt, hasCriteria } of states) {
    if (!hasPrompt)
      warn("missing_prompt", `${task.ref}: sem prompt no plano.`, task.line, task.ref);
    if (!hasCriteria) {
      warn("missing_criteria", `${task.ref}: sem critérios de aceite.`, task.line, task.ref);
    }
  }

  return {
    phases,
    tasks: states.map((s) => s.task),
    warnings: warnings.sort((a, b) => a.line - b.line),
    errors: findDuplicates(states, phases),
  };
}

function newTask(
  ref: string,
  heading: string,
  phase: PlanPhase | null,
  position: number,
  line: number,
  warn: Warn,
): PlanTask {
  let rest = heading;
  let done = false;
  let doneAt: string | null = null;
  const check = rest.indexOf("\u2705");
  if (check >= 0) {
    done = true;
    const parsed = toIsoDate(rest.slice(check));
    doneAt = parsed.date;
    if (parsed.invalid) warn("invalid_date", `${ref}: data inválida no título.`, line, ref);
    rest = rest.slice(0, check);
  }
  const name = rest.replace(EDGE_SEPARATORS, "");
  if (name === "") warn("missing_title", `${ref}: sem título.`, line, ref);
  if (!phase) warn("task_outside_phase", `${ref} está fora de uma "## FASE n".`, line, ref);

  return {
    ref,
    kind: ref.startsWith("S") ? "spike" : "task",
    title: name === "" ? ref : `${ref} — ${name}`,
    name,
    phaseRef: phase?.ref ?? null,
    position,
    line,
    endLine: line,
    prompt: null,
    criteria: [],
    dependsOn: [],
    dependsOnPhases: [],
    dependsText: null,
    pendencies: [],
    notes: null,
    done,
    doneAt,
  };
}

/**
 * Walks a body block by block. `label` gets first look at each block's first line (the task
 * labels) and returns the index after what it consumed, or null. Otherwise: a quote is split at its
 * empty `>` lines, so a pendency inside a longer quote stands on its own while plain paragraphs after
 * it stay with it; anything else is read up to a blank line or the next block start.
 */
function walkBody(
  body: Line[],
  notes: Block[],
  /** Null keeps pendencies as notes (a phase intro has no pendency list). */
  pendencies: string[] | null,
  label: (i: number) => number | null,
) {
  let i = 0;
  while (i < body.length) {
    const { text } = body[i];
    if (isBlank(text) || RULE.test(text)) {
      i++;
      continue;
    }
    const consumed = label(i);
    if (consumed !== null) {
      i = consumed;
      continue;
    }
    if (isQuote(text)) {
      const end = readQuote(body, i);
      if (pendencies) splitQuote(body.slice(i, end), i, notes, pendencies);
      else notes.push({ at: i, text: linesText(body.slice(i, end)) });
      i = end;
      continue;
    }
    const end = readParagraph(body, i);
    const block = body.slice(i, end);
    if (pendencies && isPendency(text)) pendencies.push(cleanPendency(block.map((l) => l.text)));
    else notes.push({ at: i, text: linesText(block) });
    i = end;
  }
}

/** Index after the paragraph, list or fenced block that starts at `start`. */
function readParagraph(body: Line[], start: number): number {
  let i = start;
  while (i < body.length) {
    const { text } = body[i];
    if (isBlank(text) || (i > start && isBlockStart(text) && !FENCE.test(text))) break;
    const fence = FENCE.exec(text);
    i++;
    if (fence) {
      while (i < body.length && !closesFence(body[i].text, fence[1])) i++;
      i = Math.min(i + 1, body.length);
    }
  }
  return i;
}

/** Index after the blockquote that starts at `start`, lazy continuation lines included. */
function readQuote(body: Line[], start: number): number {
  let i = start + 1;
  while (i < body.length) {
    const { text } = body[i];
    if (!isQuote(text) && (isBlank(text) || isBlockStart(text) || CHECKBOX.test(text))) break;
    i++;
  }
  return i;
}

function splitQuote(lines: Line[], offset: number, notes: Block[], pendencies: string[]) {
  const paragraphs: Array<{ at: number; lines: Line[] }> = [];
  lines.forEach((line, n) => {
    if (isBlank(unquote(line.text))) return;
    const prev = n > 0 && !isBlank(unquote(lines[n - 1].text));
    if (prev) paragraphs[paragraphs.length - 1].lines.push(line);
    else paragraphs.push({ at: offset + n, lines: [line] });
  });

  let kind: "note" | "pendency" | null = null;
  let group: typeof paragraphs = [];
  const flush = () => {
    if (group.length === 0) return;
    if (kind === "pendency") {
      const text = group.flatMap((p, n) => [
        ...(n > 0 ? [""] : []),
        ...p.lines.map((l) => unquote(l.text)),
      ]);
      pendencies.push(cleanPendency(text));
    } else {
      notes.push({ at: group[0].at, text: group.map((p) => linesText(p.lines)).join("\n>\n") });
    }
    group = [];
  };

  for (const p of paragraphs) {
    const first = unquote(p.lines[0].text).trim();
    if (isPendency(first)) {
      flush();
      kind = "pendency";
    } else if (BOLD_START.test(first) || kind === null) {
      flush();
      kind = "note";
    }
    group.push(p);
  }
  flush();
}

function cleanPendency(lines: string[]): string {
  const [first, ...rest] = lines;
  return [first.trim().replace(WARNING_SIGN, ""), ...rest].join("\n").trim();
}

function parseTaskBody(state: TaskState, warn: Warn) {
  const { task, body } = state;
  const ref = task.ref;
  const notes: Block[] = [];
  let status: { done: boolean } | null = null;

  let last = body.length - 1;
  while (last >= 0 && (isBlank(body[last].text) || RULE.test(body[last].text))) last--;
  if (last >= 0) task.endLine = body[last].no;

  const continuation = (start: number): number => {
    let i = start;
    while (i < body.length && continuesLabel(body[i].text)) i++;
    return i;
  };

  const label = (i: number): number | null => {
    const { text, no } = body[i];
    const found = labelOf(text);
    if (!found) return null;

    switch (found.kind) {
      case "status": {
        const end = continuation(i + 1);
        notes.push({ at: i, text: linesText(body.slice(i, end)) });
        if (status) {
          warn("duplicate_block", `${ref}: mais de um "**Status:**"; vale o primeiro.`, no, ref);
          return end;
        }
        status = { done: DONE.test(found.rest) };
        if (status.done) {
          const parsed = toIsoDate(found.rest);
          if (parsed.invalid) warn("invalid_date", `${ref}: data inválida no status.`, no, ref);
          task.doneAt ??= parsed.date;
        }
        return end;
      }

      case "depends": {
        const end = continuation(i + 1);
        const text = [found.rest, ...body.slice(i + 1, end).map((l) => l.text.trim())]
          .filter(Boolean)
          .join(" ");
        if (state.depends) {
          warn(
            "duplicate_block",
            `${ref}: mais de um "**Depende de:**"; as listas foram somadas.`,
            no,
            ref,
          );
          state.depends.text += `, ${text}`;
        } else state.depends = { text, line: no };
        return end;
      }

      case "prompt": {
        const { end, prompt, quoted } = readPrompt(body, i, found.rest);
        if (state.hasPrompt) {
          warn(
            "duplicate_block",
            `${ref}: mais de um "**Prompt:**"; vale o primeiro, o resto vira nota.`,
            no,
            ref,
          );
          notes.push({ at: i, text: linesText(body.slice(i, end)) });
          return end;
        }
        state.hasPrompt = true;
        task.prompt = prompt;
        if (prompt === null) warn("empty_prompt", `${ref}: "**Prompt:**" sem texto.`, no, ref);
        else if (!quoted) {
          warn(
            "prompt_without_blockquote",
            `${ref}: o prompt não está em citação (> …); foi lido o parágrafo que segue o rótulo.`,
            no,
            ref,
          );
        }
        return end;
      }

      case "criteria": {
        state.hasCriteria = true;
        const { end, items } = readCriteria(body, i, found.rest, warn, ref);
        if (items.length === 0) {
          warn("empty_criteria", `${ref}: "**Critérios de aceite:**" sem itens.`, no, ref);
        }
        task.criteria.push(...items);
        return end;
      }
    }
  };

  walkBody(body, notes, task.pendencies, label);
  task.notes = joinBlocks(notes);

  const statusDone = (status as { done: boolean } | null)?.done;
  if (statusDone) task.done = true;
  else if (task.done && statusDone === false) {
    warn(
      "done_conflict",
      `${ref}: o título diz feita, mas o "**Status:**" não começa com FEITO; ficou como feita.`,
      task.line,
      ref,
    );
  }
}

function readPrompt(
  body: Line[],
  start: number,
  inline: string,
): { end: number; prompt: string | null; quoted: boolean } {
  const out: string[] = inline ? [inline] : [];
  const result = (end: number, quoted: boolean) => {
    const text = out.join("\n").trim();
    return { end, prompt: text === "" ? null : text, quoted };
  };

  // Blank lines between the label and the quote are tolerated.
  let j = start + 1;
  while (j < body.length && isBlank(body[j].text)) j++;
  if (j < body.length && isQuote(body[j].text)) {
    const end = readQuote(body, j);
    out.push(...body.slice(j, end).map((l) => unquote(l.text).replace(/\s+$/, "")));
    return result(end, true);
  }

  // No quote: the label's own text and the lines that continue it, or, with nothing on the label
  // line, the paragraph right under it.
  let i = start + 1;
  while (i < body.length && continuesLabel(body[i].text)) {
    out.push(body[i].text);
    i++;
  }
  return result(i, false);
}

function readCriteria(
  body: Line[],
  start: number,
  inline: string,
  warn: Warn,
  ref: string,
): { end: number; items: PlanCriterion[] } {
  const items: PlanCriterion[] = [];
  const add = (text: string, done: boolean) => items.push({ text: text.trim(), done });
  const append = (text: string) => (items[items.length - 1].text += ` ${text.trim()}`);
  const noCheckbox = (text: string, line: number) => {
    warn("criterion_without_checkbox", `${ref}: critério sem "[ ]": "${text.trim()}".`, line, ref);
    add(text, false);
  };

  if (inline) {
    const m = CHECKBOX.exec(inline);
    if (m) add(m[2], m[1] !== " ");
    else noCheckbox(inline, body[start].no);
  }

  let i = start + 1;
  while (i < body.length) {
    const { text, no } = body[i];
    if (isBlank(text)) {
      // A blank line only ends the list if no item follows it.
      let j = i + 1;
      while (j < body.length && isBlank(body[j].text)) j++;
      if (j < body.length && CHECKBOX.test(body[j].text)) {
        i = j;
        continue;
      }
      break;
    }
    const box = CHECKBOX.exec(text);
    const bullet = BULLET.exec(text);
    if (box) add(box[2], box[1] !== " ");
    else if (items.length > 0 && /^\s+\S/.test(text)) append(text);
    else if (bullet && !isBlockStart(text)) noCheckbox(bullet[1], no);
    else if (
      items.length > 0 &&
      !isBlockStart(text) &&
      !BOLD_START.test(text) &&
      !RULE.test(text)
    ) {
      append(text); // lazy continuation of the last item
    } else break;
    i++;
  }
  return { end: i, items };
}

function resolveDependencies(states: TaskState[], phases: PlanPhase[], warn: Warn) {
  const index = new Map<string, number>();
  states.forEach((s, n) => {
    if (!index.has(s.task.ref)) index.set(s.task.ref, n);
  });
  const phaseRefs = new Set(phases.map((p) => p.ref));

  for (const { task, depends } of states) {
    if (!depends) continue;
    const { text, line } = depends;
    if (DEP_NONE.test(text.trim())) continue;
    task.dependsText = text;
    let recognized = false;

    const addRef = (ref: string) => {
      if (ref === task.ref) {
        warn("self_dependency", `${task.ref} depende de si mesma; ignorado.`, line, task.ref);
      } else if (!index.has(ref)) {
        warn(
          "unknown_dependency",
          `${task.ref} depende de ${ref}, que não está no plano.`,
          line,
          task.ref,
        );
      } else if (!task.dependsOn.includes(ref)) task.dependsOn.push(ref);
    };
    const addPhase = (ref: string) => {
      if (!phaseRefs.has(ref)) {
        warn(
          "unknown_phase",
          `${task.ref} depende da ${ref}, que não está no plano.`,
          line,
          task.ref,
        );
      } else if (!task.dependsOnPhases.includes(ref)) task.dependsOnPhases.push(ref);
    };

    // Ranges first (`T0.1–T0.7`, in plan order), then single refs, then phases, then `todas`.
    let rest = text.replace(DEP_RANGE, (_, a: string, b: string) => {
      recognized = true;
      const [from, to] = [normalizeRef(a), normalizeRef(b)];
      const [x, y] = [index.get(from), index.get(to)];
      if (x === undefined || y === undefined || x > y) [from, to].forEach(addRef);
      else for (let n = x; n <= y; n++) addRef(states[n].task.ref);
      return " ";
    });
    rest = rest.replace(DEP_REF, (_, a: string) => {
      recognized = true;
      addRef(normalizeRef(a));
      return " ";
    });
    rest = rest.replace(DEP_PHASES, (_, list: string) => {
      recognized = true;
      expandNumbers(list).forEach((n) => addPhase(`FASE ${n}`));
      return " ";
    });
    if (DEP_ALL.test(rest)) {
      recognized = true;
      const own = phases.findIndex((p) => p.ref === task.phaseRef);
      phases.slice(0, own < 0 ? phases.length : own + 1).forEach((p) => addPhase(p.ref));
    }

    if (!recognized) {
      warn(
        "unrecognized_dependency",
        `${task.ref}: dependência não reconhecida: "${text}".`,
        line,
        task.ref,
      );
    }
  }
}

/** `3 e 4` → [3, 4]; `1–3` → [1, 2, 3]. */
function expandNumbers(list: string): number[] {
  const out: number[] = [];
  const re = /(\d+)(?:(?:\s*[\u2013\u2014-]\s*|\s+a\s+)(\d+))?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(list))) {
    const from = Number(m[1]);
    const to = m[2] === undefined ? from : Math.max(from, Number(m[2]));
    for (let n = from; n <= to; n++) if (!out.includes(n)) out.push(n);
  }
  return out;
}

function findDuplicates(states: TaskState[], phases: PlanPhase[]): PlanError[] {
  const errors: PlanError[] = [];
  const check = (code: PlanError["code"], entries: Array<{ ref: string; line: number }>) => {
    const lines = new Map<string, number[]>();
    for (const { ref, line } of entries) lines.set(ref, [...(lines.get(ref) ?? []), line]);
    for (const [ref, at] of lines) {
      if (at.length < 2) continue;
      errors.push({
        code,
        message: `${ref} aparece mais de uma vez no plano (linhas ${at.join(", ")}).`,
        ref,
        lines: at,
      });
    }
  };
  check("duplicate_phase_ref", phases);
  check(
    "duplicate_task_ref",
    states.map((s) => s.task),
  );
  return errors.sort((a, b) => a.lines[0] - b.lines[0]);
}
