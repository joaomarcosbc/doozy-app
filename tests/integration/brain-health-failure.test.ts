import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";

import type { Actor } from "@/server/auth/actor";
import { brainHealthRuns, suggestions, tasks } from "@/server/db/schema";
import { importPlan } from "@/server/services/plan-import";
import { updateProjectLink } from "@/server/services/project-link";
import { createProject } from "@/server/services/projects";

import { setupTestDb } from "../helpers/db";

// T3.2: the health run that ends an import is a savepoint; when it fails, the import still
// commits. The rules are made to throw.
vi.mock("@/server/brain/health/rules", () => ({
  evaluateHealth: () => {
    throw new Error("rules exploded");
  },
}));

const testDb = setupTestDb();
const JOAO: Actor = { type: "user", id: "u-joao", name: "João" };
const svc = () => ({ db: testDb.db, actor: JOAO });

const PLAN = [
  "## FASE 1 — Canteiros",
  "",
  "### T1.1 — Cadastro",
  "**Depende de:** —",
  "**Prompt:**",
  "> Cadastre.",
  "",
].join("\n");

describe("a failing health run", () => {
  it("never fails the import", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const project = await createProject(svc(), { key: "BHFAIL", name: "Falha" });
    await updateProjectLink(svc(), project.id, {
      appRepo: null,
      brainSource: "upload",
      brainRepo: null,
      planPath: "plano.md",
      questionsPath: null,
      decisionsPath: null,
      brainLocalPath: null,
      automationEnabled: true,
    });
    const imported = await importPlan(svc(), project.id, { markdown: PLAN, source: "upload" });
    expect(imported.created).toBe(1);
    expect(
      await testDb.db.select().from(tasks).where(eq(tasks.projectId, project.id)),
    ).toHaveLength(1);
    expect(
      await testDb.db
        .select()
        .from(brainHealthRuns)
        .where(eq(brainHealthRuns.projectId, project.id)),
    ).toEqual([]);
    expect(
      await testDb.db.select().from(suggestions).where(eq(suggestions.projectId, project.id)),
    ).toEqual([]);
    expect(errors.mock.calls.flat().join(" ")).toContain("rules exploded");
    errors.mockRestore();
  });
});
