import { describe, expect, it } from "vitest";

import { describeActivity } from "@/lib/activity";
import type { Actor } from "@/server/auth/actor";
import { listProjectActivity, listTaskActivity } from "@/server/services/activity";
import {
  createColumn,
  deleteColumn,
  reorderColumns,
  updateColumn,
} from "@/server/services/columns";
import { addComment, deleteComment, listComments, updateComment } from "@/server/services/comments";
import type { ServiceContext } from "@/server/services/context";
import { DomainError } from "@/server/services/errors";
import {
  archiveProject,
  createProject,
  getProject,
  unarchiveProject,
  updateProject,
} from "@/server/services/projects";
import {
  addChecklistItem,
  archiveTask,
  createTask,
  deleteTask,
  moveTask,
  removeChecklistItem,
  reorderChecklist,
  triageTask,
  triageTasks,
  unarchiveTask,
  updateChecklistItem,
  updateTask,
} from "@/server/services/tasks";

import { setupTestDb } from "../helpers/db";

const testDb = setupTestDb();
const JOAO: Actor = { type: "user", id: "u-joao", name: "João" };
const ORCA: Actor = { type: "agent", id: "t-orca", name: "orca", scope: "write" };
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

describe("comments (RF-09)", () => {
  it("João and agents comment; each edits and deletes only their own", async () => {
    await createProject(svc(), { key: "CMA", name: "Comentários" });
    const task = await createTask(svc(), { project: "CMA", title: "com conversa" });

    const mine = await addComment(svc(), "CMA-1", { bodyMd: "**primeiro**" });
    const theirs = await addComment(svc(ORCA), task.id, { bodyMd: "feito pelo agente" });
    expect(mine).toMatchObject({ actorType: "user", actorName: "João", editedAt: null });
    expect(theirs).toMatchObject({ actorType: "agent", actorId: "t-orca", actorName: "orca" });

    const seen = await listComments(svc(), "CMA-1");
    expect(seen.map((c) => [c.bodyMd, c.mine])).toEqual([
      ["**primeiro**", true],
      ["feito pelo agente", false],
    ]);
    expect((await listComments(svc(ORCA), "CMA-1")).map((c) => c.mine)).toEqual([false, true]);

    // Not the author: forbidden, whoever asks.
    await expectDomainError(updateComment(svc(), theirs.id, { bodyMd: "x" }), "forbidden");
    await expectDomainError(deleteComment(svc(ORCA), mine.id), "forbidden");
    // A read token can't comment at all.
    await expectDomainError(addComment(svc(READER), "CMA-1", { bodyMd: "oi" }), "forbidden");

    const edited = await updateComment(
      svc(ORCA),
      theirs.id,
      { bodyMd: "corrigido" },
      {
        expectedVersion: theirs.version,
      },
    );
    expect(edited).toMatchObject({ bodyMd: "corrigido", version: theirs.version + 1 });
    expect(edited.editedAt).not.toBeNull();
    // Same text: no change, version kept.
    const same = await updateComment(svc(ORCA), theirs.id, { bodyMd: "corrigido" });
    expect(same.version).toBe(edited.version);
    await expectDomainError(
      updateComment(svc(ORCA), theirs.id, { bodyMd: "de novo" }, { expectedVersion: 1 }),
      "version_conflict",
    );

    await deleteComment(svc(), mine.id, { expectedVersion: mine.version });
    expect((await listComments(svc(), "CMA-1")).map((c) => c.bodyMd)).toEqual(["corrigido"]);

    const { items } = await listTaskActivity(svc(), "CMA-1");
    const comments = items.filter((i) => i.entityType === "comment").reverse();
    expect(comments.map((i) => [i.action, i.actor.name])).toEqual([
      ["comment.added", "João"],
      ["comment.added", "orca"],
      ["comment.updated", "orca"],
      ["comment.deleted", "João"],
    ]);
    expect(comments[2].diff).toEqual({ body: { from: "feito pelo agente", to: "corrigido" } });
    // A deleted comment's text leaves the history too; the entries stay.
    expect(comments[0].diff).toBeNull();
    expect(comments[3].diff).toBeNull();
    expect(describeActivity(comments[0]).summary).toBe("comentou");
  });

  it("rejects empty bodies and missing cards or comments", async () => {
    await createProject(svc(), { key: "CMB", name: "Erros" });
    await createTask(svc(), { project: "CMB", title: "t" });
    await expectDomainError(addComment(svc(), "CMB-1", { bodyMd: "   " }), "validation_failed");
    await expectDomainError(addComment(svc(), "CMB-9", { bodyMd: "oi" }), "not_found");
    await expectDomainError(
      updateComment(svc(), "00000000-0000-4000-8000-000000000000", { bodyMd: "oi" }),
      "not_found",
    );
    await expectDomainError(deleteComment(svc(), "nao-e-uuid"), "not_found");
  });

  it("commenting while the card is deleted never deadlocks", async () => {
    await createProject(svc(), { key: "CMC", name: "Corrida" });
    for (let i = 0; i < 15; i++) {
      const task = await createTask(svc(), { project: "CMC", title: `t${i}` });
      const c = await addComment(svc(ORCA), task.id, { bodyMd: "antes" });
      const results = await Promise.allSettled([
        updateComment(svc(ORCA), c.id, { bodyMd: "durante" }),
        deleteTask(svc(), task.id),
        addComment(svc(ORCA), task.id, { bodyMd: "junto" }),
      ]);
      // Each one either happened or found the card gone: a domain error, never a deadlock.
      for (const r of results) {
        if (r.status === "rejected") expect(r.reason).toBeInstanceOf(DomainError);
      }
      expect(results[1].status).toBe("fulfilled");
    }
  });
});

describe("history (RF-15)", () => {
  it("every T1.1–T1.5 action shows up with its actor and reads in PT-BR", async () => {
    const agent = svc(ORCA);
    const project = await createProject(agent, { key: "HSA", name: "Histórico" });
    await updateProject(agent, "HSA", { name: "Histórico 2", description: "sobre" });
    const extra = await createColumn(agent, "HSA", { name: "Extra", status: "review" });
    await updateColumn(agent, extra.id, { name: "Extra 2" });
    const columns = (await getProject(agent, "HSA")).columns;
    await reorderColumns(agent, "HSA", { columnIds: [...columns.map((c) => c.id)].reverse() });
    await deleteColumn(agent, extra.id);

    await createTask(agent, { project: "HSA", title: "card" });
    await updateTask(agent, "HSA-1", {
      title: "card 2",
      priority: "high",
      dueDate: "2027-01-15",
      descriptionMd: "texto",
      labels: ["bug"],
      blocked: true,
      blockedReason: "esperando",
    });
    const doing = columns.find((c) => c.status === "in_progress")!;
    await moveTask(agent, "HSA-1", { columnId: doing.id });
    const item = await addChecklistItem(agent, "HSA-1", { text: "um" });
    const second = await addChecklistItem(agent, "HSA-1", { text: "dois" });
    await updateChecklistItem(agent, item.id, { done: true });
    await reorderChecklist(agent, "HSA-1", { itemIds: [second.id, item.id] });
    await removeChecklistItem(agent, second.id);
    await archiveTask(agent, "HSA-1");
    await unarchiveTask(agent, "HSA-1");

    const captured = await createTask(agent, { title: "da inbox" });
    await triageTask(agent, captured.id, { project: "HSA" });
    await createTask(agent, { project: "HSA", title: "some" });
    await deleteTask(agent, "HSA-3");
    await archiveProject(agent, "HSA");
    await unarchiveProject(agent, "HSA");

    const { items } = await listProjectActivity(svc(), project.id, { limit: 100 });
    const actions = items.map((i) => i.action).reverse();
    expect(actions).toEqual([
      "project.created",
      "project.updated",
      "column.created",
      "column.updated",
      "column.reordered",
      "column.deleted",
      "task.created",
      "task.updated",
      "task.moved",
      "checklist.added",
      "checklist.added",
      "checklist.updated",
      "checklist.reordered",
      "checklist.removed",
      "task.archived",
      "task.unarchived",
      "task.created", // in the Inbox, then triaged into the project
      "task.triaged",
      "task.created",
      "task.deleted",
      "project.archived",
      "project.unarchived",
    ]);
    for (const item of items) {
      expect(item.actor).toEqual({ type: "agent", id: "t-orca", name: "orca" });
      // A known action, described in words rather than echoed.
      expect(describeActivity(item).summary).not.toBe(item.action);
    }

    // The card's own history: before → after for every edited field.
    const card = await listTaskActivity(svc(), "HSA-1");
    const edit = card.items.find((i) => i.action === "task.updated")!;
    expect(describeActivity(edit, "2026-12-21").changes).toEqual([
      { field: "título", from: "card", to: "card 2" },
      { field: "prioridade", from: "Nenhuma", to: "Alta" },
      { field: "prazo", from: "sem prazo", to: "15 de jan. de 2027" },
      { field: "bloqueado", from: "não", to: "sim" },
      { field: "motivo do bloqueio", from: "vazio", to: "esperando" },
      { field: "etiquetas", from: "nenhuma", to: "bug" },
      { field: "descrição", from: "vazio", to: "texto", long: true },
    ]);
    const move = card.items.find((i) => i.action === "task.moved")!;
    expect(describeActivity(move)).toEqual({
      summary: "moveu de Backlog para Fazendo",
      changes: [{ field: "status", from: "Backlog", to: "Fazendo" }],
    });
    expect(card.items.every((i) => i.task?.ref === "HSA-1")).toBe(true);

    // The deleted card is still named in the project's feed.
    const deleted = items.find((i) => i.action === "task.deleted")!;
    expect(deleted.task).toMatchObject({ ref: "HSA-3", href: null });
  });

  it("a triaged card keeps its Inbox history, with each actor", async () => {
    await createProject(svc(), { key: "HSB", name: "Triagem" });
    const captured = await createTask(svc(), { title: "ideia" });
    await updateTask(svc(ORCA), captured.id, { priority: "low" });
    await triageTask(svc(), captured.id, { project: "HSB" });
    const { items } = await listTaskActivity(svc(), "HSB-1");
    expect(items.map((i) => [i.action, i.actor.name]).reverse()).toEqual([
      ["task.created", "João"],
      ["task.updated", "orca"],
      ["task.triaged", "João"],
    ]);
    expect(describeActivity(items[0])).toEqual({
      summary: `triou: INBOX-${captured.inboxNumber} virou HSB-1`,
      changes: [{ field: "projeto", from: "vazio", to: "HSB" }],
    });
    // The Inbox part of its story moves to the project's feed with it.
    const feed = await listProjectActivity(svc(), "HSB");
    expect(feed.items.map((i) => i.action).reverse()).toEqual([
      "project.created",
      "task.created",
      "task.updated",
      "task.triaged",
    ]);
  });

  it("pages newest first with a cursor, without gaps or repeats", async () => {
    await createProject(svc(), { key: "HSC", name: "Páginas" });
    for (let i = 0; i < 6; i++) await createTask(svc(), { project: "HSC", title: `c${i}` });
    const all = (await listProjectActivity(svc(), "HSC", { limit: 100 })).items.map((i) => i.id);
    expect(all).toHaveLength(7);

    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await listProjectActivity(svc(), "HSC", { limit: 3, cursor });
      seen.push(...page.items.map((i) => i.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(seen).toEqual(all);

    await expectDomainError(
      listProjectActivity(svc(), "HSC", { cursor: "lixo" }),
      "validation_failed",
    );
    const impossible = Buffer.from(
      "2026-13-45T99:99:99.000000Z|00000000-0000-4000-8000-000000000000",
    ).toString("base64url");
    await expectDomainError(
      listProjectActivity(svc(), "HSC", { cursor: impossible }),
      "validation_failed",
    );
    await expectDomainError(listProjectActivity(svc(), "NOPE"), "not_found");
  });

  it("pages entries written in one transaction (same timestamp) without gaps or repeats", async () => {
    await createProject(svc(), { key: "HSD", name: "Lote" });
    const inbox = [];
    for (let i = 0; i < 7; i++) inbox.push(await createTask(svc(), { title: `lote ${i}` }));
    await triageTasks(svc(), { tasks: inbox.map((t) => t.id), project: "HSD" });
    const all = (await listProjectActivity(svc(), "HSD", { limit: 100 })).items;
    const triaged = all.filter((i) => i.action === "task.triaged");
    expect(triaged).toHaveLength(7);
    expect(new Set(triaged.map((i) => new Date(i.createdAt).getTime())).size).toBe(1);

    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await listProjectActivity(svc(), "HSD", { limit: 2, cursor });
      seen.push(...page.items.map((i) => i.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(seen).toEqual(all.map((i) => i.id));
  });
});
