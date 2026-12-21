import { asc, eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import { seed, SEED_PROJECT_KEY } from "@/server/db/seed";
import { columns, projects, tasks } from "@/server/db/schema";

import { setupTestDb } from "../helpers/db";

const testDb = setupTestDb();

/** Postgres error code, from the error or its cause (drizzle wraps driver errors). */
async function pgError(promise: Promise<unknown>): Promise<{ code?: string; constraint?: string }> {
  try {
    await promise;
  } catch (error) {
    const e = error as {
      code?: string;
      constraint?: string;
      cause?: { code?: string; constraint?: string };
    };
    return e.code ? e : (e.cause ?? {});
  }
  throw new Error("expected the query to fail");
}

async function makeProject(key: string) {
  const { db } = testDb;
  const [project] = await db.insert(projects).values({ key, name: key }).returning();
  const [column, doneColumn] = await db
    .insert(columns)
    .values([
      { projectId: project.id, name: "Backlog", status: "backlog", position: 0 },
      { projectId: project.id, name: "Feito", status: "done", position: 1 },
    ])
    .returning();
  return { project, column, doneColumn };
}

describe("schema constraints", () => {
  it("rejects a duplicate project key", async () => {
    await makeProject("DUP");
    const err = await pgError(testDb.db.insert(projects).values({ key: "DUP", name: "Other" }));
    expect(err.code).toBe("23505"); // unique_violation
  });

  it("rejects a key outside ^[A-Z]{2,6}$", async () => {
    for (const key of ["a", "ab", "TOOLONGX", "A1"]) {
      const err = await pgError(testDb.db.insert(projects).values({ key, name: key }));
      expect(err.code).toBe("23514"); // check_violation
      expect(err.constraint).toBe("projects_key_format");
    }
  });

  it("rejects a duplicate task number in the same project, but not across projects", async () => {
    const a = await makeProject("NUMA");
    const b = await makeProject("NUMB");
    const task = (p: typeof a) => ({
      projectId: p.project.id,
      columnId: p.column.id,
      number: 1,
      rank: "a0",
      title: "t",
    });
    await testDb.db.insert(tasks).values(task(a));
    await testDb.db.insert(tasks).values(task(b));
    const err = await pgError(testDb.db.insert(tasks).values(task(a)));
    expect(err.code).toBe("23505");
    expect(err.constraint).toBe("tasks_project_number_idx");
  });

  it("rejects an invalid status", async () => {
    const { project, column } = await makeProject("STAT");
    const err = await pgError(
      testDb.db.execute(
        sql`INSERT INTO tasks (project_id, column_id, number, rank, title, status)
            VALUES (${project.id}, ${column.id}, 1, 'a0', 't', 'blocked')`,
      ),
    );
    expect(err.code).toBe("22P02"); // invalid_text_representation (enum)
  });

  it("requires completed_at exactly when the task is done", async () => {
    const { project, doneColumn } = await makeProject("DONE");
    const base = { projectId: project.id, columnId: doneColumn.id, rank: "a0", title: "t" };
    const err = await pgError(
      testDb.db.insert(tasks).values({ ...base, number: 1, status: "done" }),
    );
    expect(err.constraint).toBe("tasks_completed_at_done");
    await testDb.db
      .insert(tasks)
      .values({ ...base, number: 2, status: "done", completedAt: new Date() });
  });

  it("keeps a task's column inside its project", async () => {
    const a = await makeProject("COLA");
    const b = await makeProject("COLB");
    const err = await pgError(
      testDb.db.insert(tasks).values({
        projectId: a.project.id,
        columnId: b.column.id,
        number: 1,
        rank: "a0",
        title: "t",
      }),
    );
    expect(err.constraint).toBe("tasks_column_fk");
  });

  it("keeps a task's status equal to its column's status", async () => {
    const { project, column, doneColumn } = await makeProject("COLS");
    const base = { projectId: project.id, rank: "a0", title: "t" };
    // A "todo" task can't sit in the Backlog column…
    const err = await pgError(
      testDb.db.insert(tasks).values({ ...base, number: 1, columnId: column.id, status: "todo" }),
    );
    expect(err.constraint).toBe("tasks_column_fk");
    // …and moving means changing column and status together.
    const [task] = await testDb.db
      .insert(tasks)
      .values({ ...base, number: 2, columnId: column.id, status: "backlog" })
      .returning();
    const moveErr = await pgError(
      testDb.db.update(tasks).set({ columnId: doneColumn.id }).where(eq(tasks.id, task.id)),
    );
    expect(moveErr.constraint).toBe("tasks_column_fk");
    await testDb.db
      .update(tasks)
      .set({ columnId: doneColumn.id, status: "done", completedAt: new Date() })
      .where(eq(tasks.id, task.id));
    // A column with tasks can't change status under them.
    const colErr = await pgError(
      testDb.db.update(columns).set({ status: "todo" }).where(eq(columns.id, doneColumn.id)),
    );
    expect(colErr.code).toBe("23503");
  });

  it("refuses to delete a column that still has tasks", async () => {
    const { project, column } = await makeProject("COLD");
    await testDb.db
      .insert(tasks)
      .values({ projectId: project.id, columnId: column.id, number: 1, rank: "a0", title: "t" });
    const err = await pgError(testDb.db.delete(columns).where(eq(columns.id, column.id)));
    expect(err.code).toBe("23503"); // foreign_key_violation
  });

  it("stores Inbox tasks without project, number or column", async () => {
    const [{ n }] = (
      await testDb.db.execute<{ n: string }>(sql`SELECT nextval('inbox_number_seq') AS n`)
    ).rows;
    await testDb.db.insert(tasks).values({ title: "Inbox", inboxNumber: Number(n) });
    const err = await pgError(testDb.db.insert(tasks).values({ title: "No number" }));
    expect(err.constraint).toBe("tasks_project_or_inbox");
  });

  it('orders ranks byte-wise (COLLATE "C"), as fractional indexing expects', async () => {
    const { project, column } = await makeProject("RANK");
    // In a locale collation "a0" < "Zz"; byte-wise, "Zz" < "a0".
    const ranks = ["a0", "Zz", "a1", "A0"];
    await testDb.db.insert(tasks).values(
      ranks.map((rank, i) => ({
        projectId: project.id,
        columnId: column.id,
        number: i + 1,
        rank,
        title: rank,
      })),
    );
    const rows = await testDb.db
      .select({ rank: tasks.rank })
      .from(tasks)
      .where(eq(tasks.columnId, column.id))
      .orderBy(asc(tasks.rank));
    expect(rows.map((r) => r.rank)).toEqual(["A0", "Zz", "a0", "a1"]);
  });
});

describe("seed", () => {
  it("creates the example project with tasks in every column, and can run twice", async () => {
    await seed(testDb.db);
    await seed(testDb.db);
    const [project] = await testDb.db
      .select()
      .from(projects)
      .where(eq(projects.key, SEED_PROJECT_KEY));
    const cols = await testDb.db.select().from(columns).where(eq(columns.projectId, project.id));
    expect(cols.map((c) => c.status).sort()).toEqual([
      "backlog",
      "done",
      "in_progress",
      "review",
      "todo",
    ]);
    const rows = await testDb.db.select().from(tasks).where(eq(tasks.projectId, project.id));
    for (const c of cols) expect(rows.some((t) => t.columnId === c.id)).toBe(true);
    expect(project.nextTaskNumber).toBe(rows.length + 1);
  });
});
