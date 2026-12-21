import { asc, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import type { Actor } from "@/server/auth/actor";
import {
  activity,
  checklistItems,
  columns,
  labels,
  projects,
  taskLabels,
  tasks,
} from "@/server/db/schema";
import { getBoard } from "@/server/services/board";
import {
  createColumn,
  deleteColumn,
  reorderColumns,
  updateColumn,
} from "@/server/services/columns";
import type { ServiceContext } from "@/server/services/context";
import { DomainError } from "@/server/services/errors";
import { createProject, getProject } from "@/server/services/projects";

import { setupTestDb } from "../helpers/db";

const testDb = setupTestDb();
const JOAO: Actor = { type: "user", id: "u-joao", name: "João" };
const svc = (): ServiceContext => ({ db: testDb.db, actor: JOAO });

async function expectDomainError(promise: Promise<unknown>, code: string, reason?: string) {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(DomainError);
  expect((error as DomainError).code).toBe(code);
  if (reason) expect((error as DomainError).details.reason).toBe(reason);
}

const names = async (key: string) => (await getProject(svc(), key)).columns.map((c) => c.name);

async function addTask(projectId: string, column: { id: string; status: string }, n: number) {
  const [task] = await testDb.db
    .insert(tasks)
    .values({
      projectId,
      number: n,
      title: `Task ${n}`,
      status: column.status as "todo",
      columnId: column.id,
      rank: `a${n}`,
      completedAt: column.status === "done" ? new Date() : null,
    })
    .returning();
  return task;
}

describe("columns (PRD 5.1)", () => {
  it("creates a column at the end with the chosen status", async () => {
    await createProject(svc(), { key: "CRC", name: "Create" });
    const column = await createColumn(svc(), "CRC", {
      name: "Fazendo — Claude",
      status: "in_progress",
    });
    expect(column).toMatchObject({ status: "in_progress", position: 5 });
    expect(await names("CRC")).toEqual([
      "Backlog",
      "A fazer",
      "Fazendo",
      "Revisão",
      "Feito",
      "Fazendo — Claude",
    ]);
  });

  it("renames, with activity, and checks the version", async () => {
    const project = await createProject(svc(), { key: "REN", name: "Rename" });
    const todo = project.columns[1];
    const renamed = await updateColumn(
      svc(),
      todo.id,
      { name: "Próximas" },
      { expectedVersion: 1 },
    );
    expect(renamed).toMatchObject({ name: "Próximas", version: 2 });
    await expectDomainError(
      updateColumn(svc(), todo.id, { name: "X" }, { expectedVersion: 1 }),
      "version_conflict",
    );
    const [entry] = await testDb.db
      .select()
      .from(activity)
      .where(eq(activity.action, "column.updated"));
    expect(entry.diff).toEqual({ name: { from: "A fazer", to: "Próximas" } });
  });

  it("reorders; the order survives a reload; an incomplete list is refused", async () => {
    const project = await createProject(svc(), { key: "ORD", name: "Order" });
    const ids = project.columns.map((c) => c.id);
    await reorderColumns(svc(), "ORD", { columnIds: [ids[4], ...ids.slice(0, 4)] });
    expect(await names("ORD")).toEqual(["Feito", "Backlog", "A fazer", "Fazendo", "Revisão"]);
    await expectDomainError(
      reorderColumns(svc(), "ORD", { columnIds: ids.slice(1) }),
      "validation_failed",
    );
    await expectDomainError(
      reorderColumns(svc(), "ORD", { columnIds: [ids[0], ids[0], ids[1], ids[2], ids[3]] }),
      "validation_failed",
    );
  });

  it("deletes an empty column but never the last one of a status", async () => {
    const project = await createProject(svc(), { key: "DEL", name: "Delete" });
    const review = project.columns.find((c) => c.status === "review")!;
    await expectDomainError(deleteColumn(svc(), review.id), "conflict", "last_column_of_status");

    const extra = await createColumn(svc(), "DEL", { name: "Revisão 2", status: "review" });
    await deleteColumn(svc(), review.id);
    expect(await names("DEL")).toEqual(["Backlog", "A fazer", "Fazendo", "Feito", "Revisão 2"]);
    const positions = (await getProject(svc(), "DEL")).columns.map((c) => c.position);
    expect(positions).toEqual([0, 1, 2, 3, 4]);
    await expectDomainError(deleteColumn(svc(), extra.id), "conflict", "last_column_of_status");
  });

  it("refuses to delete or re-status a column with cards", async () => {
    const project = await createProject(svc(), { key: "FUL", name: "Full" });
    const todo = project.columns.find((c) => c.status === "todo")!;
    await createColumn(svc(), "FUL", { name: "A fazer 2", status: "todo" });
    await addTask(project.id, todo, 1);
    await expectDomainError(deleteColumn(svc(), todo.id), "conflict", "column_not_empty");
    await expectDomainError(
      updateColumn(svc(), todo.id, { status: "review" }),
      "conflict",
      "column_not_empty",
    );
  });

  it("changes the status of an empty column only if another column keeps the old status", async () => {
    const project = await createProject(svc(), { key: "STS", name: "Status" });
    const backlog = project.columns.find((c) => c.status === "backlog")!;
    await expectDomainError(
      updateColumn(svc(), backlog.id, { status: "todo" }),
      "conflict",
      "last_column_of_status",
    );
    await createColumn(svc(), "STS", { name: "Ideias", status: "backlog" });
    expect((await updateColumn(svc(), backlog.id, { status: "todo" })).status).toBe("todo");
  });

  it("two concurrent deletes can't remove both columns of a status", async () => {
    const project = await createProject(svc(), { key: "RACE", name: "Race" });
    const done = project.columns.find((c) => c.status === "done")!;
    const done2 = await createColumn(svc(), "RACE", { name: "Feito 2", status: "done" });
    const results = await Promise.allSettled([
      deleteColumn(svc(), done.id),
      deleteColumn(svc(), done2.id),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const left = await testDb.db
      .select()
      .from(columns)
      .where(eq(columns.projectId, project.id))
      .orderBy(asc(columns.position));
    expect(left.filter((c) => c.status === "done")).toHaveLength(1);
  });

  it("checks the column as it is once the project lock is granted, not as it was before", async () => {
    const project = await createProject(svc(), { key: "STALE", name: "Stale" });
    const review = project.columns.find((c) => c.status === "review")!;
    const extra = await createColumn(svc(), "STALE", { name: "Extra", status: "todo" });
    // Two other "todo" columns, so a stale read ("Extra is todo") wouldn't see it as the last one.
    await createColumn(svc(), "STALE", { name: "Mais", status: "todo" });

    // Another writer holds the project lock while it turns Extra into the only "review" column.
    const { pending } = await testDb.db.transaction(async (tx) => {
      await tx.select().from(projects).where(eq(projects.id, project.id)).for("update");
      const pending = deleteColumn(svc(), extra.id).then(
        () => "deleted",
        (e: DomainError) => e.details.reason ?? e.code,
      );
      await new Promise((r) => setTimeout(r, 150)); // deleteColumn is now waiting on the lock
      await tx.update(columns).set({ status: "review" }).where(eq(columns.id, extra.id));
      await tx.delete(columns).where(eq(columns.id, review.id));
      return { pending };
    });
    expect(await pending).toBe("last_column_of_status");
    const statuses = (await getProject(svc(), "STALE")).columns.map((c) => c.status);
    expect(statuses).toContain("review");
  });

  it("checks the version as it is once the lock is granted", async () => {
    const project = await createProject(svc(), { key: "STVER", name: "Stale version" });
    const extra = await createColumn(svc(), "STVER", { name: "Extra", status: "todo" });
    const { pending } = await testDb.db.transaction(async (tx) => {
      await tx.select().from(projects).where(eq(projects.id, project.id)).for("update");
      const pending = deleteColumn(svc(), extra.id, { expectedVersion: 1 }).then(
        () => "deleted",
        (e: DomainError) => e.code,
      );
      await new Promise((r) => setTimeout(r, 150));
      await tx.update(columns).set({ name: "Renamed", version: 2 }).where(eq(columns.id, extra.id));
      return { pending };
    });
    expect(await pending).toBe("version_conflict");
  });

  it("answers not_found for a malformed column id", async () => {
    await expectDomainError(deleteColumn(svc(), "nope"), "not_found");
    await expectDomainError(updateColumn(svc(), "nope", { name: "x" }), "not_found");
  });

  it("builds the board: cards by rank with labels and checklist progress", async () => {
    const project = await createProject(svc(), { key: "BRD", name: "Board" });
    const todo = project.columns.find((c) => c.status === "todo")!;
    const t2 = await addTask(project.id, todo, 2);
    const t1 = await addTask(project.id, todo, 1);
    await addTask(
      project.id,
      project.columns.find((c) => c.status === "done")!,
      3,
    );
    await testDb.db.update(tasks).set({ archivedAt: new Date() }).where(eq(tasks.number, 3));
    const [label] = await testDb.db
      .insert(labels)
      .values({ projectId: project.id, name: "bug", color: "#ff0000" })
      .returning();
    await testDb.db.insert(taskLabels).values({ taskId: t2.id, labelId: label.id });
    await testDb.db.insert(checklistItems).values([
      { taskId: t2.id, text: "a", done: true, position: 0 },
      { taskId: t2.id, text: "b", done: false, position: 1 },
    ]);

    const board = await getBoard(svc(), "BRD");
    const todoCol = board.columns.find((c) => c.id === todo.id)!;
    expect(todoCol.tasks.map((t) => t.number)).toEqual([t1.number, t2.number]);
    expect(todoCol.tasks[1]).toMatchObject({
      labels: [{ name: "bug", color: "#ff0000" }],
      checklist: { done: 1, total: 2 },
    });
    expect(board.columns.find((c) => c.status === "done")!.tasks).toEqual([]);
  });
});
