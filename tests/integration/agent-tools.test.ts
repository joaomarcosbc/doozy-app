import { and, eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import { agentActor, type Actor } from "@/server/auth/actor";
import { activity, comments, projects, taskLinks, tasks } from "@/server/db/schema";
import { claimTask, nextTask } from "@/server/services/agent-work";
import { withTransaction } from "@/server/services/context";
import { DomainError } from "@/server/services/errors";
import { linkPullRequest, onPullRequest } from "@/server/services/github-links";
import { importPlan } from "@/server/services/plan-import";
import { addComment } from "@/server/services/comments";
import { archiveProject, createProject } from "@/server/services/projects";
import { agentPromptFor, getTaskPlanContext } from "@/server/services/task-plan";
import { archiveTask, createTask, getTask, updateTask } from "@/server/services/tasks";
import { createAgentToken } from "@/server/services/tokens";

import { apiClient } from "../helpers/api";
import { setupTestDb } from "../helpers/db";
import { callTool, mcpClient } from "../helpers/mcp";

const testDb = setupTestDb();
const db = () => testDb.db;
const api = apiClient(db);
const JOAO: Actor = { type: "user", id: "u-joao", name: "João" };
const GITHUB: Actor = { type: "github", id: "github", name: "GitHub" };
const ctx = (actor: Actor = JOAO) => ({ db: testDb.db, actor });

/**
 * Shaped like Doozy's plan (synthetic): phases, done tasks with a status line, plan dependencies,
 * a phase dependency, pendencies citing brain questions and one citing none. T2.10 comes before
 * T2.5 in the file, so the order by plan number differs from the card numbers.
 */
const PLAN = `# Plano

## FASE 0 — Fundação

### T0.1 — Esqueleto
**Status:** FEITO 01/12/2026.
**Depende de:** —
**Prompt:**
> Crie o esqueleto.

### T0.2 — Banco
**Status:** FEITO 02/12/2026.
**Depende de:** T0.1
**Prompt:**
> Modele o banco.

## FASE 1 — MVP

### T1.1 — Quadro
**Status:** FEITO 03/12/2026.
**Depende de:** Fase 0
**Prompt:**
> Monte o quadro.

## FASE 2 — GitHub

### T2.1 — GitHub App
**Status:** FEITO 04/12/2026.
**Depende de:** T1.1
**Prompt:**
> Crie a App.

> ⚠️ **PENDÊNCIA:** O João cria a App; P1.

### T2.2 — Vínculo
**Depende de:** T2.1
**Prompt:**
> Ligue o projeto aos repos.

> ⚠️ **PENDÊNCIA:** em quais repos? P2.

### T2.3 — Parser
**Depende de:** T2.2
**Prompt:**
> Leia o plano.

### T2.4 — Importação
**Depende de:** T2.1
**Prompt:**
> Importe o plano.

> ⚠️ **PENDÊNCIA:** O João define o formato do envio.

### T2.10 — Ferramentas de agente
**Depende de:** T2.1
**Prompt:**
> claim_task e next_task.

**Critérios de aceite:**
- [ ] Um ganha, o outro recebe conflict.

### T2.5 — Cartão do plano
**Depende de:** T2.1
**Prompt:**
> Mostre o plano no cartão.

> ⚠️ **PENDÊNCIA:** formato do prompt? P3.

## FASE 3 — IA

### T3.1 — Base de IA
**Depende de:** Fase 2
**Prompt:**
> Sugestões.
`;

const QUESTIONS = (p2Answer = "") => `# Perguntas

| # | Pergunta | Quem | Por que importa | Resposta |
|---|---|---|---|---|
| P1 | Qual conta? | J | A App | **01/12/2026:** a pessoal |
| P2 | Quais repos? | J | Instalação | ${p2Answer} |
| P3 | Formato do prompt? | J | Cartão | **02/12/2026:** o do PRD |
`;

let n = 0;
async function planProject(questions = QUESTIONS()) {
  const key = `AW${String.fromCharCode(65 + Math.floor(n / 26))}${String.fromCharCode(65 + (n++ % 26))}`;
  const project = await createProject(ctx(), { key, name: `Agentes ${key}` });
  await importPlan(ctx(), key, {
    markdown: PLAN,
    source: "upload",
    questions: { markdown: questions, path: "operacao/perguntas.md" },
  });
  const refOf = async (planRef: string) => {
    const [t] = await testDb.db
      .select({ number: tasks.number })
      .from(tasks)
      .where(and(eq(tasks.projectId, project.id), eq(tasks.planRef, planRef)));
    return `${key}-${t.number}`;
  };
  return { project, key, refOf };
}

async function agents(...names: string[]) {
  const out: Array<{ actor: Actor; token: string }> = [];
  for (const name of names) {
    const { token, value } = await createAgentToken(ctx(), { name, scope: "write" });
    out.push({ actor: agentActor(token), token: value });
  }
  return out;
}

const errorOf = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof DomainError) return e;
    throw e;
  }
  throw new Error("expected a domain error");
};

/** Makes the card look untouched for 25 h: its row and its whole history. */
async function age(taskRef: string) {
  const task = await getTask(ctx(), taskRef);
  const past = sql`now() - interval '25 hours'`;
  await testDb.db.update(activity).set({ createdAt: past }).where(eq(activity.taskId, task.id));
  await testDb.db.update(tasks).set({ updatedAt: past }).where(eq(tasks.id, task.id));
}

describe("next_task (T2.10)", () => {
  it("on a Doozy-shaped plan: the lowest phase and plan number whose dependencies are done and pendencies answered", async () => {
    const [a] = await agents("next-a");
    const { key, refOf } = await planProject();
    const next = await nextTask(ctx(a.actor), key);
    expect(next.task?.planRef).toBe("T2.5");
    expect(next.task?.ref).toBe(await refOf("T2.5"));
    expect(next.reason).toMatch(
      /^T2\.5 \(AW..-\d+\) is the first ready card in plan order \(lowest phase, FASE 2, then lowest task number\): /,
    );
    expect(next.reason).toContain("every dependency is done (T2.1)");
    expect(next.skipped.map((s) => [s.planRef, s.why])).toEqual([
      ["T2.2", ["open pendency: P2 open"]],
      ["T2.3", [`waits on T2.2 (${await refOf("T2.2")}, backlog)`]],
      ["T2.4", ["open pendency: O João define o formato do envio."]],
    ]);
  });

  it("an answered question clears the pendency; partial or missing ones don't", async () => {
    const answered = await planProject(QUESTIONS("**05/12/2026:** os dois"));
    expect((await nextTask(ctx(), answered.key)).task?.planRef).toBe("T2.2");

    const partial = await planProject(QUESTIONS("**Parcial (05/12/2026):** só o app"));
    const p = await nextTask(ctx(), partial.key);
    expect(p.skipped[0]).toMatchObject({ planRef: "T2.2", why: ["open pendency: P2 partial"] });

    const none = await planProject("# Perguntas\n");
    const missing = await nextTask(ctx(), none.key);
    // No questions imported: P3 isn't known to be answered either.
    expect(missing.task?.planRef).toBe("T2.10");
    expect(missing.skipped.find((s) => s.planRef === "T2.5")?.why).toEqual([
      "open pendency: P3 not imported",
    ]);
  });

  it("skips blocked, archived, in review, in progress with no claim, and someone else's active claim", async () => {
    const [a, b] = await agents("next-b1", "next-b2");
    const { key, refOf } = await planProject(QUESTIONS("**05/12/2026:** os dois"));
    // T2.2 is first; take it away in turn.
    await updateTask(ctx(), await refOf("T2.2"), { blocked: true, blockedReason: "Esperando" });
    let next = await nextTask(ctx(a.actor), key);
    expect(next.skipped[0].why).toEqual(["blocked: Esperando"]);
    expect(next.task?.planRef).toBe("T2.5");

    await updateTask(ctx(), await refOf("T2.5"), { status: "review" });
    await updateTask(ctx(), await refOf("T2.10"), { status: "in_progress" });
    next = await nextTask(ctx(a.actor), key);
    expect(next.skipped.find((s) => s.planRef === "T2.5")?.why).toEqual(["in review"]);
    expect(next.skipped.find((s) => s.planRef === "T2.10")?.why).toEqual([
      "in progress, with no claim (someone is on it)",
    ]);
    expect(next.task).toBeNull();
    expect(next.reason).toMatch(/^No card of AW.. is ready/);

    // Claimed by b: a skips it, b gets it back.
    await claimTask(ctx(b.actor), await refOf("T2.10"));
    next = await nextTask(ctx(a.actor), key);
    expect(next.skipped.find((s) => s.planRef === "T2.10")?.why[0]).toMatch(
      /^claimed by next-b2 \(active /,
    );
    const mine = await nextTask(ctx(b.actor), key);
    expect(mine.task?.planRef).toBe("T2.10");
    expect(mine.reason).toContain("you already claimed it");

    // Idle for over 24 h: free again.
    await age(await refOf("T2.10"));
    expect((await nextTask(ctx(a.actor), key)).task?.planRef).toBe("T2.10");
  });

  it("manual cards come after the plan's, by number; done and archived cards never", async () => {
    const project = await createProject(ctx(), { key: "AWMAN", name: "Manual" });
    await createTask(ctx(), { project: "AWMAN", title: "Primeiro", status: "done" });
    const second = await createTask(ctx(), { project: "AWMAN", title: "Segundo" });
    await createTask(ctx(), { project: "AWMAN", title: "Terceiro" });
    await testDb.db.update(tasks).set({ archivedAt: new Date() }).where(eq(tasks.id, second.id));
    const next = await nextTask(ctx(), project.key);
    expect(next.task?.ref).toBe("AWMAN-3");
    expect(next.reason).toContain("by card number");
    expect(next.reason).toContain("it has no dependencies");
  });

  it("a card done in the plan is skipped as a divergence, and counts as done for its dependents", async () => {
    const { key, project } = await planProject(QUESTIONS("**05/12/2026:** os dois"));
    await testDb.db
      .update(tasks)
      .set({ planDone: true })
      .where(and(eq(tasks.projectId, project.id), eq(tasks.planRef, "T2.2")));
    const next = await nextTask(ctx(), key);
    expect(next.skipped[0]).toMatchObject({
      planRef: "T2.2",
      why: ["done in the plan, but the card is backlog (a divergence: João decides)"],
    });
    expect(next.task?.planRef).toBe("T2.3");
    expect(next.reason).toContain("every dependency is done (T2.2)");
  });

  it("an archived dependency doesn't block, as on the board", async () => {
    const { key, project } = await planProject();
    await testDb.db
      .update(tasks)
      .set({ archivedAt: new Date() })
      .where(and(eq(tasks.projectId, project.id), eq(tasks.planRef, "T2.2")));
    const next = await nextTask(ctx(), key);
    expect(next.task?.planRef).toBe("T2.3");
    expect(next.reason).toContain("it has no dependencies");
  });

  it("a claim holds only in progress: a card moved back is free again", async () => {
    const [a, b] = await agents("hold-a", "hold-b");
    const { key, refOf } = await planProject();
    const ref = await refOf("T2.5");
    await claimTask(ctx(a.actor), ref);
    expect((await nextTask(ctx(b.actor), key)).task?.planRef).toBe("T2.10");
    await updateTask(ctx(), ref, { status: "todo" }); // João moves it back
    const next = await nextTask(ctx(b.actor), key);
    expect(next.task?.planRef).toBe("T2.5");
    expect(next.task?.assignee?.name).toBe("hold-a"); // kept, as a record
    const taken = await claimTask(ctx(b.actor), ref);
    expect(taken).toMatchObject({ claimed: true, takenFrom: null });
    expect(taken.task.assignee?.name).toBe("hold-b");
  });

  it("cards without a phase: by the ref's phase number, then task number", async () => {
    const project = await createProject(ctx(), { key: "AWNOP", name: "Sem fases" });
    await importPlan(ctx(), project.key, {
      source: "upload",
      markdown: ["T3.1", "T2.10", "T2.5"]
        .flatMap((r) => [`### ${r} — Tarefa ${r}`, "**Prompt:**", "> Faça.", ""])
        .join("\n"),
    });
    const next = await nextTask(ctx(), project.key);
    expect(next.task?.planRef).toBe("T2.5");
    expect(next.reason).toContain("in plan order (no phase");
    await updateTask(ctx(), next.task!.id, { blocked: true, blockedReason: "x" });
    expect((await nextTask(ctx(), project.key)).task?.planRef).toBe("T2.10");
  });

  it("API and MCP: GET /projects/{key}/next-task with a read token", async () => {
    const { key } = await planProject();
    const { value } = await createAgentToken(ctx(), { name: "next-leitor", scope: "read" });
    const res = await api.get(`/projects/${key}/next-task`, value);
    expect(res.status).toBe(200);
    expect(res.body.task.plan_ref).toBe("T2.5");
    expect(res.body.skipped[0]).toMatchObject({
      plan_ref: "T2.2",
      why: ["open pendency: P2 open"],
    });
    expect((await api.get(`/projects/NOPE/next-task`, value)).status).toBe(404);

    const reader = await mcpClient(db, value);
    const tool = await callTool(reader, "next_task", { project: key });
    expect(tool.isError).toBe(false);
    expect(tool.text).toMatch(/^Next: AW..-\d+: T2\.5 — Cartão do plano/);
    expect(tool.text).toContain("Skipped:\n  T2.2 (");
    expect(tool.data.task.plan_ref).toBe("T2.5");
    await reader.close();
  });
});

describe("claim_task (T2.10)", () => {
  it("moves the card to in progress, assigns the agent and comments, with the activity", async () => {
    const [a] = await agents("claim-a");
    const { refOf } = await planProject();
    const ref = await refOf("T2.5");
    const r = await claimTask(ctx(a.actor), ref);
    expect(r).toMatchObject({ claimed: true, takenFrom: null });
    expect(r.task).toMatchObject({
      status: "in_progress",
      assignee: { type: "agent", id: a.actor.id, name: "claim-a" },
    });
    const notes = await testDb.db.select().from(comments).where(eq(comments.taskId, r.task.id));
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ actorType: "agent", actorName: "claim-a" });
    expect(notes[0].bodyMd).toMatch(/^Peguei este cartão/);
    const actions = (
      await testDb.db
        .select({ action: activity.action, actorName: activity.actorName })
        .from(activity)
        .where(eq(activity.taskId, r.task.id))
    ).map((x) => x.action);
    expect(actions).toEqual(
      expect.arrayContaining(["task.updated", "task.claimed", "comment.added"]),
    );

    // Again by the same agent: nothing changes.
    const again = await claimTask(ctx(a.actor), ref);
    expect(again.claimed).toBe(false);
    expect(again.task.version).toBe(r.task.version);
  });

  it("another agent gets conflict until the card is idle for 24 h; then it takes it over", async () => {
    const [a, b] = await agents("claim-b1", "claim-b2");
    const { refOf } = await planProject();
    const ref = await refOf("T2.10");
    await claimTask(ctx(a.actor), ref);
    const err = await errorOf(claimTask(ctx(b.actor), ref));
    expect(err.code).toBe("conflict");
    expect(err.message).toBe(`claim-b1 already claimed ${ref}`);
    expect(err.details).toMatchObject({ reason: "claimed", assignee: { name: "claim-b1" } });

    await age(ref);
    // Only the claimant's own activity keeps the card: João commenting now doesn't.
    await addComment(ctx(), ref, { bodyMd: "Como vai?" });
    const taken = await claimTask(ctx(b.actor), ref);
    expect(taken.takenFrom).toMatchObject({ type: "agent", name: "claim-b1" });
    expect(taken.task.assignee?.name).toBe("claim-b2");
    const last = await testDb.db
      .select({ body: comments.bodyMd })
      .from(comments)
      .where(eq(comments.taskId, taken.task.id));
    expect(last.at(-1)?.body).toMatch(/^Assumi este cartão \(claim_task\)\. Estava com claim-b1/);
  });

  it("João's session takes a card at any time; done, blocked and Inbox cards are refused", async () => {
    const [a] = await agents("claim-c");
    const { refOf } = await planProject();
    await claimTask(ctx(a.actor), await refOf("T2.5"));
    const joao = await claimTask(ctx(), await refOf("T2.5"));
    expect(joao.task.assignee).toMatchObject({ type: "user", id: JOAO.id });
    expect(joao.takenFrom?.name).toBe("claim-c");
    const [note] = await testDb.db
      .select({ body: comments.bodyMd })
      .from(comments)
      .where(and(eq(comments.taskId, joao.task.id), eq(comments.actorType, "user")));
    expect(note.body).toBe("Assumi este cartão (claim_task). Estava com claim-c.");

    expect((await errorOf(claimTask(ctx(a.actor), await refOf("T0.1")))).details.reason).toBe(
      "done",
    );
    await updateTask(ctx(), await refOf("T2.2"), { blocked: true, blockedReason: "x" });
    expect((await errorOf(claimTask(ctx(a.actor), await refOf("T2.2")))).details.reason).toBe(
      "blocked",
    );
    const inbox = await createTask(ctx(), { title: "Solto" });
    expect((await errorOf(claimTask(ctx(a.actor), inbox.id))).code).toBe("validation_failed");

    const other = await planProject();
    await archiveProject(ctx(), other.key);
    expect((await errorOf(claimTask(ctx(a.actor), await other.refOf("T2.5")))).details).toEqual({
      reason: "project_archived",
    });
  });

  it("two agents at the same time: one wins, the other gets conflict", async () => {
    const [a, b] = await agents("race-a", "race-b");
    const { refOf } = await planProject();
    for (const planRef of ["T2.2", "T2.3", "T2.4", "T2.10", "T2.5"]) {
      const ref = await refOf(planRef);
      const card = await getTask(ctx(), ref);
      // Hold the card's row so both claims are waiting on it, then let them race for it.
      const results = await testDb.db.transaction(async (tx) => {
        await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, card.id)).for("update");
        const racing = [claimTask(ctx(a.actor), ref), claimTask(ctx(b.actor), ref)].map((p) =>
          p.then(
            (v) => ({ ok: true as const, v }),
            (e: unknown) => ({ ok: false as const, e }),
          ),
        );
        for (let i = 0; i < 200; i++) {
          const [{ waiting }] = (
            await testDb.db.execute<{ waiting: number }>(
              sql`select count(*)::int as waiting from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
            )
          ).rows;
          if (waiting >= 2) break;
          await new Promise((r) => setTimeout(r, 10));
        }
        return racing;
      });
      const outcomes = await Promise.all(results);
      const won = outcomes.filter((o) => o.ok);
      const lost = outcomes.filter((o) => !o.ok);
      expect(won).toHaveLength(1);
      expect(lost).toHaveLength(1);
      expect((lost[0] as { e: DomainError }).e).toMatchObject({ code: "conflict" });
      const winner = (won[0] as { v: Awaited<ReturnType<typeof claimTask>> }).v;
      const after = await getTask(ctx(), ref);
      expect(after.assignee?.id).toBe(winner.task.assignee?.id);
      expect(after.status).toBe("in_progress");
      // Exactly one claim comment.
      const notes = await testDb.db.select().from(comments).where(eq(comments.taskId, card.id));
      expect(notes).toHaveLength(1);
    }
  });

  it("API and MCP: POST /tasks/{ref}/claim; a read token can't", async () => {
    const { refOf } = await planProject();
    const { value: write } = await createAgentToken(ctx(), { name: "claim-api", scope: "write" });
    const { value: read } = await createAgentToken(ctx(), { name: "claim-ro", scope: "read" });
    const ref = await refOf("T2.5");
    expect((await api.call("POST", `/tasks/${ref}/claim`, { token: read })).status).toBe(403);
    const res = await api.call("POST", `/tasks/${ref}/claim`, { token: write });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      claimed: true,
      taken_from: null,
      task: { status: "in_progress", assignee: { type: "agent", name: "claim-api" } },
    });

    const [other] = await agents("claim-mcp");
    const agent = await mcpClient(db, other.token);
    const tool = await callTool(agent, "claim_task", { ref });
    expect(tool.isError).toBe(true);
    expect(tool.data.error).toMatchObject({ code: "conflict", details: { reason: "claimed" } });
    const free = await callTool(agent, "claim_task", { ref: await refOf("T2.10") });
    expect(free.isError).toBe(false);
    expect(free.text).toMatch(/^Claimed AW..-\d+: T2\.10/);
    expect(free.text).toContain("Assignee: claim-mcp (agent)");
    await agent.close();
  });
});

describe("get_task_prompt (T2.10)", () => {
  it("is the card page's prompt, with the questions' state, claim_task and the plan ref", async () => {
    const { refOf } = await planProject();
    const ref = await refOf("T2.2");
    const task = await getTask(ctx(), ref);
    const page = agentPromptFor(
      { ...task, project: task.project! },
      await getTaskPlanContext(ctx(), task),
    );
    const { value } = await createAgentToken(ctx(), { name: "prompt-ro", scope: "read" });
    const res = await api.get(`/tasks/${ref}/prompt`, value);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ref, plan_ref: "T2.2", prompt: page });
    expect(page).toContain("(P2: aberta)");
    expect(page).toContain(`chame claim_task("${ref}")`);
    expect(page).toContain("Cite T2.2 no nome da branch e no título do PR");

    const inbox = await createTask(ctx(), { title: "Sem projeto" });
    expect((await api.get(`/tasks/INBOX-${inbox.inboxNumber}/prompt`, value)).status).toBe(422);

    const reader = await mcpClient(db, value);
    const tool = await callTool(reader, "get_task_prompt", { ref });
    expect(tool.text).toBe(page);
    await reader.close();
  });
});

describe("link_pull_request (T2.10)", () => {
  it("links a PR by URL without calling GitHub; a later merge moves the card", async () => {
    const { project, key, refOf } = await planProject();
    await testDb.db
      .update(projects)
      .set({ appRepo: "Exemplo/Doozy-App", automationEnabled: true })
      .where(eq(projects.id, project.id));
    const [a] = await agents("link-a");
    const ref = await refOf("T2.5");
    await claimTask(ctx(a.actor), ref);

    // Lowercase in the URL: stored as the project spells the repo, so webhooks find it.
    const first = await linkPullRequest(ctx(a.actor), ref, {
      url: "https://github.com/exemplo/doozy-app/pull/42/files",
      title: "Cartão do plano",
    });
    expect(first.created).toBe(true);
    expect(first.link).toMatchObject({
      kind: "pr",
      repo: "Exemplo/Doozy-App",
      ref: "42",
      url: "https://github.com/Exemplo/Doozy-App/pull/42",
      title: "Cartão do plano",
      state: null,
    });
    const again = await linkPullRequest(ctx(a.actor), ref, {
      url: "https://github.com/Exemplo/Doozy-App/pull/42",
    });
    expect(again.created).toBe(false);
    const card = await getTask(ctx(), ref);
    const linked = await testDb.db
      .select()
      .from(activity)
      .where(and(eq(activity.taskId, card.id), eq(activity.action, "task.linked")));
    expect(linked).toHaveLength(1);
    expect(linked[0]).toMatchObject({ actorName: "link-a" });
    const [row] = await testDb.db.select().from(taskLinks).where(eq(taskLinks.taskId, card.id));
    expect(row.movesCard).toBe(true);

    // The PR never cites the card; its merge still moves it, as the card's PR.
    await withTransaction(ctx(GITHUB), (c) =>
      onPullRequest(c, {
        action: "closed",
        number: 42,
        pull_request: {
          html_url: "https://github.com/Exemplo/Doozy-App/pull/42",
          title: "Sem citação",
          body: null,
          state: "closed",
          merged: true,
          head: { ref: "feature", sha: "b".repeat(40) },
          base: { ref: "main" },
        },
        repository: { full_name: "Exemplo/Doozy-App", default_branch: "main" },
      }),
    );
    expect((await getTask(ctx(), ref)).status).toBe("done");
    expect((await getTask(ctx(), ref)).links[0]).toMatchObject({ state: "merged" });
    void key;
  });

  it("API and MCP: a bad URL is validation_failed; a read token can't", async () => {
    const { refOf } = await planProject();
    const ref = await refOf("T2.4");
    const { value: write } = await createAgentToken(ctx(), { name: "link-api", scope: "write" });
    const { value: read } = await createAgentToken(ctx(), { name: "link-ro", scope: "read" });
    const url = "https://github.com/exemplo/outro/pull/7";
    expect(
      (await api.call("POST", `/tasks/${ref}/pull-requests`, { token: read, body: { url } }))
        .status,
    ).toBe(403);
    const bad = await api.call("POST", `/tasks/${ref}/pull-requests`, {
      token: write,
      body: { url: "https://gitlab.com/x/y/merge_requests/1" },
    });
    expect(bad.status).toBe(422);
    const ok = await api.call("POST", `/tasks/${ref}/pull-requests`, {
      token: write,
      body: { url },
    });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ created: true, link: { repo: "exemplo/outro", ref: "7" } });
    expect(ok.body.task.links).toHaveLength(1);

    const agent = await mcpClient(db, write);
    const tool = await callTool(agent, "link_pull_request", { ref, url });
    expect(tool.isError).toBe(false);
    expect(tool.text).toBe(`Already linked: exemplo/outro#7 to ${ref} (${url}).`);
    await agent.close();
  });

  it("normalizes the PR number, refuses . and .. as names, and archived cards", async () => {
    const [a] = await agents("link-norm");
    const { refOf } = await planProject();
    const ref = await refOf("T2.3");
    const padded = await linkPullRequest(ctx(a.actor), ref, {
      url: "https://github.com/exemplo/outro/pull/007",
    });
    expect(padded.link).toMatchObject({
      ref: "7",
      url: "https://github.com/exemplo/outro/pull/7",
    });
    for (const url of [
      "https://github.com/exemplo/./pull/1",
      "https://github.com/exemplo/../pull/1",
      "https://github.com/exemplo/.git/pull/1",
    ]) {
      expect((await errorOf(linkPullRequest(ctx(a.actor), ref, { url }))).code).toBe(
        "validation_failed",
      );
    }
    await archiveTask(ctx(), ref);
    expect(
      (
        await errorOf(
          linkPullRequest(ctx(a.actor), ref, { url: "https://github.com/exemplo/outro/pull/8" }),
        )
      ).details,
    ).toEqual({ reason: "archived" });
  });
});
