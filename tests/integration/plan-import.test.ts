import { existsSync, readFileSync } from "node:fs";

import { and, asc, eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import type { Actor } from "@/server/auth/actor";
import {
  activity,
  columns,
  epics,
  planImports,
  projects,
  taskDependencies,
  tasks,
} from "@/server/db/schema";
import { DomainError } from "@/server/services/errors";
import { importPlan } from "@/server/services/plan-import";
import { archiveProject, createProject } from "@/server/services/projects";
import { archiveTask, createTask, moveTask, updateTask } from "@/server/services/tasks";

import { setupTestDb } from "../helpers/db";

const testDb = setupTestDb();
const JOAO: Actor = { type: "user", id: "u-joao", name: "João" };
const READER: Actor = { type: "agent", id: "t-read", name: "leitor", scope: "read" };
const svc = (actor: Actor = JOAO) => ({ db: testDb.db, actor });

type T = {
  ref: string;
  title: string;
  done?: boolean;
  deps?: string;
  prompt?: string;
  criteria?: string[];
};

/** A synthetic plan in the brain format (PRD 5.9). */
function plan(phases: Array<{ n: number; title: string; tasks: T[] }>): string {
  const out = ["# Plano de teste", "", "> Fictício.", ""];
  for (const phase of phases) {
    out.push(`## FASE ${phase.n} — ${phase.title}`, "");
    for (const t of phase.tasks) {
      out.push(`### ${t.ref} — ${t.title}`);
      if (t.done) out.push("**Status:** FEITO 01/12/2026. Pronto.");
      out.push(`**Depende de:** ${t.deps ?? "—"}`);
      out.push("**Prompt:**", `> ${t.prompt ?? `Faça ${t.title.toLowerCase()}.`}`, "");
      out.push("**Critérios de aceite:**");
      for (const c of t.criteria ?? ["Funciona."]) out.push(`- [${t.done ? "x" : " "}] ${c}`);
      out.push("");
    }
  }
  return out.join("\n");
}

const BASE: Array<{ n: number; title: string; tasks: T[] }> = [
  {
    n: 0,
    title: "Fundação",
    tasks: [
      { ref: "T0.1", title: "Esqueleto", done: true },
      { ref: "T0.2", title: "Banco", deps: "T0.1" },
    ],
  },
  {
    n: 1,
    title: "Canteiros",
    tasks: [
      { ref: "T1.1", title: "Cadastro", deps: "T0.2" },
      { ref: "T1.2", title: "Rega", deps: "Fase 0" },
    ],
  },
];

let keys = 0;
async function project() {
  const key = `PI${String.fromCharCode(65 + Math.floor(keys / 26))}${String.fromCharCode(65 + (keys++ % 26))}`;
  return createProject(svc(), { key, name: `Plano ${key}` });
}

const upload = (markdown: string) => ({ markdown, source: "upload" as const });

async function cards(projectId: string) {
  const rows = await testDb.db
    .select({ task: tasks, column: columns.name })
    .from(tasks)
    .innerJoin(columns, eq(columns.id, tasks.columnId))
    .where(eq(tasks.projectId, projectId))
    .orderBy(asc(tasks.number));
  return rows.map((r) => ({ ...r.task, column: r.column }));
}

async function deps(projectId: string) {
  const rows = await testDb.db.execute<{ task: string; on: string; source: string }>(sql`
    SELECT t.plan_ref AS task, d.plan_ref AS on, td.source
    FROM task_dependencies td
    JOIN tasks t ON t.id = td.task_id
    JOIN tasks d ON d.id = td.depends_on_task_id
    WHERE t.project_id = ${projectId}
    ORDER BY 1, 2`);
  return rows.rows.map((r) => `${r.task}→${r.on}${r.source === "manual" ? " (manual)" : ""}`);
}

async function failure(promise: Promise<unknown>): Promise<DomainError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof DomainError) return error;
    throw error;
  }
  throw new Error("expected a domain error");
}

describe("importPlan: first import", () => {
  it("creates epics, cards and dependencies; done in the plan → Feito, else Backlog", async () => {
    const p = await project();
    const result = await importPlan(svc(), p.key, {
      ...upload(plan(BASE)),
      commitSha: "abc1234",
      planPath: "produto/Plano.md",
    });
    expect(result).toMatchObject({
      created: 4,
      updated: 0,
      removed: 0,
      unchanged: 0,
      source: "upload",
      commitSha: "abc1234",
      actorName: "João",
    });

    const list = await cards(p.id);
    expect(list.map((c) => [c.number, c.planRef, c.title, c.status, c.column])).toEqual([
      [1, "T0.1", "T0.1 — Esqueleto", "done", "Feito"],
      [2, "T0.2", "T0.2 — Banco", "backlog", "Backlog"],
      [3, "T1.1", "T1.1 — Cadastro", "backlog", "Backlog"],
      [4, "T1.2", "T1.2 — Rega", "backlog", "Backlog"],
    ]);
    expect(list[0]).toMatchObject({
      source: "plan",
      planDone: true,
      planDoneAt: "2026-12-01",
      planPrompt: "Faça esqueleto.",
      planCriteria: [{ text: "Funciona.", done: true }],
    });
    expect(list[0].completedAt).not.toBeNull();

    const phases = await testDb.db
      .select()
      .from(epics)
      .where(eq(epics.projectId, p.id))
      .orderBy(asc(epics.position));
    expect(phases.map((e) => [e.planRef, e.title])).toEqual([
      ["FASE 0", "FASE 0 — Fundação"],
      ["FASE 1", "FASE 1 — Canteiros"],
    ]);
    expect(list[3].epicId).toBe(phases[1].id);

    // "Depende de: Fase 0" = every task of phase 0.
    expect(await deps(p.id)).toEqual(["T0.2→T0.1", "T1.1→T0.2", "T1.2→T0.1", "T1.2→T0.2"]);

    const [row] = await testDb.db.select().from(projects).where(eq(projects.id, p.id));
    expect(row.nextTaskNumber).toBe(5);
    const history = await testDb.db
      .select()
      .from(activity)
      .where(and(eq(activity.projectId, p.id), eq(activity.action, "plan.imported")));
    expect(history.map((h) => h.diff)).toEqual([
      {
        created: 4,
        updated: 0,
        removed: 0,
        unchanged: 0,
        warnings: 0,
        source: "upload",
        commit: "abc1234",
      },
    ]);
  });

  it("numbers plan cards after the cards that already exist", async () => {
    const p = await project();
    await createTask(svc(), { project: p.key, title: "Cartão à mão" });
    await importPlan(svc(), p.key, upload(plan(BASE)));
    expect((await cards(p.id)).map((c) => c.number)).toEqual([1, 2, 3, 4, 5]);
  });

  it("adopts a manual card titled with the ref instead of creating a twin", async () => {
    const p = await project();
    const manual = await createTask(svc(), {
      project: p.key,
      title: "T0.2 — Banco (criado à mão)",
      status: "in_progress",
    });
    const result = await importPlan(svc(), p.key, upload(plan(BASE)));
    expect(result).toMatchObject({ created: 3, updated: 1 });
    const adopted = (await cards(p.id)).find((c) => c.id === manual.id)!;
    expect(adopted).toMatchObject({
      planRef: "T0.2",
      source: "plan",
      title: "T0.2 — Banco",
      status: "in_progress", // the Doozy owns the status
    });
  });
});

describe("importPlan: reimport", () => {
  it("the same plan twice: 0 created, 0 updated", async () => {
    const p = await project();
    await importPlan(svc(), p.key, upload(plan(BASE)));
    const again = await importPlan(svc(), p.key, upload(plan(BASE)));
    expect(again).toMatchObject({ created: 0, updated: 0, removed: 0, unchanged: 4 });
    const third = await importPlan(svc(), p.key, upload(plan(BASE)));
    expect(third).toMatchObject({ created: 0, updated: 0, removed: 0, unchanged: 4 });
  });

  it("a moved card stays in its column with the new text; the Doozy's fields stay", async () => {
    const p = await project();
    await importPlan(svc(), p.key, upload(plan(BASE)));
    const board = await cards(p.id);
    const card = board.find((c) => c.planRef === "T1.1")!;
    const doing = (
      await testDb.db
        .select()
        .from(columns)
        .where(and(eq(columns.projectId, p.id), eq(columns.status, "in_progress")))
    )[0];
    await moveTask(svc(), card.id, { columnId: doing.id });
    await updateTask(svc(), card.id, { priority: "high", labels: ["urgente"] });

    const edited = structuredClone(BASE);
    edited[1].tasks[0] = {
      ref: "T1.1",
      title: "Cadastro de canteiros",
      deps: "T0.2",
      prompt: "Cadastre canteiros com nome e área.",
      criteria: ["Cria canteiro.", "Recusa área negativa."],
    };
    const result = await importPlan(svc(), p.key, upload(plan(edited)));
    expect(result).toMatchObject({ created: 0, updated: 1, unchanged: 3 });

    const after = (await cards(p.id)).find((c) => c.id === card.id)!;
    expect(after).toMatchObject({
      title: "T1.1 — Cadastro de canteiros",
      planPrompt: "Cadastre canteiros com nome e área.",
      planCriteria: [
        { text: "Cria canteiro.", done: false },
        { text: "Recusa área negativa.", done: false },
      ],
      status: "in_progress",
      column: "Fazendo",
      priority: "high",
      rank: (await cards(p.id)).find((c) => c.id === card.id)!.rank,
    });
    const history = await testDb.db
      .select()
      .from(activity)
      .where(and(eq(activity.taskId, card.id), eq(activity.action, "task.plan_updated")));
    expect(history[0].diff).toMatchObject({
      title: { from: "T1.1 — Cadastro", to: "T1.1 — Cadastro de canteiros" },
      planPrompt: "changed",
      planCriteria: "changed",
    });
  });

  it("done in the plan later: the card doesn't move (a divergence)", async () => {
    const p = await project();
    await importPlan(svc(), p.key, upload(plan(BASE)));
    const edited = structuredClone(BASE);
    edited[0].tasks[1] = { ...edited[0].tasks[1], done: true };
    expect(await importPlan(svc(), p.key, upload(plan(edited)))).toMatchObject({ updated: 1 });
    const card = (await cards(p.id)).find((c) => c.planRef === "T0.2")!;
    expect(card).toMatchObject({ planDone: true, status: "backlog" });
  });

  it("a task gone from the plan is marked, not deleted; coming back unmarks it", async () => {
    const p = await project();
    await importPlan(svc(), p.key, upload(plan(BASE)));
    const without = structuredClone(BASE);
    without[1].tasks = without[1].tasks.filter((t) => t.ref !== "T1.2");
    expect(await importPlan(svc(), p.key, upload(plan(without)))).toMatchObject({
      removed: 1,
      unchanged: 3,
    });
    const gone = (await cards(p.id)).find((c) => c.planRef === "T1.2")!;
    expect(gone.planRemovedAt).not.toBeNull();
    // Its plan dependencies on others stay with it; nothing points at it any more anyway.
    expect(await importPlan(svc(), p.key, upload(plan(without)))).toMatchObject({
      removed: 0,
      unchanged: 3,
    });

    expect(await importPlan(svc(), p.key, upload(plan(BASE)))).toMatchObject({
      updated: 1,
      unchanged: 3,
    });
    expect((await cards(p.id)).find((c) => c.planRef === "T1.2")!.planRemovedAt).toBeNull();
  });

  it("plan dependencies follow the plan; a manual pair the plan declares becomes the plan's", async () => {
    const p = await project();
    await importPlan(svc(), p.key, upload(plan(BASE)));
    const list = await cards(p.id);
    const id = (ref: string) => list.find((c) => c.planRef === ref)!.id;
    await testDb.db
      .insert(taskDependencies)
      .values({ taskId: id("T1.1"), dependsOnTaskId: id("T0.1"), source: "manual" });

    const edited = structuredClone(BASE);
    edited[1].tasks[0] = { ...edited[1].tasks[0], deps: "T0.1" };
    const result = await importPlan(svc(), p.key, upload(plan(edited)));
    expect(result).toMatchObject({ updated: 1, unchanged: 3 });
    // T1.1 → T0.1 was added by hand; the plan now declares it, so it follows the brain.
    expect(await deps(p.id)).toEqual(["T0.2→T0.1", "T1.1→T0.1", "T1.2→T0.1", "T1.2→T0.2"]);
  });
});

describe("importPlan: concurrency and edge cases", () => {
  it("two imports at once: one creates, the other then finds the cards", async () => {
    const p = await project();
    const [a, b] = await Promise.all([
      importPlan(svc(), p.key, upload(plan(BASE))),
      importPlan(svc(), p.key, upload(plan(BASE))),
    ]);
    expect([a.created, b.created].sort()).toEqual([0, 4]);
    expect(await cards(p.id)).toHaveLength(4);
  });

  it("refuses a GitHub read older than the last one imported", async () => {
    const p = await project();
    const github = (readAt: Date) => ({
      markdown: plan(BASE),
      source: "github" as const,
      commitSha: "b".repeat(40),
      readAt,
    });
    await importPlan(svc(), p.key, github(new Date("2026-12-21T12:00:00Z")));
    const stale = await failure(importPlan(svc(), p.key, github(new Date("2026-12-21T11:59:00Z"))));
    expect(stale.details.reason).toBe("stale_plan");
    expect(await importPlan(svc(), p.key, github(new Date("2026-12-21T12:01:00Z")))).toMatchObject({
      unchanged: 4,
    });
  });

  it("depending on its own phase means the tasks before it, never after", async () => {
    const p = await project();
    const phases = [
      {
        n: 0,
        title: "Base",
        tasks: [
          { ref: "T0.1", title: "Um" },
          { ref: "T0.2", title: "Dois", deps: "Fase 0" },
          { ref: "T0.3", title: "Três" },
        ],
      },
    ];
    await importPlan(svc(), p.key, upload(plan(phases)));
    expect(await deps(p.id)).toEqual(["T0.2→T0.1"]);
  });

  it("doesn't adopt an archived manual card", async () => {
    const p = await project();
    const manual = await createTask(svc(), { project: p.key, title: "T0.1 — Antigo" });
    await archiveTask(svc(), manual.id);
    expect(await importPlan(svc(), p.key, upload(plan(BASE)))).toMatchObject({ created: 4 });
  });

  it("clips a long title by characters, so an emoji isn't split and reimport is clean", async () => {
    const p = await project();
    const long = [
      { n: 0, title: "Base", tasks: [{ ref: "T0.1", title: `${"a".repeat(191)}🌱🌱🌱` }] },
    ];
    await importPlan(svc(), p.key, upload(plan(long)));
    const [card] = await cards(p.id);
    expect(Array.from(card.title)).toHaveLength(200);
    expect(await importPlan(svc(), p.key, upload(plan(long)))).toMatchObject({ updated: 0 });
  });
});

describe("importPlan: refusals and atomicity", () => {
  it("a failure halfway leaves nothing behind", async () => {
    const p = await project();
    await createTask(svc(), { project: p.key, title: "Um" }); // KEY-1
    await createTask(svc(), { project: p.key, title: "Dois" }); // KEY-2
    // Make the third new card collide with KEY-2's number: epics and two cards are written first.
    await testDb.db.update(projects).set({ nextTaskNumber: 0 }).where(eq(projects.id, p.id));
    await expect(importPlan(svc(), p.key, upload(plan(BASE)))).rejects.toThrow();

    expect((await cards(p.id)).map((c) => c.title)).toEqual(["Um", "Dois"]);
    expect(await testDb.db.select().from(epics).where(eq(epics.projectId, p.id))).toEqual([]);
    expect(
      await testDb.db.select().from(planImports).where(eq(planImports.projectId, p.id)),
    ).toEqual([]);
    const [row] = await testDb.db.select().from(projects).where(eq(projects.id, p.id));
    expect(row.nextTaskNumber).toBe(0);
  });

  it("a repeated ref refuses the whole plan", async () => {
    const p = await project();
    const twice = structuredClone(BASE);
    twice[1].tasks.push({ ref: "T0.1", title: "De novo" });
    const error = await failure(importPlan(svc(), p.key, upload(plan(twice))));
    expect(error.code).toBe("validation_failed");
    expect(error.details.issues).toEqual([
      { path: "plan.T0.1", message: expect.stringContaining("T0.1") },
    ]);
    expect(await cards(p.id)).toEqual([]);
  });

  it("a plan without tasks, a read token and an archived project are refused", async () => {
    const p = await project();
    expect((await failure(importPlan(svc(), p.key, upload("# Nada aqui")))).code).toBe(
      "validation_failed",
    );
    expect((await failure(importPlan(svc(READER), p.key, upload(plan(BASE))))).code).toBe(
      "forbidden",
    );
    await archiveProject(svc(), p.key);
    const archived = await failure(importPlan(svc(), p.key, upload(plan(BASE))));
    expect(archived.details.reason).toBe("project_archived");
    expect((await failure(importPlan(svc(), "NOPE", upload(plan(BASE))))).code).toBe("not_found");
  });
});

// João's own Doozy plan, when the brain is on this machine (never in CI).
const DOOZY_PLAN = `${process.env.HOME}/dev/doozy/brain/produto/Plano-Implementacao.md`;
describe.skipIf(!existsSync(DOOZY_PLAN))("importPlan: the Doozy plan", () => {
  it("imports, and a second import changes nothing", async () => {
    const p = await project();
    const markdown = readFileSync(DOOZY_PLAN, "utf8");
    const first = await importPlan(svc(), p.key, upload(markdown));
    expect(first.created).toBeGreaterThanOrEqual(40);
    expect(await importPlan(svc(), p.key, upload(markdown))).toMatchObject({
      created: 0,
      updated: 0,
      removed: 0,
      unchanged: first.created,
    });
  });
});
