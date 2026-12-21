export type FieldChange = { from: unknown; to: unknown };

/** Long text (descriptions, comments) is kept in history up to this many characters. */
export const HISTORY_TEXT_LIMIT = 2_000;

/** Text for a history diff: as is, or cut at HISTORY_TEXT_LIMIT with an ellipsis. */
export function clipText(text: string): string {
  return text.length <= HISTORY_TEXT_LIMIT ? text : `${text.slice(0, HISTORY_TEXT_LIMIT)}…`;
}

function same(a: unknown, b: unknown): boolean {
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  if (typeof a === "object" && a !== null && typeof b === "object" && b !== null) {
    return JSON.stringify(a) === JSON.stringify(b);
  }
  return a === b;
}

/** Before → after for the given fields, only the ones that changed. */
export function diffFields<T extends Record<string, unknown>>(
  before: T,
  after: T,
  fields: ReadonlyArray<keyof T & string>,
): Record<string, FieldChange> {
  const changes: Record<string, FieldChange> = {};
  for (const field of fields) {
    if (!same(before[field], after[field]))
      changes[field] = { from: before[field], to: after[field] };
  }
  return changes;
}
