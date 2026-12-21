import { and, eq, getTableColumns, sql, type SQL } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";

import type { Tx } from "@/server/db/client";

import { notFound, validationFailed, versionConflict } from "./errors";

type VersionedTable = PgTable & { id: PgColumn; version: PgColumn };

/**
 * Optimistic update (PRD 5.5): applies `values` and bumps `version` only if the row still has
 * `expectedVersion`. Otherwise throws `version_conflict` with the current row, or `not_found`.
 * Pass `expectedVersion: undefined` to update unconditionally.
 * If no value actually changes, nothing is written and the version stays (a no-op PATCH must not
 * make the next If-Match fail). Returns the row before and after, and whether it changed.
 */
export async function updateVersioned<T extends VersionedTable>(
  tx: Tx,
  table: T,
  id: string,
  values: Partial<T["$inferInsert"]>,
  options: { entity: string; expectedVersion?: number },
): Promise<{ before: T["$inferSelect"]; after: T["$inferSelect"]; changed: boolean }> {
  const { expectedVersion } = options;
  if (
    expectedVersion !== undefined &&
    (!Number.isInteger(expectedVersion) || expectedVersion < 1)
  ) {
    throw validationFailed([{ path: ["version"], message: "Expected a positive integer version" }]);
  }
  // Lock the row so the before-image and the update see the same state.
  const [before] = (await tx
    .select()
    .from(table as PgTable)
    .where(eq(table.id, id))
    .for("update")) as T["$inferSelect"][];
  if (!before) throw notFound(options.entity, id);

  const current = before as Record<string, unknown> & { version: number };
  if (expectedVersion !== undefined && current.version !== expectedVersion) {
    throw versionConflict(options.entity, expectedVersion, before);
  }

  const changed = Object.entries(values).some(
    ([key, value]) => value !== undefined && !sameValue(current[key], value),
  );
  if (!changed) return { before, after: before, changed: false };

  const where: SQL = and(eq(table.id, id), eq(table.version, current.version))!;
  const [after] = (await tx
    .update(table as PgTable)
    .set({ ...values, version: sql`${table.version} + 1` } as never)
    .where(where)
    .returning(getTableColumns(table as PgTable))) as T["$inferSelect"][];
  return { before, after, changed: true };
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  if (typeof a === "object" && a !== null && typeof b === "object" && b !== null) {
    return JSON.stringify(a) === JSON.stringify(b);
  }
  return a === b;
}
