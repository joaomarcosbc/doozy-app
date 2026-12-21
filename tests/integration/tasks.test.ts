import { and, asc, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import type { Actor } from "@/server/auth/actor";
import { activity, columns, labels, tasks } from "@/server/db/schema";
import type { ServiceContext } from "@/server/services/context";
import { DomainError } from "@/server/services/errors";
import { createColumn, deleteColumn } from "@/server/services/columns";
import { createProject, updateProject } from "@/server/services/projects";
import {
  addChecklistItem,
  archiveTask,
  createTask,
  deleteTask,
  getTask,
  parseTaskRef,
  removeChecklistItem,
  reorderChecklist,
  unarchiveTask,
  updateChecklistItem,
  updateTask,
} from "@/server/services/tasks";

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
  return error as DomainError;
}

describe("task refs", () => {
  it("parses KEY-N, INBOX-N and UUIDs, case-insensitively", () => {
    expect(parseTaskRef("sca-42")).toEqual({ kind: "key", key: "SCA", number: 42 });
    expect(parseTaskRef("inbox-7")).toEqual({ kind: "inbox", number: 7 });
    expect(parseTaskRef("6F1C2B9E-0000-4000-8000-000000000001")).toMatchObject({ kind: "id" });
    expect(parseTaskRef("A-1")).toBeNull();
    expect(parseTaskRef("ABC-")).toBeNull();
  });
});

describe("cards", () => {
  it("numbers 10 concurrent creations 1..10, with no gap or duplicate", async () => {
    await createProject(svc(), { key: "NUM", name: "Numbers" });
    const created = await Promise.all(
      Array.from({ length: 10 }, (_, i) => createTask(svc(), { project: "NUM", title: `t${i}` })),
    );
    expect(created.map((t) => t.number).sort((a, b) => a! - b!)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
    ]);
    // Same column, so every rank is distinct too.
    expect(new Set(created.map((t) => t.rank)).size).toBe(10);
  });

  it("never reuses a number after a failed creation", async () => {
    await createProject(svc(), { key: "GAP", name: "Gap" });
    await createTask(svc(), { project: "GAP", title: "one" });
    await expectDomainError(
      createTask(svc(), { project: "GAP", title: "bad", columnId: crypto.randomUUID() }),
      "validation_failed",
    );
    expect((await createTask(svc(), { project: "GAP", title: "two" })).number).toBe(2);
  });

  it("resolves a card by KEY-N, an old key, and its UUID", async () => {
    const project = await createProject(svc(), { key: "REFA", name: "Refs" });
    const task = await createTask(svc(), { project: "REFA", title: "Find me" });
    await updateProject(svc(), project.id, { key: "REFB" });
    for (const ref of ["REFA-1", "refb-1", task.id]) {
      expect((await getTask(svc(), ref)).id).toBe(task.id);
    }
    expect((await getTask(svc(), "REFA-1")).ref).toBe("REFB-1");
    await expectDomainError(getTask(svc(), "REFB-99"), "not_found");
    await expectDomainError(getTask(svc(), "nonsense"), "not_found");
  });

  it("creates in the Inbox with INBOX-N when there's no project", async () => {
    const a = await createTask(svc(), { title: "inbox a" });
    const b = await createTask(svc(), { title: "inbox b" });
    expect(a.projectId).toBeNull();
    expect(b.inboxNumber).toBe(a.inboxNumber! + 1);
    expect((await getTask(svc(), `INBOX-${a.inboxNumber}`)).id).toBe(a.id);
    await expectDomainError(updateTask(svc(), a.id, { status: "done" }), "validation_failed");
  });

  it("status change moves to the first column of the status and keeps completed_at right", async () => {
    const project = await createProject(svc(), { key: "STA", name: "Status" });
    await createColumn(svc(), "STA", { name: "Feito 2", status: "done" });
    const task = await createTask(svc(), { project: "STA", title: "Ship", status: "todo" });
    const done = await updateTask(svc(), "STA-1", { status: "done" });
    const firstDone = project.columns.find((c) => c.status === "done")!;
    expect(done).toMatchObject({ status: "done", columnId: firstDone.id });
    expect(done.completedAt).toBeInstanceOf(Date);

    const back = await updateTask(svc(), task.id, { status: "in_progress" });
    expect(back.completedAt).toBeNull();
    expect(back.columnId).toBe(project.columns.find((c) => c.status === "in_progress")!.id);

    const [entry] = await testDb.db
      .select()
      .from(activity)
      .where(and(eq(activity.action, "task.updated"), eq(activity.taskId, task.id)))
      .orderBy(asc(activity.createdAt))
      .limit(1);
    expect(entry.diff).toMatchObject({
      status: { from: "todo", to: "done" },
      column: { from: "A fazer", to: "Feito" },
    });
  });

  it("creating straight into done sets completed_at", async () => {
    await createProject(svc(), { key: "DNE", name: "Done" });
    expect(
      (await createTask(svc(), { project: "DNE", title: "x", status: "done" })).completedAt,
    ).toBeInstanceOf(Date);
  });

  it("returns version_conflict with the current card on a stale edit", async () => {
    await createProject(svc(), { key: "VER", name: "Versions" });
    const task = await createTask(svc(), { project: "VER", title: "v1" });
    await updateTask(svc(), "VER-1", { title: "v2" }, { expectedVersion: task.version });
    const error = await expectDomainError(
      updateTask(svc(), "VER-1", { title: "v3" }, { expectedVersion: task.version }),
      "version_conflict",
    );
    expect(error.details.current).toMatchObject({ title: "v2", version: 2 });
  });

  it("edits every RF-06 field, with a readable activity diff", async () => {
    await createProject(svc(), { key: "EDT", name: "Edit" });
    await createTask(svc(), { project: "EDT", title: "Old" });
    const after = await updateTask(svc(), "EDT-1", {
      title: "New",
      descriptionMd: "**bold**",
      priority: "high",
      dueDate: "2027-01-15",
      labels: ["bug", "UI"],
    });
    expect(after).toMatchObject({
      title: "New",
      priority: "high",
      dueDate: "2027-01-15",
      version: 2,
    });
    const detail = await getTask(svc(), "EDT-1");
    expect(detail.labels.map((l) => l.name)).toEqual(["bug", "UI"]);

    // Labels are created once per project, case-insensitively, and can be swapped.
    await updateTask(svc(), "EDT-1", { labels: ["Bug"] });
    const projectLabels = await testDb.db
      .select({ name: labels.name })
      .from(labels)
      .where(eq(labels.projectId, detail.projectId!));
    expect(projectLabels.map((l) => l.name).sort()).toEqual(["UI", "bug"]);
    expect((await getTask(svc(), "EDT-1")).labels.map((l) => l.name)).toEqual(["bug"]);

    const diffs = (
      await testDb.db
        .select({ diff: activity.diff })
        .from(activity)
        .where(and(eq(activity.action, "task.updated"), eq(activity.taskId, detail.id)))
        .orderBy(asc(activity.createdAt))
    ).map((r) => r.diff);
    expect(diffs[0]).toMatchObject({
      title: { from: "Old", to: "New" },
      priority: { from: "none", to: "high" },
      dueDate: { from: null, to: "2027-01-15" },
      description: { from: "", to: "**bold**" },
      labels: { from: [], to: ["bug", "UI"] },
    });
  });

  it("only labels changing still bumps the version", async () => {
    await createProject(svc(), { key: "LBV", name: "Label version" });
    const task = await createTask(svc(), { project: "LBV", title: "x" });
    const after = await updateTask(svc(), task.id, { labels: ["a"] }, { expectedVersion: 1 });
    expect(after.version).toBe(2);
    // Same labels again: no change, no new version.
    expect((await updateTask(svc(), task.id, { labels: ["A"] })).version).toBe(2);
  });

  it("blocking needs a reason; unblocking clears it", async () => {
    await createProject(svc(), { key: "BLK", name: "Block" });
    await createTask(svc(), { project: "BLK", title: "x" });
    await expectDomainError(updateTask(svc(), "BLK-1", { blocked: true }), "validation_failed");
    const blocked = await updateTask(svc(), "BLK-1", { blocked: true, blockedReason: "API fora" });
    expect(blocked).toMatchObject({ blocked: true, blockedReason: "API fora" });
    expect(await updateTask(svc(), "BLK-1", { blocked: false })).toMatchObject({
      blocked: false,
      blockedReason: null,
    });
  });

  it("archives, unarchives and deletes, keeping a snapshot in history", async () => {
    await createProject(svc(), { key: "ARD", name: "Archive delete" });
    const task = await createTask(svc(), { project: "ARD", title: "Bye" });
    expect((await archiveTask(svc(), "ARD-1")).archivedAt).toBeInstanceOf(Date);
    expect((await unarchiveTask(svc(), "ARD-1")).archivedAt).toBeNull();
    await deleteTask(svc(), "ARD-1");
    await expectDomainError(getTask(svc(), "ARD-1"), "not_found");
    const [deleted] = await testDb.db
      .select()
      .from(activity)
      .where(eq(activity.action, "task.deleted"));
    expect(deleted).toMatchObject({ entityId: task.id, diff: { ref: "ARD-1", title: "Bye" } });
    // The number is never reused.
    expect((await createTask(svc(), { project: "ARD", title: "next" })).number).toBe(2);
  });

  it("manages the checklist: add, toggle, rename, reorder, remove", async () => {
    await createProject(svc(), { key: "CHK", name: "Checklist" });
    await createTask(svc(), { project: "CHK", title: "x" });
    const [a, b, c] = await Promise.all(
      ["a", "b", "c"].map((text) => addChecklistItem(svc(), "CHK-1", { text })),
    );
    expect([a, b, c].map((i) => i.position).sort()).toEqual([0, 1, 2]);
    const toggled = await updateChecklistItem(svc(), a.id, { done: true }, { expectedVersion: 1 });
    expect(toggled).toMatchObject({ done: true, version: 2 });
    await expectDomainError(
      updateChecklistItem(svc(), a.id, { text: "stale" }, { expectedVersion: 1 }),
      "version_conflict",
    );
    const ordered = [c, a, b].map((i) => i.id);
    await reorderChecklist(svc(), "CHK-1", { itemIds: ordered });
    expect((await getTask(svc(), "CHK-1")).checklist.map((i) => i.id)).toEqual(ordered);
    await removeChecklistItem(svc(), a.id);
    const left = (await getTask(svc(), "CHK-1")).checklist;
    expect(left.map((i) => [i.text, i.position])).toEqual([
      ["c", 0],
      ["b", 1],
    ]);
  });

  it("decides on the card as it is once the lock is granted, not as it was before", async () => {
    await createProject(svc(), { key: "LCK", name: "Lock" });
    const card = await createTask(svc(), { project: "LCK", title: "x" });
    await updateTask(svc(), "LCK-1", { blocked: true, blockedReason: "esperando" });

    // Another writer holds the card while it unblocks it; a title edit waits behind it.
    const { pending } = await testDb.db.transaction(async (tx) => {
      await tx.select().from(tasks).where(eq(tasks.id, card.id)).for("update");
      const pending = updateTask(svc(), "LCK-1", { title: "depois do lock" });
      await new Promise((r) => setTimeout(r, 150)); // updateTask is now waiting on the lock
      await tx
        .update(tasks)
        .set({ blocked: false, blockedReason: null, version: card.version + 2 })
        .where(eq(tasks.id, card.id));
      return { pending };
    });
    // A stale read would have written "blocked: esperando" back.
    expect(await pending).toMatchObject({
      title: "depois do lock",
      blocked: false,
      blockedReason: null,
    });
  });

  it("moving a card and deleting its target column can't both win", async () => {
    const project = await createProject(svc(), { key: "MVD", name: "Move vs delete" });
    await createTask(svc(), { project: "MVD", title: "x" });
    const review2 = await createColumn(svc(), "MVD", { name: "Revisão 2", status: "review" });
    const review = project.columns.find((c) => c.status === "review")!;
    // Delete the first review column while the card moves to review (= into it).
    const results = await Promise.allSettled([
      updateTask(svc(), "MVD-1", { status: "review" }),
      deleteColumn(svc(), review.id),
    ]);
    const [row] = await testDb.db.select().from(tasks).where(eq(tasks.projectId, project.id));
    expect(row.status).toBe(results[0].status === "fulfilled" ? "review" : "backlog");
    expect([review.id, review2.id, project.columns[0].id]).toContain(row.columnId);
    // Whatever won, the card sits in a column that exists.
    const [column] = await testDb.db.select().from(columns).where(eq(columns.id, row.columnId!));
    expect(column?.status).toBe(row.status);
  });

  it("concurrent moves into the same column get distinct ranks", async () => {
    const project = await createProject(svc(), { key: "RNK", name: "Ranks" });
    for (let i = 0; i < 8; i++) await createTask(svc(), { project: "RNK", title: `t${i}` });
    await Promise.all(
      Array.from({ length: 8 }, (_, i) => updateTask(svc(), `RNK-${i + 1}`, { status: "review" })),
    );
    const rows = await testDb.db.select().from(tasks).where(eq(tasks.projectId, project.id));
    expect(rows.every((r) => r.status === "review")).toBe(true);
    expect(new Set(rows.map((r) => r.rank)).size).toBe(8);
  });

  it("concurrent writes creating the same new labels in opposite order both succeed", async () => {
    await createProject(svc(), { key: "LBO", name: "Label order" });
    await createTask(svc(), { project: "LBO", title: "a" });
    await createTask(svc(), { project: "LBO", title: "b" });
    const names = Array.from({ length: 20 }, (_, i) => `l${i}`);
    await Promise.all([
      updateTask(svc(), "LBO-1", { labels: names }),
      updateTask(svc(), "LBO-2", { labels: [...names].reverse() }),
    ]);
    expect((await getTask(svc(), "LBO-1")).labels).toHaveLength(20);
    expect((await getTask(svc(), "LBO-2")).labels).toHaveLength(20);
  });

  it("edits a card blocked without a reason (seed, script) without asking for one", async () => {
    await createProject(svc(), { key: "BNR", name: "Blocked no reason" });
    const card = await createTask(svc(), { project: "BNR", title: "x" });
    await testDb.db.update(tasks).set({ blocked: true }).where(eq(tasks.id, card.id));
    expect(await updateTask(svc(), "BNR-1", { title: "y2" })).toMatchObject({ blocked: true });
    await expectDomainError(updateTask(svc(), "BNR-1", { blocked: true }), "validation_failed");
  });

  it("reordering a checklist that changed elsewhere is a conflict", async () => {
    await createProject(svc(), { key: "CKC", name: "Checklist conflict" });
    await createTask(svc(), { project: "CKC", title: "x" });
    const a = await addChecklistItem(svc(), "CKC-1", { text: "a" });
    const b = await addChecklistItem(svc(), "CKC-1", { text: "b" });
    await addChecklistItem(svc(), "CKC-1", { text: "c" }); // another tab
    const error = await expectDomainError(
      reorderChecklist(svc(), "CKC-1", { itemIds: [b.id, a.id] }),
      "conflict",
    );
    expect(error.details.reason).toBe("checklist_changed");
    await expectDomainError(
      reorderChecklist(svc(), "CKC-1", { itemIds: [a.id, a.id, b.id] }),
      "validation_failed",
    );
  });

  it("a read token can read cards but not write them", async () => {
    await createProject(svc(), { key: "RDO", name: "Read only" });
    await createTask(svc(), { project: "RDO", title: "x" });
    expect((await getTask(svc(READER), "RDO-1")).title).toBe("x");
    await expectDomainError(updateTask(svc(READER), "RDO-1", { title: "y" }), "forbidden");
    await expectDomainError(createTask(svc(READER), { project: "RDO", title: "z" }), "forbidden");
    const rows = await testDb.db
      .select({ title: tasks.title })
      .from(tasks)
      .where(eq(tasks.title, "y"));
    expect(rows).toHaveLength(0);
  });
});
