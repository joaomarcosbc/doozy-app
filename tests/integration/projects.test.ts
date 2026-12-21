import { asc, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import { DEFAULT_COLUMNS } from "@/lib/domain";
import type { Actor } from "@/server/auth/actor";
import { activity, columns, tasks } from "@/server/db/schema";
import type { ServiceContext } from "@/server/services/context";
import { DomainError } from "@/server/services/errors";
import {
  archiveProject,
  createProject,
  getProject,
  listProjects,
  unarchiveProject,
  updateProject,
} from "@/server/services/projects";

import { setupTestDb } from "../helpers/db";

const testDb = setupTestDb();
const JOAO: Actor = { type: "user", id: "u-joao", name: "João" };
const svc = (actor: Actor = JOAO): ServiceContext => ({ db: testDb.db, actor });

async function expectDomainError(promise: Promise<unknown>, code: string) {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(DomainError);
  expect((error as DomainError).code).toBe(code);
}

const actions = async (projectId: string) =>
  (
    await testDb.db
      .select({ action: activity.action, actorType: activity.actorType, diff: activity.diff })
      .from(activity)
      .where(eq(activity.projectId, projectId))
      .orderBy(asc(activity.createdAt))
  ).map((a) => a);

describe("projects", () => {
  it("creates the five default columns with their statuses, in order", async () => {
    const project = await createProject(svc(), { key: "col", name: "Columns" });
    expect(project.key).toBe("COL");
    const cols = await testDb.db
      .select({ name: columns.name, status: columns.status })
      .from(columns)
      .where(eq(columns.projectId, project.id))
      .orderBy(asc(columns.position));
    expect(cols).toEqual(DEFAULT_COLUMNS.map((c) => ({ name: c.name, status: c.status })));
  });

  it("changes the key and keeps every old key resolving", async () => {
    const project = await createProject(svc(), { key: "OLDK", name: "Rename" });
    await updateProject(svc(), "OLDK", { key: "MIDK" });
    const renamed = await updateProject(svc(), "midk", { key: "NEWK" });
    expect(renamed.key).toBe("NEWK");
    for (const ref of ["OLDK", "MIDK", "NEWK", "newk", project.id]) {
      expect((await getProject(svc(), ref)).id).toBe(project.id);
    }
    // Going back to one of its own old keys is fine.
    expect((await updateProject(svc(), "NEWK", { key: "OLDK" })).key).toBe("OLDK");
    const log = await actions(project.id);
    expect(log.filter((a) => a.action === "project.updated").map((a) => a.diff)).toEqual([
      { key: { from: "OLDK", to: "MIDK" } },
      { key: { from: "MIDK", to: "NEWK" } },
      { key: { from: "NEWK", to: "OLDK" } },
    ]);
  });

  it("refuses another project's current or old key", async () => {
    await createProject(svc(), { key: "TAKEN", name: "Taken" });
    const other = await createProject(svc(), { key: "WASA", name: "Was A" });
    await updateProject(svc(), other.id, { key: "WASB" });
    const mine = await createProject(svc(), { key: "MINE", name: "Mine" });
    await expectDomainError(updateProject(svc(), mine.id, { key: "TAKEN" }), "conflict");
    await expectDomainError(updateProject(svc(), mine.id, { key: "WASA" }), "conflict");
    await expectDomainError(updateProject(svc(), mine.id, { key: "x1" }), "validation_failed");
    expect((await getProject(svc(), mine.id)).key).toBe("MINE");
  });

  it("edits name, color, icon and description with an activity diff", async () => {
    const project = await createProject(svc(), { key: "EDT", name: "Edit" });
    const after = await updateProject(
      svc(),
      "EDT",
      { name: "Edited", color: "#22aa55", icon: "🚀", description: "Hi" },
      { expectedVersion: project.version },
    );
    expect(after).toMatchObject({ name: "Edited", color: "#22aa55", icon: "🚀", version: 2 });
    const [, updated] = await actions(project.id);
    expect(updated).toMatchObject({ action: "project.updated", actorType: "user" });
    expect(updated.diff).toMatchObject({ name: { from: "Edit", to: "Edited" } });
  });

  it("archives and unarchives; archived projects leave the list but still resolve", async () => {
    const project = await createProject(svc(), { key: "ARC", name: "Archive me" });
    await archiveProject(svc(), "ARC");
    expect((await listProjects(svc())).map((p) => p.key)).not.toContain("ARC");
    expect((await listProjects(svc(), { archived: true })).map((p) => p.key)).toContain("ARC");
    expect((await getProject(svc(), "ARC")).archivedAt).toBeInstanceOf(Date);

    // Repeating is a no-op: no new activity, same version.
    const again = await archiveProject(svc(), "ARC");
    await unarchiveProject(svc(), "ARC");
    expect((await listProjects(svc())).map((p) => p.key)).toContain("ARC");
    const log = await actions(project.id);
    expect(log.map((a) => a.action)).toEqual([
      "project.created",
      "project.archived",
      "project.unarchived",
    ]);
    expect(log.every((a) => a.actorType === "user")).toBe(true);
    expect(again.version).toBe(2);
  });

  it("checks the version on archive", async () => {
    await createProject(svc(), { key: "ARV", name: "Versioned" });
    await expectDomainError(
      archiveProject(svc(), "ARV", { expectedVersion: 9 }),
      "version_conflict",
    );
  });

  it("lists counts per status (archived tasks excluded) and the last activity", async () => {
    const project = await createProject(svc(), { key: "CNT", name: "Counts" });
    const todo = project.columns.find((c) => c.status === "todo")!;
    const done = project.columns.find((c) => c.status === "done")!;
    await testDb.db.insert(tasks).values([
      {
        projectId: project.id,
        number: 1,
        title: "a",
        status: "todo",
        columnId: todo.id,
        rank: "a0",
      },
      {
        projectId: project.id,
        number: 2,
        title: "b",
        status: "todo",
        columnId: todo.id,
        rank: "a1",
      },
      {
        projectId: project.id,
        number: 3,
        title: "c",
        status: "done",
        columnId: done.id,
        rank: "a0",
        completedAt: new Date(),
      },
      {
        projectId: project.id,
        number: 4,
        title: "d",
        status: "todo",
        columnId: todo.id,
        rank: "a2",
        archivedAt: new Date(),
      },
    ]);
    const summary = (await listProjects(svc())).find((p) => p.key === "CNT")!;
    expect(summary.counts).toEqual({ backlog: 0, todo: 2, in_progress: 0, review: 0, done: 1 });
    expect(summary.lastActivityAt).toBeInstanceOf(Date);
  });

  it("returns not_found for an unknown ref", async () => {
    await expectDomainError(getProject(svc(), "NOPE"), "not_found");
    await expectDomainError(archiveProject(svc(), "NOPE"), "not_found");
  });
});

describe("project keys", () => {
  it("reserves INBOX (cards in the Inbox are cited as INBOX-N)", async () => {
    await expectDomainError(
      createProject(svc(), { key: "inbox", name: "Inbox" }),
      "validation_failed",
    );
    const p = await createProject(svc(), { key: "NOTIN", name: "Not inbox" });
    await expectDomainError(updateProject(svc(), p.id, { key: "INBOX" }), "validation_failed");
  });

  it("a rename that fails on version leaves no alias behind", async () => {
    const p = await createProject(svc(), { key: "VERA", name: "Version" });
    await expectDomainError(
      updateProject(svc(), p.id, { key: "VERB" }, { expectedVersion: 7 }),
      "version_conflict",
    );
    await expectDomainError(getProject(svc(), "VERB"), "not_found");
    expect((await createProject(svc(), { key: "VERB", name: "Takes it" })).key).toBe("VERB");
  });
});
