import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import type { Actor } from "@/server/auth/actor";
import { activity, projects, tasks } from "@/server/db/schema";
import type { ServiceContext } from "@/server/services/context";
import { DomainError } from "@/server/services/errors";
import { archiveProject, createProject } from "@/server/services/projects";
import {
  archiveTask,
  createTask,
  getTask,
  listInbox,
  triageTask,
  triageTasks,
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

const inboxRef = (t: { inboxNumber: number | null }) => `INBOX-${t.inboxNumber}`;

describe("triage", () => {
  it("gives the next KEY-N, moves to the end of backlog and records the Inbox origin", async () => {
    const project = await createProject(svc(), { key: "TRI", name: "Triagem" });
    await createTask(svc(), { project: "TRI", title: "já no quadro" });
    const loose = await createTask(svc(), { title: "ideia solta", priority: "high" });
    expect(loose).toMatchObject({ projectId: null, number: null, status: "backlog" });

    const triaged = await triageTask(svc(), inboxRef(loose), { project: "tri" });
    const backlog = project.columns.find((c) => c.status === "backlog")!;
    expect(triaged).toMatchObject({
      projectId: project.id,
      number: 2,
      inboxNumber: null,
      status: "backlog",
      columnId: backlog.id,
      priority: "high",
      version: loose.version + 1,
    });
    expect((await getTask(svc(), "TRI-2")).title).toBe("ideia solta");
    await expectDomainError(getTask(svc(), inboxRef(loose)), "not_found");
    const first = await getTask(svc(), "TRI-1");
    expect(first.rank! < triaged.rank!).toBe(true); // at the end

    const [entry] = await testDb.db
      .select()
      .from(activity)
      .where(and(eq(activity.taskId, loose.id), eq(activity.action, "task.triaged")));
    expect(entry.diff).toEqual({
      ref: { from: inboxRef(loose), to: "TRI-2" },
      project: { from: null, to: "TRI" },
      status: { from: "backlog", to: "backlog" },
    });
    expect(entry.projectId).toBe(project.id);
  });

  it("refuses a card already in a project, an archived project, a stale version and read tokens", async () => {
    await createProject(svc(), { key: "TRB", name: "B" });
    const inProject = await createTask(svc(), { project: "TRB", title: "x" });
    await expectDomainError(triageTask(svc(), inProject.id, { project: "TRB" }), "conflict");

    const loose = await createTask(svc(), { title: "y" });
    await expectDomainError(triageTask(svc(), loose.id, { project: "NOPE" }), "not_found");
    await expectDomainError(
      triageTask(svc(), loose.id, { project: "TRB" }, { expectedVersion: loose.version + 5 }),
      "version_conflict",
    );
    await expectDomainError(triageTask(svc(READER), loose.id, { project: "TRB" }), "forbidden");

    await createProject(svc(), { key: "TRC", name: "C" });
    await archiveProject(svc(), "TRC");
    const error = await expectDomainError(
      triageTask(svc(), loose.id, { project: "TRC" }),
      "conflict",
    );
    expect(error.details.reason).toBe("project_archived");
    expect((await getTask(svc(), loose.id)).projectId).toBeNull();
    // Nor can a card be created there.
    await expectDomainError(createTask(svc(), { project: "TRC", title: "z" }), "conflict");
    // An archived Inbox card isn't triaged (it isn't in the list either).
    await archiveTask(svc(), loose.id);
    const archivedError = await expectDomainError(
      triageTask(svc(), loose.id, { project: "TRB" }),
      "conflict",
    );
    expect(archivedError.details.reason).toBe("task_archived");
  });

  it("triages in batch, numbered in Inbox order, all or nothing", async () => {
    await createProject(svc(), { key: "TRD", name: "D" });
    const a = await createTask(svc(), { title: "a" });
    const b = await createTask(svc(), { title: "b" });
    const c = await createTask(svc(), { title: "c" });
    // Given out of order, and one twice.
    const done = await triageTasks(svc(), {
      tasks: [c.id, inboxRef(a), b.id, a.id],
      project: "TRD",
    });
    expect(done.map((t) => [t.title, t.number])).toEqual([
      ["a", 1],
      ["b", 2],
      ["c", 3],
    ]);

    const d = await createTask(svc(), { title: "d" });
    await createProject(svc(), { key: "TRE", name: "E" });
    // `a` isn't in the Inbox anymore: nothing is triaged, no number is used.
    await expectDomainError(
      triageTasks(svc(), { tasks: [d.id, a.id], project: "TRE" }),
      "conflict",
    );
    expect((await getTask(svc(), d.id)).projectId).toBeNull();
    expect((await triageTask(svc(), d.id, { project: "TRE" })).number).toBe(1);
  });

  it("concurrent creates and triages into a project never share a number", async () => {
    await createProject(svc(), { key: "TRF", name: "F" });
    const loose = await Promise.all(
      Array.from({ length: 5 }, (_, i) => createTask(svc(), { title: `solto ${i}` })),
    );
    await Promise.all([
      ...loose.map((t) => triageTask(svc(), t.id, { project: "TRF" })),
      ...Array.from({ length: 5 }, (_, i) => createTask(svc(), { project: "TRF", title: `n${i}` })),
    ]);
    const rows = await testDb.db
      .select({ number: tasks.number, rank: tasks.rank })
      .from(tasks)
      .innerJoin(projects, eq(tasks.projectId, projects.id))
      .where(eq(projects.key, "TRF"));
    expect(rows.map((r) => r.number).sort((x, y) => x! - y!)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
    ]);
    expect(new Set(rows.map((r) => r.rank)).size).toBe(10);
  });

  it("lists the Inbox oldest first, without triaged or archived cards", async () => {
    await createProject(svc(), { key: "TRG", name: "G" });
    const keep = await createTask(svc(), { title: "fica na inbox" });
    const gone = await createTask(svc(), { title: "vai para o projeto" });
    const archived = await createTask(svc(), { title: "arquivado" });
    await triageTask(svc(), gone.id, { project: "TRG" });
    await archiveTask(svc(), archived.id);
    const inbox = await listInbox(svc());
    const ids = inbox.map((i) => i.id);
    expect(ids).toContain(keep.id);
    expect(ids).not.toContain(gone.id);
    expect(ids).not.toContain(archived.id);
    expect(inbox.find((i) => i.id === keep.id)?.ref).toBe(inboxRef(keep));
    const numbers = inbox.map((i) => i.inboxNumber!);
    expect(numbers).toEqual([...numbers].sort((x, y) => x - y));
  });
});
