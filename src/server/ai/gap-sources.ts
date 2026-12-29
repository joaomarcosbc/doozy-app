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
 *
 * Budget: the small evidence sections (limits, CI, health, tree, ADR headers) each have their own
 * reserved budget and always go; the large documents (PRD, ADRs, key files) share what is left of
 * `SOURCES_MAX_CHARS` (`fitGroups`: the short ones whole, the long ones cut) when they don't all fit.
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
/** The whole `<sources>` block. */
export const SOURCES_MAX_CHARS = 120_000;

/** The reserved budgets of the small evidence sections (characters, heading included). */
export const SECTION_BUDGETS = {
  notes: 4_000,
  ci: 2_000,
  health: 12_000,
  tree: 30_000,
  adrHeaders: 6_000,
} as const;

/** A Git symlink's mode: its "content" is the target's path, and the target may be a secret. */
export const SYMLINK_MODE = "120000";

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

export type TreeEntry = {
  path: string;
  type: "blob" | "tree";
  size: number | null;
  /** Git's file mode (`100644`, `100755`, `120000` for a symlink…). */
  mode?: string;
};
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
const dirnameOf = (path: string) =>
  path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";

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
  // Not `Math.max(...)`: a large tree would overflow the call's arguments.
  const deepest = files.reduce((d, f) => Math.max(d, depthOf(f)), 0);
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

/** A regular file small enough to read; never a symlink (it could point at `.env.production`). */
const readable = (e: TreeEntry) =>
  e.type === "blob" && e.mode !== SYMLINK_MODE && (e.size ?? 0) <= READ_MAX_BYTES;

/**
 * The app repo's key files (T3.4): README, CLAUDE.md, AGENTS.md and package.json at the root (any
 * case), and up to `MAX_WORKFLOWS` workflows. Symlinks and files over `READ_MAX_BYTES` are skipped.
 */
export function keyFilePaths(entries: TreeEntry[]): string[] {
  const root = entries.filter((e) => readable(e) && !e.path.includes("/"));
  const pick = (re: RegExp) => root.find((e) => re.test(e.path))?.path;
  const named = [
    pick(/^readme\.md$/i) ?? pick(/^readme(\.(md|markdown|mdx|txt|rst))?$/i),
    pick(/^claude\.md$/i),
    pick(/^agents\.md$/i),
    pick(/^package\.json$/),
  ];
  const workflows = entries
    .filter((e) => readable(e) && /^\.github\/workflows\/[^/]+\.ya?ml$/i.test(e.path))
    .map((e) => e.path)
    .sort()
    .slice(0, MAX_WORKFLOWS);
  return [...named.filter((p): p is string => !!p), ...workflows];
}

/**
 * A cut recursive tree with its top level replaced by the complete one (`readTree` without
 * recursion, which has every root entry with its mode and size). Nothing is ever read by name: a
 * root file goes through `keyFilePaths`'s checks like any other. Pure.
 */
export function withRootEntries<T extends TreeEntry>(entries: T[], root: T[]): T[] {
  return [
    ...root.filter((e) => !e.path.includes("/")),
    ...entries.filter((e) => e.path.includes("/")),
  ];
}

/**
 * The brain's PRD and its newest ADRs. The PRD is a `PRD*.md` file in the plan's folder or one of
 * its ancestors, the nearest first (`a/b/` → `a/` → root); none there, no PRD (another folder's
 * may be an old one). Symlinks are skipped.
 */
export function brainDocPaths(
  entries: TreeEntry[],
  adrDir: string,
  planPath: string | null = null,
): { prd: string | null; adrs: string[] } {
  const files = entries.filter(readable).map((e) => e.path);
  const prds = files.filter((p) => /(^|\/)prd[^/]*\.md$/i.test(p));
  let prd: string | null = null;
  for (let dir = planPath ? dirnameOf(planPath) : ""; ; dir = dirnameOf(dir)) {
    prd = prds.filter((p) => dirnameOf(p) === dir).sort()[0] ?? null;
    if (prd || dir === "") break;
  }
  const prefix = `${adrDir.replace(/\/+$/, "")}/`;
  const adrs = files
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

export const SOURCES_CUT_MARKER = "[… fontes cortadas no limite de tamanho]";
const SECTION_CUT_MARKER = "[… seção cortada no limite de tamanho]";

/** A section's lines, cut at a line under `budget` characters. Empty in, empty out. */
const section = (lines: string[], budget: number) =>
  lines.length ? cutAtLine(lines.join("\n"), budget, SECTION_CUT_MARKER) : "";

/** The small evidence sections, each within its reserved budget. */
function evidence(s: GapSources) {
  const adrHeaders: string[] = [];
  if (!s.brain && s.adrHeaders?.length) {
    adrHeaders.push("## ADRs do brain (só os cabeçalhos)");
    for (const a of s.adrHeaders.slice(-MAX_ADRS_READ)) {
      const facts = [a.status, a.date].filter(Boolean).join(", ");
      adrHeaders.push(
        escapeContextText(
          `- ${a.path}: ${oneLine(a.title ?? "sem título")}${facts ? ` [${facts}]` : ""}`,
        ),
      );
    }
  }
  const tree: string[] = [];
  if (s.app) {
    tree.push("### Árvore de arquivos do repo do app");
    if (s.app.truncated) {
      tree.push("(o GitHub cortou a árvore: o repo é grande demais para listar inteiro)");
    }
    tree.push(...summarizeTree(s.app.entries).map(escapeContextText));
  }
  const health: string[] = [];
  if (s.health) {
    health.push(
      `## Saúde do brain (regras, rodada em ${s.health.ranAt.toISOString().slice(0, 10)})`,
    );
    for (const r of s.health.results) {
      const label = HEALTH_RULE_LABELS[r.rule]?.title ?? r.rule;
      health.push(
        escapeContextText(
          `- ${label}: ${HEALTH_STATUS_LABELS[r.status]}${r.note ? ` (${oneLine(r.note)})` : ""}`,
        ),
      );
      for (const f of r.findings.slice(0, HEALTH_FINDINGS_PER_RULE)) {
        health.push(escapeContextText(`  - ${oneLine(f.message).slice(0, 300)}`));
      }
      if (r.findings.length > HEALTH_FINDINGS_PER_RULE) {
        health.push(`  - … e mais ${r.findings.length - HEALTH_FINDINGS_PER_RULE}`);
      }
    }
  }
  const ci: string[] = [];
  if (s.ci.length) {
    ci.push("## CI dos últimos commits da branch padrão");
    for (const c of s.ci) {
      ci.push(
        escapeContextText(
          `- ${c.sha.slice(0, 7)} ${oneLine(c.message)} [CI ${c.ci ?? "sem checks"}]`,
        ),
      );
    }
  }
  const notes = s.notes.length
    ? ["## Limites desta análise", ...s.notes.map((n) => escapeContextText(`- ${n}`))]
    : [];
  return {
    adrHeaders: section(adrHeaders, SECTION_BUDGETS.adrHeaders),
    tree: section(tree, SECTION_BUDGETS.tree),
    health: section(health, SECTION_BUDGETS.health),
    ci: section(ci, SECTION_BUDGETS.ci),
    notes: section(notes, SECTION_BUDGETS.notes),
  };
}

/** The large documents, each group at its own caps: PRD, ADRs, key files. */
function documents(s: GapSources) {
  const prd: string[] = [];
  const adrs: string[] = [];
  if (s.brain) {
    prd.push(`## Brain: ${escapeContextText(s.brain.repo)}`);
    if (s.brain.prd) prd.push("### PRD", fileBlock(s.brain.prd, PRD_MAX_CHARS));
    else prd.push("Nenhum PRD (PRD*.md) na pasta do plano nem nas pastas acima dela.");
    if (s.brain.adrs.length) {
      adrs.push("### ADRs");
      let room = ADRS_TOTAL_MAX_CHARS;
      for (const adr of s.brain.adrs) {
        if (room <= 0) {
          adrs.push(`- ${escapeContextText(adr.path)} (não incluído: limite de tamanho dos ADRs)`);
          continue;
        }
        const max = Math.min(ADR_MAX_CHARS, room);
        adrs.push(fileBlock(adr, max));
        room -= Math.min(adr.text.length, max);
      }
    } else adrs.push("Nenhum ADR encontrado no brain.");
  }
  const files: string[] = [];
  if (s.app) {
    files.push(
      `## Repo do app: ${escapeContextText(s.app.repo)} (commit ${s.app.sha.slice(0, 7)})`,
    );
    files.push("### Arquivos-chave");
    if (s.app.files.length === 0) {
      files.push("Nenhum README, CLAUDE.md, AGENTS.md, package.json ou workflow.");
    }
    for (const f of s.app.files) files.push(fileBlock(f, KEY_FILE_MAX_CHARS));
  }
  return [prd, adrs, files].map((g) => g.join("\n"));
}

/**
 * `groups` within `room` characters, in their order: filled from the shortest up, each getting
 * `min(size, what's left / groups left)`, so a short group always goes whole and a long one gets
 * what the short ones didn't use. A share too small for the marker drops the group. Pure.
 */
export function fitGroups(groups: string[], room: number): string[] {
  const out = [...groups];
  let left = room;
  const order = groups.map((g, i) => i).sort((a, b) => groups[a].length - groups[b].length);
  order.forEach((i, n) => {
    const share = Math.floor(left / (order.length - n));
    const g = groups[i];
    out[i] =
      g.length <= share
        ? g
        : share > SOURCES_CUT_MARKER.length + 1
          ? cutAtLine(g, share, SOURCES_CUT_MARKER)
          : "";
    left -= out[i].length;
  });
  return out;
}

/**
 * The `<sources>` block's body, at most `SOURCES_MAX_CHARS`. The evidence sections always go,
 * within their reserved budgets; the documents get what's left (`fitGroups`) when they don't fit. Ordered from the most stable (brain documents) to the most volatile
 * (health, CI, limits): it is cached up to its end, and a change late in it keeps the rest. Pure.
 */
export function renderGapSources(s: GapSources): string {
  const e = evidence(s);
  const small = [e.adrHeaders, e.tree, e.health, e.ci, e.notes].filter(Boolean);
  const docs = documents(s).filter(Boolean);
  // One "\n" between parts.
  const separators = small.length + docs.length - 1;
  const room = Math.max(
    0,
    SOURCES_MAX_CHARS - small.reduce((n, p) => n + p.length, 0) - Math.max(0, separators),
  );
  const fitted = fitGroups(docs, room);
  const parts = [...fitted, e.adrHeaders, e.tree, e.health, e.ci, e.notes].filter(Boolean);
  // A safety net: by construction it never cuts.
  return cutAtLine(parts.join("\n"), SOURCES_MAX_CHARS, SOURCES_CUT_MARKER);
}
