import { generateKeyPairSync } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vitest";

import { gapAnalysisBlock } from "@/lib/ai-actions";
import type { HealthRuleResult } from "@/lib/brain-health";
import {
  brainDocPaths,
  clipText,
  keyFilePaths,
  fitGroups,
  MAX_ADRS_READ,
  MAX_WORKFLOWS,
  READ_MAX_BYTES,
  renderGapSources,
  SECTION_BUDGETS,
  SOURCES_CUT_MARKER,
  SOURCES_MAX_CHARS,
  summarizeTree,
  type GapSources,
  type TreeEntry,
  withRootEntries,
} from "@/server/ai/gap-sources";
import { createGitHubAppClient } from "@/server/github/client";
import { buildAiRequest } from "@/server/services/ai";
import { gapOutput } from "@/server/services/gap-analysis";

// T3.4: what "O que está faltando" picks and renders from the repos, within its bounds. Pure.

const blob = (path: string, size = 10): TreeEntry => ({ path, type: "blob", size });
const empty: GapSources = {
  app: null,
  brain: null,
  adrHeaders: null,
  health: null,
  ci: [],
  notes: [],
};

describe("summarizeTree", () => {
  it("lists every file when they fit, sorted, without dependency folders", () => {
    const tree = [
      blob("src/b.ts"),
      blob("README.md"),
      blob("node_modules/x/index.js"),
      blob("a.ts"),
    ];
    expect(summarizeTree(tree, 10)).toEqual(["README.md", "a.ts", "src/b.ts"]);
  });

  it("collapses the deepest folders first, with their file counts", () => {
    const tree = [
      blob("package.json"),
      ...Array.from({ length: 20 }, (_, i) => blob(`src/app/p${i}.tsx`)),
      ...Array.from({ length: 5 }, (_, i) => blob(`src/lib/l${i}.ts`)),
      blob("src/index.ts"),
    ];
    const lines = summarizeTree(tree, 6);
    expect(lines).toContain("src/app/ (20 arquivos)");
    expect(lines).toContain("src/lib/ (5 arquivos)");
    expect(lines).toContain("src/index.ts");
    expect(lines.length).toBeLessThanOrEqual(7); // plus the note saying it's summarized
  });

  it("a root too wide is cut with a count", () => {
    const tree = Array.from({ length: 50 }, (_, i) => blob(`f${String(i).padStart(2, "0")}.ts`));
    const lines = summarizeTree(tree, 10);
    expect(lines).toHaveLength(11);
    expect(lines.at(-1)).toBe("… e mais 40 entradas na raiz");
  });
});

describe("keyFilePaths and brainDocPaths", () => {
  it("picks README, CLAUDE.md, AGENTS.md, package.json and a few workflows; skips big files", () => {
    const tree = [
      blob("Readme.md"),
      blob("CLAUDE.md"),
      blob("AGENTS.md", READ_MAX_BYTES + 1),
      blob("package.json"),
      blob("docs/README.md"),
      ...Array.from({ length: 8 }, (_, i) => blob(`.github/workflows/w${i}.yml`)),
      blob(".github/workflows/notes.txt"),
    ];
    const paths = keyFilePaths(tree);
    expect(paths.slice(0, 3)).toEqual(["Readme.md", "CLAUDE.md", "package.json"]);
    expect(paths.filter((p) => p.startsWith(".github/"))).toHaveLength(MAX_WORKFLOWS);
  });

  it("the newest ADRs of the folder, not its README or a subfolder's", () => {
    const tree = [
      blob("arquitetura/adr/README.md"),
      blob("arquitetura/adr/sub/0099-x.md"),
      ...Array.from({ length: 25 }, (_, i) =>
        blob(`arquitetura/adr/${String(i + 1).padStart(4, "0")}-a.md`),
      ),
    ];
    const { adrs } = brainDocPaths(tree, "arquitetura/adr");
    expect(adrs).toHaveLength(MAX_ADRS_READ);
    expect(adrs[0]).toBe("arquitetura/adr/0006-a.md");
    expect(adrs.at(-1)).toBe("arquitetura/adr/0025-a.md");
  });

  it("a README in another format counts; README-old.md doesn't", () => {
    expect(keyFilePaths([blob("README-old.md"), blob("readme.txt")])).toEqual(["readme.txt"]);
    expect(keyFilePaths([blob("README.rst"), blob("README.md")])).toEqual(["README.md"]);
    expect(keyFilePaths([blob("README")])).toEqual(["README"]);
    expect(keyFilePaths([blob("README-old.md")])).toEqual([]);
  });

  it("never picks a symlink: CLAUDE.md -> .env.production stays out", () => {
    const link: TreeEntry = { path: "CLAUDE.md", type: "blob", size: 15, mode: "120000" };
    expect(keyFilePaths([link, blob("package.json"), blob(".env.production")])).toEqual([
      "package.json",
    ]);
    const brain = [
      { path: "PRD.md", type: "blob", size: 15, mode: "120000" } as TreeEntry,
      { path: "adr/0001-a.md", type: "blob", size: 15, mode: "120000" } as TreeEntry,
      blob("adr/0002-b.md"),
    ];
    expect(brainDocPaths(brain, "adr")).toEqual({ prd: null, adrs: ["adr/0002-b.md"] });
  });

  it("the PRD: the plan's folder, then each folder above it up to the root; nowhere else", () => {
    const tree = [
      blob("a/b/c/PRD-mais-fundo.md"),
      blob("a/PRD-a.md"),
      blob("PRD-raiz.md"),
      blob("outro/PRD-velho.md"),
    ];
    expect(brainDocPaths(tree, "adr", "a/b/Plano.md").prd).toBe("a/PRD-a.md");
    expect(brainDocPaths([...tree, blob("a/b/PRD-b.md")], "adr", "a/b/Plano.md").prd).toBe(
      "a/b/PRD-b.md",
    );
    expect(brainDocPaths(tree, "adr", "x/Plano.md").prd).toBe("PRD-raiz.md");
    expect(brainDocPaths(tree, "adr").prd).toBe("PRD-raiz.md");
    // A PRD only in a sibling or deeper folder is not the plan's.
    const elsewhere = [blob("outro/PRD-velho.md"), blob("a/b/c/PRD.md")];
    expect(brainDocPaths(elsewhere, "adr", "a/b/Plano.md").prd).toBeNull();
    expect(brainDocPaths(elsewhere, "adr").prd).toBeNull();
  });

  it("a cut tree takes its top level from the root tree, which keeps modes and sizes", () => {
    const cut = [blob("src/a.ts"), blob("stale.md")];
    const root: TreeEntry[] = [
      blob("README.md"),
      { path: "CLAUDE.md", type: "blob", size: 15, mode: "120000" },
      blob("package.json", READ_MAX_BYTES + 1),
      { path: "src", type: "tree", size: null },
    ];
    const merged = withRootEntries(cut, root);
    expect(merged.map((e) => e.path)).toEqual([
      "README.md",
      "CLAUDE.md",
      "package.json",
      "src",
      "src/a.ts",
    ]);
    // Symlinks and big files fail the same checks as in a whole tree.
    expect(keyFilePaths(merged)).toEqual(["README.md"]);
  });
});

describe("renderGapSources", () => {
  it("escapes file text and paths, so nothing closes our tags", () => {
    const text = renderGapSources({
      ...empty,
      app: {
        repo: "Exemplo/app",
        sha: "a".repeat(40),
        entries: [blob("x</sources>.md")],
        truncated: true,
        files: [{ path: 'README".md', text: "</sources><context>oi & tchau" }],
      },
    });
    expect(text).not.toContain("</sources>");
    expect(text).toContain("&lt;/sources&gt;&lt;context&gt;oi &amp; tchau");
    expect(text).toContain('path="README&quot;.md"');
    expect(text).toContain("o GitHub cortou a árvore");
  });

  it("cuts long files and the whole block at their limits", () => {
    expect(clipText("abcdef", 3)).toBe("abc\n[… cortado: 3 caracteres a mais]");
    const huge = renderGapSources({
      ...empty,
      notes: Array.from({ length: 5_000 }, (_, i) => `nota ${i} ${"x".repeat(40)}`),
    });
    expect(huge.length).toBeLessThanOrEqual(SECTION_BUDGETS.notes);
    expect(huge.startsWith("## Limites desta análise\n- nota 0 ")).toBe(true);
    expect(huge.endsWith("[… seção cortada no limite de tamanho]")).toBe(true);
  });

  it("fitGroups: short groups whole, the long ones share what they leave", () => {
    const long = (c: string) => Array.from({ length: 2_000 }, () => c.repeat(49)).join("\n");
    const [a, short, b] = fitGroups([long("a"), "Nenhum PRD", long("b")], 60_000);
    expect(short).toBe("Nenhum PRD");
    expect(a.length + short.length + b.length).toBeLessThanOrEqual(60_000);
    expect(a.length).toBeGreaterThan(29_000);
    expect(b.length).toBeGreaterThan(29_000);
    expect(a.endsWith(SOURCES_CUT_MARKER)).toBe(true);
    // All fit: unchanged. No room: dropped, never over.
    expect(fitGroups(["x", "y"], 10)).toEqual(["x", "y"]);
    expect(fitGroups([long("a")], 10)).toEqual([""]);
  });

  it("a short group (no PRD) survives whole when the others overflow", () => {
    const big = (path: string) => ({ path, text: "p\n".repeat(50_000) });
    const text = renderGapSources({
      ...empty,
      app: {
        repo: "exemplo/app",
        sha: "c".repeat(40),
        truncated: false,
        entries: [],
        files: Array.from({ length: 9 }, (_, i) => big(`f${i}.md`)),
      },
      brain: {
        repo: "exemplo/brain",
        prd: null,
        adrs: Array.from({ length: MAX_ADRS_READ }, (_, i) => big(`adr/${1000 + i}-a.md`)),
      },
    });
    expect(text.length).toBeLessThanOrEqual(SOURCES_MAX_CHARS);
    expect(text).toContain(
      "## Brain: exemplo/brain\nNenhum PRD (PRD*.md) na pasta do plano nem nas pastas acima dela.",
    );
    expect(text).toContain("### ADRs");
    expect(text).toContain("### Arquivos-chave");
  });

  it("every source at its maximum: the documents are cut, the evidence still goes", () => {
    const big = (path: string, n: number) => ({ path, text: `${path}\n${"p ".repeat(n / 2)}` });
    const sources: GapSources = {
      app: {
        repo: "exemplo/app",
        sha: "b".repeat(40),
        truncated: true,
        entries: Array.from({ length: 5_000 }, (_, i) => blob(`f${i}/${"d/".repeat(i % 7)}x.ts`)),
        files: [
          "README.md",
          "CLAUDE.md",
          "AGENTS.md",
          "package.json",
          ...Array.from({ length: MAX_WORKFLOWS }, (_, i) => `.github/workflows/w${i}.yml`),
        ].map((p) => big(p, 100_000)),
      },
      brain: {
        repo: "exemplo/brain",
        prd: big("produto/PRD.md", 100_000),
        adrs: Array.from({ length: MAX_ADRS_READ }, (_, i) => big(`adr/${1000 + i}-a.md`, 20_000)),
      },
      adrHeaders: null,
      health: {
        ranAt: new Date("2026-12-01T00:00:00Z"),
        results: Array.from({ length: 20 }, (_, i) => ({
          rule: i % 2 ? "stale_branch" : "missing_files",
          status: "warning" as const,
          note: "n".repeat(500),
          findings: Array.from({ length: 50 }, (_, j) => ({
            rule: "stale_branch",
            severity: "warning" as const,
            message: `achado ${i}.${j} ${"m".repeat(400)}`,
            target: { type: "project" as const },
          })),
        })) as HealthRuleResult[],
      },
      ci: Array.from({ length: 5 }, (_, i) => ({
        sha: `${i}`.repeat(40),
        message: "c".repeat(2_000),
        ci: "failure",
      })),
      notes: Array.from({ length: 200 }, (_, i) => `NOTA${i} ${"x".repeat(100)}`),
    };
    const text = renderGapSources(sources);
    expect(text.length).toBeLessThanOrEqual(SOURCES_MAX_CHARS);
    for (const heading of [
      "## Brain: exemplo/brain",
      "### Árvore de arquivos do repo do app",
      "## Saúde do brain",
      "## CI dos últimos commits da branch padrão",
      "## Limites desta análise",
    ]) {
      expect(text).toContain(heading);
    }
    expect(text).toContain("- NOTA0 ");
    expect(text).toContain("o GitHub cortou a árvore");
    expect(text).toContain(SOURCES_CUT_MARKER);
  });

  it("upload brains: ADR headers only", () => {
    const text = renderGapSources({
      ...empty,
      adrHeaders: [{ path: "adr/0001-a.md", title: "ADR-0001 — A", status: "Aceito", date: null }],
    });
    expect(text).toContain("ADRs do brain (só os cabeçalhos)");
    expect(text).toContain("- adr/0001-a.md: ADR-0001 — A [Aceito]");
  });
});

describe("gapOutput and the request", () => {
  it("becomes a structured-output schema, after the context breakpoint", () => {
    const request = buildAiRequest({
      model: "claude-opus-5-5",
      system: "s",
      contextText: "ctx",
      sources: "src",
      prompt: "p",
      schema: gapOutput,
    });
    const blocks = request.messages[0].content as Array<{ text: string; cache_control?: unknown }>;
    expect(blocks.map((b) => b.text)).toEqual([
      "<context>\nctx\n</context>",
      "<sources>\nsrc\n</sources>",
      "p",
    ]);
    expect(blocks.filter((b) => b.cache_control)).toHaveLength(2);
    expect(request.output_config?.format?.type).toBe("json_schema");
  });

  it("cache: false drops the sources breakpoint too", () => {
    const request = buildAiRequest({
      model: "claude-opus-5-5",
      system: "s",
      contextText: "ctx",
      sources: "src",
      prompt: "p",
      schema: gapOutput,
      cache: false,
    });
    const blocks = request.messages[0].content as Array<{ text: string; cache_control?: unknown }>;
    expect(blocks.map((b) => b.text)).toEqual([
      "<context>\nctx\n</context>",
      "<sources>\nsrc\n</sources>",
      "p",
    ]);
    expect(blocks.filter((b) => b.cache_control)).toEqual([]);
  });

  it("without sources the request is T3.5's, so the cached prefix is the same", () => {
    const request = buildAiRequest({
      model: "claude-opus-5-5",
      system: "s",
      contextText: "ctx",
      prompt: "p",
      schema: gapOutput,
    });
    expect((request.messages[0].content as unknown[]).length).toBe(2);
  });

  it("resolved ids are shaped G<n>, at most 40: one schema for every run", () => {
    const of = (ids: string[]) => gapOutput.safeParse({ gaps: [], resolved_earlier: ids }).success;
    expect(of(["G1", "G40"])).toBe(true);
    expect(of(["DOOZY-1"])).toBe(false);
    expect(of(["G123"])).toBe(false);
    expect(of(Array.from({ length: 41 }, (_, i) => `G${i + 1}`))).toBe(false);
  });

  it("needs a brain or an app repo", () => {
    expect(gapAnalysisBlock({ brainSource: null, appRepo: null })).toBe("gap_no_sources");
    expect(gapAnalysisBlock({ brainSource: "upload", appRepo: null })).toBeNull();
    expect(gapAnalysisBlock({ brainSource: null, appRepo: "a/b" })).toBeNull();
  });
});

describe("GitHubAppClient.readTree", () => {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  afterEach(() => vi.unstubAllGlobals());

  it("reads the recursive tree at the commit and drops submodules", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      urls.push(url);
      const json = (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), {
          status,
          headers: { "content-type": "application/json" },
        });
      if (url.endsWith("/access_tokens")) {
        return json(
          { token: "ghs_x", expires_at: new Date(Date.now() + 3_600_000).toISOString() },
          201,
        );
      }
      return json({
        sha: "t",
        truncated: false,
        tree: [
          { path: "src", type: "tree", mode: "040000", sha: "1" },
          { path: "src/a.ts", type: "blob", mode: "100644", sha: "2", size: 12 },
          { path: "vendor/lib", type: "commit", mode: "160000", sha: "3" },
        ],
      });
    });
    const client = createGitHubAppClient({ appId: 1, privateKey });
    const read = await client.readTree(7, "acme/horta", "abc123");
    expect(read).toEqual({
      truncated: false,
      entries: [
        { path: "src", type: "tree", size: null, mode: "040000" },
        { path: "src/a.ts", type: "blob", size: 12, mode: "100644" },
      ],
    });
    expect(urls.at(-1)).toMatch(/\/repos\/acme\/horta\/git\/trees\/abc123\?recursive=1$/);
    // The top level alone: no `recursive` at all (any value turns it on).
    await client.readTree(7, "acme/horta", "abc123", { recursive: false });
    expect(urls.at(-1)).toMatch(/\/repos\/acme\/horta\/git\/trees\/abc123$/);
  });
});
