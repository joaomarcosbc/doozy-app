import { and, eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";

import type { HealthRuleResult } from "@/lib/brain-health";
import type { AiRequest } from "@/server/ai/client";
import { fakeAiClient } from "@/server/ai/fake";
import {
  KEY_FILE_MAX_CHARS,
  SOURCES_MAX_CHARS,
  TREE_MAX_LINES,
  type TreeEntry,
} from "@/server/ai/gap-sources";
import type { Actor } from "@/server/auth/actor";
import { aiRuns, brainHealthInputs, brainHealthRuns, suggestions } from "@/server/db/schema";
import type { AiRuntime } from "@/server/services/ai";
import { CONTEXT_CUT_MARKER } from "@/server/services/ai-context";
import { DomainError } from "@/server/services/errors";
import {
  GAP_CONTEXT_MAX_CHARS,
  MAX_GAP_INPUT_CHARS,
  suggestGaps,
  type GapReader,
} from "@/server/services/gap-analysis";
import { syncGitHubInstallations, type InstallationSnapshot } from "@/server/services/github";
import { importPlan } from "@/server/services/plan-import";
import { updateProjectLink } from "@/server/services/project-link";
import { archiveProject, createProject, setProjectAiEnabled } from "@/server/services/projects";
import { acceptSuggestion, dismissSuggestion } from "@/server/services/suggestions";
import { getTask } from "@/server/services/tasks";
import { createAgentToken } from "@/server/services/tokens";

import { apiClient } from "../helpers/api";
import { setupTestDb } from "../helpers/db";
import { callTool, mcpClient } from "../helpers/mcp";

// T3.4 (RF-45): "O que está faltando". The model is a fake that records each request, GitHub a
// stub over synthetic repos; nothing reaches the network. Synthetic content only.

const testDb = setupTestDb();
const db = () => testDb.db;
const JOAO: Actor = { type: "user", id: "u-joao", name: "João" };
const READER: Actor = { type: "agent", id: "t-read", name: "leitor", scope: "read" };
const svc = (actor: Actor = JOAO) => ({ db: testDb.db, actor });

const runtime = (client: AiRuntime["client"], budgetUsd = 10): AiRuntime => ({
  client,
  model: "claude-opus-5-5",
  budgetUsd,
});

const PLAN = `# Plano

## FASE 0 — Base

### T0.1 — Preparar o canteiro
**Depende de:** —
**Prompt:**
> Meça o canteiro.

**Critérios de aceite:**
- [ ] Canteiro medido
`;

/** A synthetic repo: its files (path → text) at one commit. */
type FakeRepo = {
  sha: string;
  files: Record<string, string>;
  extra?: TreeEntry[];
  /** GitHub cut the tree: these files exist but aren't listed. */
  truncated?: boolean;
  unlisted?: string[];
  /** Symlinks (path → target), listed with mode 120000. */
  links?: Record<string, string>;
};

/** A GitHub stub over `repos` (by full name) that records every call. */
function stubGitHub(repos: Record<string, FakeRepo>) {
  const calls: Array<{ method: string; repo: string; arg: string }> = [];
  const repo = (name: string) => {
    const r = repos[name];
    if (!r) throw new Error(`stub: no repo ${name}`);
    return r;
  };
  const reader: GapReader = {
    async headCommit(_i, fullName, branch) {
      calls.push({ method: "headCommit", repo: fullName, arg: branch });
      return repo(fullName).sha;
    },
    async readTree(_i, fullName, ref, { recursive = true } = {}) {
      calls.push({ method: recursive ? "readTree" : "readRootTree", repo: fullName, arg: ref });
      const r = repo(fullName);
      const folders = new Set<string>();
      for (const p of Object.keys(r.files)) {
        const parts = p.split("/");
        for (let i = 1; i < parts.length; i++) folders.add(parts.slice(0, i).join("/"));
      }
      // The top level alone is never cut.
      const unlisted = new Set(recursive ? (r.unlisted ?? []) : []);
      const level = (e: { path: string }) => recursive || !e.path.includes("/");
      return {
        truncated: recursive && (r.truncated ?? false),
        entries: [
          ...[...folders].map((path) => ({
            path,
            type: "tree" as const,
            size: null,
            mode: "040000",
          })),
          ...Object.entries(r.files)
            .filter(([path]) => !unlisted.has(path))
            .map(([path, text]) => ({
              path,
              type: "blob" as const,
              size: text.length,
              mode: "100644",
            })),
          ...(r.extra ?? [])
            .filter((e) => !unlisted.has(e.path))
            .map((e) => ({ mode: "100644", ...e })),
          ...Object.entries(r.links ?? {})
            .filter(([path]) => !unlisted.has(path))
            .map(([path, target]) => ({
              path,
              type: "blob" as const,
              size: target.length,
              mode: "120000",
            })),
        ].filter(level),
      };
    },
    async readFile(_i, fullName, path, ref) {
      calls.push({ method: "readFile", repo: fullName, arg: `${path}@${ref}` });
      const r = repo(fullName);
      // The contents API follows a symlink and returns its target's text.
      return r.files[r.links?.[path] ?? path] ?? null;
    },
  };
  return { reader, calls, reposRead: () => new Set(calls.map((c) => c.repo)) };
}

/** `files` without `path`. */
const without = (files: Record<string, string>, path: string) =>
  Object.fromEntries(Object.entries(files).filter(([p]) => p !== path));

const APP_FILES = {
  "README.md": "# Horta\nApp da horta READMEHORTA.",
  "package.json": '{ "name": "horta", "scripts": { "test": "vitest" } }',
  "CLAUDE.md": "Regras do agente CLAUDEHORTA.",
  ".github/workflows/ci.yml": "name: CI\non: push\njobs: { test: {} }",
  "src/app/page.tsx": "export default function Page() {}",
  "src/server/rega.ts": "export const rega = 1;",
};
const BRAIN_FILES = {
  "AGENTS.md": "# Agentes",
  "produto/PRD-Horta.md": "# PRD\nA horta guarda dados de clientes PRDHORTA.",
  "arquitetura/adr/0001-brain.md": "# ADR-0001 — Brain\n- **Status:** Aceito\nADRHORTA1",
  "arquitetura/adr/0002-banco.md": "# ADR-0002 — Banco\n- **Status:** Proposto\nADRHORTA2",
  "arquitetura/adr/README.md": "índice",
};

let n = 0;
let installation = 9300;
const installed: InstallationSnapshot[] = [];

/**
 * A project with the synthetic plan, AI on unless asked otherwise, an installed app repo and a
 * brain on GitHub (or by upload). `appRepo` lets two projects share one.
 */
async function gapProject(
  opts: { ai?: boolean; brain?: "github" | "upload" | null; appRepo?: string | null } = {},
) {
  const key = `GA${String.fromCharCode(65 + Math.floor(n / 26))}${String.fromCharCode(65 + (n++ % 26))}`;
  const project = await createProject(svc(), { key, name: `Horta ${key}` });
  const appRepo = opts.appRepo === undefined ? `Exemplo/${key.toLowerCase()}-app` : opts.appRepo;
  const brainRepo = `Exemplo/${key.toLowerCase()}-brain`;
  const id = ++installation;
  installed.push({
    installationId: id,
    accountLogin: "Exemplo",
    accountType: "Organization",
    repositorySelection: "selected",
    suspendedAt: null,
    repos: [
      ...(appRepo
        ? [{ id: id * 10, fullName: appRepo, private: true, defaultBranch: "main" }]
        : []),
      { id: id * 10 + 1, fullName: brainRepo, private: true, defaultBranch: "main" },
    ],
  });
  await syncGitHubInstallations(svc(), installed);
  const brain = opts.brain === undefined ? "github" : opts.brain;
  await updateProjectLink(svc(), project.id, {
    appRepo,
    brainSource: brain,
    brainRepo: brain === "github" ? brainRepo : null,
    planPath: brain ? "produto/Plano.md" : null,
    questionsPath: null,
    decisionsPath: null,
    brainLocalPath: null,
    automationEnabled: true,
  });
  if (brain) await importPlan(svc(), project.id, { markdown: PLAN, source: "upload" });
  if (opts.ai !== false) await setProjectAiEnabled(svc(), project.id, true);
  return { project, key, appRepo, brainRepo };
}

/** Everything the model was sent, as one string. */
const sentText = (request: AiRequest) =>
  [
    ...(request.system as Array<{ text: string }>).map((b) => b.text),
    ...(request.messages[0].content as Array<{ text: string }>).map((b) => b.text),
  ].join("\n");

const gap = (title: string, category = "tests") => ({
  category,
  title: `Lacuna ${title}`,
  justification: `Falta ${title}: README.md não fala disso.`,
  card: { title, prompt: `Faça ${title}.`, criteria: [`${title} feito`] },
});
const reply = (gaps: unknown[], resolved: string[] = []) => ({
  gaps,
  resolved_earlier: resolved,
});

async function domainError(promise: Promise<unknown>) {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(DomainError);
  return error as DomainError;
}

const gapsOf = (projectId: string) =>
  testDb.db
    .select()
    .from(suggestions)
    .where(and(eq(suggestions.projectId, projectId), eq(suggestions.origin, "gap_analysis")));
const runsOf = (projectId: string) =>
  testDb.db.select().from(aiRuns).where(eq(aiRuns.projectId, projectId));

describe("suggestGaps", () => {
  it("sends the brain's PRD and ADRs and the app repo's tree and key files, after the context", async () => {
    const g = await gapProject();
    const gh = stubGitHub({
      [g.appRepo!]: { sha: "a".repeat(40), files: APP_FILES },
      [g.brainRepo]: { sha: "b".repeat(40), files: BRAIN_FILES },
    });
    const fake = fakeAiClient(reply([gap("Testes da rega")]));
    const result = await suggestGaps(svc(), runtime(fake), g.key, { github: gh.reader });

    expect(result).toMatchObject({ created: 1, skipped: 0, reused: false, obsoleted: 0 });
    const [request] = fake.requests;
    const blocks = request.messages[0].content as Array<{ text: string; cache_control?: unknown }>;
    // Context (shared breakpoint), sources (second breakpoint), then the question.
    expect(blocks.map((b) => !!b.cache_control)).toEqual([true, true, false]);
    expect(blocks[0].text).toMatch(/^<context>/);
    expect(blocks[1].text).toMatch(/^<sources>/);
    const sources = blocks[1].text;
    for (const marker of ["PRDHORTA", "ADRHORTA1", "ADRHORTA2", "READMEHORTA", "CLAUDEHORTA"]) {
      expect(sources).toContain(marker);
    }
    expect(sources).toContain(".github/workflows/ci.yml");
    expect(sources).toContain("src/server/rega.ts");
    expect(sources).not.toContain("índice"); // the ADR folder's README isn't an ADR
    expect(blocks[2].text).toContain("O que está faltando em");
    expect(request.output_config?.effort).toBe("medium");
    // Files are read at the commit the tree came from.
    expect(
      gh.calls
        .filter((c) => c.method === "readFile")
        .every((c) => c.arg.endsWith("@" + (c.repo === g.appRepo ? "a" : "b").repeat(40))),
    ).toBe(true);

    const [s] = await gapsOf(g.project.id);
    expect(s).toMatchObject({ kind: "create_task", state: "pending", taskId: null });
    expect(s.rationale).toBe("Testes: Falta Testes da rega: README.md não fala disso.");
    expect(s.action).toEqual({
      title: "Testes da rega",
      descriptionMd: "Faça Testes da rega.",
      criteria: ["Testes da rega feito"],
    });
    const [run] = await runsOf(g.project.id);
    expect(run).toMatchObject({ purpose: "gap_analysis", status: "ok" });

    // Accepting creates the card in the plan's format: prompt as description, criteria as checklist.
    const accepted = await acceptSuggestion(svc(), s.id);
    const card = await getTask(svc(), (accepted.result as { tasks: string[] }).tasks[0]);
    expect(card.descriptionMd).toBe("Faça Testes da rega.");
    expect(card.checklist.map((i) => i.text)).toEqual(["Testes da rega feito"]);
  });

  it("a project with AI off is refused before GitHub or the model is touched", async () => {
    const g = await gapProject({ ai: false });
    const gh = stubGitHub({});
    const fake = fakeAiClient(reply([]));
    const error = await domainError(
      suggestGaps(svc(), runtime(fake), g.key, { github: gh.reader }),
    );
    expect(error.details).toMatchObject({ reason: "ai_not_enabled" });
    expect(gh.calls).toHaveLength(0);
    expect(fake.requests).toHaveLength(0);
    expect(await runsOf(g.project.id)).toHaveLength(0);
  });

  it("an archived project, or one with nothing linked, is refused", async () => {
    const archived = await gapProject();
    await archiveProject(svc(), archived.project.id);
    const fake = fakeAiClient(reply([]));
    const a = await domainError(suggestGaps(svc(), runtime(fake), archived.key));
    expect(a.details).toMatchObject({ reason: "ai_project_archived" });

    const bare = await gapProject({ brain: null, appRepo: null });
    const b = await domainError(suggestGaps(svc(), runtime(fake), bare.key));
    expect(b.details).toMatchObject({ reason: "gap_no_sources" });
    expect(fake.requests).toHaveLength(0);
  });

  it("a repo an AI-off project also uses is never read nor sent, nor its health findings", async () => {
    // The AI-off project's app repo is also this project's: it must stay out entirely.
    const off = await gapProject({ ai: false });
    const g = await gapProject({ appRepo: off.appRepo });
    // The import already ran the rules; replace that run with findings about the shared repo.
    await testDb.db.delete(brainHealthRuns).where(eq(brainHealthRuns.projectId, g.project.id));
    await testDb.db.insert(brainHealthRuns).values({
      projectId: g.project.id,
      trigger: "manual",
      results: [
        {
          rule: "stale_branch",
          status: "warning",
          findings: [
            {
              rule: "stale_branch",
              severity: "warning",
              message: "Branch cliente-secreta parada BRANCHSECRETA",
              target: { type: "branch", name: "cliente-secreta", url: null },
            },
          ],
        },
        {
          // Counts the shared repo's commits: out too.
          rule: "decisions_stale",
          status: "warning",
          findings: [
            {
              rule: "decisions_stale",
              severity: "warning",
              message: "Commits recentes sem decisão COMMITSSECRETOS",
              target: { type: "project" },
            },
          ],
        },
        {
          rule: "plan_missing_criteria",
          status: "ok",
          findings: [],
        },
      ] satisfies HealthRuleResult[],
      errors: 0,
      warnings: 1,
      suggestionsCreated: 0,
      ranAt: new Date(),
    });
    const gh = stubGitHub({
      [off.appRepo!]: { sha: "c".repeat(40), files: { "README.md": "SEGREDOCLIENTE" } },
      [g.brainRepo]: { sha: "d".repeat(40), files: BRAIN_FILES },
    });
    const fake = fakeAiClient(reply([]));
    await suggestGaps(svc(), runtime(fake), g.key, { github: gh.reader });

    expect(gh.reposRead()).toEqual(new Set([g.brainRepo]));
    const sent = sentText(fake.requests[0]);
    expect(sent).not.toContain("SEGREDOCLIENTE");
    expect(sent).not.toContain("BRANCHSECRETA");
    expect(sent).not.toContain("COMMITSSECRETOS");
    expect(sent.toLowerCase()).not.toContain(off.appRepo!.toLowerCase());
    expect(sent).not.toContain(off.key);
    expect(sent).toContain("O repo do app também é usado por um projeto sem IA");
    expect(sent).toContain("Tarefas do plano com critérios de aceite"); // other rules still go
    expect(fake.requests[0].messages).toHaveLength(1);
    const [run] = await runsOf(g.project.id);
    expect(run.projectIds).toEqual([g.project.id]);
  });

  it("an upload brain: no brain read on GitHub, ADR headers from brain-sync, and the limit said", async () => {
    const g = await gapProject({ brain: "upload" });
    await testDb.db.insert(brainHealthInputs).values({
      projectId: g.project.id,
      filesSource: "upload",
      adrs: [
        {
          path: "arquitetura/adr/0003-fila.md",
          title: "ADR-0003 — Fila",
          status: "Proposto",
          date: "01/12/2026",
        },
      ],
      adrDir: "arquitetura/adr",
      files: [],
    });
    const gh = stubGitHub({ [g.appRepo!]: { sha: "e".repeat(40), files: APP_FILES } });
    const fake = fakeAiClient(reply([]));
    await suggestGaps(svc(), runtime(fake), g.key, { github: gh.reader });

    expect(gh.reposRead()).toEqual(new Set([g.appRepo]));
    const sources = (fake.requests[0].messages[0].content as Array<{ text: string }>)[1].text;
    expect(sources).toContain("ADR-0003 — Fila");
    expect(sources).toContain("o PRD e o texto dos ADRs não estão disponíveis");
    expect(sources).toContain("READMEHORTA");
  });

  it("without the GitHub App it still runs, on the database, and says what it couldn't read", async () => {
    const g = await gapProject();
    const fake = fakeAiClient(reply([]));
    await suggestGaps(svc(), runtime(fake), g.key, { github: null });
    const sent = sentText(fake.requests[0]);
    expect(sent).toContain("GitHub App não configurada: o repo do app não foi lido.");
    expect(sent).toContain("Preparar o canteiro"); // the plan, from the context
  });

  it("a GitHub failure becomes a note, not a failure", async () => {
    const g = await gapProject();
    const gh = stubGitHub({ [g.brainRepo]: { sha: "f".repeat(40), files: BRAIN_FILES } });
    const fake = fakeAiClient(reply([]));
    const r = await suggestGaps(svc(), runtime(fake), g.key, { github: gh.reader });
    expect(r.run?.status).toBe("ok");
    expect(sentText(fake.requests[0])).toContain(
      "Não foi possível ler o repo do app no GitHub agora.",
    );
  });

  it("keeps the request bounded: tree, files, ADRs and context cut, all under the max", async () => {
    const g = await gapProject();
    // A long plan: every card's title and criteria are long, so even the context's first 150 plan
    // cards pass its limit.
    const tasks = Array.from(
      { length: 600 },
      (_, i) =>
        `### T1.${i + 1} — ${"Tarefa comprida ".repeat(20)}${i}\n**Depende de:** —\n**Prompt:**\n> Faça.\n\n**Critérios de aceite:**\n- [ ] ${"critério longo ".repeat(19)}\n- [ ] ${"outro critério ".repeat(19)}\n`,
    ).join("\n");
    await importPlan(svc(), g.project.id, {
      markdown: `# Plano\n\n## FASE 1 — Muito\n\n${tasks}`,
      source: "upload",
    });
    const files: Record<string, string> = {
      "README.md": "R".repeat(50_000),
      "package.json": "{}",
    };
    for (let d = 0; d < 40; d++) {
      for (let f = 0; f < 30; f++) files[`src/mod${d}/sub/file${f}.ts`] = "x";
    }
    const brain: Record<string, string> = { "produto/PRD.md": "P".repeat(100_000) };
    for (let i = 1; i <= 30; i++) {
      brain[`arquitetura/adr/${String(i).padStart(4, "0")}-x.md`] = "A".repeat(20_000);
    }
    const gh = stubGitHub({
      [g.appRepo!]: {
        sha: "1".repeat(40),
        files,
        // A huge file in the tree is never downloaded.
        extra: [{ path: "CLAUDE.md", type: "blob", size: 5_000_000 }],
      },
      [g.brainRepo]: { sha: "2".repeat(40), files: brain },
    });
    const fake = fakeAiClient(reply([]));
    await suggestGaps(svc(), runtime(fake), g.key, { github: gh.reader });

    const request = fake.requests[0];
    const blocks = request.messages[0].content as Array<{ text: string }>;
    expect(sentText(request).length).toBeLessThanOrEqual(MAX_GAP_INPUT_CHARS);
    expect(blocks[0].text.length).toBeLessThanOrEqual(GAP_CONTEXT_MAX_CHARS + 30);
    expect(blocks[0].text).toContain(CONTEXT_CUT_MARKER);
    expect(blocks[1].text.length).toBeLessThanOrEqual(SOURCES_MAX_CHARS + 30);
    const sources = blocks[1].text;
    expect(sources).toContain("[… cortado:"); // README and PRD cut
    expect(sources).not.toContain("R".repeat(KEY_FILE_MAX_CHARS + 1));
    expect(sources).toContain("src/mod0/sub/ (30 arquivos)"); // the tree collapsed
    expect(sources.split("\n").filter((l) => l.startsWith("src/")).length).toBeLessThanOrEqual(
      TREE_MAX_LINES,
    );
    expect(sources).toContain("não incluído: limite de tamanho dos ADRs");
    expect(gh.calls.some((c) => c.arg.startsWith("CLAUDE.md"))).toBe(false);
    // Only the newest 20 ADRs are read.
    expect(gh.calls.filter((c) => c.arg.startsWith("arquitetura/adr/"))).toHaveLength(20);
    // The evidence sections survive the documents at their max.
    expect(sources).toContain("### Árvore de arquivos do repo do app");
    expect(sources).toContain("## Saúde do brain");
  });

  it("a dismissed gap never comes back; a pending one is returned as it is", async () => {
    const g = await gapProject();
    const gh = stubGitHub({
      [g.appRepo!]: { sha: "3".repeat(40), files: APP_FILES },
      [g.brainRepo]: { sha: "4".repeat(40), files: BRAIN_FILES },
    });
    let answer = reply([gap("CI no PR", "ci"), gap("Política de retenção", "lgpd")]);
    const fake = fakeAiClient(() => answer);
    const first = await suggestGaps(svc(), runtime(fake), g.key, { github: gh.reader });
    expect(first.created).toBe(2);
    const ci = first.suggestions.find((s) => (s.action as { title: string }).title === "CI no PR")!;
    await dismissSuggestion(svc(), ci.id);

    // The same gaps again, the dismissed one reworded only in case and spacing, with another prompt.
    answer = reply([
      {
        ...gap("ci  no pr", "ci"),
        card: { title: "ci  no pr", prompt: "Outro texto.", criteria: ["x"] },
      },
      gap("Política de retenção", "lgpd"),
      gap("Segredos fora do repo", "security"),
    ]);
    const second = await suggestGaps(svc(), runtime(fake), g.key, { github: gh.reader });
    expect(second.created).toBe(1);
    expect(second.skipped).toBe(1);
    expect(second.suggestions.map((s) => (s.action as { title: string }).title).sort()).toEqual([
      "Política de retenção",
      "Segredos fora do repo",
    ]);
    const rows = await gapsOf(g.project.id);
    expect(rows).toHaveLength(3);
    expect(rows.filter((r) => r.state === "dismissed")).toHaveLength(1);

    // The model was told what's pending (with ids) and what João dismissed.
    const question = (fake.requests[1].messages[0].content as Array<{ text: string }>)[2].text;
    expect(question).toContain("<earlier");
    expect(question).toMatch(/G\d\. Política de retenção/);
    expect(question).toContain("Descartadas pelo João");
    expect(question).toContain("- CI no PR");
  });

  it("an accepted gap isn't proposed again", async () => {
    const g = await gapProject();
    const fake = fakeAiClient(reply([gap("Deploy de preview", "deploy")]));
    const first = await suggestGaps(svc(), runtime(fake), g.key);
    await acceptSuggestion(svc(), first.suggestions[0].id);
    const second = await suggestGaps(svc(), runtime(fake), g.key);
    expect(second).toMatchObject({ created: 0, skipped: 1, suggestions: [] });
    // Accepted ones aren't sent (the card they made is a manual card).
    const question = (fake.requests[1].messages[0].content as Array<{ text: string }>)[2].text;
    expect(question).not.toContain("Deploy de preview");
  });

  it("earlier pending gaps the model says are resolved are closed as obsolete, free to return", async () => {
    const g = await gapProject();
    let answer: unknown = reply([gap("Teste de isolamento"), gap("ADR do banco", "adr")]);
    const fake = fakeAiClient((request: AiRequest) =>
      typeof answer === "function" ? (answer as (r: AiRequest) => unknown)(request) : answer,
    );
    await suggestGaps(svc(), runtime(fake), g.key);
    // The id the question gave "Teste de isolamento".
    answer = (request: AiRequest) => {
      const question = (request.messages[0].content as Array<{ text: string }>)[2].text;
      return reply([], [/(G\d)\. Teste de isolamento/.exec(question)![1]]);
    };
    const r = await suggestGaps(svc(), runtime(fake), g.key);
    expect(r.obsoleted).toBe(1);
    const rows = await gapsOf(g.project.id);
    const closed = rows.find((s) => s.state === "dismissed")!;
    expect((closed.action as { title: string }).title).toBe("Teste de isolamento");
    expect(closed.result).toMatchObject({ obsolete: true, reason: "no_longer_applies" });
    // Obsolete isn't João's dismissal: the same gap may come back.
    answer = reply([gap("Teste de isolamento")]);
    expect((await suggestGaps(svc(), runtime(fake), g.key)).created).toBe(1);
  });

  it("an id naming no earlier gap is ignored; one not shaped G<n> is invalid output", async () => {
    const g = await gapProject();
    const first = fakeAiClient(reply([gap("Fica pendente")]));
    await suggestGaps(svc(), runtime(first), g.key);
    const ignored = await suggestGaps(svc(), runtime(fakeAiClient(reply([], ["G9"]))), g.key);
    expect(ignored).toMatchObject({ obsoleted: 0, run: { status: "ok" } });
    expect((await gapsOf(g.project.id)).map((s) => s.state)).toEqual(["pending"]);

    const error = await domainError(
      suggestGaps(svc(), runtime(fakeAiClient(reply([], ["DOOZY-1"]))), g.key),
    );
    expect(error.details).toMatchObject({ reason: "ai_invalid_output" });
  });

  it("the output schema is the same whatever the earlier list, so the cache can hit", async () => {
    const g = await gapProject();
    const fake = fakeAiClient(reply([gap("Primeira")]));
    await suggestGaps(svc(), runtime(fake), g.key);
    await suggestGaps(svc(), runtime(fake), g.key); // now with one pending in <earlier>
    const [a, b] = fake.requests.map((r) => JSON.stringify(r.output_config));
    expect(a).toBe(b);
  });

  it("a PRD outside the plan's folder and those above it isn't sent; a note says so", async () => {
    const g = await gapProject();
    const brainFiles = without(BRAIN_FILES, "produto/PRD-Horta.md");
    const gh = stubGitHub({
      [g.appRepo!]: { sha: "a".repeat(40), files: APP_FILES },
      [g.brainRepo]: {
        sha: "b".repeat(40),
        files: { ...brainFiles, "arquivo/PRD-velho.md": "PRDVELHO" },
      },
    });
    const fake = fakeAiClient(reply([]));
    await suggestGaps(svc(), runtime(fake), g.key, { github: gh.reader });
    expect(gh.calls.some((c) => c.arg.startsWith("arquivo/"))).toBe(false);
    const sources = (fake.requests[0].messages[0].content as Array<{ text: string }>)[1].text;
    expect(sources).not.toContain("PRDVELHO");
    expect(sources).toContain("ADRHORTA1");
    expect(sources).toContain(
      "- Nenhum PRD (PRD*.md) na pasta do plano nem nas pastas acima dela: o PRD não foi enviado.",
    );
  });

  it("a cut tree: the root is read as a tree, never by name; a symlinked key file stays out", async () => {
    const g = await gapProject();
    const files = without(APP_FILES, "CLAUDE.md");
    const gh = stubGitHub({
      [g.appRepo!]: {
        sha: "5".repeat(40),
        files: {
          ...files,
          "AGENTS.md": "Agentes AGENTSHORTA.",
          ".env.production": "TOKEN=ENVSECRETO",
        },
        // `CLAUDE.md -> .env.production`: reading it by name would send the secret.
        links: { "CLAUDE.md": ".env.production" },
        truncated: true,
        unlisted: ["README.md", "AGENTS.md", "package.json", "CLAUDE.md"],
      },
      [g.brainRepo]: { sha: "6".repeat(40), files: BRAIN_FILES },
    });
    const fake = fakeAiClient(reply([]));
    await suggestGaps(svc(), runtime(fake), g.key, { github: gh.reader });
    const app = gh.calls.filter((c) => c.repo === g.appRepo);
    expect(app.filter((c) => c.method === "readRootTree")).toHaveLength(1);
    const read = app.filter((c) => c.method === "readFile").map((c) => c.arg.split("@")[0]);
    expect(read.sort()).toEqual([
      ".github/workflows/ci.yml",
      "AGENTS.md",
      "README.md",
      "package.json",
    ]);
    const sent = JSON.stringify(fake.requests[0]);
    expect(sent).not.toContain("ENVSECRETO");
    const sources = (fake.requests[0].messages[0].content as Array<{ text: string }>)[1].text;
    expect(sources).toContain("READMEHORTA");
    expect(sources).toContain("AGENTSHORTA");
    expect(sources).toContain("o GitHub cortou a árvore");
    // A whole tree never asks for the root again.
    const whole = stubGitHub({
      [g.appRepo!]: { sha: "7".repeat(40), files: APP_FILES },
      [g.brainRepo]: { sha: "6".repeat(40), files: BRAIN_FILES },
    });
    await suggestGaps(svc(), runtime(fakeAiClient(reply([]))), g.key, { github: whole.reader });
    expect(whole.calls.filter((c) => c.method === "readRootTree")).toEqual([]);
  });

  it("returns only kept gaps still pending after the call", async () => {
    const g = await gapProject();
    const seed = await suggestGaps(
      svc(),
      runtime(fakeAiClient(reply([gap("Decidida já")]))),
      g.key,
    );
    const id = seed.suggestions[0].id;
    // João dismisses it while the model is answering the next run, which proposes it again.
    const fake = fakeAiClient(() => reply([gap("Decidida já")]));
    const original = fake.createMessage.bind(fake);
    fake.createMessage = async (request) => {
      await dismissSuggestion(svc(), id);
      return original(request);
    };
    const r = await suggestGaps(svc(), runtime(fake), g.key);
    expect(r.suggestions).toEqual([]);
  });

  it("invalid output: an error run, no suggestion", async () => {
    const g = await gapProject();
    const bad = [
      { gaps: [{ ...gap("x"), category: "marketing" }], resolved_earlier: [] },
      { gaps: Array.from({ length: 11 }, (_, i) => gap(`g${i}`)), resolved_earlier: [] },
      {
        gaps: [{ ...gap("x"), card: { title: "x", prompt: "p", criteria: [] } }],
        resolved_earlier: [],
      },
      "não é JSON",
    ];
    for (const answer of bad) {
      const fake = fakeAiClient(answer);
      const error = await domainError(suggestGaps(svc(), runtime(fake), g.key));
      expect(error.details).toMatchObject({ reason: "ai_invalid_output" });
    }
    const runs = await runsOf(g.project.id);
    expect(runs.map((r) => r.status)).toEqual(["error", "error", "error", "error"]);
    expect(await gapsOf(g.project.id)).toHaveLength(0);
  });

  it("at the cap: a blocked run, GitHub not read, nothing sent", async () => {
    const g = await gapProject();
    const gh = stubGitHub({});
    const fake = fakeAiClient(reply([gap("x")]));
    const error = await domainError(
      suggestGaps(svc(), runtime(fake, 0), g.key, { github: gh.reader }),
    );
    expect(error.details).toMatchObject({ reason: "ai_budget_reached" });
    expect(gh.calls).toHaveLength(0);
    expect(fake.requests).toHaveLength(0);
    expect((await runsOf(g.project.id)).map((r) => r.status)).toEqual(["blocked_budget"]);
    expect(await gapsOf(g.project.id)).toHaveLength(0);
  });

  it("a read token can't run it", async () => {
    const g = await gapProject();
    const fake = fakeAiClient(reply([]));
    const error = await domainError(suggestGaps(svc(READER), runtime(fake), g.key));
    expect(error.code).toBe("forbidden");
    expect(fake.requests).toHaveLength(0);
  });
});

describe("API and MCP", () => {
  let WRITE = "";
  let READ = "";
  let answer: unknown = reply([]);
  const fake = fakeAiClient(() => answer);
  const ai = () => runtime(fake);
  const gh = stubGitHub({});

  beforeAll(async () => {
    WRITE = (await createAgentToken(svc(), { name: "claude-code", scope: "write" })).value;
    READ = (await createAgentToken(svc(), { name: "leitor", scope: "read" })).value;
  });

  it("POST /projects/{key}/suggestions/gaps answers the suggestions (OpenAPI-checked)", async () => {
    const g = await gapProject({ brain: "upload", appRepo: null });
    const api = apiClient(db, { ai, github: () => gh.reader });
    answer = reply([gap("Testes da API")]);
    const res = await api.call("POST", `/projects/${g.key}/suggestions/gaps`, { token: WRITE });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      created: 1,
      skipped: 0,
      reused: false,
      obsoleted: 0,
      run: { status: "ok" },
      suggestions: [{ kind: "create_task", origin: "gap_analysis", state: "pending" }],
    });

    const refused = await api.call("POST", `/projects/${g.key}/suggestions/gaps`, { token: READ });
    expect(refused.status).toBe(403);

    const off = await gapProject({ ai: false });
    const offRes = await api.call("POST", `/projects/${off.key}/suggestions/gaps`, {
      token: WRITE,
    });
    expect(offRes.status).toBe(409);
    expect(offRes.body.error.details.reason).toBe("ai_not_enabled");
  });

  it("MCP: suggest_gaps creates pending suggestions; a read token doesn't see it", async () => {
    const g = await gapProject({ brain: "upload", appRepo: null });
    const agent = await mcpClient(db, WRITE, { ai, github: () => gh.reader });
    const reader = await mcpClient(db, READ, { ai });
    try {
      answer = reply([gap("Monitorar erros", "other")]);
      const r = await callTool(agent, "suggest_gaps", { project: g.key });
      expect(r.isError).toBe(false);
      expect(r.text).toContain("1 gap(s) suggested");
      expect(r.data.suggestions[0]).toMatchObject({ kind: "create_task", origin: "gap_analysis" });

      const again = await callTool(agent, "suggest_gaps", { project: g.key });
      expect(again.text).toContain("already pending");

      const { tools } = await reader.listTools();
      expect(tools.map((t) => t.name)).not.toContain("suggest_gaps");
    } finally {
      await agent.close();
      await reader.close();
    }
  });
});
