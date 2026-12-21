import { and, asc, count, eq } from "drizzle-orm";

import type { TaskStatus } from "@/lib/domain";
import {
  createColumnInput,
  reorderColumnsInput,
  updateColumnInput,
  type CreateColumnInput,
  type ReorderColumnsInput,
  type UpdateColumnInput,
} from "@/lib/schemas/column";
import type { Tx } from "@/server/db/client";
import { columns, projects, tasks } from "@/server/db/schema";

import { withTransaction, type ServiceContext } from "./context";
import { diffFields } from "./diff";
import { conflict, notFound, validationFailed } from "./errors";
import { findProject } from "./projects";
import { parseInput } from "./validation";
import { updateVersioned } from "./versioning";

// Column rules (PRD 5.1): every column has a fixed status; a project keeps at least one column per
// status; only an empty column can be deleted or change status. Every write locks the project row
// first, so concurrent column changes on one project run one at a time (two deletes can't both
// remove "the other" last column of a status).

export type Column = typeof columns.$inferSelect;

async function lockProject(tx: Tx, ref: string) {
  const found = await findProject(tx, ref);
  if (!found) throw notFound("project", ref);
  await tx
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.id, found.id))
    .for("update");
  return found;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The column, read again *after* its project is locked: a row read before the lock could be stale
 * by the time the lock is granted (another write changed its status or version meanwhile).
 */
async function lockColumn(tx: Tx, columnId: string) {
  if (!UUID.test(columnId)) throw notFound("column", columnId);
  const [first] = await tx
    .select({ projectId: columns.projectId })
    .from(columns)
    .where(eq(columns.id, columnId));
  if (!first) throw notFound("column", columnId);
  await lockProject(tx, first.projectId);
  const [column] = await tx.select().from(columns).where(eq(columns.id, columnId)).for("update");
  if (!column) throw notFound("column", columnId);
  return column;
}

async function columnsOf(tx: Tx, projectId: string) {
  return tx
    .select()
    .from(columns)
    .where(eq(columns.projectId, projectId))
    .orderBy(asc(columns.position), asc(columns.createdAt));
}

async function taskCount(tx: Tx, columnId: string) {
  const [{ n }] = await tx.select({ n: count() }).from(tasks).where(eq(tasks.columnId, columnId));
  return n;
}

function lastOfStatus(all: Column[], column: Column) {
  return all.filter((c) => c.status === column.status).length === 1;
}

/** Adds a column at the end of the board. */
export async function createColumn(
  svc: ServiceContext,
  projectRef: string,
  input: CreateColumnInput,
): Promise<Column> {
  const data = parseInput(createColumnInput, input);
  return withTransaction(svc, async ({ tx, record }) => {
    const project = await lockProject(tx, projectRef);
    const existing = await columnsOf(tx, project.id);
    const [column] = await tx
      .insert(columns)
      .values({ ...data, projectId: project.id, position: existing.length })
      .returning();
    await record({
      action: "column.created",
      entityType: "column",
      entityId: column.id,
      projectId: project.id,
      diff: { name: column.name, status: column.status },
    });
    return column;
  });
}

/** Renames a column, or changes the status of an empty one. */
export async function updateColumn(
  svc: ServiceContext,
  columnId: string,
  input: UpdateColumnInput,
  options: { expectedVersion?: number } = {},
): Promise<Column> {
  const patch = parseInput(updateColumnInput, input);
  return withTransaction(svc, async ({ tx, record }) => {
    const column = await lockColumn(tx, columnId);
    if (patch.status && patch.status !== column.status) {
      if ((await taskCount(tx, column.id)) > 0) {
        throw conflict("Only an empty column can change status", { reason: "column_not_empty" });
      }
      if (lastOfStatus(await columnsOf(tx, column.projectId), column)) {
        throw conflict(`The project needs a column for status ${column.status}`, {
          reason: "last_column_of_status",
          status: column.status,
        });
      }
    }
    const { before, after, changed } = await updateVersioned(tx, columns, column.id, patch, {
      entity: "column",
      expectedVersion: options.expectedVersion,
    });
    if (changed) {
      await record({
        action: "column.updated",
        entityType: "column",
        entityId: after.id,
        projectId: after.projectId,
        diff: diffFields(before, after, ["name", "status"]),
      });
    }
    return after;
  });
}

/** Sets the board order. `columnIds` must list every column of the project exactly once. */
export async function reorderColumns(
  svc: ServiceContext,
  projectRef: string,
  input: ReorderColumnsInput,
): Promise<Column[]> {
  const { columnIds } = parseInput(reorderColumnsInput, input);
  return withTransaction(svc, async ({ tx, record }) => {
    const project = await lockProject(tx, projectRef);
    const current = await columnsOf(tx, project.id);
    const known = new Set(current.map((c) => c.id));
    if (
      columnIds.length !== current.length ||
      new Set(columnIds).size !== columnIds.length ||
      columnIds.some((id) => !known.has(id))
    ) {
      throw validationFailed(
        [{ path: ["columnIds"], message: "List every column of the project exactly once" }],
        "Invalid column order",
      );
    }
    if (columnIds.every((id, i) => current[i].id === id)) return current;
    for (const [position, id] of columnIds.entries()) {
      await tx.update(columns).set({ position }).where(eq(columns.id, id));
    }
    const byId = new Map(current.map((c) => [c.id, c]));
    await record({
      action: "column.reordered",
      entityType: "project",
      entityId: project.id,
      projectId: project.id,
      diff: {
        order: {
          from: current.map((c) => c.name),
          to: columnIds.map((id) => byId.get(id)!.name),
        },
      },
    });
    return columnIds.map((id, position) => ({ ...byId.get(id)!, position }));
  });
}

/** Deletes an empty column that isn't the last of its status. */
export async function deleteColumn(
  svc: ServiceContext,
  columnId: string,
  options: { expectedVersion?: number } = {},
): Promise<void> {
  await withTransaction(svc, async ({ tx, record }) => {
    const column = await lockColumn(tx, columnId);
    if (options.expectedVersion !== undefined && options.expectedVersion !== column.version) {
      // Reuse updateVersioned's checks (positive integer, version_conflict with the current row).
      await updateVersioned(
        tx,
        columns,
        column.id,
        {},
        {
          entity: "column",
          expectedVersion: options.expectedVersion,
        },
      );
    }
    if ((await taskCount(tx, column.id)) > 0) {
      throw conflict("Only an empty column can be deleted", { reason: "column_not_empty" });
    }
    const all = await columnsOf(tx, column.projectId);
    if (lastOfStatus(all, column)) {
      throw conflict(`The project needs a column for status ${column.status}`, {
        reason: "last_column_of_status",
        status: column.status,
      });
    }
    await tx.delete(columns).where(eq(columns.id, column.id));
    // Close the gap so positions stay 0..n-1.
    const rest = all.filter((c) => c.id !== column.id);
    for (const [position, c] of rest.entries()) {
      if (c.position !== position) {
        await tx.update(columns).set({ position }).where(eq(columns.id, c.id));
      }
    }
    await record({
      action: "column.deleted",
      entityType: "column",
      entityId: column.id,
      projectId: column.projectId,
      diff: { name: column.name, status: column.status },
    });
  });
}

/** First column with a status (PRD 5.1: changing status moves the card there). */
export async function firstColumnOf(tx: Tx, projectId: string, status: TaskStatus) {
  const [column] = await tx
    .select()
    .from(columns)
    .where(and(eq(columns.projectId, projectId), eq(columns.status, status)))
    .orderBy(asc(columns.position))
    .limit(1);
  return column;
}
