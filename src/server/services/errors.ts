/**
 * Domain errors with stable codes (PRD 5.6). Services throw these; the API, MCP and Server Actions
 * translate them (src/server/http/errors.ts). Never throw raw strings or HTTP concepts from a service.
 */
export const ERROR_CODES = [
  "not_found",
  "validation_failed",
  "version_conflict",
  "conflict",
  "forbidden",
  "unauthorized",
  "rate_limited",
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export class DomainError extends Error {
  readonly code: ErrorCode;
  readonly details: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "DomainError";
    this.code = code;
    this.details = details;
  }
}

export function isDomainError(error: unknown): error is DomainError {
  return error instanceof DomainError;
}

export const notFound = (entity: string, ref: string) =>
  new DomainError("not_found", `${entity} not found: ${ref}`, { entity, ref });

export const conflict = (message: string, details: Record<string, unknown> = {}) =>
  new DomainError("conflict", message, details);

export const forbidden = (message = "Not allowed") => new DomainError("forbidden", message);

export const unauthorized = (message = "Authentication required") =>
  new DomainError("unauthorized", message);

/** `issues` follow zod's shape: a path and a message per problem. */
export const validationFailed = (
  issues: Array<{ path: PropertyKey[]; message: string }>,
  message = "Invalid input",
) =>
  new DomainError("validation_failed", message, {
    issues: issues.map((i) => ({ path: i.path.map(String).join("."), message: i.message })),
  });

/** Optimistic concurrency failure (PRD 5.5): carries the current state so the caller can decide. */
export const versionConflict = (entity: string, expected: number, current: unknown) =>
  new DomainError("version_conflict", `${entity} was changed by someone else`, {
    entity,
    expected_version: expected,
    current,
  });
