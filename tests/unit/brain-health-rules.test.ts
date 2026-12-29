import { describe, expect, it } from "vitest";

import { overallStatus } from "@/lib/brain-health";
import { isAdrFile, isProposed, parseAdrHeader } from "@/server/brain/health/adr";
import { evaluateHealth, RULES } from "@/server/brain/health/rules";
import type { HealthSnapshot, HealthTask } from "@/server/brain/health/snapshot";

// Synthetic data only (a fictional "Horta" project).

const NOW = new Date("2026-12-29T12:00:00Z");
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000);
const isoDaysAgo = (n: number) => daysAgo(n).toISOString().slice(0, 10);

function task(over: Partial<HealthTask> = {}): HealthTask {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    ref: "HOR-1",
    href: "/projects/HOR/tasks/1",
    title: "T1.1 — Canteiro",
    status: "backlog",
    planRef: "T1.1",
    planCriteria: [{ text: "Funciona.", done: false }],
    planPendencies: [],
    planDone: false,
    planRemoved: false,
    createdAt: daysAgo(60),
    completedAt: null,
    hasPullRequest: false,
    ...over,
  };
}

function snapshot(over: Partial<HealthSnapshot> = {}): HealthSnapshot {
  return {
    project: {
      id: "p",
      key: "HOR",
      brainSource: "github",
      brainRepo: "horta/brain",
      appRepo: "horta/app",
      planPath: "produto/Plano.md",
    },
    plan: { warnings: [] },
    tasks: [task()],
    questions: [],
    decisions: { dates: [isoDaysAgo(3)], path: "decisoes.md" },
    commits: [daysAgo(1)],
    mergedPulls: [],
    brainFiles: {
      files: [
        { path: "AGENTS.md", exists: true },
        { path: "README.md", exists: true },
        { path: "decisoes.md", exists: true },
        { path: "produto/Plano.md", exists: true },
      ],
      adrs: [],
      adrDir: "arquitetura/adr",
    },
    branches: { defaultBranch: "main", items: [], complete: true },
    ...over,
  };
}

const run = (rule: keyof typeof RULES, s: HealthSnapshot) => {
  const out = RULES[rule](s, NOW);
  if ("noData" in out) return { noData: out.noData, findings: [] };
  return { noData: null, findings: out.findings };
};

describe("missing_files (PRD 5.15)", () => {
  it("flags a missing expected file, with a note", () => {
    const s = snapshot();
    s.brainFiles!.files[0].exists = false;
    const { findings } = run("missing_files", s);
    expect(findings).toHaveLength(1);
    expect(findings[0].message).toContain("AGENTS.md");
    expect(findings[0].proposal).toEqual({
      kind: "note",
      text: "Arquivo esperado ausente no brain: AGENTS.md.",
    });
  });
  it("is clean when every file is there, and has no data when never checked", () => {
    expect(run("missing_files", snapshot()).findings).toEqual([]);
    expect(run("missing_files", snapshot({ brainFiles: null })).noData).toBeTruthy();
    const noBrain = snapshot();
    noBrain.project.brainSource = null;
    expect(run("missing_files", noBrain).noData).toBeTruthy();
  });
});

describe("plan_missing_criteria (PRD 5.15)", () => {
  it("flags an open plan task without criteria", () => {
    const { findings } = run(
      "plan_missing_criteria",
      snapshot({ tasks: [task({ planCriteria: [] })] }),
    );
    expect(findings).toHaveLength(1);
    expect(findings[0].target).toMatchObject({ type: "task", ref: "HOR-1" });
  });
  it("leaves out tasks with criteria, done in the plan, manual or gone from the plan", () => {
    const s = snapshot({
      tasks: [
        task(),
        task({ planCriteria: [], planDone: true }),
        task({ planCriteria: null, planRef: null }),
        task({ planCriteria: [], planRemoved: true }),
      ],
    });
    expect(run("plan_missing_criteria", s).findings).toEqual([]);
    expect(run("plan_missing_criteria", snapshot({ plan: null })).noData).toBeTruthy();
  });
});

describe("plan_unknown_dependency (PRD 5.15)", () => {
  it("flags the import's unknown dependency and phase warnings", () => {
    const s = snapshot({
      plan: {
        warnings: [
          {
            code: "unknown_dependency",
            message: "T1.1 depende da T9.9, que não está no plano.",
            line: 12,
            ref: "T1.1",
          },
          {
            code: "unknown_phase",
            message: "T1.1 depende da FASE 7, que não está no plano.",
            line: 12,
            ref: "T1.1",
          },
        ],
      },
    });
    const { findings } = run("plan_unknown_dependency", s);
    expect(findings).toHaveLength(2);
    expect(findings[0].target).toMatchObject({ type: "task", ref: "HOR-1" });
  });
  it("ignores other warnings and questions-file warnings", () => {
    const s = snapshot({
      plan: {
        warnings: [
          { code: "missing_prompt", message: "x", line: 1, ref: "T1.1" },
          { code: "unknown_dependency", message: "y", line: 2, file: "questions" },
        ],
      },
    });
    expect(run("plan_unknown_dependency", s).findings).toEqual([]);
  });
});

describe("open_question_pendency (PRD 5.15)", () => {
  const withPendency = (status: HealthTask["status"], state: "open" | "partial" | "answered") =>
    snapshot({
      tasks: [task({ status, planPendencies: ["Esperando a resposta da P3 (fornecedor)."] })],
      questions: [{ ref: "P3", state }],
    });
  it("flags a todo or in-progress card citing an open or partial question", () => {
    expect(run("open_question_pendency", withPendency("todo", "open")).findings).toHaveLength(1);
    expect(
      run("open_question_pendency", withPendency("in_progress", "partial")).findings,
    ).toHaveLength(1);
  });
  it("leaves answered questions and cards in other statuses alone", () => {
    expect(run("open_question_pendency", withPendency("todo", "answered")).findings).toEqual([]);
    expect(run("open_question_pendency", withPendency("backlog", "open")).findings).toEqual([]);
    expect(run("open_question_pendency", withPendency("done", "open")).findings).toEqual([]);
    expect(run("open_question_pendency", snapshot({ questions: null })).noData).toBeTruthy();
  });
});

describe("adr_proposed_stale (PRD 5.15)", () => {
  const adrs = (status: string, date: string | null) =>
    snapshot({
      brainFiles: {
        ...snapshot().brainFiles!,
        adrs: [
          { path: "arquitetura/adr/0009-canteiro.md", title: "ADR-0009 — Canteiro", status, date },
        ],
      },
    });
  it("flags an ADR proposed more than 30 days ago", () => {
    const { findings } = run("adr_proposed_stale", adrs("Proposto", isoDaysAgo(31)));
    expect(findings).toHaveLength(1);
    expect(findings[0].target).toMatchObject({
      type: "file",
      url: "https://github.com/horta/brain/blob/HEAD/arquitetura/adr/0009-canteiro.md",
    });
  });
  it("leaves recent, accepted and undated ADRs alone; no folder is no data", () => {
    expect(run("adr_proposed_stale", adrs("Proposto", isoDaysAgo(30))).findings).toEqual([]);
    expect(run("adr_proposed_stale", adrs("Aceito", isoDaysAgo(90))).findings).toEqual([]);
    expect(run("adr_proposed_stale", adrs("Proposto", null)).findings).toEqual([]);
    const none = snapshot({ brainFiles: { ...snapshot().brainFiles!, adrs: null } });
    expect(run("adr_proposed_stale", none).noData).toContain("arquitetura/adr");
  });
});

describe("decisions_stale (PRD 5.15)", () => {
  it("flags no entry in 30 days while the app repo had commits", () => {
    const s = snapshot({ decisions: { dates: [isoDaysAgo(45)], path: "decisoes.md" } });
    const { findings } = run("decisions_stale", s);
    expect(findings).toHaveLength(1);
    expect(findings[0].message).toContain("1 commit");
  });
  it("flags a log with no dated entry at all", () => {
    expect(
      run("decisions_stale", snapshot({ decisions: { dates: [], path: null } })).findings,
    ).toHaveLength(1);
  });
  it("is clean with a recent entry, or with no commits in the period", () => {
    expect(run("decisions_stale", snapshot()).findings).toEqual([]);
    const quiet = snapshot({
      decisions: { dates: [isoDaysAgo(45)], path: "decisoes.md" },
      commits: [daysAgo(40)],
    });
    expect(run("decisions_stale", quiet).findings).toEqual([]);
    expect(run("decisions_stale", snapshot({ commits: null })).noData).toBeTruthy();
    expect(run("decisions_stale", snapshot({ decisions: null })).noData).toBeTruthy();
  });
});

describe("plan_divergence (RF-24, T2.4)", () => {
  it("proposes moving a card done in the plan to done", () => {
    const t = task({ planDone: true, status: "in_progress" });
    const { findings } = run("plan_divergence", snapshot({ tasks: [t] }));
    expect(findings).toHaveLength(1);
    expect(findings[0].proposal).toEqual({ kind: "move_task", taskId: t.id, status: "done" });
  });
  it("notes a card done in Doozy and open in the plan", () => {
    const t = task({ planDone: false, status: "done", completedAt: daysAgo(1) });
    const { findings } = run("plan_divergence", snapshot({ tasks: [t] }));
    expect(findings[0].proposal?.kind).toBe("note");
  });
  it("is clean when plan and board agree, or the task left the plan", () => {
    expect(run("plan_divergence", snapshot()).findings).toEqual([]);
    const gone = task({ planDone: true, planRemoved: true });
    expect(run("plan_divergence", snapshot({ tasks: [gone] })).findings).toEqual([]);
  });
});

describe("done_without_pr (RF-43)", () => {
  const done = (over: Partial<HealthTask>) =>
    snapshot({ tasks: [task({ status: "done", completedAt: daysAgo(2), ...over })] });
  it("flags a card done lately with no PR", () => {
    expect(run("done_without_pr", done({})).findings).toHaveLength(1);
  });
  it("leaves cards with a PR, done long ago, or born done alone", () => {
    expect(run("done_without_pr", done({ hasPullRequest: true })).findings).toEqual([]);
    expect(run("done_without_pr", done({ completedAt: daysAgo(40) })).findings).toEqual([]);
    expect(
      run("done_without_pr", done({ createdAt: daysAgo(2), completedAt: daysAgo(2) })).findings,
    ).toEqual([]);
    const noRepo = done({});
    noRepo.project.appRepo = null;
    expect(run("done_without_pr", noRepo).noData).toBeTruthy();
  });
});

describe("merged_pr_without_task (RF-43)", () => {
  const pull = (citesCard: boolean) =>
    snapshot({
      mergedPulls: [
        { number: 7, title: "Ajusta rega", url: "https://github.com/horta/app/pull/7", citesCard },
      ],
    });
  it("flags a merged PR that cites no card", () => {
    const { findings } = run("merged_pr_without_task", pull(false));
    expect(findings).toHaveLength(1);
    expect(findings[0].target).toEqual({
      type: "pr",
      number: 7,
      url: "https://github.com/horta/app/pull/7",
    });
  });
  it("is clean when it cites one; no data before any sync", () => {
    expect(run("merged_pr_without_task", pull(true)).findings).toEqual([]);
    expect(run("merged_pr_without_task", snapshot({ mergedPulls: null })).noData).toBeTruthy();
  });
});

describe("stale_branch (RF-43)", () => {
  const branches = (items: Array<{ name: string; committedAt: Date }>) =>
    snapshot({ branches: { defaultBranch: "main", items, complete: true } });
  it("flags a branch with no commit for more than 14 days", () => {
    const { findings } = run(
      "stale_branch",
      branches([{ name: "feat/rega", committedAt: daysAgo(15) }]),
    );
    expect(findings).toHaveLength(1);
    expect(findings[0].target).toMatchObject({
      type: "branch",
      url: "https://github.com/horta/app/tree/feat/rega",
    });
  });
  it("leaves recent branches and the default branch alone", () => {
    const s = branches([
      { name: "feat/canteiro", committedAt: daysAgo(3) },
      { name: "main", committedAt: daysAgo(90) },
    ]);
    expect(run("stale_branch", s).findings).toEqual([]);
    expect(run("stale_branch", snapshot({ branches: null })).noData).toBeTruthy();
  });
});

describe("exact boundaries", () => {
  it("decisoes.md: 30 days without an entry is fine, 31 is not", () => {
    const at = (days: number) =>
      run("decisions_stale", snapshot({ decisions: { dates: [isoDaysAgo(days)], path: null } }))
        .findings;
    expect(at(30)).toEqual([]);
    expect(at(31)).toHaveLength(1);
  });
  it("ADR: proposed 30 days ago is fine, 31 is not", () => {
    const at = (days: number) =>
      run(
        "adr_proposed_stale",
        snapshot({
          brainFiles: {
            ...snapshot().brainFiles!,
            adrs: [{ path: "a.md", title: null, status: "Proposto", date: isoDaysAgo(days) }],
          },
        }),
      ).findings;
    expect(at(30)).toEqual([]);
    expect(at(31)).toHaveLength(1);
  });
  it("branch: 14 days without a commit is fine, 15 is not", () => {
    const at = (days: number) =>
      run(
        "stale_branch",
        snapshot({
          branches: {
            defaultBranch: "main",
            items: [{ name: "feat/x", committedAt: daysAgo(days) }],
            complete: true,
          },
        }),
      ).findings;
    expect(at(14)).toEqual([]);
    expect(at(15)).toHaveLength(1);
  });
  it("done without PR: done 30 days ago still counts, 31 doesn't", () => {
    const at = (days: number) =>
      run(
        "done_without_pr",
        snapshot({ tasks: [task({ status: "done", completedAt: daysAgo(days) })] }),
      ).findings;
    expect(at(30)).toHaveLength(1);
    expect(at(31)).toEqual([]);
  });
});

describe("missing_files with a path the check didn't cover", () => {
  it("is no data, not ok; a known missing file still shows, with a note", () => {
    const s = snapshot();
    s.brainFiles!.files[3].exists = null;
    const out = RULES.missing_files(s, NOW);
    expect(out).toEqual({ noData: "Ainda não conferido: produto/Plano.md." });
    s.brainFiles!.files[0].exists = false;
    const both = RULES.missing_files(s, NOW);
    expect(both).toMatchObject({ note: "Ainda não conferido: produto/Plano.md." });
    expect("findings" in both && both.findings).toHaveLength(1);
  });
});

describe("evaluateHealth", () => {
  it("gives every rule a light: ok, its severity, or no data", () => {
    const s = snapshot({ tasks: [task({ planCriteria: [] })], brainFiles: null });
    const results = evaluateHealth(s, NOW);
    const of = (rule: string) => results.find((r) => r.rule === rule)!;
    expect(results).toHaveLength(Object.keys(RULES).length);
    expect(of("plan_missing_criteria")).toMatchObject({ status: "warning" });
    expect(of("plan_missing_criteria").findings[0]).toMatchObject({
      rule: "plan_missing_criteria",
      severity: "warning",
    });
    expect(of("missing_files").status).toBe("no_data");
    expect(of("stale_branch").status).toBe("ok");
    expect(overallStatus(results)).toBe("warning");
  });

  it("gives the same notes on the same data (stable fingerprints)", () => {
    const s = snapshot({ tasks: [task({ planCriteria: [] })] });
    const later = new Date(NOW.getTime() + 86_400_000);
    expect(evaluateHealth(s, NOW).flatMap((r) => r.findings.map((f) => f.proposal))).toEqual(
      evaluateHealth(s, later).flatMap((r) => r.findings.map((f) => f.proposal)),
    );
  });
});

describe("ADR headers", () => {
  it("reads title, status and date", () => {
    const text =
      "# ADR-0009 — Canteiro\n\n- **Status:** Proposto\n- **Data:** 01/11/2026\n\n## Contexto\n";
    expect(parseAdrHeader("a/0009.md", text)).toEqual({
      path: "a/0009.md",
      title: "ADR-0009 — Canteiro",
      status: "Proposto",
      date: "2026-11-01",
    });
    const plain = parseAdrHeader("b.md", "# X\nStatus: Aceito (20/12/2026)\nData: 31/02/2026\n");
    expect(plain.status).toBe("Aceito (20/12/2026)");
    expect(plain.date).toBeNull();
    expect(isProposed("Proposta")).toBe(true);
    expect(isProposed("Aceito")).toBe(false);
    expect(isAdrFile("0001-x.md")).toBe(true);
    expect(isAdrFile("README.md")).toBe(false);
  });
});
