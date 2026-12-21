import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import type { Actor } from "@/server/auth/actor";
import { activity, tasks } from "@/server/db/schema";
import { getBoard } from "@/server/services/board";
import { createColumn } from "@/server/services/columns";
import type { ServiceContext } from "@/server/services/context";
import { DomainError } from "@/server/services/errors";
import { createProject } from "@/server/services/projects";
import { createTask, moveTask } from "@/server/services/tasks";

import { setupTestDb } from "../helpers/db";

const testDb = setupTestDb();
const JOAO: Actor = { type: "user", id: "u-joao", name: "João" };
const READER: Actor = { type: "agent", id: "t-r", name: "leitor", scope: "read" };
const svc = (actor: Actor = JOAO): ServiceContext => ({ db: testDb.db, actor });

async function expectDomainError(promise: Promise<unknown>, code: string) {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(DomainError);
  expect((error as DomainError).code).toBe(code);
}

/** Project with `n` cards in Backlog; returns the columns by status and the card ids in order. */
async function setup(key: string, n: number) {
  const project = await createProject(svc(), { key, name: key });
  const byStatus = Object.fromEntries(project.columns.map((c) => [c.status, c]));
  const ids: string[] = [];
  for (let i = 0; i < n; i++)
    ids.push((await createTask(svc(), { project: key, title: `c${i}` })).id);
  return { project, byStatus, ids };
}

const titlesIn = async (key: string, status: string) =>
  (await getBoard(svc(), key)).columns.find((c) => c.status === status)!.tasks.map((t) => t.title);

describe("moveTask", () => {
  it("moving to another column applies its status and records the change", async () => {
    const { byStatus, ids } = await setup("MVA", 3);
    const moved = await moveTask(svc(), "MVA-2", { columnId: byStatus.done.id });
    expect(moved).toMatchObject({ status: "done", columnId: byStatus.done.id });
    expect(moved.completedAt).not.toBeNull();
    const back = await moveTask(svc(), "MVA-2", { columnId: byStatus.todo.id });
    expect(back).toMatchObject({ status: "todo", completedAt: null });

    const rows = await testDb.db
      .select()
      .from(activity)
      .where(and(eq(activity.taskId, ids[1]), eq(activity.action, "task.moved")));
    expect(rows.map((r) => r.diff)).toEqual([
      { column: { from: "Backlog", to: "Feito" }, status: { from: "backlog", to: "done" } },
      { column: { from: "Feito", to: "A fazer" }, status: { from: "done", to: "todo" } },
    ]);
  });

  it("reordering within a column keeps the order and leaves no history", async () => {
    const { byStatus, ids } = await setup("MVB", 4);
    const backlog = byStatus.backlog.id;
    await moveTask(svc(), "MVB-4", { columnId: backlog, beforeId: ids[0] }); // first
    await moveTask(svc(), "MVB-1", { columnId: backlog, afterId: ids[2] }); // after c2
    await moveTask(svc(), "MVB-2", { columnId: backlog }); // end
    expect(await titlesIn("MVB", "backlog")).toEqual(["c3", "c2", "c0", "c1"]);
    const moves = await testDb.db
      .select()
      .from(activity)
      .where(
        and(eq(activity.projectId, byStatus.backlog.projectId), eq(activity.action, "task.moved")),
      );
    expect(moves).toHaveLength(0);
  });

  it("dropping a card where it already is changes nothing", async () => {
    const { byStatus, ids } = await setup("MVC", 3);
    const before = await moveTask(svc(), "MVC-2", {
      columnId: byStatus.backlog.id,
      afterId: ids[0],
      beforeId: ids[2],
    });
    expect(before.version).toBe(1);
  });

  it("lands on an empty column, and between cards of another one", async () => {
    const { byStatus, ids } = await setup("MVD", 3);
    await moveTask(svc(), "MVD-1", { columnId: byStatus.review.id });
    await moveTask(svc(), "MVD-2", { columnId: byStatus.review.id, beforeId: ids[0] });
    await moveTask(svc(), "MVD-3", { columnId: byStatus.review.id, afterId: ids[1] });
    expect(await titlesIn("MVD", "review")).toEqual(["c1", "c2", "c0"]);
  });

  it("refuses a column of another project, the Inbox and read tokens", async () => {
    const { byStatus, ids } = await setup("MVE", 2);
    const other = await setup("MVF", 1);
    await expectDomainError(
      moveTask(svc(), "MVE-1", { columnId: other.byStatus.todo.id }),
      "not_found",
    );
    // A neighbour that isn't in the target column (stale) is skipped: the card goes to the end.
    expect(
      await moveTask(svc(), "MVE-1", { columnId: byStatus.todo.id, afterId: ids[1] }),
    ).toMatchObject({ columnId: byStatus.todo.id });
    await expectDomainError(
      moveTask(svc(READER), "MVE-1", { columnId: byStatus.todo.id }),
      "forbidden",
    );
    const inbox = await createTask(svc(), { title: "solto" });
    await expectDomainError(
      moveTask(svc(), inbox.id, { columnId: byStatus.todo.id }),
      "validation_failed",
    );
  });

  it("falls back to the other neighbour when one moved away", async () => {
    const { byStatus, ids } = await setup("MVH", 4);
    const backlog = byStatus.backlog.id;
    await moveTask(svc(), "MVH-2", { columnId: byStatus.done.id }); // c1 leaves (another tab)
    // The board still thought: put c3 after c1, before c2.
    await moveTask(svc(), "MVH-4", { columnId: backlog, afterId: ids[1], beforeId: ids[2] });
    expect(await titlesIn("MVH", "backlog")).toEqual(["c0", "c3", "c2"]);
  });

  it("concurrent drops on the same spot get distinct ranks", async () => {
    const { byStatus, ids } = await setup("MVG", 12);
    const [anchor, ...rest] = ids;
    await Promise.all(rest.map((id) => moveTask(svc(), id, { columnId: byStatus.todo.id })));
    await moveTask(svc(), anchor, { columnId: byStatus.todo.id });
    // Everyone tries to go right after the anchor at once.
    await Promise.all(
      rest.map((id) => moveTask(svc(), id, { columnId: byStatus.todo.id, afterId: anchor })),
    );
    const rows = await testDb.db.select().from(tasks).where(eq(tasks.columnId, byStatus.todo.id));
    expect(new Set(rows.map((r) => r.rank)).size).toBe(12);
    expect((await titlesIn("MVG", "todo"))[0]).toBe("c0");
  });

  it("1,000 random moves never repeat a rank in a column and keep the intended order", async () => {
    const { project, ids } = await setup("RND", 12);
    // An extra column, to have two of the same status.
    await createColumn(svc(), "RND", { name: "Extra", status: "todo" });
    const board = await getBoard(svc(), "RND");
    const columnIds = board.columns.map((c) => c.id);
    // The model: card ids per column, in order.
    const model = new Map(columnIds.map((id) => [id, [] as string[]]));
    model.set(board.columns[0].id, [...ids]);

    let seed = 42;
    const random = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % n;
    };

    for (let i = 0; i < 1000; i++) {
      const card = ids[random(ids.length)];
      const to = columnIds[random(columnIds.length)];
      for (const list of model.values()) {
        const at = list.indexOf(card);
        if (at >= 0) list.splice(at, 1);
      }
      const list = model.get(to)!;
      const at = random(list.length + 1);
      // Mix the three ways of saying where.
      const mode = random(3);
      const input =
        list.length === 0 || (mode === 0 && at === list.length)
          ? { columnId: to }
          : mode === 1 && at > 0
            ? { columnId: to, afterId: list[at - 1] }
            : at < list.length
              ? { columnId: to, beforeId: list[at] }
              : { columnId: to, afterId: list[at - 1] };
      list.splice(at, 0, card);
      await moveTask(svc(), card, input);
    }

    const rows = await testDb.db.select().from(tasks).where(eq(tasks.projectId, project.id));
    for (const columnId of columnIds) {
      const inColumn = rows.filter((r) => r.columnId === columnId);
      expect(new Set(inColumn.map((r) => r.rank)).size).toBe(inColumn.length);
      const ordered = [...inColumn].sort((a, b) => (a.rank! < b.rank! ? -1 : 1)).map((r) => r.id);
      expect(ordered).toEqual(model.get(columnId));
    }
    // And the board (ORDER BY rank in the database) agrees with the byte-wise order.
    const final = await getBoard(svc(), "RND");
    for (const column of final.columns) {
      expect(column.tasks.map((t) => t.id)).toEqual(model.get(column.id));
      expect(column.tasks.every((t) => t.status === column.status)).toBe(true);
    }
  }, 60_000);
});
