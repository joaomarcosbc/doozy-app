import { describe, expect, it } from "vitest";

import { toFormState } from "@/server/http/form-errors";
import { conflict, notFound, validationFailed, versionConflict } from "@/server/services/errors";

describe("toFormState", () => {
  it("maps validation issues to field errors", () => {
    const state = toFormState(
      validationFailed([
        { path: ["name"], message: "Informe um nome" },
        { path: ["name"], message: "second" },
        { path: ["key"], message: "Chave inválida" },
      ]),
    );
    expect(state.fieldErrors).toEqual({ name: "Informe um nome", key: "Chave inválida" });
    expect(state.message).toBeTruthy();
  });

  it("explains a taken key on the field and in the live region", () => {
    const state = toFormState(conflict("taken", { field: "key", key: "ABC" }));
    expect(state.fieldErrors?.key).toMatch(/já está em uso/);
    expect(state.message).toBeTruthy();
  });

  it("maps version conflicts and missing records to PT-BR messages", () => {
    expect(toFormState(versionConflict("project", 1, {}))).toMatchObject({ conflict: true });
    expect(toFormState(notFound("project", "X")).message).toMatch(/Não encontrado/);
  });

  it("rethrows anything that isn't a domain error", () => {
    expect(() => toFormState(new Error("boom"))).toThrow("boom");
  });
});
