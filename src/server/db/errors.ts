type PgErrorLike = { code?: string; constraint?: string; message?: string };

/** Postgres error fields, from the error itself or its cause (Drizzle wraps driver errors). */
export function pgError(error: unknown): PgErrorLike | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const e = error as PgErrorLike & { cause?: unknown };
  if (typeof e.code === "string") return e;
  return e.cause ? pgError(e.cause) : undefined;
}

export function isUniqueViolation(error: unknown, constraint?: string): boolean {
  const pg = pgError(error);
  return pg?.code === "23505" && (constraint === undefined || pg.constraint === constraint);
}
