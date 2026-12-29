import type { HealthRuleResult } from "@/lib/brain-health";
import { HEALTH_RULE_LABELS, HEALTH_STATUS_LABELS } from "@/lib/brain-health";
import { isAdrFile } from "@/server/brain/health/adr";
import type { AdrInput } from "@/server/db/schema";

import { escapeContextAttribute, escapeContextText } from "./escape";
import { cutAtLine } from "./text";

/**
 * What "O que está faltando" (T3.4, RF-45) sends besides the project's AI context: the app repo's
 * file tree and key files, the brain's PRD and ADRs, the latest brain health run and the default
 * branch's CI. Pure: the service reads GitHub and the database, this picks the paths and renders
 * the `<sources>` block within fixed bounds, everything escaped.
 */

/** Tree lines at most; deeper folders are collapsed into `pasta/ (N arquivos)`. */
export const TREE_MAX_LINES = 400;
/** Key files of the app repo, each cut at this many characters. */
export const KEY_FILE_MAX_CHARS = 8_000;
/** Workflows read from `.github/workflows/`. */
export const MAX_WORKFLOWS = 5;
/** A file bigger than this (bytes, from the tree) isn't downloaded at all. */
export const READ_MAX_BYTES = 200_000;
export const PRD_MAX_CHARS = 40_000;
export const ADR_MAX_CHARS = 5_000;
/** ADRs read (the highest-numbered ones). */
export const MAX_ADRS_READ = 20;
export const ADRS_TOTAL_MAX_CHARS = 40_000;
/** Health findings listed per rule. */
export const HEALTH_FINDINGS_PER_RULE = 5;
/** The whole `<sources>` block, cut at a line under this. */
export const SOURCES_MAX_CHARS = 120_000;

/** Folders that are never the project's own files. */
const IGNORED = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".next",
  "coverage",
  "vendor",
  ".turbo",
  ".vercel",
]);

export type TreeEntry = { path: string; type: "blob" | "tree"; size: number | null };
export type SourceFile = { path: string; text: string };

/** Everything the service gathered (null: not available, with `notes` saying why). */
export type GapSources = {
  app: {
    repo: string;
    sha: string;
    entries: TreeEntry[];
    /** GitHub cut the tree itself. */
    truncated: boolean;
    files: SourceFile[];
  } | null;
  brain: { repo: string; prd: SourceFile | null; adrs: SourceFile[] } | null;
  /** ADR headers from the health inputs, when the texts weren't read (upload brains). */
  adrHeaders: AdrInput[] | null;
  health: { ranAt: Date; results: HealthRuleResult[] } | null;
  /** Default-branch commits (newest first) with their CI, from the database. */
  ci: Array<{ sha: string; message: string; ci: string | null }>;
  /** PT-BR: what's missing from the sources and why. */
  notes: string[];
};

const ignored = (path: string) => path.split("/").some((part) => IGNORED.has(part));
const depthOf = (path: string) => path.split("/").length - 1;

/**
 * The tree as at most `max` lines: every file when they fit, else files down to the deepest level
 * that fits, with each folder below it collapsed into one line with its file count. Pure.
 */
export function summarizeTree(entries: TreeEntry[], max = TREE_MAX_LINES): string[] {
  const files = entries
    .filter((e) => e.type === "blob" && !ignored(e.path))
    .map((e) => e.path)
    .sort();
  if (files.length <= max) return files;
  const deepest = Math.max(0, ...files.map(depthOf));
  for (let level = deepest - 1; level >= 0; level--) {
    const lines = collapse(files, level);
    if (lines.length <= max) {
      return [
        ...lines,
        `(árvore resumida: pastas abaixo do nível ${level + 1} contadas, não listadas)`,
      ];
    }
  }
  const top = collapse(files, 0);
  return [...top.slice(0, max), `… e mais ${top.length - max} entradas na raiz`];
}

/** Files at depth ≤ level as they are; deeper ones counted under their folder at `level + 1`. */
function collapse(files: string[], level: number): string[] {
  const out: string[] = [];
  const folders = new Map<string, number>();
  for (const f of files) {
    if (depthOf(f) <= level) out.push(f);
    else {
      const folder = `${f
        .split("/")
        .slice(0, level + 1)
        .join("/")}/`;
      folders.set(folder, (folders.get(folder) ?? 0) + 1);
    }
  }
  for (const [folder, count] of folders) {
    out.push(`${folder} (${count} ${count === 1 ? "arquivo" : "arquivos"})`);
  }
  return out.sort();
}

const small = (e: TreeEntry) => e.type === "blob" && (e.size ?? 0) <= READ_MAX_BYTES;

/**
 * The app repo's key files (T3.4): README, CLAUDE.md, AGENTS.md and package.json at the root (any
 * case), and up to `MAX_WORKFLOWS` workflows. Files over `READ_MAX_BYTES` are skipped.
 */
export function keyFilePaths(entries: TreeEntry[]): string[] {
  const root = entries.filter((e) => small(e) && !e.path.includes("/"));
  const pick = (re: RegExp) => root.find((e) => re.test(e.path))?.path;
  const named = [
    pick(/^readme\.md$/i) ?? pick(/^readme(\.|$)/i),
    pick(/^claude\.md$/i),
    pick(/^agents\.md$/i),
    pick(/^package\.json$/),
  ];
  const workflows = entries
    .filter((e) => small(e) && /^\.github\/workflows\/[^/]+\.ya?ml$/i.test(e.path))
    .map((e) => e.path)
    .sort()
    .slice(0, MAX_WORKFLOWS);
  return [...named.filter((p): p is string => !!p), ...workflows];
}

/** The brain's PRD (a `PRD*.md` file, shallowest first) and its newest ADRs. */
export function brainDocPaths(
  entries: TreeEntry[],
  adrDir: string,
): { prd: string | null; adrs: string[] } {
  const blobs = entries.filter(small);
  const prd =
    blobs
      .map((e) => e.path)
      .filter((p) => /(^|\/)prd[^/]*\.md$/i.test(p))
      .sort((a, b) => depthOf(a) - depthOf(b) || a.localeCompare(b))[0] ?? null;
  const prefix = `${adrDir.replace(/\/+$/, "")}/`;
  const adrs = blobs
    .map((e) => e.path)
    .filter((p) => p.startsWith(prefix) && !p.slice(prefix.length).includes("/"))
    .filter((p) => isAdrFile(p.slice(prefix.length)))
    .sort()
    .slice(-MAX_ADRS_READ);
  return { prd, adrs };
}

/** `text` cut at `max` characters, saying so. */
export function clipText(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n[… cortado: ${text.length - max} caracteres a mais]`;
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

const fileBlock = (file: SourceFile, max: number) =>
  [
    `<file path="${escapeContextAttribute(file.path)}">`,
    escapeContextText(clipText(file.text, max)),
    "</file>",
  ].join("\n");

/**
 * The `<sources>` block's body, at most `SOURCES_MAX_CHARS`. Ordered from the most stable (brain
 * documents) to the most volatile (health, CI): it is cached up to its end, and a change late in it
 * keeps the rest. Pure.
 */
export function renderGapSources(s: GapSources): string {
  const out: string[] = [];
  if (s.brain) {
    out.push(`## Brain: ${escapeContextText(s.brain.repo)}`);
    if (s.brain.prd) out.push("### PRD", fileBlock(s.brain.prd, PRD_MAX_CHARS));
    else out.push("Nenhum PRD (PRD*.md) encontrado no brain.");
    if (s.brain.adrs.length) {
      out.push("### ADRs");
      let room = ADRS_TOTAL_MAX_CHARS;
      for (const adr of s.brain.adrs) {
        if (room <= 0) {
          out.push(`- ${escapeContextText(adr.path)} (não incluído: limite de tamanho dos ADRs)`);
          continue;
        }
        const max = Math.min(ADR_MAX_CHARS, room);
        out.push(fileBlock(adr, max));
        room -= Math.min(adr.text.length, max);
      }
    } else out.push("Nenhum ADR encontrado no brain.");
  }
  if (!s.brain && s.adrHeaders?.length) {
    out.push("## ADRs do brain (só os cabeçalhos)");
    for (const a of s.adrHeaders.slice(-MAX_ADRS_READ)) {
      const facts = [a.status, a.date].filter(Boolean).join(", ");
      out.push(
        escapeContextText(
          `- ${a.path}: ${oneLine(a.title ?? "sem título")}${facts ? ` [${facts}]` : ""}`,
        ),
      );
    }
  }
  if (s.app) {
    out.push(`## Repo do app: ${escapeContextText(s.app.repo)} (commit ${s.app.sha.slice(0, 7)})`);
    out.push("### Arquivos-chave");
    if (s.app.files.length === 0)
      out.push("Nenhum README, CLAUDE.md, AGENTS.md, package.json ou workflow.");
    for (const f of s.app.files) out.push(fileBlock(f, KEY_FILE_MAX_CHARS));
    out.push("### Árvore de arquivos");
    if (s.app.truncated)
      out.push("(o GitHub cortou a árvore: o repo é grande demais para listar inteiro)");
    out.push(...summarizeTree(s.app.entries).map(escapeContextText));
  }
  if (s.health) {
    out.push(`## Saúde do brain (regras, rodada em ${s.health.ranAt.toISOString().slice(0, 10)})`);
    for (const r of s.health.results) {
      const label = HEALTH_RULE_LABELS[r.rule]?.title ?? r.rule;
      out.push(
        escapeContextText(
          `- ${label}: ${HEALTH_STATUS_LABELS[r.status]}${r.note ? ` (${oneLine(r.note)})` : ""}`,
        ),
      );
      for (const f of r.findings.slice(0, HEALTH_FINDINGS_PER_RULE)) {
        out.push(escapeContextText(`  - ${oneLine(f.message).slice(0, 300)}`));
      }
      if (r.findings.length > HEALTH_FINDINGS_PER_RULE) {
        out.push(`  - … e mais ${r.findings.length - HEALTH_FINDINGS_PER_RULE}`);
      }
    }
  }
  if (s.ci.length) {
    out.push("## CI dos últimos commits da branch padrão");
    for (const c of s.ci) {
      out.push(
        escapeContextText(
          `- ${c.sha.slice(0, 7)} ${oneLine(c.message)} [CI ${c.ci ?? "sem checks"}]`,
        ),
      );
    }
  }
  if (s.notes.length) {
    out.push("## Limites desta análise");
    out.push(...s.notes.map((n) => escapeContextText(`- ${n}`)));
  }
  return cutAtLine(out.join("\n"), SOURCES_MAX_CHARS, SOURCES_CUT_MARKER);
}

export const SOURCES_CUT_MARKER = "[… fontes cortadas no limite de tamanho]";
