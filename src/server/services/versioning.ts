import { and, eq, getTableColumns, sql, type SQL } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";

import type { Tx } from "@/server/db/client";

import { notFound, versionConflict } from "./errors";

type VersionedTable = PgTable & { id: PgColumn; version: PgColumn };

/**
 * Optimistic update (PRD 5.5): applies `values` and bumps `version` only if the row still has
 * `expectedVersion`. Otherwise throws `version_conflict` with the current row, or `not_found`.
 * Pass `expectedVersion: undefined` to update unconditionally (still bumping the version).
 * Returns the row before and after the change.
 */
export async function updateVersioned<T extends VersionedTable>(
  tx: Tx,
  table: T,
  id: string,
  values: Partial<T["$inferInsert"]>,
  options: { entity: string; expectedVersion?: number },
): Promise<{ before: T["$inferSelect"]; after: T["$inferSelect"] }> {
  // Lock the row so the before-image and the update see the same state.
  const [before] = (await tx
    .select()
    .from(table as PgTable)
    .where(eq(table.id, id))
    .for("update")) as T["$inferSelect"][];
  if (!before) throw notFound(options.entity, id);

  const current = before as { version: number };
  if (options.expectedVersion !== undefined && current.version !== options.expectedVersion) {
    throw versionConflict(options.entity, options.expectedVersion, before);
  }

  const where: SQL = and(eq(table.id, id), eq(table.version, current.version))!;
  const [after] = (await tx
    .update(table as PgTable)
    .set({ ...values, version: sql`${table.version} + 1` } as never)
    .where(where)
    .returning(getTableColumns(table as PgTable))) as T["$inferSelect"][];
  return { before, after };
}
