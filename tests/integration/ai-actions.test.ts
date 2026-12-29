import { and, asc, eq, inArray, ne } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";

import { SUGGESTION_ACTIONS } from "@/lib/schemas/suggestion";
import type { Actor } from "@/server/auth/actor";
import type { AiRequest } from "@/server/ai/client";
import { fakeAiClient } from "@/server/ai/fake";
import {
  activity,
  aiRuns,
  checklistItems,
  comments,
  projects,
  suggestions,
  tasks,
} from "@/server/db/schema";
import type { AiRuntime } from "@/server/services/ai";
import {
  aiActionsBlock,
  CARD_LIMITS,
  cardAiActionsBlock,
  NEXT_TASK_CANDIDATES,
  suggestCriteria,
  suggestNextTask,
  suggestSplit,
} from "@/server/services/ai-actions";
import { DomainError } from "@/server/services/errors";
import { importPlan } from "@/server/services/plan-import";
import { archiveProject, createProject, setProjectAiEnabled } from "@/server/services/projects";
import { addDependency } from "@/server/services/dependencies";
import {
  acceptSuggestion,
  createSuggestions,
  dismissSuggestion,
} from "@/server/services/suggestions";
import {
  addChecklistItem,
  archiveTask,
  createTask,
  getTask,
  updateTask,
} from "@/server/services/tasks";
import { createAgentToken } from "@/server/services/tokens";

import { apiClient } from "../helpers/api";
import { setupTestDb } from "../helpers/db";
import { callTool, mcpClient } from "../helpers/mcp";

// T3.5 (RF-46, RF-47): next task, split and criteria. Every model call goes to a fake client
// that records the request; nothing reaches the network. Synthetic content only.

const testDb = setupTestDb();
const db = () => testDb.db;
const JOAO: Actor = { type: "user", id: "u-joao", name: "João" };
const READER: Actor = { type: "agent", id: "t-read", name: "leitor", scope: "read" };
const svc = (actor: Actor = JOAO) => ({ db: testDb.db, actor });

const PLAN = `# Plano

## FASE 0 — Base

### T0.1 — Preparar o canteiro
**Depende de:** —
**Prompt:**
> Meça e limpe o canteiro PROMPTCANTEIRO.

**Critérios de aceite:**
- [ ] Canteiro medido

### T0.2 — Comprar sementes
**Depende de:** T0.1
**Prompt:**
> Compre as sementes.

**Critérios de aceite:**
- [ ] Sementes compradas

### T0.3 — Escolher a irrigação
**Depende de:** —
**Prompt:**
> Escolha entre gotejamento e aspersão.

> ⚠️ **PENDÊNCIA:** qual a vazão? P1.

## FASE 1 — Plantio

### T1.1 — Plantar as mudas
**Depende de:** —
**Prompt:**
> Plante as mudas em fileiras PROMPTMUDAS.
`;

const QUESTIONS = `| # | Pergunta | Quem | Resposta |
|---|---|---|---|
| P1 | Qual a vazão da torneira? | J | |
`;

const runtime = (client: AiRuntime["client"], budgetUsd = 10): AiRuntime => ({
  client,
  model: "claude-opus-5-5",
  budgetUsd,
});

let n = 0;
/** A project with the synthetic plan, AI on unless asked otherwise, and a manual card. */
async function gardenProject(options: { ai?: boolean } = {}) {
  const key = `IA${String.fromCharCode(65 + Math.floor(n / 26))}${String.fromCharCode(65 + (n++ % 26))}`;
  const project = await createProject(svc(), { key, name: `Horta ${key}` });
  await importPlan(svc(), project.id, {
    markdown: PLAN,
    source: "upload",
    questions: { markdown: QUESTIONS },
  });
  if (options.ai !== false) await setProjectAiEnabled(svc(), project.id, true);
  const manual = await createTask(svc(), {
    project: project.id,
    title: "Consertar a cerca",
    descriptionMd: "A cerca do lado norte caiu DESCCERCA.",
  });
  await addChecklistItem(svc(), manual.id, { text: "Comprar arame" });
  const ref = async (planRef: string) => {
    const [t] = await testDb.db
      .select({ number: tasks.number })
      .from(tasks)
      .where(and(eq(tasks.projectId, project.id), eq(tasks.planRef, planRef)));
    return `${key}-${t.number}`;
  };
  return { project, key, manual, manualRef: `${key}-${manual.number}`, ref };
}

/** What the model was asked: the text after the context. */
const questionOf = (request: AiRequest) =>
  (request.messages[0].content as Array<{ text: string }>).map((b) => b.text).join("\n\n");

async function domainError(promise: Promise<unknown>) {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(DomainError);
  return error as DomainError;
}

/** Everything a suggestion could change, before it is accepted. */
async function snapshot(projectId: string) {
  const cards = await testDb.db
    .select()
    .from(tasks)
    .where(eq(tasks.projectId, projectId))
    .orderBy(asc(tasks.number));
  const ids = cards.map((c) => c.id);
  return {
    cards,
    checklist: await testDb.db
      .select()
      .from(checklistItems)
      .where(inArray(checklistItems.taskId, ids))
      .orderBy(asc(checklistItems.id)),
    comments: await testDb.db
      .select()
      .from(comments)
      .where(inArray(comments.taskId, ids))
      .orderBy(asc(comments.id)),
    // The suggestions' own entry ("suggestions.created") is the only history they add.
    history: await testDb.db
      .select()
      .from(activity)
      .where(and(eq(activity.projectId, projectId), ne(activity.entityType, "suggestion")))
      .orderBy(asc(activity.id)),
  };
}

const runsOf = (projectId: string) =>
  testDb.db.select().from(aiRuns).where(eq(aiRuns.projectId, projectId));
const suggestionsOf = (projectId: string) =>
  testDb.db.select().from(suggestions).where(eq(suggestions.projectId, projectId));

/** Every saved action is valid for its kind (the schema also checked when accepting). */
function expectValid(rows: Array<{ kind: keyof typeof SUGGESTION_ACTIONS; action: unknown }>) {
  for (const r of rows) expect(SUGGESTION_ACTIONS[r.kind].safeParse(r.action).success).toBe(true);
}

describe("Próxima tarefa (RF-46)", () => {
  it("sends next_task's ready cards; the pick becomes a move to todo; nothing changes", async () => {
    const g = await gardenProject();
    const [first, waits, pending, phase1] = await Promise.all(
      ["T0.1", "T0.2", "T0.3", "T1.1"].map(g.ref),
    );
    const before = await snapshot(g.project.id);
    const fake = fakeAiClient({
      task_ref: phase1,
      rationale: `Plantar ${phase1} destrava a horta.`,
    });

    const result = await suggestNextTask(svc(), runtime(fake), g.key);

    expect(fake.requests).toHaveLength(1);
    const question = questionOf(fake.requests[0]);
    const candidates = question.slice(question.indexOf("<candidates"));
    // The rule's ready cards, in its order; not the ones waiting on a dependency or a question.
    expect(candidates.indexOf(first)).toBeLessThan(candidates.indexOf(phase1));
    expect(candidates.indexOf(phase1)).toBeLessThan(candidates.indexOf(g.manualRef));
    expect(candidates).not.toContain(waits);
    expect(candidates).not.toContain(pending);
    // A manual candidate goes by its title only: never its description or checklist.
    expect(candidates).toContain("Consertar a cerca");
    expect(JSON.stringify(fake.requests[0])).not.toContain("DESCCERCA");
    expect(JSON.stringify(fake.requests[0])).not.toContain("Comprar arame");
    // The model may only answer with one of them.
    const format = fake.requests[0].output_config!.format as { schema: unknown };
    expect(JSON.stringify(format.schema)).toContain(
      `"enum":["${first}","${phase1}","${g.manualRef}"]`,
    );

    expect(result.reused).toBe(false);
    expect(result.run).toMatchObject({ status: "ok", purpose: "next_task" });
    expect(result.suggestions).toHaveLength(1);
    expect(result.suggestions[0]).toMatchObject({
      kind: "move_task",
      origin: "next_task",
      state: "pending",
      action: { status: "todo" },
      rationale: `Plantar ${phase1} destrava a horta.`,
      task: { ref: phase1 },
    });
    expectValid(result.suggestions);
    expect(await snapshot(g.project.id)).toEqual(before);

    // Accepting moves it; then it's applied, under the system.
    await acceptSuggestion(svc(), result.suggestions[0].id);
    expect((await getTask(svc(), phase1)).status).toBe("todo");
  });

  it("a pick already in todo is a note about it", async () => {
    const g = await gardenProject();
    const first = await g.ref("T0.1");
    await updateTask(svc(), first, { status: "todo" });
    const fake = fakeAiClient({ task_ref: first, rationale: "Ordem do plano." });
    const result = await suggestNextTask(svc(), runtime(fake), g.key);
    expect(result.suggestions[0]).toMatchObject({
      kind: "note",
      task: { ref: first },
      project: { key: g.key },
      action: { text: `Próxima tarefa: ${first} — T0.1 — Preparar o canteiro` },
    });
    expectValid(result.suggestions);
  });

  it("reuses a pending suggestion instead of asking again; after a dismiss it asks", async () => {
    const g = await gardenProject();
    const first = await g.ref("T0.1");
    const fake = fakeAiClient({ task_ref: first, rationale: "Primeiro do plano." });
    const made = await suggestNextTask(svc(), runtime(fake), g.key);
    const again = await suggestNextTask(svc(), runtime(fake), g.key);
    expect(again.reused).toBe(true);
    expect(again.run).toBeNull();
    expect(again.suggestions.map((s) => s.id)).toEqual(made.suggestions.map((s) => s.id));
    expect(fake.requests).toHaveLength(1);

    await dismissSuggestion(svc(), made.suggestions[0].id);
    const third = await suggestNextTask(svc(), runtime(fake), g.key);
    expect(fake.requests).toHaveLength(2);
    // The same proposal was dismissed: its fingerprint keeps it out.
    expect(third).toMatchObject({ reused: false, skipped: 1, suggestions: [] });
  });

  it("a card outside the candidates is invalid output: an error run, no suggestion", async () => {
    const g = await gardenProject();
    const waits = await g.ref("T0.2");
    const fake = fakeAiClient({ task_ref: waits, rationale: "Mais importante." });
    const error = await domainError(suggestNextTask(svc(), runtime(fake), g.key));
    expect(error.details).toMatchObject({ reason: "ai_invalid_output", error: "invalid_output" });
    const runs = await runsOf(g.project.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      status: "error",
      purpose: "next_task",
      error: "invalid_output",
    });
    expect(await suggestionsOf(g.project.id)).toHaveLength(0);
  });

  it("no ready card: refused before anything is sent", async () => {
    const project = await createProject(svc(), { key: "IAVAZ", name: "Vazio" });
    await setProjectAiEnabled(svc(), project.id, true);
    const fake = fakeAiClient({});
    const error = await domainError(suggestNextTask(svc(), runtime(fake), "IAVAZ"));
    expect(error.details).toMatchObject({ reason: "no_ready_task" });
    expect(fake.requests).toHaveLength(0);
    expect(await runsOf(project.id)).toHaveLength(0);
  });

  it(`offers at most ${NEXT_TASK_CANDIDATES} candidates`, async () => {
    const project = await createProject(svc(), { key: "IAMUI", name: "Muitos" });
    await setProjectAiEnabled(svc(), project.id, true);
    for (let i = 1; i <= NEXT_TASK_CANDIDATES + 2; i++) {
      await createTask(svc(), { project: project.id, title: `Cartão ${i}` });
    }
    const fake = fakeAiClient({ task_ref: "IAMUI-1", rationale: "r" });
    await suggestNextTask(svc(), runtime(fake), "IAMUI");
    const question = questionOf(fake.requests[0]);
    expect(question).toContain(`IAMUI-${NEXT_TASK_CANDIDATES}`);
    expect(question).not.toContain(`IAMUI-${NEXT_TASK_CANDIDATES + 1}`);
  });
});

describe("Quebrar em subtarefas (RF-47)", () => {
  const PARTS = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      title: `Parte ${i + 1}`,
      prompt: `Faça a parte ${i + 1} &amp; confira.`,
      criteria: [`Parte ${i + 1} pronta`],
    }));

  it("a plan card: its prompt goes, the suggestion is valid, accepting creates the parts", async () => {
    const g = await gardenProject();
    const card = await g.ref("T1.1");
    const before = await snapshot(g.project.id);
    const fake = fakeAiClient({ rationale: "Grande demais.", tasks: PARTS(3) });

    const result = await suggestSplit(svc(), runtime(fake), card);

    const question = questionOf(fake.requests[0]);
    expect(question).toContain(`<card ref="${card}" plan_ref="T1.1">`);
    expect(question).toContain("PROMPTMUDAS");
    // Only this card's prompt, not the others' (the context leaves prompts out).
    expect(question).not.toContain("PROMPTCANTEIRO");
    expect(result.run).toMatchObject({ status: "ok", purpose: "split" });
    expect(result.suggestions).toHaveLength(1);
    const [s] = result.suggestions;
    expect(s).toMatchObject({ kind: "split_task", origin: "split", task: { ref: card } });
    // The model's escaped entities are decoded; the prompt becomes the description.
    expect(s.action).toEqual({
      tasks: [1, 2, 3].map((i) => ({
        title: `Parte ${i}`,
        descriptionMd: `Faça a parte ${i} & confira.`,
        criteria: [`Parte ${i} pronta`],
      })),
    });
    expectValid(result.suggestions);
    expect(await snapshot(g.project.id)).toEqual(before);

    const done = await acceptSuggestion(svc(), s.id);
    const made = done.result?.tasks as string[];
    expect(made).toHaveLength(3);
    const part = await getTask(svc(), made[1]);
    expect(part.title).toBe("Parte 2");
    expect(part.descriptionMd).toBe(`Faça a parte 2 & confira.\n\nParte de ${card}.`);
    expect(part.checklist.map((i) => i.text)).toEqual(["Parte 2 pronta"]);
    // The card stays, and its history points at the parts.
    const parent = await getTask(svc(), card);
    expect(parent.status).toBe("backlog");
    const notes = await testDb.db.select().from(comments).where(eq(comments.taskId, parent.id));
    expect(notes.map((c) => c.bodyMd)).toEqual([`Quebrado em subtarefas: ${made.join(", ")}.`]);
  });

  it("a manual card sends its description and checklist (only that card's)", async () => {
    const g = await gardenProject();
    const fake = fakeAiClient({ rationale: "r", tasks: PARTS(2) });
    await suggestSplit(svc(), runtime(fake), g.manualRef);
    const question = questionOf(fake.requests[0]);
    expect(question).toContain("DESCCERCA");
    expect(question).toContain("Comprar arame");
  });

  it("7 parts (or 1) is invalid output: an error run, no suggestion", async () => {
    const g = await gardenProject();
    for (const count of [7, 1]) {
      const fake = fakeAiClient({ rationale: "r", tasks: PARTS(count) });
      const error = await domainError(suggestSplit(svc(), runtime(fake), g.manualRef));
      expect(error.details).toMatchObject({ reason: "ai_invalid_output" });
    }
    const runs = await runsOf(g.project.id);
    expect(runs.map((r) => r.status)).toEqual(["error", "error"]);
    expect(await suggestionsOf(g.project.id)).toHaveLength(0);
  });

  it("refuses done, archived and Inbox cards before sending anything", async () => {
    const g = await gardenProject();
    const fake = fakeAiClient({});
    const done = await g.ref("T0.1");
    await updateTask(svc(), done, { status: "done" });
    expect((await domainError(suggestSplit(svc(), runtime(fake), done))).details).toMatchObject({
      reason: "card_done",
    });
    const inbox = await createTask(svc(), { title: "Ideia solta" });
    expect((await domainError(suggestSplit(svc(), runtime(fake), inbox.id))).details).toMatchObject(
      { reason: "task_in_inbox" },
    );
    expect(fake.requests).toHaveLength(0);
    expect(await runsOf(g.project.id)).toHaveLength(0);
  });
});

describe("Escrever critérios (RF-47)", () => {
  it("a manual card: valid add_criteria, nothing changes until accepted", async () => {
    const g = await gardenProject();
    const before = await snapshot(g.project.id);
    const fake = fakeAiClient({
      rationale: "Cobre a cerca.",
      criteria: ["Cerca de pé", "Arame esticado"],
    });
    const result = await suggestCriteria(svc(), runtime(fake), g.manualRef);
    expect(questionOf(fake.requests[0])).toContain("DESCCERCA");
    expect(result.run).toMatchObject({ status: "ok", purpose: "split" });
    expect(result.suggestions[0]).toMatchObject({
      kind: "add_criteria",
      origin: "split",
      action: { criteria: ["Cerca de pé", "Arame esticado"] },
    });
    expectValid(result.suggestions);
    expect(await snapshot(g.project.id)).toEqual(before);

    await acceptSuggestion(svc(), result.suggestions[0].id);
    expect((await getTask(svc(), g.manualRef)).checklist.map((i) => i.text)).toEqual([
      "Comprar arame",
      "Cerca de pé",
      "Arame esticado",
    ]);
  });

  it("a plan card without criteria may; one with criteria is the brain's", async () => {
    const g = await gardenProject();
    const fake = fakeAiClient({ rationale: "r", criteria: ["Mudas em fileira"] });
    await suggestCriteria(svc(), runtime(fake), await g.ref("T1.1"));
    expect(fake.requests).toHaveLength(1);
    const error = await domainError(suggestCriteria(svc(), runtime(fake), await g.ref("T0.1")));
    expect(error.details).toMatchObject({ reason: "criteria_in_plan" });
    expect(fake.requests).toHaveLength(1);
  });

  it("0 or 11 criteria is invalid output: an error run, no suggestion", async () => {
    const g = await gardenProject();
    for (const count of [0, 11]) {
      const criteria = Array.from({ length: count }, (_, i) => `Critério ${i}`);
      const fake = fakeAiClient({ rationale: "r", criteria });
      await domainError(suggestCriteria(svc(), runtime(fake), g.manualRef));
    }
    expect((await runsOf(g.project.id)).map((r) => r.status)).toEqual(["error", "error"]);
    expect(await suggestionsOf(g.project.id)).toHaveLength(0);
  });
});

describe("what goes, and what no longer applies", () => {
  it("a dependency in a project with AI off goes only as a count, never its key", async () => {
    const g = await gardenProject();
    const client = await createProject(svc(), { key: "IASIG", name: "Cliente sigiloso" });
    const theirs = await createTask(svc(), { project: client.id, title: "Contrato CLIENTEX" });
    await updateTask(svc(), theirs.id, { status: "done" });
    const ours = await createTask(svc(), { project: g.project.id, title: "Depende de fora" });
    await addDependency(svc(), ours.id, { dependsOn: theirs.id });
    // And one in the same project, which may go by name.
    await updateTask(svc(), g.manual.id, { status: "done" });
    await addDependency(svc(), ours.id, { dependsOn: g.manual.id });

    const fake = fakeAiClient({ task_ref: `${g.key}-${ours.number}`, rationale: "r" });
    await suggestNextTask(svc(), runtime(fake), g.key);
    const sent = JSON.stringify(fake.requests[0]);
    for (const leak of ["IASIG", "CLIENTEX", "sigiloso"]) expect(sent).not.toContain(leak);
    const question = questionOf(fake.requests[0]);
    expect(question).toContain(`dependências feitas: ${g.manualRef}; 1 dependência externa feita`);
  });

  it("a reused next-task suggestion must still name a candidate in the same state", async () => {
    const g = await gardenProject();
    const first = await g.ref("T0.1");
    await updateTask(svc(), first, { status: "todo" });
    let pick = first;
    const fake = fakeAiClient(() => ({ task_ref: pick, rationale: "r" }));
    const note = (await suggestNextTask(svc(), runtime(fake), g.key)).suggestions[0];
    expect(note.kind).toBe("note");

    // The card it names is done: the note is closed as obsolete and the model asked again.
    await updateTask(svc(), first, { status: "done" });
    pick = await g.ref("T1.1");
    const next = await suggestNextTask(svc(), runtime(fake), g.key);
    expect(fake.requests).toHaveLength(2);
    expect(next).toMatchObject({ reused: false, created: 1 });
    const [old] = await testDb.db.select().from(suggestions).where(eq(suggestions.id, note.id));
    expect(old).toMatchObject({ state: "dismissed", result: { obsolete: true } });
    expect(old.fingerprint).toBe(`obsolete:${note.id}`);

    // A pending move whose card was moved by hand is obsolete too, and doesn't block the same
    // proposal later.
    const move = next.suggestions[0];
    expect(move).toMatchObject({ kind: "move_task", task: { ref: pick } });
    await updateTask(svc(), pick, { priority: "high" });
    const again = await suggestNextTask(svc(), runtime(fake), g.key);
    expect(fake.requests).toHaveLength(3);
    expect(again).toMatchObject({ reused: false, created: 1, skipped: 0 });
    expect(again.suggestions[0].action).toEqual(move.action);
    expect(again.suggestions[0].id).not.toBe(move.id);
  });

  it("with no ready card, earlier next-task suggestions are closed", async () => {
    const project = await createProject(svc(), { key: "IAFIM", name: "Fim" });
    await setProjectAiEnabled(svc(), project.id, true);
    const card = await createTask(svc(), { project: project.id, title: "Único" });
    const fake = fakeAiClient({ task_ref: "IAFIM-1", rationale: "r" });
    const made = (await suggestNextTask(svc(), runtime(fake), "IAFIM")).suggestions[0];
    await updateTask(svc(), card.id, { status: "review" });
    await domainError(suggestNextTask(svc(), runtime(fake), "IAFIM"));
    const [old] = await testDb.db.select().from(suggestions).where(eq(suggestions.id, made.id));
    expect(old.result).toMatchObject({ obsolete: true });
  });

  it("a stale split is replaced by the new run, even by the same proposal", async () => {
    const g = await gardenProject();
    const parts = {
      rationale: "r",
      tasks: [
        { title: "A", prompt: "a", criteria: ["a"] },
        { title: "B", prompt: "b", criteria: ["b"] },
      ],
    };
    const fake = fakeAiClient(parts);
    const first = (await suggestSplit(svc(), runtime(fake), g.manualRef)).suggestions[0];
    await updateTask(svc(), g.manualRef, { priority: "high" });
    const second = await suggestSplit(svc(), runtime(fake), g.manualRef);
    expect(second).toMatchObject({ reused: false, created: 1, skipped: 0 });
    const [old] = await testDb.db.select().from(suggestions).where(eq(suggestions.id, first.id));
    expect(old.result).toMatchObject({ obsolete: true });
  });

  it("a checklist edit makes criteria and split suggestions stale", async () => {
    const g = await gardenProject();
    const fake = fakeAiClient({ rationale: "r", criteria: ["Cerca de pé"] });
    const s = (await suggestCriteria(svc(), runtime(fake), g.manualRef)).suggestions[0];
    await addChecklistItem(svc(), g.manual.id, { text: "Cerca de pé" });

    // Not reused: the model is asked again for the card as it is now.
    await suggestCriteria(svc(), runtime(fake), g.manualRef);
    expect(fake.requests).toHaveLength(2);
    expect(questionOf(fake.requests[1])).toContain("Cerca de pé");

    // Accepting a stale one asks first.
    const pending = await createSuggestions(svc(), [
      {
        kind: "add_criteria",
        origin: "review",
        task: g.manual.id,
        rationale: "r",
        action: { criteria: ["Portão fechado"] },
      },
    ]);
    await addChecklistItem(svc(), g.manual.id, { text: "Outro item" });
    const error = await domainError(acceptSuggestion(svc(), pending.created[0].id));
    expect(error.details).toMatchObject({ reason: "suggestion_stale" });
    // The first run's suggestion was replaced by the second.
    const [old] = await testDb.db.select().from(suggestions).where(eq(suggestions.id, s.id));
    expect(old.result).toMatchObject({ obsolete: true });
  });

  it("two pending splits of one card can't both be accepted", async () => {
    const g = await gardenProject();
    const split = (title: string) => ({
      kind: "split_task" as const,
      origin: "review" as const,
      task: g.manual.id,
      rationale: "r",
      action: { tasks: [{ title: `${title} 1` }, { title: `${title} 2` }] },
    });
    const { created } = await createSuggestions(svc(), [split("A"), split("B")]);
    await acceptSuggestion(svc(), created[0].id);
    const error = await domainError(acceptSuggestion(svc(), created[1].id));
    expect(error.details).toMatchObject({ reason: "suggestion_resolved" });
    const [other] = await testDb.db
      .select()
      .from(suggestions)
      .where(eq(suggestions.id, created[1].id));
    expect(other.result).toMatchObject({ obsolete: true });
  });

  it("accepting a split of a card archived or done since is refused", async () => {
    const g = await gardenProject();
    const parts = { tasks: [{ title: "A" }, { title: "B" }] };
    const make = async (taskId: string) =>
      (
        await createSuggestions(svc(), [
          { kind: "split_task", origin: "review", task: taskId, rationale: "r", action: parts },
        ])
      ).created[0];
    const done = await make(g.manual.id);
    await updateTask(svc(), g.manual.id, { status: "done" });
    const v = (await getTask(svc(), g.manual.id)).version;
    expect(
      (await domainError(acceptSuggestion(svc(), done.id, { taskVersion: v }))).details,
    ).toMatchObject({ reason: "card_done" });

    const other = await createTask(svc(), { project: g.project.id, title: "Outro" });
    const archived = await make(other.id);
    await archiveTask(svc(), other.id);
    const v2 = (await getTask(svc(), other.id)).version;
    expect(
      (await domainError(acceptSuggestion(svc(), archived.id, { taskVersion: v2 }))).details,
    ).toMatchObject({ reason: "card_archived" });
  });

  it("the three actions share the cached prefix: system, effort and the context block", async () => {
    const g = await gardenProject();
    const fake = fakeAiClient((request: AiRequest) => {
      const q = questionOf(request);
      if (q.includes("<candidates")) return { task_ref: `${g.key}-1`, rationale: "r" };
      if (q.includes("Quebre")) {
        return {
          rationale: "r",
          tasks: [
            { title: "A", prompt: "a", criteria: ["a"] },
            { title: "B", prompt: "b", criteria: ["b"] },
          ],
        };
      }
      return { rationale: "r", criteria: ["c"] };
    });
    await suggestNextTask(svc(), runtime(fake), g.key);
    await suggestSplit(svc(), runtime(fake), g.manualRef);
    await suggestCriteria(svc(), runtime(fake), g.manualRef);
    const [a, b, c] = fake.requests;
    const prefix = (r: AiRequest) => ({
      system: r.system,
      effort: r.output_config?.effort,
      context: (r.messages[0].content as Array<{ text: string; cache_control?: unknown }>)[0],
    });
    expect(prefix(b)).toEqual(prefix(a));
    expect(prefix(c)).toEqual(prefix(a));
    expect(prefix(a).context.cache_control).toEqual({ type: "ephemeral" });
  });
});

describe("refusals: AI off, archived, budget, read token", () => {
  it("a project with AI off is refused, and nothing is sent or recorded", async () => {
    const g = await gardenProject({ ai: false });
    const fake = fakeAiClient({});
    for (const call of [
      () => suggestNextTask(svc(), runtime(fake), g.key),
      () => suggestSplit(svc(), runtime(fake), g.manualRef),
      () => suggestCriteria(svc(), runtime(fake), g.manualRef),
    ]) {
      expect((await domainError(call())).details).toMatchObject({ reason: "ai_not_enabled" });
    }
    expect(fake.requests).toHaveLength(0);
    expect(await runsOf(g.project.id)).toHaveLength(0);
  });

  it("an archived project is refused", async () => {
    const g = await gardenProject();
    await archiveProject(svc(), g.project.id);
    const fake = fakeAiClient({});
    const error = await domainError(suggestSplit(svc(), runtime(fake), g.manualRef));
    expect(error.details).toMatchObject({ reason: "ai_project_archived" });
    expect(fake.requests).toHaveLength(0);
  });

  it("at the cap nothing leaves: a blocked run, no suggestion", async () => {
    const g = await gardenProject();
    const fake = fakeAiClient({ rationale: "r", criteria: ["x"] });
    const error = await domainError(suggestCriteria(svc(), runtime(fake, 0), g.manualRef));
    expect(error.details).toMatchObject({ reason: "ai_budget_reached" });
    expect(fake.requests).toHaveLength(0);
    expect((await runsOf(g.project.id)).map((r) => r.status)).toEqual(["blocked_budget"]);
    expect(await suggestionsOf(g.project.id)).toHaveLength(0);
  });

  it("a read token can't run them (forbidden, before any work)", async () => {
    const g = await gardenProject();
    const fake = fakeAiClient({});
    const error = await domainError(suggestNextTask(svc(READER), runtime(fake), g.key));
    expect(error.code).toBe("forbidden");
    expect(fake.requests).toHaveLength(0);
  });

  it("the buttons know why they are off", async () => {
    const g = await gardenProject();
    const setup = { configured: true, modelPriced: true, budgetUsd: 10 };
    const project = { aiEnabled: true, archivedAt: null };
    expect(await aiActionsBlock(svc(), setup, project)).toBeNull();
    expect(await aiActionsBlock(svc(), { ...setup, configured: false }, project)).toBe(
      "ai_not_configured",
    );
    expect(await aiActionsBlock(svc(), setup, { ...project, aiEnabled: false })).toBe(
      "ai_not_enabled",
    );
    expect(await aiActionsBlock(svc(), { ...setup, budgetUsd: 0 }, project)).toBe(
      "ai_budget_reached",
    );
    const plan = (await getTask(svc(), await g.ref("T0.1"))) as never;
    expect(await cardAiActionsBlock(svc(), setup, plan)).toEqual({
      split: null,
      criteria: "criteria_in_plan",
    });
    const manual = (await getTask(svc(), g.manualRef)) as never;
    expect(await cardAiActionsBlock(svc(), setup, manual)).toEqual({ split: null, criteria: null });
  });
});

describe("API and MCP", () => {
  let WRITE = "";
  let READ = "";
  let reply: unknown = {};
  const fake = fakeAiClient(() => reply);
  const ai = () => runtime(fake);
  const api = apiClient(db, { ai });

  beforeAll(async () => {
    WRITE = (await createAgentToken(svc(), { name: "claude-code", scope: "write" })).value;
    READ = (await createAgentToken(svc(), { name: "leitor", scope: "read" })).value;
  });

  it("POST endpoints answer the suggestions (OpenAPI-checked); a read token gets 403", async () => {
    const g = await gardenProject();
    const first = await g.ref("T0.1");
    reply = { task_ref: first, rationale: "Primeiro." };
    const next = await api.call("POST", `/projects/${g.key}/suggestions/next-task`, {
      token: WRITE,
    });
    expect(next.status).toBe(200);
    expect(next.body).toMatchObject({
      reused: false,
      skipped: 0,
      run: { status: "ok" },
      suggestions: [{ kind: "move_task", origin: "next_task", task: { ref: first } }],
    });

    reply = {
      rationale: "r",
      tasks: [
        { title: "A", prompt: "a", criteria: ["a"] },
        { title: "B", prompt: "b", criteria: ["b"] },
      ],
    };
    const split = await api.call("POST", `/tasks/${g.manualRef}/suggestions/split`, {
      token: WRITE,
    });
    expect(split.status).toBe(200);
    expect(split.body.suggestions[0].kind).toBe("split_task");

    reply = { rationale: "r", criteria: ["Cerca firme"] };
    const criteria = await api.call("POST", `/tasks/${g.manualRef}/suggestions/criteria`, {
      token: WRITE,
    });
    expect(criteria.status).toBe(200);
    expect(criteria.body.suggestions[0].action).toEqual({ criteria: ["Cerca firme"] });

    const refused = await api.call("POST", `/tasks/${g.manualRef}/suggestions/criteria`, {
      token: READ,
    });
    expect(refused.status).toBe(403);

    // An agent can't accept: the suggestion stays pending, the card unchanged.
    const card = await getTask(svc(), g.manualRef);
    expect(card.checklist.map((i) => i.text)).toEqual(["Comprar arame"]);
  });

  it("AI off: 409 with the reason", async () => {
    const g = await gardenProject({ ai: false });
    const res = await api.call("POST", `/tasks/${g.manualRef}/suggestions/split`, { token: WRITE });
    expect(res.status).toBe(409);
    expect(res.body.error.details.reason).toBe("ai_not_enabled");
  });

  it("without a configured AI: 409 ai_not_configured", async () => {
    const g = await gardenProject();
    const noAi = apiClient(db);
    const res = await noAi.call("POST", `/tasks/${g.manualRef}/suggestions/criteria`, {
      token: WRITE,
    });
    expect(res.status).toBe(409);
    expect(res.body.error.details.reason).toBe("ai_not_configured");
  });

  it("MCP: suggest_next_task, suggest_split and suggest_criteria create pending suggestions", async () => {
    const g = await gardenProject();
    const agent = await mcpClient(db, WRITE, { ai });
    try {
      const first = await g.ref("T0.1");
      reply = { task_ref: first, rationale: "Primeiro do plano." };
      const next = await callTool(agent, "suggest_next_task", { project: g.key });
      expect(next.isError).toBe(false);
      expect(next.text).toContain("pending");
      expect(next.data.suggestions[0]).toMatchObject({ kind: "move_task", state: "pending" });

      reply = {
        rationale: "r",
        tasks: [
          { title: "A", prompt: "a", criteria: ["a"] },
          { title: "B", prompt: "b", criteria: ["b"] },
        ],
      };
      const split = await callTool(agent, "suggest_split", { ref: g.manualRef });
      expect(split.data.suggestions[0].kind).toBe("split_task");

      reply = { rationale: "r", criteria: ["Cerca firme"] };
      const criteria = await callTool(agent, "suggest_criteria", { ref: g.manualRef });
      expect(criteria.data.suggestions[0].kind).toBe("add_criteria");

      // Asking again reuses the pending one: no new call.
      const calls = fake.requests.length;
      const again = await callTool(agent, "suggest_criteria", { ref: g.manualRef });
      expect(again.data.reused).toBe(true);
      expect(again.text).toContain("wasn't called");
      expect(fake.requests).toHaveLength(calls);

      // Nothing was applied.
      expect((await getTask(svc(), first)).status).toBe("backlog");
      expect((await getTask(svc(), g.manualRef)).checklist).toHaveLength(1);

      // Domain errors come back as tool errors.
      const plan = await callTool(agent, "suggest_criteria", { ref: first });
      expect(plan.isError).toBe(true);
      expect(plan.data.error.details.reason).toBe("criteria_in_plan");
    } finally {
      await agent.close();
    }
  });
});

describe("T3.8: the one card is bounded, and a shared plan's cards don't go", () => {
  it("caps the description, the plan prompt and the checklist of the card sent", async () => {
    const g = await gardenProject();
    await updateTask(svc(), g.manualRef, { descriptionMd: `Início ${"d".repeat(9_000)} FIMDESC` });
    for (let i = 1; i <= CARD_LIMITS.items + 5; i++) {
      await addChecklistItem(svc(), g.manual.id, { text: `Passo ${i} ${"p".repeat(400)}` });
    }
    const fake = fakeAiClient({ rationale: "r", criteria: ["Cerca firme"] });
    await suggestCriteria(svc(), runtime(fake), g.manualRef);
    const question = questionOf(fake.requests[0]);
    const card = question.slice(question.indexOf("<card"), question.indexOf("</card>"));
    expect(card).toContain("Início");
    expect(card).not.toContain("FIMDESC");
    expect(card).toContain("[cortado]");
    // "Comprar arame" plus 55: the first 50 go, the rest as a count.
    expect(card.match(/^- \[ \] /gm)).toHaveLength(CARD_LIMITS.items);
    expect(card).toContain("- e mais 6");
    expect(card).not.toContain("p".repeat(CARD_LIMITS.itemChars + 1));
    expect(card.length).toBeLessThan(CARD_LIMITS.text + CARD_LIMITS.items * 320 + 1_000);
  });

  it("a plan card whose plan file an AI-off project shares: the buttons say so, nothing goes", async () => {
    const g = await gardenProject();
    const closed = await createProject(svc(), { key: "IAFECH", name: "Fechado" });
    const brain = { brainSource: "github" as const, brainRepo: "exemplo/horta-brain" };
    await testDb.db
      .update(projects)
      .set({ ...brain, planPath: "produto/Plano.md" })
      .where(inArray(projects.id, [g.project.id, closed.id]));
    const plan = await g.ref("T1.1");
    const task = (await getTask(svc(), plan)) as never;
    const setup = { configured: true, modelPriced: true, budgetUsd: 10 };
    expect(await cardAiActionsBlock(svc(), setup, task)).toEqual({
      split: "ai_brain_shared",
      criteria: "ai_brain_shared",
    });
    const fake = fakeAiClient({});
    const error = await domainError(suggestSplit(svc(), runtime(fake), plan));
    expect(error.details.reason).toBe("ai_brain_shared");
    // A manual card of the same project still may: it's its own text.
    const manual = (await getTask(svc(), g.manualRef)) as never;
    expect((await cardAiActionsBlock(svc(), setup, manual)).split).toBeNull();
    expect(fake.requests).toHaveLength(0);
    await testDb.db.update(projects).set({ planPath: null }).where(eq(projects.id, closed.id));
  });
});
