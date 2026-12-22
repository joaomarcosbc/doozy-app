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
export const lockDependencies = (db: DbOrTx) =>
  db.execute(sql`select pg_advisory_xact_lock(hashtext('task_dependencies'))`);

/** A missing `dependsOn` is bad input when adding, and a missing resource when removing. */
async function resolve(
  db: DbOrTx,
  ref: string,
  field: "task" | "dependsOn" | "url",
): Promise<Task> {
  const task = await findTask(db, ref);
  if (!task) {
    if (field === "dependsOn") {
      throw validationFailed([{ path: [field], message: `Cartão ${ref} não encontrado` }]);
    }
    throw notFound("task", ref);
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
          path: [task.projectId === null ? "ref" : "dependsOn"],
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
    const target = await resolve(tx, dependsOn, "url");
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
 * A chain of dependencies from `from` to `to` (both included), or null: a breadth-first search over
 * cards, each visited once, so a dense plan (every task of a phase waiting on all earlier ones)
 * stays linear. The reachable edges come in one query; the walk is here.
 */
export async function pathBetween(db: DbOrTx, from: string, to: string): Promise<string[] | null> {
  if (from === to) return [from];
  const result = await db.execute<{ task_id: string; depends_on_task_id: string }>(sql`
    with recursive reach(id) as (
      select ${from}::uuid
      union
      select d.depends_on_task_id from reach join ${taskDependencies} d on d.task_id = reach.id
    )
    select d.task_id, d.depends_on_task_id
    from ${taskDependencies} d join reach on reach.id = d.task_id
  `);
  const next = new Map<string, string[]>();
  for (const e of result.rows) {
    next.set(e.task_id, [...(next.get(e.task_id) ?? []), e.depends_on_task_id]);
  }
  const parent = new Map<string, string>([[from, from]]);
  const queue = [from];
  while (queue.length > 0) {
    const id = queue.shift()!;
    for (const dep of next.get(id) ?? []) {
      if (parent.has(dep)) continue;
      parent.set(dep, id);
      if (dep === to) {
        const path = [to];
        while (path[0] !== from) path.unshift(parent.get(path[0])!);
        return path;
      }
      queue.push(dep);
    }
  }
  return null;
}

/** KEY-N of each id, in the given order. */
export async function refsOf(db: DbOrTx, ids: string[]): Promise<string[]> {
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
