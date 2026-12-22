import { readFileSync } from "node:fs";
import { join } from "node:path";

import { asc, desc, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import type { Actor } from "@/server/auth/actor";
import {
  activity,
  githubInstallations,
  planImports,
  projects,
  questions,
} from "@/server/db/schema";
import { importPlanFromGitHub } from "@/server/github/brain-import";
import {
  lastBrainRead,
  listDecisions,
  listQuestions,
  questionsCitedBy,
} from "@/server/services/brain-content";
import { DomainError } from "@/server/services/errors";
import { importPlan } from "@/server/services/plan-import";
import { archiveProject, createProject } from "@/server/services/projects";
import { getTaskPlanContext } from "@/server/services/task-plan";
import { getTask } from "@/server/services/tasks";

import { setupTestDb } from "../helpers/db";

const testDb = setupTestDb();
const JOAO: Actor = { type: "user", id: "u-joao", name: "João" };
const READER: Actor = { type: "agent", id: "t-read", name: "leitor", scope: "read" };
const svc = (actor: Actor = JOAO) => ({ db: testDb.db, actor });

const fixture = (name: string) => readFileSync(join("tests/fixtures/brain", name), "utf8");
const QUESTIONS = fixture("questions.md");
const DECISIONS = fixture("decisions.md");

/** A plan whose second task's pendency cites P3 and P6. */
const PLAN = [
  "## FASE 0 — Base",
  "",
  "### T0.1 — Primeira",
  "**Prompt:**",
  "> Faça.",
  "",
  "### T0.2 — Segunda",
  "**Prompt:**",
  "> Faça também.",
  "",
  "> ⚠️ **PENDÊNCIA:** esperar P3 e P6.",
  "",
].join("\n");

let keys = 0;
async function project(name?: string) {
  const key = `BC${String.fromCharCode(65 + Math.floor(keys / 26))}${String.fromCharCode(65 + (keys++ % 26))}`;
  return createProject(svc(), { key, name: name ?? `Brain ${key}` });
}

const upload = (extra: Record<string, unknown> = {}) => ({
  markdown: PLAN,
  source: "upload" as const,
  ...extra,
});

const questionsOf = (projectId: string) =>
  testDb.db
    .select()
    .from(questions)
    .where(eq(questions.projectId, projectId))
    .orderBy(asc(questions.position));

describe("importPlan with questions and decisions", () => {
  it("stores them with the plan, counts them in the import and in the history", async () => {
    const p = await project();
    const result = await importPlan(
      svc(),
      p.id,
      upload({
        questions: { markdown: QUESTIONS, path: "operacao/perguntas.md" },
        decisions: { markdown: DECISIONS, path: "decisoes.md" },
      }),
    );
    expect(result).toMatchObject({
      created: 2,
      questionsPath: "operacao/perguntas.md",
      questionCount: 7,
      decisionsPath: "decisoes.md",
      decisionCount: 5,
    });
    // Parser warnings come with the import, tagged with their file.
    expect(result.warnings.filter((w) => w.file === "questions").map((w) => w.code)).toEqual([
      "duplicate_question",
    ]);
    expect(result.warnings.filter((w) => w.file === "decisions")).toHaveLength(2);

    const rows = await questionsOf(p.id);
    expect(rows.map((q) => [q.ref, q.state])).toEqual([
      ["P1", "open"],
      ["P2", "answered"],
      ["P3", "partial"],
      ["P4", "open"],
      ["P5", "open"],
      ["P6", "open"],
      ["P7", "answered"],
    ]);
    expect(rows[2]).toMatchObject({
      groupTitle: "Bloqueiam o primeiro canteiro",
      who: "J/A",
      waitingOn: ["J", "A"],
      contextMd: "Acesso nos fins de semana",
    });
    const log = await listDecisions(svc(), p.key);
    expect(log.map((d) => d.decidedOn)).toEqual([
      "2026-11-20",
      "2026-11-12",
      "2026-11-05",
      null,
      null,
    ]);
    expect(log[0].adrLinks).toEqual([{ label: "ADR-0002", href: "arquitetura/adr/0002-rega.md" }]);

    const [entry] = await testDb.db
      .select()
      .from(activity)
      .where(eq(activity.action, "plan.imported"))
      .orderBy(desc(activity.createdAt))
      .limit(1);
    expect(entry.diff).toMatchObject({
      created: 2,
      questions: { total: 7, open: 4, partial: 1, answered: 2, added: 7, removed: 0, changed: 0 },
      decisions: { total: 5, added: 5 },
    });
    expect(await lastBrainRead(svc(), p.id, "questions")).toMatchObject({
      path: "operacao/perguntas.md",
    });
  });

  it("a reimport replaces them; without a file, that part stays as it was", async () => {
    const p = await project();
    await importPlan(
      svc(),
      p.id,
      upload({ questions: { markdown: QUESTIONS }, decisions: { markdown: DECISIONS } }),
    );
    const answered = QUESTIONS.replace(
      "| P1 | Qual o tamanho de cada **canteiro** (em m²)? | A | Define a planta do terreno | |",
      "| P1 | Qual o tamanho de cada **canteiro** (em m²)? | A | Define a planta do terreno | 4 m² |",
    ).replace(/^\| P6 .*\n/m, "");
    const again = await importPlan(svc(), p.id, upload({ questions: { markdown: answered } }));
    expect(again).toMatchObject({ questionCount: 6, decisionCount: null });
    const rows = await questionsOf(p.id);
    expect(rows.find((q) => q.ref === "P1")).toMatchObject({ state: "answered", answerMd: "4 m²" });
    expect(rows.some((q) => q.ref === "P6")).toBe(false);
    // Decisions weren't sent: still there, and their last read is the first import.
    expect(await listDecisions(svc(), p.id)).toHaveLength(5);
    const [entry] = await testDb.db
      .select()
      .from(activity)
      .where(eq(activity.projectId, p.id))
      .orderBy(desc(activity.createdAt))
      .limit(1);
    expect(entry.action).toBe("plan.imported");
    expect(entry.diff).toMatchObject({ questions: { total: 6, added: 0, removed: 1, changed: 1 } });
    expect(entry.diff).not.toHaveProperty("decisions");

    // Neither file: both stay.
    await importPlan(svc(), p.id, upload());
    expect(await questionsOf(p.id)).toHaveLength(6);
    expect((await lastBrainRead(svc(), p.id, "questions"))?.at).toEqual(
      (await testDb.db.select().from(planImports).where(eq(planImports.id, again.id)))[0].createdAt,
    );
  });

  it("a refused import leaves the questions and decisions as they were", async () => {
    const p = await project();
    await importPlan(svc(), p.id, upload({ questions: { markdown: QUESTIONS } }));
    // A repeated ref refuses the plan before anything is written.
    const twice = `${PLAN}\n### T0.1 — De novo\n`;
    await expect(
      importPlan(svc(), p.id, { markdown: twice, source: "upload", questions: { markdown: "" } }),
    ).rejects.toMatchObject({ code: "validation_failed" });
    // So does a read token, and a stale GitHub read, inside the transaction.
    await expect(
      importPlan(svc(READER), p.id, upload({ questions: { markdown: "" } })),
    ).rejects.toMatchObject({ code: "forbidden" });
    await importPlan(svc(), p.id, upload({ source: "github", readAt: new Date() }));
    await expect(
      importPlan(
        svc(),
        p.id,
        upload({ source: "github", readAt: new Date(0), questions: { markdown: "" } }),
      ),
    ).rejects.toMatchObject({ details: { reason: "stale_plan" } });
    expect(await questionsOf(p.id)).toHaveLength(7);

    await archiveProject(svc(), p.id);
    await expect(
      importPlan(svc(), p.id, upload({ questions: { markdown: "" } })),
    ).rejects.toBeInstanceOf(DomainError);
    expect(await questionsOf(p.id)).toHaveLength(7);
  });

  it("a failure halfway rolls the plan back with the questions", async () => {
    const p = await project();
    await importPlan(svc(), p.id, upload({ questions: { markdown: QUESTIONS } }));
    // A NUL byte (Postgres text refuses it) fails the questions' insert, after the new card was
    // written: nothing of the import stays.
    const broken = QUESTIONS.replace("canteiro", "cant\u0000eiro");
    await expect(
      importPlan(svc(), p.id, {
        markdown: `${PLAN}\n### T0.3 — Nova\n**Prompt:**\n> Nova.\n`,
        source: "upload",
        questions: { markdown: broken },
      }),
    ).rejects.toThrow();
    const [row] = await testDb.db.select().from(projects).where(eq(projects.id, p.id));
    expect(row.nextTaskNumber).toBe(3);
    expect((await questionsOf(p.id)).map((q) => q.ref)).toContain("P1");
    expect(
      await testDb.db.select().from(planImports).where(eq(planImports.projectId, p.id)),
    ).toHaveLength(1);
  });
});

describe("listQuestions: Precisa de mim", () => {
  it("open or partial questions with J as a word, by project, without answered or archived ones", async () => {
    const b = await project("Bananal");
    const a = await project("Abacateiro");
    const gone = await project("Arquivado");
    for (const p of [a, b, gone]) {
      await importPlan(svc(), p.id, upload({ questions: { markdown: QUESTIONS } }));
    }
    await archiveProject(svc(), gone.id);

    const mine = (await listQuestions(svc(), { waitingOn: "J" })).filter((q) =>
      [a.id, b.id, gone.id].includes(q.project.id),
    );
    // P3 (partial, J/A) and P5 (open, A/J); never P2/P7 (answered), P4 (JARDIM), P6 (Jota).
    expect(mine.map((q) => `${q.project.name}:${q.ref}`)).toEqual([
      "Abacateiro:P3",
      "Abacateiro:P5",
      "Bananal:P3",
      "Bananal:P5",
    ]);
    // The plan card citing P3 is linked from the question.
    expect(mine[0].citedBy).toEqual([
      expect.objectContaining({ ref: `${a.key}-2`, number: 2, title: "T0.2 — Segunda" }),
    ]);
    // Lowercase works; other filters.
    expect((await listQuestions(svc(), { waitingOn: "j", project: a.key })).length).toBe(2);
    expect(
      (await listQuestions(svc(), { project: a.key, state: "all" })).map((q) => q.ref),
    ).toEqual(["P1", "P2", "P3", "P4", "P5", "P6", "P7"]);
    expect(
      (await listQuestions(svc(), { project: a.key, state: "answered" })).map((q) => q.ref),
    ).toEqual(["P2", "P7"]);
    // An archived project's questions show only when asked for by project.
    expect(await listQuestions(svc(), { project: gone.key, waitingOn: "J" })).toHaveLength(2);
    // A read token can read them.
    expect(await listQuestions(svc(READER), { project: a.key })).toHaveLength(5);
  });

  it("refuses an unknown project or state", async () => {
    await expect(listQuestions(svc(), { project: "NOPE" })).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(listQuestions(svc(), { state: "closed" as never })).rejects.toMatchObject({
      code: "validation_failed",
    });
  });
});

describe("a card's pendencies and the questions they cite", () => {
  it("the card's plan context has each cited question's state", async () => {
    const p = await project();
    await importPlan(svc(), p.id, upload({ questions: { markdown: QUESTIONS } }));
    const card = await getTask(svc(), `${p.key}-2`);
    const plan = await getTaskPlanContext(svc(), card);
    expect(plan.questions).toEqual([
      expect.objectContaining({ ref: "P3", state: "partial" }),
      expect.objectContaining({ ref: "P6", state: "open" }),
    ]);
    // No pendencies, no questions; a ref the brain doesn't have is left out.
    expect((await getTaskPlanContext(svc(), await getTask(svc(), `${p.key}-1`))).questions).toEqual(
      [],
    );
    expect(
      await questionsCitedBy(svc(), { projectId: p.id, planPendencies: ["P99 e P2"] }),
    ).toEqual([expect.objectContaining({ ref: "P2", state: "answered" })]);
  });
});

describe("importPlanFromGitHub with questions and decisions", () => {
  const SHA = "c".repeat(40);

  async function githubProject(paths: {
    questionsPath?: string | null;
    decisionsPath?: string | null;
  }) {
    const p = await project();
    await testDb.db
      .update(projects)
      .set({
        brainSource: "github",
        brainRepo: "joaomarcosbc/horta-brain",
        planPath: "produto/Plano.md",
        questionsPath: paths.questionsPath ?? null,
        decisionsPath: paths.decisionsPath ?? null,
      })
      .where(eq(projects.id, p.id));
    return p;
  }

  async function installed() {
    await testDb.db
      .insert(githubInstallations)
      .values({
        installationId: 4242,
        accountLogin: "joaomarcosbc",
        accountType: "User",
        repositorySelection: "all",
        repos: [{ id: 1, fullName: "joaomarcosbc/horta-brain", private: true }],
      })
      .onConflictDoNothing();
  }

  function github(files: Record<string, string>, calls: string[] = []) {
    return {
      headCommit: async () => SHA,
      readFile: async (_i: number, _repo: string, path: string, ref: string) => {
        calls.push(`${path}@${ref.slice(0, 4)}`);
        return files[path] ?? null;
      },
    };
  }

  it("reads the three files at the same commit; a missing one is skipped", async () => {
    await installed();
    const p = await githubProject({ questionsPath: "operacao/q.md", decisionsPath: "decisoes.md" });
    const calls: string[] = [];
    const result = await importPlanFromGitHub(
      svc(),
      p.id,
      github({ "produto/Plano.md": PLAN, "operacao/q.md": QUESTIONS }, calls),
    );
    expect(calls).toEqual(["produto/Plano.md@cccc", "operacao/q.md@cccc", "decisoes.md@cccc"]);
    expect(result).toMatchObject({
      source: "github",
      commitSha: SHA,
      questionCount: 7,
      decisionCount: null,
    });
  });

  it("without the paths set, only the plan is read", async () => {
    await installed();
    const p = await githubProject({});
    const calls: string[] = [];
    await importPlanFromGitHub(svc(), p.id, github({ "produto/Plano.md": PLAN }, calls));
    expect(calls).toEqual(["produto/Plano.md@cccc"]);
  });
});
