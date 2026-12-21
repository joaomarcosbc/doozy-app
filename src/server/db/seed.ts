/**
 * `pnpm db:seed`: an "Exemplo" project (key EX) with tasks in every column.
 * Idempotent: replaces the EX project on each run. Refuses to run against production.
 */
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { generateNKeysBetween } from "fractional-indexing";
import { Pool } from "pg";

import { DEFAULT_COLUMNS, type TaskPriority, type TaskStatus } from "@/lib/domain";

import type { Database } from "./client";
import { databaseUrl } from "./env";
import { loadLocalEnv } from "./load-env";
import { isMainModule } from "./migrate";
import * as schema from "./schema";

const SAMPLE_TASKS: Record<TaskStatus, Array<{ title: string; priority?: TaskPriority }>> = {
  backlog: [{ title: "Pesquisar atalhos de teclado" }, { title: "Ideias para o PWA" }],
  todo: [{ title: "Escrever a página de login", priority: "high" }, { title: "Configurar o CI" }],
  in_progress: [{ title: "Modelar o banco", priority: "urgent" }],
  review: [{ title: "Revisar o tema escuro", priority: "medium" }],
  done: [{ title: "Criar o projeto Next.js" }],
};

export const SEED_PROJECT_KEY = "EX";

export async function seed(db: Database) {
  await db.transaction(async (tx) => {
    await tx.delete(schema.projects).where(eq(schema.projects.key, SEED_PROJECT_KEY));
    const [project] = await tx
      .insert(schema.projects)
      .values({
        key: SEED_PROJECT_KEY,
        name: "Exemplo",
        icon: "🧪",
        color: "#6366f1",
        description: "Projeto de exemplo criado pelo seed.",
      })
      .returning();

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
          status: column.status,
          columnId: column.id,
          rank: ranks[i],
          completedAt: column.status === "done" ? new Date() : null,
        })),
      );
    }
    await tx
      .update(schema.projects)
      .set({ nextTaskNumber: number })
      .where(eq(schema.projects.id, project.id));
  });
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

if (isMainModule(import.meta.url)) {
  loadLocalEnv();
  const url = databaseUrl();
  const host = new URL(url).hostname;
  // The seed replaces project EX. Only local databases, unless explicitly allowed.
  if (!LOCAL_HOSTS.has(host) && process.env.ALLOW_SEED !== "1") {
    console.error(`Refusing to seed ${host}: not a local database (set ALLOW_SEED=1 to override).`);
    process.exit(1);
  }
  console.log(`Seeding ${host}…`);
  const pool = new Pool({ connectionString: url, max: 1 });
  seed(drizzle({ client: pool, schema }))
    .then(() => console.log(`Seeded project ${SEED_PROJECT_KEY}.`))
    .catch((error) => {
      console.error("Seed failed:", error);
      process.exitCode = 1;
    })
    .finally(() => pool.end());
}
