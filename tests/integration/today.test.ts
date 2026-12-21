import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import type { Actor } from "@/server/auth/actor";
import { tasks } from "@/server/db/schema";
import { SEED_INBOX_TITLE, SEED_PROJECT_KEY, seed } from "@/server/db/seed";
import type { ServiceContext } from "@/server/services/context";
import { archiveProject, createProject } from "@/server/services/projects";
import { archiveTask, createTask, updateTask } from "@/server/services/tasks";
import { getToday, type Today } from "@/server/services/today";

import { setupTestDb } from "../helpers/db";

const testDb = setupTestDb();
const JOAO: Actor = { type: "user", id: "u-joao", name: "João" };
const READER: Actor = { type: "agent", id: "t-r", name: "leitor", scope: "read" };
const svc = (actor: Actor = JOAO): ServiceContext => ({ db: testDb.db, actor });

/** Noon in São Paulo (UTC-3) on `date`. */
const noonInSaoPaulo = (date: string) => new Date(`${date}T15:00:00Z`);

const groupOf = (today: Today, key: string | null) =>
  today.groups.find((g) => (key === null ? g.project === null : g.project?.key === key));
const reasonsByTitle = (today: Today, key: string | null) =>
  Object.fromEntries((groupOf(today, key)?.items ?? []).map((i) => [i.title, i.reasons]));

describe("today", () => {
  it("the seed covers every way onto Hoje, and the cards that must stay off", async () => {
    await seed(testDb.db, { today: "2026-12-20" });
    const today = await getToday(svc(READER), { now: noonInSaoPaulo("2026-12-20") });
    expect(today.today).toBe("2026-12-20");

    expect(reasonsByTitle(today, SEED_PROJECT_KEY)).toEqual({
      "Revisar o tema escuro": ["overdue"],
      "Escrever a página de login": ["due_soon"],
      "Modelar o banco": ["in_progress"],
      "Ideias para o PWA": ["blocked"],
    });
    // Off Hoje: due in 10 days, done (even late), and an ordinary backlog card.
    const titles = today.groups.flatMap((g) => g.items.map((i) => i.title));
    expect(titles).not.toContain("Configurar o CI");
    expect(titles).not.toContain("Criar o projeto Next.js");
    expect(titles).not.toContain("Pesquisar atalhos de teclado");
    expect(reasonsByTitle(today, null)[SEED_INBOX_TITLE]).toEqual(["inbox"]);

    const ex = groupOf(today, SEED_PROJECT_KEY)!;
    expect(ex.counts).toEqual({ in_progress: 1, blocked: 1, overdue: 1, due_soon: 1, inbox: 0 });
    expect(ex.items[0].title).toBe("Revisar o tema escuro"); // overdue first
    expect(ex.items.find((i) => i.title === "Modelar o banco")?.href).toMatch(
      /^\/projects\/EX\/tasks\/\d+$/,
    );
    expect(today.groups[0].project).toBeNull(); // the Inbox comes first

    // Running the seed again replaces its cards instead of piling them up.
    await seed(testDb.db, { today: "2026-12-20" });
    const again = await getToday(svc(), { now: noonInSaoPaulo("2026-12-20") });
    expect(groupOf(again, null)!.items.filter((i) => i.title === SEED_INBOX_TITLE)).toHaveLength(1);
  });

  it("leaves out archived projects and cards, and done cards even when blocked", async () => {
    await createProject(svc(), { key: "TDA", name: "Arquivado" });
    await createTask(svc(), { project: "TDA", title: "some com o projeto", status: "in_progress" });
    await archiveProject(svc(), "TDA");

    await createProject(svc(), { key: "TDB", name: "Ativo" });
    const archived = await createTask(svc(), {
      project: "TDB",
      title: "arquivado",
      status: "in_progress",
    });
    await archiveTask(svc(), archived.id);
    const done = await createTask(svc(), { project: "TDB", title: "feito", status: "done" });
    await updateTask(svc(), done.id, { blocked: true, blockedReason: "x" });
    await createTask(svc(), { project: "TDB", title: "fica", status: "in_progress" });
    const loose = await createTask(svc(), { title: "inbox arquivada" });
    await archiveTask(svc(), loose.id);

    const today = await getToday(svc(), { now: noonInSaoPaulo("2026-12-20") });
    expect(groupOf(today, "TDA")).toBeUndefined();
    expect(reasonsByTitle(today, "TDB")).toEqual({ fica: ["in_progress"] });
    expect(reasonsByTitle(today, null)["inbox arquivada"]).toBeUndefined();
  });

  it("counts days in America/Sao_Paulo, near midnight", async () => {
    await createProject(svc(), { key: "TDZ", name: "Fuso" });
    for (const [title, dueDate] of [
      ["vence dia 20", "2026-12-20"],
      ["vence dia 23", "2026-12-23"],
      ["vence dia 24", "2026-12-24"],
    ] as const) {
      await createTask(svc(), { project: "TDZ", title, dueDate });
    }
    // 23:30 on the 20th in São Paulo, already 02:30 on the 21st in UTC.
    const lateEvening = await getToday(svc(), { now: new Date("2026-12-21T02:30:00Z") });
    expect(lateEvening.today).toBe("2026-12-20");
    expect(reasonsByTitle(lateEvening, "TDZ")).toEqual({
      "vence dia 20": ["due_soon"], // today, not late yet
      "vence dia 23": ["due_soon"], // 3 days
    });

    // 00:30 on the 21st in São Paulo.
    const afterMidnight = await getToday(svc(), { now: new Date("2026-12-21T03:30:00Z") });
    expect(afterMidnight.today).toBe("2026-12-21");
    expect(reasonsByTitle(afterMidnight, "TDZ")).toEqual({
      "vence dia 20": ["overdue"],
      "vence dia 23": ["due_soon"],
      "vence dia 24": ["due_soon"],
    });
  });

  it("an Inbox card with a date carries both reasons, and totals add up", async () => {
    const loose = await createTask(svc(), { title: "inbox com prazo", dueDate: "2026-12-19" });
    const today = await getToday(svc(), { now: noonInSaoPaulo("2026-12-20") });
    expect(reasonsByTitle(today, null)["inbox com prazo"]).toEqual(["inbox", "overdue"]);
    const sum = today.groups.reduce((n, g) => n + g.counts.overdue, 0);
    expect(today.counts.overdue).toBe(sum);
    await testDb.db.delete(tasks).where(eq(tasks.id, loose.id));
  });
});
