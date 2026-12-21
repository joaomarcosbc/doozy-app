import { readFileSync } from "node:fs";
import { join } from "node:path";

import { compileErrors, validate } from "@readme/openapi-parser";
import { describe, expect, it } from "vitest";

import { ENDPOINTS } from "@/server/api/endpoints";
import { openApiDocument } from "@/server/api/openapi";

describe("OpenAPI document", () => {
  it("is a valid OpenAPI 3.1 document (lint)", async () => {
    // validate() dereferences in place: give it a copy.
    const result = await validate(structuredClone(openApiDocument()) as never);
    if (!result.valid) expect.fail(compileErrors(result));
    expect(result.valid).toBe(true);
  });

  it("documents every endpoint once, with unique operation ids", () => {
    const doc = openApiDocument();
    const ops = Object.values(doc.paths).flatMap((p) => Object.keys(p));
    expect(ops).toHaveLength(ENDPOINTS.length);
    expect(new Set(ENDPOINTS.map((e) => e.operationId)).size).toBe(ENDPOINTS.length);
  });
});

describe("route files", () => {
  it("every endpoint has a route file exporting its method", () => {
    for (const ep of ENDPOINTS) {
      const file = join("src/app/api/v1", ep.path.replace(/\{(\w+)\}/g, "[$1]"), "route.ts");
      const source = readFileSync(file, "utf8");
      expect(source, file).toContain(`apiRoute("${ep.path}")`);
      expect(source, `${file} exports ${ep.method}`).toMatch(
        new RegExp(`export const \\{[^}]*\\b${ep.method}\\b[^}]*\\}`),
      );
    }
  });
});
