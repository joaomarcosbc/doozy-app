import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import type { Actor } from "@/server/auth/actor";
import { editedAction } from "@/lib/suggestion-edit";
import { activity, suggestions } from "@/server/db/schema";
import { listProjectActivity, listTaskActivity } from "@/server/services/activity";
import { DomainError } from "@/server/services/errors";
import { createProject } from "@/server/services/projects";
import {
  acceptSuggestion,
  createSuggestions,
  dismissSuggestion,
  getSuggestion,
  listSuggestions,
  suggestionFingerprint,
} from "@/server/services/suggestions";
import { createTask, deleteTask, getTask, updateTask } from "@/server/services/tasks";

import { apiClient } from "../helpers/api";
import { setupTestDb } from "../helpers/db";
import { callTool, mcpClient } from "../helpers/mcp";
import { createAgentToken } from "@/server/services/tokens";

// T3.1 (RF-41, PRD 5.14): suggestions are made once, decided by João only, and accepting applies
// the action through the services as the system, citing the suggestion. No AI involved here:
// `createSuggestions` takes plain inputs (T3.2's rules will too).

const testDb = setupTestDb();
const JOAO: Actor = { type: "user", id: "u-joao", name: "João" };
const AGENT: Actor = { type: "agent", id: "t-1", name: "claude-code", scope: "write" };
const READER: Actor = { type: "agent", id: "t-2", name: "leitor", scope: "read" };
const svc = (actor: Actor = JOAO) => ({ db: testDb.db, actor });

let n = 0;
async function project() {
  const key = `SG${String.fromCharCode(65 + Math.floor(n / 26))}${String.fromCharCode(65 + (n++ % 26))}`;
  return createProject(svc(), { key, name: `Pomar ${key}` });
}

async function domainError(promise: Promise<unknown>) {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(DomainError);
  return error as DomainError;
}

const versionOf = async (taskId: string) => (await getTask(svc(), taskId)).version;

async function one(input: Parameters<typeof createSuggestions>[1][number]) {
  const { created } = await createSuggestions(svc(), [input]);
  expect(created).toHaveLength(1);
  return created[0];
}

describe("createSuggestions", () => {
  it("validates kind, action and refs", async () => {
    const p = await project();
    const card = await createTask(svc(), { project: p.id, title: "Podar" });
    const base = { origin: "brain_health" as const, project: p.key, rationale: "Por quê" };
    const bad = [
      { ...base, kind: "move_task" as const, action: { status: "done" } }, // no card
      { ...base, kind: "create_task" as const, action: { title: "" } },
      { ...base, kind: "create_task" as const, task: card.id, action: { title: "x" } },
      { ...base, kind: "split_task" as const, task: card.id, action: { tasks: [{ title: "1" }] } },
    ];
    for (const input of bad) {
      expect((await domainError(createSuggestions(svc(), [input]))).code).toBe("validation_failed");
    }
    const other = await project();
    const wrong = await domainError(
      createSuggestions(svc(), [
        {
          ...base,
          project: other.key,
          kind: "move_task",
          task: card.id,
          action: { status: "todo" },
        },
      ]),
    );
    expect(wrong.code).toBe("validation_failed");
    expect(
      (
        await domainError(
          createSuggestions(svc(), [
            { ...base, project: "NOPE", kind: "note", action: { text: "a" } },
          ]),
        )
      ).code,
    ).toBe("not_found");
    // All or nothing: one bad input saves none of the batch.
    await domainError(
      createSuggestions(svc(), [
        { ...base, kind: "note", action: { text: "boa" } },
        { ...base, kind: "note", action: { text: "" } },
      ]),
    );
    expect(await listSuggestions(svc(), { project: p.id, state: "all" })).toHaveLength(0);
  });

  it("a pending or dismissed suggestion isn't made again; an accepted one may be", async () => {
    const p = await project();
    const input = {
      kind: "create_task" as const,
      origin: "gap_analysis" as const,
      project: p.key,
      rationale: "Falta",
      action: { title: "Adubar  as  árvores", criteria: ["Adubo comprado"] },
    };
    const first = await createSuggestions(svc(), [input]);
    expect(first.created).toHaveLength(1);
    // Same proposal, other words for the rationale, other spacing and case: the same.
    const again = await createSuggestions(svc(), [
      {
        ...input,
        rationale: "Outro motivo",
        action: { title: "adubar as árvores", criteria: ["adubo comprado"] },
      },
    ]);
    expect(again).toMatchObject({ created: [], skipped: 1 });

    await dismissSuggestion(svc(), first.created[0].id);
    expect((await createSuggestions(svc(), [input])).skipped).toBe(1);
    // Another target is another suggestion.
    const other = await project();
    const elsewhere = await createSuggestions(svc(), [{ ...input, project: other.key }]);
    expect(elsewhere.created).toHaveLength(1);
    // Accepted, it may come back later (PRD 5.14: only dismissed ones never do)…
    await acceptSuggestion(svc(), elsewhere.created[0].id);
    const back = await createSuggestions(svc(), [{ ...input, project: other.key }]);
    expect(back.created).toHaveLength(1);
    // …once: while that one is pending, running again adds nothing.
    expect((await createSuggestions(svc(), [{ ...input, project: other.key }])).skipped).toBe(1);
  });

  it("fingerprints ignore key order and whitespace, not the kind or the target", () => {
    const a = suggestionFingerprint("note", { projectId: "p" }, { text: " Olá  mundo " });
    expect(suggestionFingerprint("note", { projectId: "p" }, { text: "olá mundo" })).toBe(a);
    expect(suggestionFingerprint("note", { projectId: "q" }, { text: "olá mundo" })).not.toBe(a);
    expect(
      suggestionFingerprint("create_task", { projectId: "p" }, { title: "a", priority: "high" }),
    ).toBe(
      suggestionFingerprint("create_task", { projectId: "p" }, { priority: "high", title: "a" }),
    );
    // Clearing a field (null) isn't leaving it alone (absent).
    expect(suggestionFingerprint("update_task", { taskId: "t" }, { dueDate: null })).not.toBe(
      suggestionFingerprint("update_task", { taskId: "t" }, {}),
    );
  });

  it("a read token can't create suggestions", async () => {
    const p = await project();
    const error = await domainError(
      createSuggestions(svc(READER), [
        {
          kind: "note",
          origin: "brain_health",
          project: p.key,
          rationale: "r",
          action: { text: "t" },
        },
      ]),
    );
    expect(error.code).toBe("forbidden");
  });
});

describe("acceptSuggestion", () => {
  it("create_task makes the card as the system, and its history cites the suggestion", async () => {
    const p = await project();
    const s = await one({
      kind: "create_task",
      origin: "gap_analysis",
      project: p.key,
      rationale: "Falta irrigação",
      action: {
        title: "Instalar irrigação",
        descriptionMd: "Gotejamento",
        priority: "high",
        criteria: ["Mangueira instalada", "Timer ligado"],
      },
    });
    const accepted = await acceptSuggestion(svc(), s.id);
    expect(accepted).toMatchObject({ state: "accepted", result: { tasks: [`${p.key}-1`] } });
    expect(accepted.resolvedAt).not.toBeNull();

    const card = await getTask(svc(), `${p.key}-1`);
    expect(card).toMatchObject({
      title: "Instalar irrigação",
      priority: "high",
      descriptionMd: "Gotejamento",
    });
    expect(card.checklist.map((i) => i.text)).toEqual(["Mangueira instalada", "Timer ligado"]);

    // The card's history: created and checklist by the system, each citing the suggestion.
    const history = await listTaskActivity(svc(), card.id);
    const byAction = new Map(history.items.map((i) => [i.action, i]));
    expect(byAction.get("task.created")).toMatchObject({
      actor: { type: "system" },
      suggestion: { id: s.id, kind: "create_task", origin: "gap_analysis" },
    });
    expect(byAction.get("checklist.added")?.suggestion?.id).toBe(s.id);
    expect(byAction.get("task.created")?.suggestion?.href).toBe(
      `/projects/${p.key}/suggestions?state=resolved#suggestion-${s.id}`,
    );
    // João's decision is in the project's history, citing it too.
    const feed = await listProjectActivity(svc(), p.id);
    expect(feed.items.find((i) => i.action === "suggestion.accepted")).toMatchObject({
      actor: { type: "user", name: "João" },
      suggestion: { id: s.id },
      diff: { kind: "create_task", edited: false, tasks: [`${p.key}-1`] },
    });
  });

  it("edit and accept applies João's version and marks it edited", async () => {
    const p = await project();
    const s = await one({
      kind: "create_task",
      origin: "next_task",
      project: p.key,
      rationale: "r",
      action: { title: "Colher maçãs" },
    });
    const done = await acceptSuggestion(svc(), s.id, {
      action: { title: "Colher maçãs e peras", criteria: ["Cestos prontos"] },
    });
    expect(done).toMatchObject({
      state: "edited",
      appliedAction: { title: "Colher maçãs e peras", criteria: ["Cestos prontos"] },
      action: { title: "Colher maçãs" },
    });
    expect((await getTask(svc(), `${p.key}-1`)).title).toBe("Colher maçãs e peras");
    // An "edit" that changes nothing is a plain accept.
    const s2 = await one({
      kind: "note",
      origin: "digest",
      project: p.key,
      rationale: "r",
      action: { text: "ok" },
    });
    expect((await acceptSuggestion(svc(), s2.id, { action: { text: "ok" } })).state).toBe(
      "accepted",
    );
    // Through the card's form: a create_task with no criteria, description or priority. The form
    // sends those fields blank; unchanged it's a plain accept, with a new title an edit.
    const form = { mode: "edit", descriptionMd: "", priority: "none", criteria: "" };
    const bare = { kind: "create_task", origin: "digest", project: p.key, rationale: "r" } as const;
    const s5 = await one({ ...bare, action: { title: "Capinar" } });
    expect(
      await acceptSuggestion(svc(), s5.id, {
        action: editedAction("create_task", s5.action, { ...form, title: "Capinar" }),
      }),
    ).toMatchObject({ state: "accepted", appliedAction: null });
    const s6 = await one({ ...bare, action: { title: "Roçar" } });
    const done6 = await acceptSuggestion(svc(), s6.id, {
      action: editedAction("create_task", s6.action, { ...form, title: "Roçar o pasto" }),
    });
    expect(done6).toMatchObject({ state: "edited", appliedAction: { title: "Roçar o pasto" } });
    expect((await getTask(svc(), (done6.result!.tasks as string[])[0])).title).toBe(
      "Roçar o pasto",
    );
    // A change of case is an edit too: what was applied is recorded.
    const s4 = await one({
      kind: "create_task",
      origin: "digest",
      project: p.key,
      rationale: "r",
      action: { title: "podar" },
    });
    expect(await acceptSuggestion(svc(), s4.id, { action: { title: "Podar" } })).toMatchObject({
      state: "edited",
      appliedAction: { title: "Podar" },
    });
    // An invalid edit is refused, and nothing changes.
    const s3 = await one({
      kind: "create_task",
      origin: "digest",
      project: p.key,
      rationale: "r",
      action: { title: "Regar" },
    });
    expect(
      (await domainError(acceptSuggestion(svc(), s3.id, { action: { title: "" } }))).code,
    ).toBe("validation_failed");
    expect((await getSuggestion(svc(), s3.id)).state).toBe("pending");
  });

  it("a card changed since the suggestion asks for confirmation (version)", async () => {
    const p = await project();
    const card = await createTask(svc(), { project: p.id, title: "Plantar" });
    const s = await one({
      kind: "update_task",
      origin: "review",
      task: card.id,
      rationale: "Prioridade",
      action: { priority: "urgent" },
    });
    expect(s.taskVersion).toBe(card.version);
    await updateTask(svc(), card.id, { descriptionMd: "mudou" });
    expect((await getSuggestion(svc(), s.id)).stale).toBe(true);

    const error = await domainError(acceptSuggestion(svc(), s.id));
    expect(error.details).toMatchObject({ reason: "suggestion_stale" });
    expect((await getTask(svc(), card.id)).priority).toBe("none");
    const seen = error.details.task_version as number;

    // The card changes again after João saw it: confirming that older version asks again.
    await updateTask(svc(), card.id, { descriptionMd: "mudou de novo" });
    const again = await domainError(acceptSuggestion(svc(), s.id, { taskVersion: seen }));
    expect(again.details).toMatchObject({ reason: "suggestion_stale", task_version: seen + 1 });

    await acceptSuggestion(svc(), s.id, { taskVersion: seen + 1 });
    expect((await getTask(svc(), card.id)).priority).toBe("urgent");
    const updated = (await listTaskActivity(svc(), card.id)).items.find(
      (i) => i.action === "task.updated" && i.suggestion,
    );
    // Same transaction as João's decision (same timestamp): find it, don't take the first.
    expect(updated).toMatchObject({
      action: "task.updated",
      actor: { type: "system" },
      suggestion: { id: s.id },
    });
  });

  it("deleting the card keeps the suggestion, which can then only be dismissed", async () => {
    const p = await project();
    const card = await createTask(svc(), { project: p.id, title: "Cercar" });
    const used = await one({
      kind: "add_criteria",
      origin: "review",
      task: card.id,
      rationale: "r",
      action: { criteria: ["Cerca pronta"] },
    });
    await acceptSuggestion(svc(), used.id);
    const left = await one({
      kind: "move_task",
      origin: "review",
      task: card.id,
      rationale: "r",
      action: { status: "done" },
    });
    await deleteTask(svc(), card.id);

    expect(await getSuggestion(svc(), used.id)).toMatchObject({ state: "accepted", taskId: null });
    const error = await domainError(acceptSuggestion(svc(), left.id));
    expect(error.details).toMatchObject({ reason: "suggestion_target_gone" });
    expect((await dismissSuggestion(svc(), left.id)).state).toBe("dismissed");
  });

  it("move_task, add_criteria, split_task and note", async () => {
    const p = await project();
    const card = await createTask(svc(), { project: p.id, title: "Colheita" });
    const move = await one({
      kind: "move_task",
      origin: "next_task",
      task: card.id,
      rationale: "r",
      action: { status: "in_progress" },
    });
    await acceptSuggestion(svc(), move.id);
    expect((await getTask(svc(), card.id)).status).toBe("in_progress");

    const crit = await one({
      kind: "add_criteria",
      origin: "split",
      task: card.id,
      rationale: "r",
      action: { criteria: ["Frutas pesadas"] },
    });
    await acceptSuggestion(svc(), crit.id, { taskVersion: await versionOf(card.id) });
    expect((await getTask(svc(), card.id)).checklist.map((i) => i.text)).toEqual([
      "Frutas pesadas",
    ]);

    const split = await one({
      kind: "split_task",
      origin: "split",
      task: card.id,
      rationale: "Grande demais",
      action: { tasks: [{ title: "Colher" }, { title: "Lavar", criteria: ["Água limpa"] }] },
    });
    const done = await acceptSuggestion(svc(), split.id, {
      taskVersion: await versionOf(card.id),
    });
    expect(done.result).toEqual({ tasks: [`${p.key}-2`, `${p.key}-3`] });
    const part = await getTask(svc(), `${p.key}-3`);
    expect(part.descriptionMd).toBe(`Parte de ${p.key}-1.`);
    expect(part.checklist.map((i) => i.text)).toEqual(["Água limpa"]);

    const note = await one({
      kind: "note",
      origin: "brain_health",
      project: p.key,
      rationale: "r",
      action: { text: "Só para saber" },
    });
    const before = (await listProjectActivity(svc(), p.id)).items.length;
    expect((await acceptSuggestion(svc(), note.id)).state).toBe("accepted");
    // A note applies nothing: only João's decision is recorded.
    expect((await listProjectActivity(svc(), p.id)).items.length).toBe(before + 1);
  });

  it("an Inbox suggestion creates an Inbox card", async () => {
    const s = await one({
      kind: "create_task",
      origin: "digest",
      rationale: "r",
      action: { title: "Comprar sementes", status: "todo" },
    });
    const done = await acceptSuggestion(svc(), s.id);
    const ref = (done.result?.tasks as string[])[0];
    expect(ref).toMatch(/^INBOX-\d+$/);
    expect((await getTask(svc(), ref)).projectId).toBeNull();
  });

  it("only João decides; a resolved suggestion can't be resolved again", async () => {
    const p = await project();
    const s = await one({
      kind: "create_task",
      origin: "digest",
      project: p.key,
      rationale: "r",
      action: { title: "Cercar" },
    });
    expect((await domainError(acceptSuggestion(svc(AGENT), s.id))).code).toBe("forbidden");
    expect((await domainError(dismissSuggestion(svc(AGENT), s.id))).code).toBe("forbidden");

    const dismissed = await dismissSuggestion(svc(), s.id);
    expect(dismissed.state).toBe("dismissed");
    expect((await domainError(acceptSuggestion(svc(), s.id))).details.reason).toBe(
      "suggestion_resolved",
    );
    expect((await domainError(dismissSuggestion(svc(), s.id))).details.reason).toBe(
      "suggestion_resolved",
    );
    expect((await domainError(acceptSuggestion(svc(), "nope"))).code).toBe("not_found");
    // Nothing was created.
    expect(await listSuggestions(svc(), { project: p.id, state: "resolved" })).toHaveLength(1);
    const rows = await testDb.db.select().from(activity).where(eq(activity.suggestionId, s.id));
    expect(rows.map((r) => r.action)).toEqual(["suggestion.dismissed"]);
  });

  it("if applying fails, nothing changes (one transaction)", async () => {
    const p = await project();
    const card = await createTask(svc(), { project: p.id, title: "Do plano" });
    const s = await one({
      kind: "update_task",
      origin: "review",
      task: card.id,
      rationale: "r",
      action: { blocked: true },
    });
    // Blocking needs a reason: the task service refuses.
    expect((await domainError(acceptSuggestion(svc(), s.id))).code).toBe("validation_failed");
    const [row] = await testDb.db.select().from(suggestions).where(eq(suggestions.id, s.id));
    expect(row.state).toBe("pending");
    expect((await getTask(svc(), card.id)).blocked).toBe(false);
  });
});

describe("API and MCP (read-only)", () => {
  it("GET /suggestions and list_suggestions list them", async () => {
    const p = await project();
    await one({
      kind: "note",
      origin: "brain_health",
      project: p.key,
      rationale: "Olhe o brain",
      action: { text: "ADR antigo" },
    });
    const { value } = await createAgentToken(svc(), { name: "leitor-api", scope: "read" });
    const api = apiClient(() => testDb.db);
    const res = await api.call("GET", `/suggestions?project=${p.key}`, { token: value });
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0]).toMatchObject({
      kind: "note",
      origin: "brain_health",
      state: "pending",
      project: { key: p.key },
      action: { text: "ADR antigo" },
      stale: false,
    });

    const client = await mcpClient(() => testDb.db, value);
    const listed = await callTool(client, "list_suggestions", { project: p.key });
    expect(listed.isError).toBe(false);
    expect(listed.text).toBe(`1 suggestion:\n${p.key} [note, brain_health, pending] Olhe o brain`);
  });
});
