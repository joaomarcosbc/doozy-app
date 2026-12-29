import { and, eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import type { HealthRuleResult } from "@/lib/brain-health";
import type { Actor } from "@/server/auth/actor";
import {
  activity,
  brainHealthInputs,
  brainHealthRuns,
  repoPullRequests,
  repoSyncs,
  suggestions,
  taskLinks,
  tasks,
} from "@/server/db/schema";
import {
  collectHealthInputs,
  runBrainHealthNow,
  runDailyBrainHealth,
} from "@/server/github/brain-health";
import { importPlanFromGitHub } from "@/server/github/brain-import";
import type { BranchesRead, GitHubAppClient } from "@/server/github/client";
import { claimHealthCollect, getBrainHealth, runBrainHealth } from "@/server/services/brain-health";
import { syncGitHubInstallations, type InstallationSnapshot } from "@/server/services/github";
import { importPlan } from "@/server/services/plan-import";
import { updateProjectLink } from "@/server/services/project-link";
import { archiveProject, createProject } from "@/server/services/projects";
import { forgetOrphanRepos } from "@/server/services/repo-retention";
import { acceptSuggestion, dismissSuggestion } from "@/server/services/suggestions";
import { updateTask } from "@/server/services/tasks";

import { setupTestDb } from "../helpers/db";

// T3.2: brain health rules over the database, their suggestions and their triggers. Synthetic
// projects, plans and repos only; GitHub is a stub.

const testDb = setupTestDb();
const JOAO: Actor = { type: "user", id: "u-joao", name: "João" };
const svc = () => ({ db: testDb.db, actor: JOAO });
const DAY = 86_400_000;

/** A plan: T1.1 without criteria, T1.2 done in the plan, T1.3 with a pendency on P1. */
const PLAN = [
  "# Plano da horta",
  "",
  "## FASE 1 — Canteiros",
  "",
  "### T1.1 — Cadastro",
  "**Depende de:** T9.9",
  "**Prompt:**",
  "> Cadastre.",
  "",
  "### T1.2 — Rega",
  "**Status:** FEITO 01/12/2026.",
  "**Depende de:** —",
  "**Prompt:**",
  "> Regue.",
  "",
  "**Critérios de aceite:**",
  "- [x] Rega.",
  "",
  "### T1.3 — Colheita",
  "**Depende de:** —",
  "**Prompt:**",
  "> Colha.",
  "",
  "**Critérios de aceite:**",
  "- [ ] Colhe.",
  "",
  "> ⚠️ **PENDÊNCIA:** esperando a P1.",
  "",
].join("\n");
const QUESTIONS =
  "| # | Pergunta | Quem | Resposta |\n|---|---|---|---|\n| P1 | Qual semente? | J | |";

let n = 0;
let installation = 9100;
const installed: InstallationSnapshot[] = [];

/** A project with an upload brain (and, optionally, an installed app repo). */
async function healthProject(opts: { appRepo?: boolean; github?: boolean } = {}) {
  const key = `BH${String.fromCharCode(65 + Math.floor(n / 26))}${String.fromCharCode(65 + (n++ % 26))}`;
  const project = await createProject(svc(), { key, name: `Horta ${key}` });
  const appRepo = `Exemplo/${key.toLowerCase()}-app`;
  const brainRepo = `Exemplo/${key.toLowerCase()}-brain`;
  if (opts.appRepo || opts.github) {
    const id = ++installation;
    installed.push({
      installationId: id,
      accountLogin: "Exemplo",
      accountType: "Organization",
      repositorySelection: "selected",
      suspendedAt: null,
      repos: [
        { id: id * 10, fullName: appRepo, private: true, defaultBranch: "main" },
        { id: id * 10 + 1, fullName: brainRepo, private: true, defaultBranch: "main" },
      ],
    });
    await syncGitHubInstallations(svc(), installed);
  }
  const linked = await updateProjectLink(svc(), project.id, {
    appRepo: opts.appRepo ? appRepo : null,
    brainSource: opts.github ? "github" : "upload",
    brainRepo: opts.github ? brainRepo : null,
    planPath: "produto/Plano.md",
    questionsPath: "operacao/perguntas.md",
    decisionsPath: "decisoes.md",
    brainLocalPath: null,
    automationEnabled: true,
  });
  return { ...linked, appRepoName: appRepo, brainRepoName: brainRepo };
}

const upload = (markdown = PLAN) => ({
  markdown,
  source: "upload" as const,
  questions: { markdown: QUESTIONS, path: "operacao/perguntas.md" },
});

async function healthSuggestions(projectId: string) {
  return testDb.db
    .select()
    .from(suggestions)
    .where(and(eq(suggestions.projectId, projectId), eq(suggestions.origin, "brain_health")));
}

async function runOf(projectId: string) {
  const [run] = await testDb.db
    .select()
    .from(brainHealthRuns)
    .where(eq(brainHealthRuns.projectId, projectId));
  return run;
}
const result = (run: { results: HealthRuleResult[] }, rule: string) => {
  const found = run.results.find((r) => r.rule === rule)!;
  return {
    ...found,
    findings: found.findings.map((f) => ({
      ...f,
      target: f.target as { type: string; ref?: string },
    })),
  };
};

async function cardOf(projectId: string, planRef: string) {
  const [card] = await testDb.db
    .select()
    .from(tasks)
    .where(and(eq(tasks.projectId, projectId), eq(tasks.planRef, planRef)));
  return card;
}

/** A GitHub stub for the health reads. */
function stub(over: Partial<GitHubAppClient> = {}) {
  const calls: string[] = [];
  const client: Pick<GitHubAppClient, "readBrainHealth" | "readBranches"> = {
    async readBrainHealth(_id, fullName, { paths }) {
      calls.push(`brain:${fullName}`);
      return {
        exists: paths.map((p) => p !== "README.md"),
        adrs: [
          {
            path: "arquitetura/adr/0001-semente.md",
            text: "# ADR-0001 — Semente\n\n- **Status:** Proposto\n- **Data:** 01/10/2026\n",
          },
          { path: "arquitetura/adr/README.md", text: "# Índice" },
        ],
      };
    },
    async readBranches(_id, fullName): Promise<BranchesRead> {
      calls.push(`branches:${fullName}`);
      return {
        defaultBranch: "main",
        branches: [
          { name: "main", committedAt: new Date(Date.now() - 60 * DAY) },
          { name: "feat/velha", committedAt: new Date(Date.now() - 20 * DAY) },
          { name: "feat/nova", committedAt: new Date(Date.now() - DAY) },
        ],
        complete: true,
      };
    },
    ...over,
  };
  return { client, calls };
}

describe("after an import", () => {
  it("runs the rules and turns findings into brain_health suggestions, as the system", async () => {
    const p = await healthProject();
    await importPlan(svc(), p.id, upload());
    const run = await runOf(p.id);
    expect(run.trigger).toBe("import");

    expect(result(run, "plan_missing_criteria").status).toBe("warning");
    expect(result(run, "plan_missing_criteria").findings.map((f) => f.target.ref)).toEqual([
      `${p.key}-1`,
    ]);
    expect(result(run, "plan_unknown_dependency").status).toBe("error");
    expect(result(run, "plan_divergence").status).toBe("ok"); // T1.2 was born done
    // No GitHub data for an upload brain that sent no files: unknown, not ok.
    expect(result(run, "missing_files").status).toBe("no_data");
    expect(result(run, "done_without_pr").status).toBe("no_data");

    const made = await healthSuggestions(p.id);
    expect(made.map((s) => s.kind).sort()).toEqual(["note", "note"]);
    expect(run.suggestionsCreated).toBe(2);
    const [entry] = await testDb.db
      .select()
      .from(activity)
      .where(and(eq(activity.projectId, p.id), eq(activity.action, "suggestions.created")));
    expect(entry).toMatchObject({
      actorType: "system",
      diff: { origin: "brain_health", count: 2 },
    });
  });

  it("reimporting and rerunning with no change adds no suggestion", async () => {
    const p = await healthProject();
    await importPlan(svc(), p.id, upload());
    const before = await healthSuggestions(p.id);
    await importPlan(svc(), p.id, upload());
    await runBrainHealth(svc(), p.id, { trigger: "manual" });
    await runBrainHealth(svc(), p.id, { trigger: "schedule" });
    const after = await healthSuggestions(p.id);
    expect(after.map((s) => s.id).sort()).toEqual(before.map((s) => s.id).sort());
    expect((await runOf(p.id)).suggestionsCreated).toBe(0);
  });

  it("flags an open question cited by a card in progress; a dismissed note never returns", async () => {
    const p = await healthProject();
    await importPlan(svc(), p.id, upload());
    const card = await cardOf(p.id, "T1.3");
    expect(result(await runOf(p.id), "open_question_pendency").status).toBe("ok"); // backlog

    await updateTask(svc(), card.id, { status: "in_progress" });
    const run = await runBrainHealth(svc(), p.id, { trigger: "manual" });
    expect(result(run!, "open_question_pendency").status).toBe("error");
    const note = (await healthSuggestions(p.id)).find((s) => String(s.action.text).includes("P1"))!;
    expect(note.kind).toBe("note");

    await dismissSuggestion(svc(), note.id);
    await runBrainHealth(svc(), p.id, { trigger: "manual" });
    const again = (await healthSuggestions(p.id)).filter((s) =>
      String(s.action.text).includes("P1"),
    );
    expect(again.map((s) => s.state)).toEqual(["dismissed"]);

    // Answered: the rule clears; the dismissed suggestion stays as it was.
    const answered = QUESTIONS.replace("| J | |", "| J | Milho |");
    await importPlan(svc(), p.id, {
      ...upload(),
      questions: { markdown: answered, path: "operacao/perguntas.md" },
    });
    expect(result(await runOf(p.id), "open_question_pendency").status).toBe("ok");
  });

  it("proposes moving a card done in the plan; accepting it clears the divergence", async () => {
    const p = await healthProject();
    await importPlan(svc(), p.id, upload());
    const card = await cardOf(p.id, "T1.2");
    await updateTask(svc(), card.id, { status: "in_progress" });
    const run = await runBrainHealth(svc(), p.id, { trigger: "manual" });
    expect(result(run!, "plan_divergence").status).toBe("warning");

    const move = (await healthSuggestions(p.id)).find((s) => s.kind === "move_task")!;
    expect(move).toMatchObject({ taskId: card.id, action: { status: "done" }, state: "pending" });
    await acceptSuggestion(svc(), move.id);
    expect((await cardOf(p.id, "T1.2")).status).toBe("done");
    const after = await runBrainHealth(svc(), p.id, { trigger: "manual" });
    expect(result(after!, "plan_divergence").status).toBe("ok");
  });

  it("an accepted note ('Ciente') is never proposed again", async () => {
    const p = await healthProject();
    await importPlan(svc(), p.id, upload());
    const note = (await healthSuggestions(p.id)).find((s) =>
      String(s.action.text).includes("critérios"),
    )!;
    await acceptSuggestion(svc(), note.id);
    await runBrainHealth(svc(), p.id, { trigger: "manual" });
    await importPlan(svc(), p.id, upload());
    const same = (await healthSuggestions(p.id)).filter((s) => s.fingerprint === note.fingerprint);
    expect(same.map((s) => s.state)).toEqual(["accepted"]);
  });

  it("caps each rule at 20 new suggestions, counted after the ones already known", async () => {
    const p = await healthProject();
    const many = [
      "## FASE 1 — Muitas",
      "",
      ...Array.from({ length: 25 }, (_, i) => [
        `### T1.${i + 1} — Tarefa ${i + 1}`,
        "**Depende de:** —",
        "**Prompt:**",
        "> Faça.",
        "",
      ]).flat(),
    ].join("\n");
    await importPlan(svc(), p.id, { markdown: many, source: "upload" });
    const first = await healthSuggestions(p.id);
    expect(first).toHaveLength(20);
    // Five dismissed: the next run proposes the five left, not the dismissed ones again.
    for (const s of first.slice(0, 5)) await dismissSuggestion(svc(), s.id);
    const run = (await runBrainHealth(svc(), p.id, { trigger: "manual" }))!;
    expect(run.suggestionsCreated).toBe(5);
    const all = await healthSuggestions(p.id);
    expect(all).toHaveLength(25);
    expect(new Set(all.map((s) => s.fingerprint)).size).toBe(25);
  });

  it("skips archived projects and projects with neither brain nor app repo", async () => {
    const p = await healthProject();
    await archiveProject(svc(), p.id);
    expect(await runBrainHealth(svc(), p.id, { trigger: "manual" })).toBeNull();
    const bare = await createProject(svc(), { key: "BHNONE", name: "Sem nada" });
    expect(await runBrainHealth(svc(), bare.id, { trigger: "manual" })).toBeNull();
    expect((await getBrainHealth(svc(), bare.id)).applicable).toBe(false);
  });
});

describe("repo rules (RF-43)", () => {
  it("flags a card done without a PR and a merged PR citing no card", async () => {
    const p = await healthProject({ appRepo: true });
    await importPlan(svc(), p.id, upload());
    const card = await cardOf(p.id, "T1.3");
    await updateTask(svc(), card.id, { status: "done" });
    // Done right after creation counts as born done; make it older.
    await testDb.db
      .update(tasks)
      .set({ createdAt: new Date(Date.now() - 10 * DAY) })
      .where(eq(tasks.id, card.id));
    const repo = p.appRepoName.toLowerCase();
    await testDb.db
      .insert(repoSyncs)
      .values({ repo, attemptedAt: new Date(), syncedAt: new Date() });
    await testDb.db.insert(repoPullRequests).values([
      { repo, number: 3, title: "Sem cartão", url: "https://github.com/x/3", state: "merged" },
      { repo, number: 4, title: "Com cartão", url: "https://github.com/x/4", state: "merged" },
      // Merged 8 days ago: still kept (closed PRs stay 10 days), but outside the rule's 7 days.
      {
        repo,
        number: 5,
        title: "Antigo",
        url: "https://github.com/x/5",
        state: "merged",
        closedAt: new Date(Date.now() - 8 * DAY),
      },
    ]);
    const other = await cardOf(p.id, "T1.1");
    await testDb.db.insert(taskLinks).values({
      taskId: other.id,
      kind: "pr",
      repo: p.appRepoName,
      ref: "4",
      url: "https://github.com/x/4",
    });

    const run = (await runBrainHealth(svc(), p.id, { trigger: "manual" }))!;
    expect(result(run, "done_without_pr").findings.map((f) => f.target.ref)).toEqual([
      `${p.key}-3`,
    ]);
    expect(result(run, "merged_pr_without_task").findings.map((f) => f.message)).toEqual([
      "PR #3 (Sem cartão) foi mergeado sem citar um cartão.",
    ]);

    // Linking a PR to the card clears it.
    await testDb.db.insert(taskLinks).values({
      taskId: card.id,
      kind: "pr",
      repo: p.appRepoName,
      ref: "9",
      url: "https://github.com/x/9",
    });
    const later = (await runBrainHealth(svc(), p.id, { trigger: "manual" }))!;
    expect(result(later, "done_without_pr").findings).toEqual([]);
    // A decisions log never imported: no data, not ok.
    expect(result(later, "decisions_stale").status).toBe("no_data");
  });
});

describe("GitHub inputs", () => {
  it("collects the brain's files, ADR headers and branches, then the rules use them", async () => {
    const p = await healthProject({ appRepo: true, github: true });
    const { client, calls } = stub();
    const result1 = await collectHealthInputs(svc(), p, client);
    expect(result1).toEqual({ brain: "read", branches: "read" });
    expect(calls).toEqual([`brain:${p.brainRepoName}`, `branches:${p.appRepoName}`]);

    const [inputs] = await testDb.db
      .select()
      .from(brainHealthInputs)
      .where(eq(brainHealthInputs.projectId, p.id));
    expect(inputs.adrs).toEqual([
      {
        path: "arquitetura/adr/0001-semente.md",
        title: "ADR-0001 — Semente",
        status: "Proposto",
        date: "2026-10-01",
      },
    ]);

    const run = (await runBrainHealth(svc(), p.id, { trigger: "manual" }))!;
    expect(result(run, "missing_files").findings.map((f) => f.message)).toEqual([
      "README.md não está no brain.",
    ]);
    expect(result(run, "adr_proposed_stale").status).toBe("warning");
    expect(result(run, "stale_branch").findings.map((f) => f.message)).toEqual([
      expect.stringContaining("feat/velha"),
    ]);
    // The plan was never imported: those rules have no data.
    expect(result(run, "plan_missing_criteria").status).toBe("no_data");
  });

  it("keeps one part when the other fails, and forgets the branches of an unlinked repo", async () => {
    const p = await healthProject({ appRepo: true, github: true });
    const { client } = stub({
      readBrainHealth: async () => {
        throw new Error("GitHub down");
      },
    });
    expect(await collectHealthInputs(svc(), p, client)).toEqual({
      brain: "failed",
      branches: "read",
    });
    await updateProjectLink(svc(), p.id, {
      appRepo: null,
      brainSource: "upload",
      brainRepo: null,
      planPath: "produto/Plano.md",
      questionsPath: null,
      decisionsPath: null,
      brainLocalPath: null,
      automationEnabled: true,
    });
    await testDb.db.transaction((tx) => forgetOrphanRepos(tx));
    const [inputs] = await testDb.db
      .select()
      .from(brainHealthInputs)
      .where(eq(brainHealthInputs.projectId, p.id));
    expect(inputs.branches).toBeNull();
    expect(inputs.branchesRepo).toBeNull();
  });

  it("another brain repo's files don't count, and unlinking the brain forgets them and the run", async () => {
    const p = await healthProject({ github: true });
    await collectHealthInputs(svc(), p, stub().client);
    await runBrainHealth(svc(), p.id, { trigger: "manual" });
    expect(result(await runOf(p.id), "missing_files").status).toBe("error");

    // Pointed at another repo behind the service's back: the stored files are the old repo's.
    await testDb.db.execute(
      sql`UPDATE projects SET brain_repo = 'Exemplo/outro-brain' WHERE id = ${p.id}`,
    );
    const moved = (await runBrainHealth(svc(), p.id, { trigger: "manual" }))!;
    expect(result(moved, "missing_files").status).toBe("no_data");
    expect(result(moved, "adr_proposed_stale").status).toBe("no_data");
    // No project uses the old repo as its brain any more: the prune forgets its files.
    await testDb.db.transaction((tx) => forgetOrphanRepos(tx));
    const [pruned] = await testDb.db
      .select()
      .from(brainHealthInputs)
      .where(eq(brainHealthInputs.projectId, p.id));
    expect(pruned).toMatchObject({ files: null, adrs: null, filesRepo: null });

    // Unlinking through the service drops the run too.
    await testDb.db.execute(
      sql`UPDATE projects SET brain_repo = ${p.brainRepoName} WHERE id = ${p.id}`,
    );
    await collectHealthInputs(svc(), p, stub().client);
    await runBrainHealth(svc(), p.id, { trigger: "manual" });
    await updateProjectLink(svc(), p.id, {
      appRepo: null,
      brainSource: null,
      brainRepo: null,
      planPath: null,
      questionsPath: null,
      decisionsPath: null,
      brainLocalPath: null,
      automationEnabled: true,
    });
    const [after] = await testDb.db
      .select()
      .from(brainHealthInputs)
      .where(eq(brainHealthInputs.projectId, p.id));
    expect(after).toMatchObject({ files: null, adrs: null, filesRepo: null, filesSource: null });
    expect(await runOf(p.id)).toBeUndefined();
  });

  it("'Rodar agora' reads GitHub at most once per 5 minutes; the rules always run", async () => {
    const p = await healthProject({ appRepo: true, github: true });
    const { client, calls } = stub();
    const first = await runBrainHealthNow(svc(), p.id, client);
    expect(first.collected).toEqual({ brain: "read", branches: "read" });
    const second = await runBrainHealthNow(svc(), p.id, client);
    expect(second.collected).toBeNull();
    expect(second.retryAt).toBeInstanceOf(Date);
    expect(second.run?.trigger).toBe("manual");
    expect(calls).toHaveLength(2);
    expect((await claimHealthCollect(svc(), p.id)).claimed).toBe(false);
  });

  it("the import button collects before importing, and a failing read doesn't stop it", async () => {
    const p = await healthProject({ github: true });
    const reader = {
      ...stub({
        readBrainHealth: async () => {
          throw new Error("rate limited");
        },
      }).client,
      headCommit: async () => "a".repeat(40),
      readFile: async (_i: number, _r: string, path: string) =>
        path === "produto/Plano.md" ? PLAN : null,
    };
    const imported = await importPlanFromGitHub(svc(), p.id, reader);
    expect(imported.created).toBe(3);
    expect((await runOf(p.id)).trigger).toBe("import");
  });

  it("the daily job runs every live project, even when GitHub fails for one", async () => {
    const a = await healthProject({ appRepo: true, github: true });
    const b = await healthProject();
    await importPlan(svc(), b.id, upload());
    const { client } = stub({
      readBranches: async () => {
        throw new Error("boom");
      },
    });
    const report = await runDailyBrainHealth(svc(), client);
    expect(report.failed).toBe(0);
    expect(report.ran).toBe(report.projects);
    expect((await runOf(a.id)).trigger).toBe("schedule");
    expect((await runOf(b.id)).trigger).toBe("schedule");
    // Rerunning the day's job adds nothing.
    const count = async () =>
      (
        await testDb.db.execute<{ n: number }>(
          sql`select count(*)::int as n from suggestions where origin = 'brain_health'`,
        )
      ).rows[0].n;
    const before = await count();
    await runDailyBrainHealth(svc(), client);
    expect(await count()).toBe(before);
  });
});
