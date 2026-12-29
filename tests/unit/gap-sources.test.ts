import { generateKeyPairSync } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vitest";

import { gapAnalysisBlock } from "@/lib/ai-actions";
import {
  brainDocPaths,
  clipText,
  keyFilePaths,
  MAX_ADRS_READ,
  MAX_WORKFLOWS,
  READ_MAX_BYTES,
  renderGapSources,
  SOURCES_CUT_MARKER,
  SOURCES_MAX_CHARS,
  summarizeTree,
  type GapSources,
  type TreeEntry,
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

  it("finds the shallowest PRD and the newest ADRs of the folder, not its README", () => {
    const tree = [
      blob("arquivo/velho/PRD-antigo.md"),
      blob("produto/PRD-Horta.md"),
      blob("arquitetura/adr/README.md"),
      blob("arquitetura/adr/sub/0099-x.md"),
      ...Array.from({ length: 25 }, (_, i) =>
        blob(`arquitetura/adr/${String(i + 1).padStart(4, "0")}-a.md`),
      ),
    ];
    const { prd, adrs } = brainDocPaths(tree, "arquitetura/adr");
    expect(prd).toBe("produto/PRD-Horta.md");
    expect(adrs).toHaveLength(MAX_ADRS_READ);
    expect(adrs[0]).toBe("arquitetura/adr/0006-a.md");
    expect(adrs.at(-1)).toBe("arquitetura/adr/0025-a.md");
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
    expect(huge.length).toBeLessThanOrEqual(SOURCES_MAX_CHARS);
    expect(huge.endsWith(SOURCES_CUT_MARKER)).toBe(true);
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
      schema: gapOutput(["G1", "G2"]),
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

  it("without sources the request is T3.5's, so the cached prefix is the same", () => {
    const request = buildAiRequest({
      model: "claude-opus-5-5",
      system: "s",
      contextText: "ctx",
      prompt: "p",
      schema: gapOutput([]),
    });
    expect((request.messages[0].content as unknown[]).length).toBe(2);
  });

  it("resolved ids must be the earlier ones", () => {
    const ok = { gaps: [], resolved_earlier: ["G1"] };
    expect(gapOutput(["G1"]).safeParse(ok).success).toBe(true);
    expect(gapOutput([]).safeParse(ok).success).toBe(false);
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
        { path: "src", type: "tree", size: null },
        { path: "src/a.ts", type: "blob", size: 12 },
      ],
    });
    expect(urls.at(-1)).toMatch(/\/repos\/acme\/horta\/git\/trees\/abc123\?recursive=1$/);
  });
});
