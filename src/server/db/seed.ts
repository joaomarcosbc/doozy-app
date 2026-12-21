/**
 * `pnpm db:seed`: an "Exemplo" project (key EX) with tasks in every column.
 * `pnpm db:seed:load`: a "Carga" project (key CARGA) with 300 cards, to measure the board (T1.2).
 * Idempotent: replaces the project on each run. Refuses to run against a non-local database.
 */
import { and, eq, isNull, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { generateNKeysBetween } from "fractional-indexing";
import { Pool } from "pg";

import { todayISO } from "@/lib/dates";
import { DEFAULT_COLUMNS, type TaskPriority, type TaskStatus } from "@/lib/domain";

import type { Database } from "./client";
import { databaseUrl, isLocalDatabase } from "./env";
import { loadLocalEnv } from "./load-env";
import { isMainModule } from "./migrate";
import * as schema from "./schema";

type Sample = {
  title: string;
  priority?: TaskPriority;
  /** Due date, in days from today (negative = overdue). */
  dueInDays?: number;
  blockedReason?: string;
};

// One card for each way onto Hoje (RF-12), and two that must stay off it (T1.6).
const SAMPLE_TASKS: Record<TaskStatus, Sample[]> = {
  backlog: [
    { title: "Pesquisar atalhos de teclado" },
    { title: "Ideias para o PWA", blockedReason: "Esperando a decisão sobre o PWA" }, // blocked
  ],
  todo: [
    { title: "Escrever a página de login", priority: "high", dueInDays: 2 }, // due soon
    { title: "Configurar o CI", dueInDays: 10 }, // off Hoje: due later
  ],
  in_progress: [{ title: "Modelar o banco", priority: "urgent" }], // in progress
  review: [{ title: "Revisar o tema escuro", priority: "medium", dueInDays: -1 }], // overdue
  done: [{ title: "Criar o projeto Next.js", dueInDays: -5 }], // off Hoje: done, even if late
};

/** An Inbox card the seed owns (the Inbox has no project to replace, so it goes by title). */
export const SEED_INBOX_TITLE = "Exemplo: ideia solta na Inbox";

function addDays(today: string, days: number) {
  const d = new Date(`${today}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export const SEED_PROJECT_KEY = "EX";

export async function seed(db: Database, { today = todayISO() }: { today?: string } = {}) {
  await db.transaction(async (tx) => {
    await tx.delete(schema.projects).where(eq(schema.projects.key, SEED_PROJECT_KEY));
    await tx
      .delete(schema.tasks)
      .where(and(isNull(schema.tasks.projectId), eq(schema.tasks.title, SEED_INBOX_TITLE)));
    const project = await insertProject(tx, {
      key: SEED_PROJECT_KEY,
      name: "Exemplo",
      icon: "🧪",
      color: "#6366f1",
      description: "Projeto de exemplo criado pelo seed.",
    });

    const cols = await tx
      .insert(schema.columns)
      .values(DEFAULT_COLUMNS.map((c, i) => ({ projectId: project.id, ...c, position: i })))
      .returning();

    let number = 1;
    for (const column of cols) {
      const samples = SAMPLE_TASKS[column.status];
      const ranks = generateNKeysBetween(null, null, samples.length);
      await tx.insert(schema.tasks).values(
        samples.map((t, i) => ({
          projectId: project.id,
          number: number++,
          title: t.title,
          priority: t.priority ?? "none",
          dueDate: t.dueInDays === undefined ? null : addDays(today, t.dueInDays),
          blocked: !!t.blockedReason,
          blockedReason: t.blockedReason ?? null,
          status: column.status,
          columnId: column.id,
          rank: ranks[i],
          completedAt: column.status === "done" ? new Date() : null,
        })),
      );
    }
    await tx.insert(schema.tasks).values({
      title: SEED_INBOX_TITLE,
      inboxNumber: sql`nextval('${sql.raw(schema.inboxNumberSeq.seqName!)}')`,
    });
    await tx
      .update(schema.projects)
      .set({ nextTaskNumber: number })
      .where(eq(schema.projects.id, project.id));
  });
}

type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];

/** A project row plus its key alias (the project service always writes both; PRD 5.3). */
async function insertProject(tx: Tx, values: typeof schema.projects.$inferInsert) {
  const [project] = await tx.insert(schema.projects).values(values).returning();
  await tx.insert(schema.projectKeyAliases).values({ key: project.key, projectId: project.id });
  return project;
}

export const LOAD_PROJECT_KEY = "CARGA";
const PRIORITIES: TaskPriority[] = ["none", "low", "medium", "high", "urgent"];

/** 300 cards spread over the five columns, with labels, checklists, due dates and blocks. */
export async function seedLoad(db: Database, total = 300) {
  await db.transaction(async (tx) => {
    await tx.delete(schema.projects).where(eq(schema.projects.key, LOAD_PROJECT_KEY));
    const project = await insertProject(tx, {
      key: LOAD_PROJECT_KEY,
      name: "Carga",
      icon: "🏋️",
      color: "#f97316",
      description: `Projeto de carga com ${total} cartões (pnpm db:seed:load).`,
      nextTaskNumber: total + 1,
    });
    const cols = await tx
      .insert(schema.columns)
      .values(DEFAULT_COLUMNS.map((c, i) => ({ projectId: project.id, ...c, position: i })))
      .returning();
    const labelRows = await tx
      .insert(schema.labels)
      .values(
        [
          ["bug", "#ef4444"],
          ["ui", "#8b5cf6"],
          ["api", "#0ea5e9"],
        ].map(([name, color]) => ({ projectId: project.id, name, color })),
      )
      .returning();

    const perColumn = Math.ceil(total / cols.length);
    const today = new Date();
    const rows: Array<typeof schema.tasks.$inferInsert> = [];
    for (const [c, column] of cols.entries()) {
      const count = Math.min(perColumn, total - c * perColumn);
      const ranks = generateNKeysBetween(null, null, count);
      for (let i = 0; i < count; i++) {
        const n = c * perColumn + i + 1;
        const due = new Date(today.getTime() + ((n % 21) - 7) * 86_400_000);
        rows.push({
          projectId: project.id,
          number: n,
          title: `Cartão de carga ${n}: ${["ajustar", "revisar", "corrigir", "documentar"][n % 4]} o módulo ${n % 17}`,
          priority: PRIORITIES[n % PRIORITIES.length],
          status: column.status,
          columnId: column.id,
          rank: ranks[i],
          dueDate: n % 3 === 0 ? due.toISOString().slice(0, 10) : null,
          blocked: n % 11 === 0,
          blockedReason: n % 11 === 0 ? "Esperando revisão" : null,
          completedAt: column.status === "done" ? today : null,
        });
      }
    }
    const tasks = await tx.insert(schema.tasks).values(rows).returning({ id: schema.tasks.id });
    await tx
      .insert(schema.taskLabels)
      .values(
        tasks
          .filter((_, i) => i % 2 === 0)
          .map((t, i) => ({ taskId: t.id, labelId: labelRows[i % labelRows.length].id })),
      );
    await tx.insert(schema.checklistItems).values(
      tasks
        .filter((_, i) => i % 4 === 0)
        .flatMap((t) =>
          [0, 1, 2].map((position) => ({
            taskId: t.id,
            text: `Passo ${position + 1}`,
            done: position === 0,
            position,
          })),
        ),
    );
  });
}

if (isMainModule(import.meta.url)) {
  const load = process.argv.includes("--load");
  loadLocalEnv();
  const url = databaseUrl();
  const host = new URL(url).hostname;
  // The seed replaces its project. Only local databases, unless explicitly allowed.
  if (!isLocalDatabase(url) && process.env.ALLOW_SEED !== "1") {
    console.error(`Refusing to seed ${host}: not a local database (set ALLOW_SEED=1 to override).`);
    process.exit(1);
  }
  console.log(`Seeding ${host}…`);
  const pool = new Pool({ connectionString: url, max: 1 });
  const db = drizzle({ client: pool, schema });
  (load ? seedLoad(db) : seed(db))
    .then(() => console.log(`Seeded project ${load ? LOAD_PROJECT_KEY : SEED_PROJECT_KEY}.`))
    .catch((error) => {
      console.error("Seed failed:", error);
      process.exitCode = 1;
    })
    .finally(() => pool.end());
}
