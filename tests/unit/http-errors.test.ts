import { afterEach, describe, expect, it, vi } from "vitest";

import { HTTP_STATUS, toErrorResponse } from "@/server/http/errors";
import {
  conflict,
  ERROR_CODES,
  notFound,
  validationFailed,
  versionConflict,
} from "@/server/services/errors";

afterEach(() => vi.restoreAllMocks());

describe("error mapping", () => {
  it("has an HTTP status for every domain code", () => {
    for (const code of ERROR_CODES) expect(HTTP_STATUS[code]).toBeGreaterThanOrEqual(400);
  });

  it("renders domain errors in the PRD format", async () => {
    const res = toErrorResponse(notFound("task", "ABC-9"), "req-1");
    expect(res.status).toBe(404);
    expect(res.headers.get("x-request-id")).toBe("req-1");
    expect(await res.json()).toEqual({
      error: {
        code: "not_found",
        message: "task not found: ABC-9",
        details: { entity: "task", ref: "ABC-9" },
      },
    });
  });

  it("maps conflicts and validation", async () => {
    expect(toErrorResponse(conflict("taken")).status).toBe(409);
    const res = toErrorResponse(validationFailed([{ path: ["key"], message: "bad" }]));
    expect(res.status).toBe(422);
    expect((await res.json()).error.details).toEqual({ issues: [{ path: "key", message: "bad" }] });
  });

  it("carries the current state on version_conflict", async () => {
    const res = toErrorResponse(versionConflict("project", 1, { id: "p", version: 2 }));
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error.code).toBe("version_conflict");
    expect(body.error.details.current).toEqual({ id: "p", version: 2 });
  });

  it("hides unexpected errors behind a correlation id", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const res = toErrorResponse(new Error("connection string postgres://secret"), "req-2");
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body).toEqual({
      error: {
        code: "internal_error",
        message: "Unexpected error",
        details: { request_id: "req-2" },
      },
    });
  });

  it("never logs query parameters of database errors", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const dbError = Object.assign(new Error("Failed query: insert … params: dz_secret_value"), {
      cause: Object.assign(new Error("duplicate key value"), {
        code: "23505",
        constraint: "x_unique",
      }),
    });
    toErrorResponse(dbError, "req-3");
    const logged = spy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(logged).not.toContain("dz_secret_value");
    expect(logged).toContain("23505");
  });
});
