import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import type { DependencySource, TaskStatus } from "@/lib/domain";
import type { DbOrTx } from "@/server/db/client";
import { projects, taskDependencies, tasks } from "@/server/db/schema";

import { withTransaction, type ServiceContext } from "./context";
import { notFound, validationFailed } from "./errors";
import { findTask, formatTaskRef, type Task } from "./tasks";
import { parseInput } from "./validation";

/** A card this one waits on ("bloqueada por", PRD RF-25). */
export type Dependency = {
  id: string;
  ref: string;
  number: number | null;
  /** The dependency's own project (a manual one may live in another). */
  projectKey: string | null;
  title: string;
  status: TaskStatus;
  planRef: string | null;
  source: DependencySource;
};

/** The cards `taskId` depends on, by project and number. */
export async function dependenciesOf(db: DbOrTx, taskId: string): Promise<Dependency[]> {
  const rows = await db
    .select({
      id: tasks.id,
      number: tasks.number,
      inboxNumber: tasks.inboxNumber,
      projectKey: projects.key,
      title: tasks.title,
      status: tasks.status,
      planRef: tasks.planRef,
      source: taskDependencies.source,
    })
    .from(taskDependencies)
    .innerJoin(tasks, eq(tasks.id, taskDependencies.dependsOnTaskId))
    .leftJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(taskDependencies.taskId, taskId))
    .orderBy(asc(projects.key), asc(tasks.number));
  return rows.map(({ inboxNumber, ...d }) => ({
    ...d,
    ref: formatTaskRef({ number: d.number, inboxNumber }, d.projectKey),
  }));
}

export const dependencyInput = z.object({ dependsOn: z.string().trim().min(1).max(80) }).strict();
export type DependencyInput = z.input<typeof dependencyInput>;

/**
 * Every write to dependencies takes this lock, so two writes can't each pass the cycle check and
 * together close a cycle (A → B and B → A at once). Writes are rare; one lock for all is enough.
 */
const lockDependencies = (db: DbOrTx) =>
  db.execute(sql`select pg_advisory_xact_lock(hashtext('task_dependencies'))`);

async function resolve(db: DbOrTx, ref: string, field: string): Promise<Task> {
  const task = await findTask(db, ref);
  if (!task) {
    if (field === "task") throw notFound("task", ref);
    throw validationFailed([{ path: [field], message: `Cartão ${ref} não encontrado` }]);
  }
  return task;
}

/**
 * `ref` waits on `dependsOn` (a manual dependency). Both are project cards; no card may depend on
 * itself, and no dependency may close a cycle: the refusal names the path. Adding one that already
 * exists changes nothing.
 */
export async function addDependency(
  svc: ServiceContext,
  ref: string,
  input: DependencyInput,
): Promise<Dependency[]> {
  const { dependsOn } = parseInput(dependencyInput, input);
  return withTransaction(svc, async ({ tx, record }) => {
    await lockDependencies(tx);
    const task = await resolve(tx, ref, "task");
    const target = await resolve(tx, dependsOn, "dependsOn");
    if (task.projectId === null || target.projectId === null) {
      throw validationFailed([
        {
          path: [task.projectId === null ? "task" : "dependsOn"],
          message: "Cartões da Inbox não têm dependências; mande para um projeto antes",
        },
      ]);
    }
    if (task.id === target.id) {
      throw validationFailed([
        { path: ["dependsOn"], message: "Um cartão não pode depender de si mesmo" },
      ]);
    }
    const [existing] = await tx
      .select({ source: taskDependencies.source })
      .from(taskDependencies)
      .where(
        and(eq(taskDependencies.taskId, task.id), eq(taskDependencies.dependsOnTaskId, target.id)),
      );
    if (existing) return dependenciesOf(tx, task.id);

    const cycle = await pathBetween(tx, target.id, task.id);
    if (cycle) {
      const refs = await refsOf(tx, [task.id, ...cycle]);
      throw validationFailed([
        {
          path: ["dependsOn"],
          message: `Criaria um ciclo: ${refs.join(" → ")}`,
        },
      ]);
    }

    await tx
      .insert(taskDependencies)
      .values({ taskId: task.id, dependsOnTaskId: target.id, source: "manual" });
    const [taskRef, targetRef] = await refsOf(tx, [task.id, target.id]);
    await record({
      action: "task.dependency_added",
      entityType: "task",
      entityId: task.id,
      projectId: task.projectId,
      taskId: task.id,
      diff: { ref: taskRef, depends_on: targetRef, title: target.title },
    });
    return dependenciesOf(tx, task.id);
  });
}

/** Removes a manual dependency. A plan one comes from the brain: change the plan instead. */
export async function removeDependency(
  svc: ServiceContext,
  ref: string,
  input: DependencyInput,
): Promise<Dependency[]> {
  const { dependsOn } = parseInput(dependencyInput, input);
  return withTransaction(svc, async ({ tx, record }) => {
    await lockDependencies(tx);
    const task = await resolve(tx, ref, "task");
    const target = await resolve(tx, dependsOn, "dependsOn");
    const [existing] = await tx
      .select({ source: taskDependencies.source })
      .from(taskDependencies)
      .where(
        and(eq(taskDependencies.taskId, task.id), eq(taskDependencies.dependsOnTaskId, target.id)),
      );
    if (!existing) return dependenciesOf(tx, task.id);
    if (existing.source === "plan") {
      throw validationFailed([
        {
          path: ["dependsOn"],
          message: "Esta dependência vem do plano. Mude o plano no brain e reimporte",
        },
      ]);
    }
    await tx
      .delete(taskDependencies)
      .where(
        and(eq(taskDependencies.taskId, task.id), eq(taskDependencies.dependsOnTaskId, target.id)),
      );
    const [taskRef, targetRef] = await refsOf(tx, [task.id, target.id]);
    await record({
      action: "task.dependency_removed",
      entityType: "task",
      entityId: task.id,
      projectId: task.projectId,
      taskId: task.id,
      diff: { ref: taskRef, depends_on: targetRef, title: target.title },
    });
    return dependenciesOf(tx, task.id);
  });
}

/**
 * A chain of dependencies from `from` to `to` (both included), or null. Walks "depends on" edges;
 * the depth cap only guards against a cycle already in the data.
 */
async function pathBetween(db: DbOrTx, from: string, to: string): Promise<string[] | null> {
  const result = await db.execute<{ path: string[] }>(sql`
    with recursive walk(id, path) as (
      select ${from}::uuid, array[${from}::uuid]
      union all
      select d.depends_on_task_id, walk.path || d.depends_on_task_id
      from walk
      join ${taskDependencies} d on d.task_id = walk.id
      where not d.depends_on_task_id = any(walk.path) and cardinality(walk.path) < 1000
    )
    select path from walk where id = ${to}::uuid limit 1
  `);
  const row = result.rows[0];
  return row ? row.path : null;
}

/** KEY-N of each id, in the given order. */
async function refsOf(db: DbOrTx, ids: string[]): Promise<string[]> {
  const rows = await db
    .select({
      id: tasks.id,
      number: tasks.number,
      inboxNumber: tasks.inboxNumber,
      key: projects.key,
    })
    .from(tasks)
    .leftJoin(projects, eq(projects.id, tasks.projectId))
    .where(inArray(tasks.id, ids));
  const byId = new Map(rows.map((r) => [r.id, formatTaskRef(r, r.key)]));
  return ids.map((id) => byId.get(id) ?? id);
}
