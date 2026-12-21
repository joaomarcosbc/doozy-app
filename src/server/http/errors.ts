import { randomUUID } from "node:crypto";

import { pgError } from "@/server/db/errors";
import { DomainError, isDomainError, type ErrorCode } from "@/server/services/errors";

/** HTTP status per domain error code (PRD 5.6). */
export const HTTP_STATUS: Record<ErrorCode, number> = {
  validation_failed: 422,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  version_conflict: 409,
  conflict: 409,
  rate_limited: 429,
};

export type ErrorBody = {
  error: { code: ErrorCode | "internal_error"; message: string; details: Record<string, unknown> };
};

export function errorBody(error: DomainError): ErrorBody {
  return { error: { code: error.code, message: error.message, details: error.details } };
}

/**
 * Turns anything thrown by a service into the PRD error format. Domain errors keep their code;
 * anything else becomes a 500 `internal_error` with a correlation id that is also logged, so the
 * response never leaks internals.
 */
export function toErrorResponse(error: unknown, requestId: string = randomUUID()): Response {
  const headers = { "x-request-id": requestId };
  if (isDomainError(error)) {
    return Response.json(errorBody(error), { status: HTTP_STATUS[error.code], headers });
  }
  console.error(JSON.stringify({ level: "error", requestId, ...describeError(error) }));
  const body: ErrorBody = {
    error: {
      code: "internal_error",
      message: "Unexpected error",
      details: { request_id: requestId },
    },
  };
  return Response.json(body, { status: 500, headers });
}

/**
 * What is safe to log about an unexpected error. Drizzle's messages embed the query parameters
 * (user content, token hashes), so for database errors only the driver's code, constraint and
 * message are kept, never the parameters.
 */
export function describeError(error: unknown): Record<string, unknown> {
  const pg = pgError(error);
  if (pg) {
    const cause = (error as { cause?: { message?: string } }).cause;
    return {
      kind: "database",
      code: pg.code,
      constraint: pg.constraint,
      message: cause?.message ?? pg.message,
    };
  }
  if (error instanceof Error)
    return { kind: error.name, message: error.message, stack: error.stack };
  return { kind: typeof error };
}
