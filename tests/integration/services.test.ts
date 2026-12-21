import { and, count, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import type { Actor } from "@/server/auth/actor";
import { activity, projectKeyAliases, projects } from "@/server/db/schema";
import { withTransaction, type ServiceContext } from "@/server/services/context";
import { DomainError } from "@/server/services/errors";
import { createProject, getProject, updateProject } from "@/server/services/projects";

import { setupTestDb } from "../helpers/db";

const testDb = setupTestDb();
const JOAO: Actor = { type: "user", id: "u-joao", name: "João" };
const AGENT: Actor = { type: "agent", id: "t-1", name: "Claude Code — notebook", scope: "write" };
const svc = (actor: Actor = JOAO): ServiceContext => ({ db: testDb.db, actor });

async function activityCount() {
  const [{ n }] = await testDb.db.select({ n: count() }).from(activity);
  return n;
}

async function expectDomainError(promise: Promise<unknown>, code: string) {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(DomainError);
  expect((error as DomainError).code).toBe(code);
  return error as DomainError;
}

describe("withTransaction", () => {
  it("commits the change and its activity together", async () => {
    const project = await createProject(svc(), { key: "TXA", name: "Tx A" });
    const rows = await testDb.db.select().from(activity).where(eq(activity.entityId, project.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: "project.created",
      actorType: "user",
      actorId: "u-joao",
      actorName: "João",
      projectId: project.id,
    });
  });

  it("keeps neither the change nor the activity when the action fails", async () => {
    const before = await activityCount();
    await expect(
      withTransaction(svc(), async ({ tx, record }) => {
        await tx.insert(projects).values({ key: "TXB", name: "Tx B" });
        await record({ action: "project.created", entityType: "project" });
        throw new Error("boom after writing");
      }),
    ).rejects.toThrow("boom after writing");
    expect(await testDb.db.select().from(projects).where(eq(projects.key, "TXB"))).toHaveLength(0);
    expect(await activityCount()).toBe(before);
  });

  it("rolls back when the database refuses the change (duplicate key)", async () => {
    await createProject(svc(), { key: "DUPK", name: "First" });
    const before = await activityCount();
    const error = await expectDomainError(
      createProject(svc(), { key: "dupk", name: "Second" }),
      "conflict",
    );
    expect(error.details).toMatchObject({ field: "key", key: "DUPK" });
    expect(await activityCount()).toBe(before);
  });
});

describe("nested services", () => {
  it("share the outer transaction: an outer failure rolls back the inner service too", async () => {
    const before = await activityCount();
    await expect(
      withTransaction(svc(), async ({ svc: inner }) => {
        await createProject(inner, { key: "NEST", name: "Nested" });
        throw new Error("outer fails after the inner service");
      }),
    ).rejects.toThrow("outer fails");
    expect(await testDb.db.select().from(projects).where(eq(projects.key, "NEST"))).toHaveLength(0);
    expect(await activityCount()).toBe(before);
  });

  it("don't deadlock when the outer transaction already holds the row", async () => {
    await createProject(svc(), { key: "LOCK", name: "Start" });
    const result = await withTransaction(svc(), async ({ tx, svc: inner }) => {
      await tx.select().from(projects).where(eq(projects.key, "LOCK")).for("update");
      return updateProject(inner, "LOCK", { name: "Inner" });
    });
    expect(result.name).toBe("Inner");
  });
});

describe("projects service", () => {
  it("creates the default board and resolves by key, old key and id", async () => {
    const project = await createProject(svc(AGENT), { key: "BRD", name: "Board" });
    expect(project.columns.map((c) => c.status)).toEqual([
      "backlog",
      "todo",
      "in_progress",
      "review",
      "done",
    ]);
    expect((await getProject(svc(), "brd")).id).toBe(project.id);
    expect((await getProject(svc(), project.id)).columns).toHaveLength(5);

    // An old key (as left by a rename in T1.1) still resolves and can't be taken by a new project.
    await testDb.db.insert(projectKeyAliases).values({ key: "OLDB", projectId: project.id });
    expect((await getProject(svc(), "OLDB")).id).toBe(project.id);
    const beforeThief = await activityCount();
    await expectDomainError(createProject(svc(), { key: "OLDB", name: "Thief" }), "conflict");
    // The projects row was inserted before the alias insert failed: all of it rolled back.
    expect(await testDb.db.select().from(projects).where(eq(projects.name, "Thief"))).toHaveLength(
      0,
    );
    expect(await activityCount()).toBe(beforeThief);

    const [entry] = await testDb.db
      .select()
      .from(activity)
      .where(eq(activity.entityId, project.id));
    expect(entry).toMatchObject({ actorType: "agent", actorName: "Claude Code — notebook" });
  });

  it("validates input", async () => {
    const error = await expectDomainError(
      createProject(svc(), { key: "x1", name: "" }),
      "validation_failed",
    );
    const paths = (error.details.issues as Array<{ path: string }>).map((i) => i.path);
    expect(paths).toEqual(expect.arrayContaining(["key", "name"]));
    await expectDomainError(getProject(svc(), "NOPE"), "not_found");
  });

  it("bumps version on update and records before → after", async () => {
    const project = await createProject(svc(), { key: "VER", name: "Old" });
    const updated = await updateProject(svc(), "VER", { name: "New" }, { expectedVersion: 1 });
    expect(updated.version).toBe(2);
    const [entry] = await testDb.db
      .select()
      .from(activity)
      .where(and(eq(activity.action, "project.updated"), eq(activity.projectId, project.id)));
    expect(entry.diff).toEqual({ name: { from: "Old", to: "New" } });
    expect(entry.projectId).toBe(project.id);
  });

  it("returns the current state on version_conflict and changes nothing", async () => {
    await createProject(svc(), { key: "CONF", name: "Start" });
    await updateProject(svc(AGENT), "CONF", { name: "Agent edit" }); // version 1 → 2
    const before = await activityCount();

    const error = await expectDomainError(
      updateProject(svc(), "CONF", { name: "Stale edit" }, { expectedVersion: 1 }),
      "version_conflict",
    );
    expect(error.details).toMatchObject({
      entity: "project",
      expected_version: 1,
      current: { key: "CONF", name: "Agent edit", version: 2 },
    });
    expect((await getProject(svc(), "CONF")).name).toBe("Agent edit");
    expect(await activityCount()).toBe(before);
  });

  it("doesn't bump the version or record anything for a no-op update", async () => {
    await createProject(svc(), { key: "NOOP", name: "Same" });
    const before = await activityCount();
    const result = await updateProject(svc(), "NOOP", { name: "Same" }, { expectedVersion: 1 });
    expect(result.version).toBe(1);
    expect(await activityCount()).toBe(before);
    await expectDomainError(
      updateProject(svc(), "NOOP", { name: "X" }, { expectedVersion: Number.NaN }),
      "validation_failed",
    );
  });

  it("serializes concurrent updates with the same expected version", async () => {
    await createProject(svc(), { key: "RACE", name: "Start" });
    const results = await Promise.allSettled([
      updateProject(svc(), "RACE", { name: "A" }, { expectedVersion: 1 }),
      updateProject(svc(), "RACE", { name: "B" }, { expectedVersion: 1 }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect((rejected.reason as DomainError).code).toBe("version_conflict");
    expect((await getProject(svc(), "RACE")).version).toBe(2);
  });
});
