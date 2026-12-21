import { sql, type AnyColumn, type SQL } from "drizzle-orm";

import { validationFailed } from "./errors";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/;

/**
 * Keyset pagination over `(timestamp, id)`, newest first. The cursor is the last row's exact
 * timestamp (microseconds, as Postgres has it; a JS Date would lose them) and id, base64url.
 */
export function cursorStamp(column: AnyColumn): SQL<string> {
  return sql<string>`to_char(${column} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
}

export function encodeCursor(at: string, id: string): string {
  return Buffer.from(`${at}|${id}`).toString("base64url");
}

export function decodeCursor(cursor: string): { at: string; id: string } {
  const [at = "", id = ""] = Buffer.from(cursor, "base64url").toString().split("|");
  // A real instant too (the pattern lets "2026-13-45" through; Postgres would refuse it).
  const ms = STAMP.test(at) ? Date.parse(`${at.slice(0, 23)}Z`) : NaN;
  const real = !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 23) === at.slice(0, 23);
  if (!real || !UUID.test(id)) {
    throw validationFailed([{ path: ["cursor"], message: "Invalid cursor" }]);
  }
  return { at, id };
}

/** Rows strictly after the cursor, in `ORDER BY stamp DESC, id DESC`. */
export function afterCursor(stamp: AnyColumn, id: AnyColumn, cursor: string | undefined) {
  if (!cursor) return undefined;
  const { at, id: lastId } = decodeCursor(cursor);
  return sql`(${stamp}, ${id}) < (${at}::timestamptz, ${lastId}::uuid)`;
}
