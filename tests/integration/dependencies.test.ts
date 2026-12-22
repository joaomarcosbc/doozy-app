import { and, eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";

import type { Actor } from "@/server/auth/actor";
import { activity, planImports } from "@/server/db/schema";
import { getBoard } from "@/server/services/board";
import { addDependency, removeDependency } from "@/server/services/dependencies";
import { DomainError } from "@/server/services/errors";
import { importPlan } from "@/server/services/plan-import";
import { createProject } from "@/server/services/projects";
import { createTask, getTask, updateTask } from "@/server/services/tasks";
import { createAgentToken } from "@/server/services/tokens";

import { apiClient } from "../helpers/api";
import { setupTestDb } from "../helpers/db";

const testDb = setupTestDb();
const api = apiClient(() => testDb.db);
const JOAO: Actor = { type: "user", id: "u-joao", name: "João" };
const READER: Actor = { type: "agent", id: "t-read", name: "leitor", scope: "read" };
const ctx = (actor: Actor = JOAO) => ({ db: testDb.db, actor });

let n = 0;
async function cards(count: number) {
  const key = `DP${String.fromCharCode(65 + Math.floor(n / 26))}${String.fromCharCode(65 + (n++ % 26))}`;
  await createProject(ctx(), { key, name: `Deps ${key}` });
  const refs: string[] = [];
  for (let i = 0; i < count; i++) {
    await createTask(ctx(), { project: key, title: `Cartão ${i + 1}` });
    refs.push(`${key}-${i + 1}`);
  }
  return { key, refs };
}

const errorOf = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e as DomainError;
  }
  throw new Error("expected a domain error");
};
const messageOf = (e: DomainError) => JSON.stringify(e.details);

describe("dependencies (T2.6, RF-25)", () => {
  it("adds, lists, and removes a manual dependency, with history", async () => {
    const { refs } = await cards(2);
    const [a, b] = refs;
    const deps = await addDependency(ctx(), a, { dependsOn: b });
    expect(deps).toEqual([
      expect.objectContaining({ ref: b, title: "Cartão 2", status: "backlog", source: "manual" }),
    ]);
    // Again: no change, no error.
    expect(await addDependency(ctx(), a, { dependsOn: b })).toHaveLength(1);
    expect((await getTask(ctx(), a)).dependencies.map((d) => d.ref)).toEqual([b]);

    expect(await removeDependency(ctx(), a, { dependsOn: b })).toEqual([]);
    const task = await getTask(ctx(), a);
    const actions = await testDb.db
      .select({ action: activity.action, diff: activity.diff })
      .from(activity)
      .where(and(eq(activity.taskId, task.id)));
    expect(actions.map((x) => x.action)).toEqual(
      expect.arrayContaining(["task.dependency_added", "task.dependency_removed"]),
    );
    expect(actions.filter((x) => x.action === "task.dependency_added")).toHaveLength(1);
  });

  it("refuses a cycle, naming it", async () => {
    const { refs } = await cards(3);
    const [a, b, c] = refs;
    await addDependency(ctx(), a, { dependsOn: b });
    await addDependency(ctx(), b, { dependsOn: c });
    const error = await errorOf(addDependency(ctx(), c, { dependsOn: a }));
    expect(error.code).toBe("validation_failed");
    expect(messageOf(error)).toContain(`Criaria um ciclo: ${c} → ${a} → ${b} → ${c}`);
    expect((await getTask(ctx(), c)).dependencies).toEqual([]);
  });

  it("refuses depending on itself, on an Inbox card, or on a missing card", async () => {
    const { refs } = await cards(1);
    expect(
      messageOf(await errorOf(addDependency(ctx(), refs[0], { dependsOn: refs[0] }))),
    ).toContain("não pode depender de si mesmo");
    const inbox = await createTask(ctx(), { title: "Solta" });
    expect(
      messageOf(await errorOf(addDependency(ctx(), refs[0], { dependsOn: inbox.id }))),
    ).toContain("Inbox");
    const missing = await errorOf(addDependency(ctx(), refs[0], { dependsOn: "NADA-99" }));
    expect(missing.code).toBe("validation_failed");
    expect(messageOf(missing)).toContain("NADA-99 não encontrado");
  });

  it("two opposite dependencies at once: one wins, the other is a cycle", async () => {
    const { refs } = await cards(2);
    const [a, b] = refs;
    const results = await Promise.allSettled([
      addDependency(ctx(), a, { dependsOn: b }),
      addDependency(ctx(), b, { dependsOn: a }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const failed = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(messageOf(failed.reason)).toContain("Criaria um ciclo");
  });

  it("keeps plan dependencies: they can't be removed here", async () => {
    const { key } = await cards(0);
    await importPlan(ctx(), key, {
      source: "upload",
      markdown: [
        "## FASE 0 — Base",
        "### T0.1 — Um",
        "**Prompt:**",
        "> Um.",
        "### T0.2 — Dois",
        "**Depende de:** T0.1",
        "**Prompt:**",
        "> Dois.",
      ].join("\n"),
    });
    const error = await errorOf(removeDependency(ctx(), `${key}-2`, { dependsOn: `${key}-1` }));
    expect(messageOf(error)).toContain("vem do plano");
    expect((await getTask(ctx(), `${key}-2`)).dependencies).toEqual([
      expect.objectContaining({ ref: `${key}-1`, source: "plan", planRef: "T0.1" }),
    ]);
  });

  it("a read token can't change dependencies", async () => {
    const { refs } = await cards(2);
    expect((await errorOf(addDependency(ctx(READER), refs[0], { dependsOn: refs[1] }))).code).toBe(
      "forbidden",
    );
  });

  it("the board counts open dependencies and lists the phases", async () => {
    const { key } = await cards(0);
    await importPlan(ctx(), key, {
      source: "upload",
      markdown: [
        "## FASE 0 — Base",
        "### T0.1 — Um",
        "**Prompt:**",
        "> Um.",
        "## FASE 1 — Depois",
        "### T1.1 — Dois",
        "**Depende de:** T0.1",
        "**Prompt:**",
        "> Dois.",
      ].join("\n"),
    });
    const extra = await createTask(ctx(), { project: key, title: "Manual" });
    await addDependency(ctx(), `${key}-2`, { dependsOn: extra.id });

    const cardsOf = async () =>
      new Map(
        (await getBoard(ctx(), key)).columns.flatMap((c) => c.tasks).map((t) => [t.number, t]),
      );
    let board = await cardsOf();
    expect(board.get(2)!.openDependencies).toBe(2);
    expect(board.get(1)!.openDependencies).toBe(0);
    expect(board.get(3)!.epicId).toBeNull();

    await updateTask(ctx(), extra.id, { status: "done" });
    board = await cardsOf();
    expect(board.get(2)!.openDependencies).toBe(1);

    const { epics } = await getBoard(ctx(), key);
    expect(epics.map((e) => [e.planRef, e.title])).toEqual([
      ["FASE 0", "FASE 0 — Base"],
      ["FASE 1", "FASE 1 — Depois"],
    ]);
    expect(board.get(2)!.epicId).toBe(epics[1].id);
  });
});

describe("dependencies and the plan (T2.6 review)", () => {
  const phasePlan = (count: number) =>
    [
      "## FASE 0 — Densa",
      ...Array.from({ length: count }, (_, i) => [
        `### T0.${i + 1} — Tarefa ${i + 1}`,
        // Each task waits on every earlier one of its own phase.
        "**Depende de:** Fase 0",
        "**Prompt:**",
        "> Faça.",
      ]).flat(),
    ].join("\n");

  it("checks a cycle fast on a dense plan phase", async () => {
    const { key } = await cards(0);
    await importPlan(ctx(), key, { source: "upload", markdown: phasePlan(30) });
    const extra = await createTask(ctx(), { project: key, title: "Depois" });
    const started = Date.now();
    await addDependency(ctx(), extra.id, { dependsOn: `${key}-30` });
    const error = await errorOf(addDependency(ctx(), `${key}-1`, { dependsOn: extra.id }));
    expect(messageOf(error)).toContain("Criaria um ciclo");
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("a plan dependency that would close a cycle is left out, with a warning", async () => {
    const { key } = await cards(0);
    const plan = (deps: string) =>
      [
        "## FASE 0 — Base",
        "### T0.1 — Um",
        "**Prompt:**",
        "> Um.",
        "### T0.2 — Dois",
        `**Depende de:** ${deps}`,
        "**Prompt:**",
        "> Dois.",
      ].join("\n");
    await importPlan(ctx(), key, { source: "upload", markdown: plan("—") });
    await addDependency(ctx(), `${key}-1`, { dependsOn: `${key}-2` });
    await importPlan(ctx(), key, { source: "upload", markdown: plan("T0.1") });
    expect((await getTask(ctx(), `${key}-2`)).dependencies).toEqual([]);
    // The manual one the plan doesn't declare survives the reimport.
    expect((await getTask(ctx(), `${key}-1`)).dependencies).toEqual([
      expect.objectContaining({ ref: `${key}-2`, source: "manual" }),
    ]);
    const [last] = await testDb.db
      .select({ warnings: planImports.warnings })
      .from(planImports)
      .orderBy(planImports.createdAt);
    const imports = await testDb.db.select({ warnings: planImports.warnings }).from(planImports);
    const warned = imports.flatMap((i) => i.warnings).filter((w) => w.code === "dependency_cycle");
    expect(last).toBeDefined();
    expect(warned.some((w) => w.message.includes(`${key}-2 → ${key}-1 → ${key}-2`))).toBe(true);
  });

  it("a manual pair the plan then declares becomes the plan's", async () => {
    const { key } = await cards(0);
    const plan = (deps: string) =>
      [
        "## FASE 0 — Base",
        "### T0.1 — Um",
        "**Prompt:**",
        "> Um.",
        "### T0.2 — Dois",
        `**Depende de:** ${deps}`,
        "**Prompt:**",
        "> Dois.",
      ].join("\n");
    await importPlan(ctx(), key, { source: "upload", markdown: plan("—") });
    await addDependency(ctx(), `${key}-2`, { dependsOn: `${key}-1` });
    await importPlan(ctx(), key, { source: "upload", markdown: plan("T0.1") });
    expect((await getTask(ctx(), `${key}-2`)).dependencies).toEqual([
      expect.objectContaining({ ref: `${key}-1`, source: "plan" }),
    ]);
  });

  it("a manual add during a plan import doesn't deadlock", async () => {
    const { key } = await cards(0);
    await importPlan(ctx(), key, { source: "upload", markdown: phasePlan(5) });
    const extra = await createTask(ctx(), { project: key, title: "Avulso" });
    for (let round = 0; round < 5; round++) {
      const results = await Promise.allSettled([
        importPlan(ctx(), key, { source: "upload", markdown: phasePlan(5 + (round % 2)) }),
        addDependency(ctx(), `${key}-${1 + round}`, { dependsOn: extra.id }),
      ]);
      expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    }
  });

  it("a card with an open dependency still moves (a warning, not a lock)", async () => {
    const { refs } = await cards(2);
    await addDependency(ctx(), refs[0], { dependsOn: refs[1] });
    expect((await updateTask(ctx(), refs[0], { status: "done" })).status).toBe("done");
  });
});

describe("dependencies over the API", () => {
  let token = "";
  beforeAll(async () => {
    token = (await createAgentToken(ctx(), { name: "deps", scope: "write" })).value;
  });

  it("adds, shows in get_task, refuses a cycle, removes", async () => {
    const { refs } = await cards(2);
    const [a, b] = refs;
    const added = await api.call("POST", `/tasks/${a}/dependencies`, {
      token,
      body: { depends_on: b },
    });
    expect(added.status).toBe(200);
    expect(added.body.data).toEqual([
      expect.objectContaining({ ref: b, status: "backlog", source: "manual", plan_ref: null }),
    ]);

    const detail = await api.call("GET", `/tasks/${a}`, { token });
    expect(detail.body.dependencies).toHaveLength(1);
    expect(detail.body.plan_ref).toBeNull();

    const cycle = await api.call("POST", `/tasks/${b}/dependencies`, {
      token,
      body: { depends_on: a },
    });
    expect(cycle.status).toBe(422);
    expect(JSON.stringify(cycle.body)).toContain("Criaria um ciclo");

    const missing = await api.call("DELETE", `/tasks/${a}/dependencies/NADA-1`, { token });
    expect(missing.status).toBe(404);

    const removed = await api.call("DELETE", `/tasks/${a}/dependencies/${b}`, { token });
    expect(removed.status).toBe(204);
    expect((await api.call("GET", `/tasks/${a}`, { token })).body.dependencies).toEqual([]);
  });
});
