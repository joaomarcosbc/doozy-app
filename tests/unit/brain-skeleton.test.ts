import { describe, expect, it } from "vitest";

import { parseDecisions } from "@/server/brain/decisions-parser";
import { parsePlan } from "@/server/brain/plan-parser";
import { parseQuestions } from "@/server/brain/questions-parser";
import {
  placeholderReadme,
  renderBrainSkeleton,
  SKELETON_BLOCKERS,
  SKELETON_PATHS,
  type BrainTemplateContext,
} from "@/server/brain/templates";
import { BRAIN_BRANCH, openBrainPullRequest } from "@/server/github/brain-pr";

import { FakeGitHubRepo } from "../helpers/fake-github-repo";

// T3.7: the brain skeleton's templates, and the PR opened over a fake GitHub. Synthetic only.

const CTX: BrainTemplateContext = {
  name: "Horta Comunitária",
  key: "HORTA",
  date: "29/12/2026",
  brainRepo: "acme/horta-brain",
  appRepo: "acme/horta-app",
};

const file = (path: string, ctx = CTX) =>
  renderBrainSkeleton(ctx).find((f) => f.path === path)!.content;

describe("renderBrainSkeleton", () => {
  it("renders the brain pattern's files", () => {
    expect(renderBrainSkeleton(CTX).map((f) => f.path)).toEqual([
      "README.md",
      "AGENTS.md",
      "decisoes.md",
      "arquitetura/adr/0001-brain-repo.md",
      "operacao/perguntas-em-aberto.md",
      "dominio/glossario.md",
      "produto/Plano-Implementacao.md",
    ]);
    expect(SKELETON_BLOCKERS).not.toContain("README.md");
    expect(SKELETON_BLOCKERS).toContain("AGENTS.md");
    expect(SKELETON_BLOCKERS).toContain("decisoes.md");
  });

  it("fills in the project's name, key, date and repos", () => {
    const readme = file("README.md");
    expect(readme).toMatch(/^# Horta Comunitária — Brain/);
    expect(readme).toContain("`HORTA` no Doozy");
    expect(readme).toContain("Criado em 29/12/2026");
    expect(readme).toContain("`acme/horta-brain`");
    expect(readme).toContain("`acme/horta-app`");
    const adr = file("arquitetura/adr/0001-brain-repo.md");
    expect(adr).toContain("- **Data:** 29/12/2026");
    expect(adr).toContain("- **Status:** Aceito");
    expect(file("README.md", { ...CTX, appRepo: null })).toContain("_a definir_");
  });

  it("keeps a name with line breaks or backticks on one line", () => {
    const readme = file("README.md", { ...CTX, name: "Horta\n# injetado", key: "HT" });
    expect(readme.split("\n")[0]).toBe("# Horta # injetado — Brain");
    expect(file("README.md", { ...CTX, key: "A`B" })).toContain("`` A`B `` no Doozy");
  });

  it("writes files the app's own parsers read cleanly", () => {
    const questions = parseQuestions(file(SKELETON_PATHS.questionsPath));
    expect(questions).toEqual({ questions: [], warnings: [] });

    const decisions = parseDecisions(file(SKELETON_PATHS.decisionsPath));
    expect(decisions.warnings).toEqual([]);
    expect(decisions.decisions).toHaveLength(1);
    expect(decisions.decisions[0]).toMatchObject({
      date: "2026-12-29",
      links: [{ label: "ADR-0001", href: "arquitetura/adr/0001-brain-repo.md" }],
    });

    const plan = parsePlan(file(SKELETON_PATHS.planPath));
    expect(plan.errors).toEqual([]);
    expect(plan.warnings).toEqual([]);
    expect(plan.phases.map((p) => p.ref)).toEqual(["FASE 0"]);
    expect(plan.tasks).toHaveLength(1);
    expect(plan.tasks[0]).toMatchObject({ ref: "T0.1", phaseRef: "FASE 0", done: false });
    expect(plan.tasks[0].criteria).toHaveLength(2);
  });

  it("links files that exist in the skeleton", () => {
    const paths = new Set(renderBrainSkeleton(CTX).map((f) => f.path));
    for (const { content } of renderBrainSkeleton(CTX)) {
      for (const [, href] of content.matchAll(/\]\(([^)]+)\)/g)) expect(paths).toContain(href);
    }
  });
});

const INPUT = {
  files: renderBrainSkeleton(CTX),
  initialFile: { path: "README.md", content: placeholderReadme(CTX) },
  blockers: SKELETON_BLOCKERS,
  initialMessage: "Inicia o brain",
  commitMessage: "Esqueleto do brain (HORTA)",
  title: "Esqueleto do brain — Horta Comunitária",
  body: "Esqueleto do projeto (`HORTA` no Doozy).",
  marker: "`HORTA` no Doozy",
};

const writes = (gh: FakeGitHubRepo) => gh.calls.filter((c) => !c.startsWith("GET"));

describe("openBrainPullRequest", () => {
  it("on an empty repo: commits a placeholder README, then opens the PR with every file", async () => {
    const gh = new FakeGitHubRepo();
    const result = await openBrainPullRequest(gh.request, gh.fullName, INPUT);

    expect(result).toEqual({
      status: "opened",
      number: 1,
      url: "https://github.com/acme/novo-brain/pull/1",
      baseBranch: "main",
    });
    expect([...gh.filesAt("main").keys()]).toEqual(["README.md"]);
    expect(gh.filesAt("main").get("README.md")).toContain("Em criação pelo Doozy");
    const branch = gh.filesAt(BRAIN_BRANCH);
    for (const f of INPUT.files) expect(branch.get(f.path)).toBe(f.content);
    expect(gh.pulls[0]).toMatchObject({ head: BRAIN_BRANCH, base: "main", title: INPUT.title });
    // The branch is one commit on top of the default branch.
    const tip = gh.commits.get(gh.refs.get(BRAIN_BRANCH)!)!;
    expect(tip.parents).toEqual([gh.refs.get("main")]);
  });

  it("accepts a repo with only GitHub's README and LICENSE, and replaces the README in the PR", async () => {
    const gh = new FakeGitHubRepo({
      defaultBranch: "trunk",
      files: { "README.md": "# novo-brain", LICENSE: "MIT" },
    });
    const result = await openBrainPullRequest(gh.request, gh.fullName, INPUT);
    expect(result).toMatchObject({ status: "opened", baseBranch: "trunk" });
    expect(gh.calls).not.toContain("PUT /repos/{owner}/{repo}/contents/{path}");
    const branch = gh.filesAt(BRAIN_BRANCH);
    expect(branch.get("LICENSE")).toBe("MIT");
    expect(branch.get("README.md")).toBe(INPUT.files[0].content);
    expect(gh.filesAt("trunk").get("README.md")).toBe("# novo-brain");
  });

  it("refuses a repo that already has brain files, writing nothing", async () => {
    const gh = new FakeGitHubRepo({
      files: { "README.md": "x", "AGENTS.md": "y", "decisoes.md": "z" },
    });
    const result = await openBrainPullRequest(gh.request, gh.fullName, INPUT);
    expect(result).toEqual({ status: "has_brain", found: ["AGENTS.md", "decisoes.md"] });
    expect(writes(gh)).toEqual([]);
  });

  it("refuses a code repo (a client's, with CLAUDE.md and src/), writing nothing", async () => {
    const gh = new FakeGitHubRepo({
      files: {
        "README.md": "# app",
        "CLAUDE.md": "regras",
        "package.json": "{}",
        "src/index.ts": "",
        ".github/workflows/ci.yml": "",
      },
    });
    const result = await openBrainPullRequest(gh.request, gh.fullName, INPUT);
    expect(result).toEqual({
      status: "not_empty",
      found: ["CLAUDE.md", "package.json", "src/index.ts"],
    });
    expect(writes(gh)).toEqual([]);
  });

  it("accepts GitHub's generated files and .github/, and refuses a tree too big to list", async () => {
    const generated = new FakeGitHubRepo({
      files: {
        "README.md": "x",
        "LICENSE.txt": "MIT",
        ".gitignore": "node_modules",
        ".github/CODEOWNERS": "*",
      },
    });
    expect(await openBrainPullRequest(generated.request, generated.fullName, INPUT)).toMatchObject({
      status: "opened",
    });
    const huge = new FakeGitHubRepo({ files: { "README.md": "x" }, truncatedTree: true });
    expect(await openBrainPullRequest(huge.request, huge.fullName, INPUT)).toEqual({
      status: "not_empty",
      found: [],
    });
    expect(writes(huge)).toEqual([]);
  });

  it("checks the repo before returning an open PR, and only returns one citing the project", async () => {
    const gh = new FakeGitHubRepo({ files: { "README.md": "x" } });
    gh.branchOff(BRAIN_BRANCH);
    gh.openPull(BRAIN_BRANCH, "Outra coisa", "sem chave");
    expect(await openBrainPullRequest(gh.request, gh.fullName, INPUT)).toEqual({
      status: "foreign_branch",
    });
    expect(writes(gh)).toEqual([]);

    // An open skeleton PR on a repo that has since stopped being empty isn't returned either.
    const grown = new FakeGitHubRepo();
    await openBrainPullRequest(grown.request, grown.fullName, INPUT);
    grown.pushCommit("main", "src/app.ts", "", "código");
    expect(await openBrainPullRequest(grown.request, grown.fullName, INPUT)).toMatchObject({
      status: "not_empty",
    });
  });

  it("never moves a branch holding someone else's commits", async () => {
    const gh = new FakeGitHubRepo({ files: { "README.md": "x" } });
    await openBrainPullRequest(gh.request, gh.fullName, INPUT);
    gh.closePull(1);
    gh.pushCommit(BRAIN_BRANCH, "AGENTS.md", "editado pelo João", "Ajusta o AGENTS");
    const tip = gh.refs.get(BRAIN_BRANCH);
    expect(await openBrainPullRequest(gh.request, gh.fullName, INPUT)).toEqual({
      status: "foreign_branch",
    });
    expect(gh.refs.get(BRAIN_BRANCH)).toBe(tip);
    expect(gh.pulls.filter((p) => p.state === "open")).toEqual([]);

    // Another project's skeleton on the branch is someone else's too.
    const other = new FakeGitHubRepo({ files: { "README.md": "x" } });
    await openBrainPullRequest(other.request, other.fullName, {
      ...INPUT,
      commitMessage: "Esqueleto do brain (OUTRO)",
    });
    other.closePull(1);
    expect(await openBrainPullRequest(other.request, other.fullName, INPUT)).toEqual({
      status: "foreign_branch",
    });
  });

  it("retries once when GitHub still sees the repo empty right after its first commit", async () => {
    const gh = new FakeGitHubRepo({ emptyLag: 1 });
    const result = await openBrainPullRequest(gh.request, gh.fullName, INPUT, {
      retryDelayMs: 0,
    });
    expect(result).toMatchObject({ status: "opened", number: 1 });
    expect(gh.filesAt(BRAIN_BRANCH).get("AGENTS.md")).toBeDefined();
  });

  it("returns the open PR on a second run, without a new commit", async () => {
    const gh = new FakeGitHubRepo();
    await openBrainPullRequest(gh.request, gh.fullName, INPUT);
    const commits = gh.commits.size;
    const again = await openBrainPullRequest(gh.request, gh.fullName, INPUT);
    expect(again).toMatchObject({ status: "existing", number: 1 });
    expect(gh.commits.size).toBe(commits);
    expect(gh.pulls).toHaveLength(1);
  });

  it("reuses the branch a closed PR left behind", async () => {
    const gh = new FakeGitHubRepo({ files: { "README.md": "x" } });
    await openBrainPullRequest(gh.request, gh.fullName, INPUT);
    gh.closePull(1);
    const again = await openBrainPullRequest(gh.request, gh.fullName, INPUT);
    expect(again).toMatchObject({ status: "opened", number: 2 });
    expect(gh.calls).toContain("PATCH /repos/{owner}/{repo}/git/refs/{ref}");
  });

  it("answers no_permission when the App can only read, on an empty repo or not", async () => {
    for (const files of [undefined, { "README.md": "x" }]) {
      const gh = new FakeGitHubRepo({ files, readOnly: true });
      expect(await openBrainPullRequest(gh.request, gh.fullName, INPUT)).toEqual({
        status: "no_permission",
      });
      expect(gh.pulls).toEqual([]);
    }
    const noPulls = new FakeGitHubRepo({ noPullRequests: true });
    expect(await openBrainPullRequest(noPulls.request, noPulls.fullName, INPUT)).toEqual({
      status: "no_permission",
    });
  });

  it("lets a rate limit fail instead of calling it a missing permission", async () => {
    const gh = new FakeGitHubRepo({ rateLimited: true });
    await expect(openBrainPullRequest(gh.request, gh.fullName, INPUT)).rejects.toMatchObject({
      status: 403,
    });
  });
});
