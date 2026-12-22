import { describe, expect, it } from "vitest";

import type { Actor } from "@/server/auth/actor";
import { DomainError } from "@/server/services/errors";
import { importPlan } from "@/server/services/plan-import";
import { updateProjectLink } from "@/server/services/project-link";
import { createProject } from "@/server/services/projects";
import { getTaskPlanContext } from "@/server/services/task-plan";
import { createTask, getTask, updateTask } from "@/server/services/tasks";

import { setupTestDb } from "../helpers/db";

const testDb = setupTestDb();
const JOAO: Actor = { type: "user", id: "u-joao", name: "João" };
const ctx = () => ({ db: testDb.db, actor: JOAO });

const PLAN = `# Plano

## FASE 0 — Fundação

### T0.1 — Esqueleto
**Status:** FEITO 01/12/2026.
**Depende de:** —
**Prompt:**
> Crie o esqueleto.

**Critérios de aceite:**
- [x] Abre.

### T0.2 — Banco
**Depende de:** T0.1
**Prompt:**
> Modele o banco.

**Critérios de aceite:**
- [ ] Migra.

**Como ficou:**
- Ainda nada.

> ⚠️ **PENDÊNCIA:** quem apaga? Ver P3.
`;

let n = 0;
async function setup() {
  const key = `TP${String.fromCharCode(65 + n++)}`;
  const project = await createProject(ctx(), { key, name: `Plano ${key}` });
  await importPlan(ctx(), key, { markdown: PLAN, source: "upload" });
  return { project, key };
}

const errorOf = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e as DomainError;
  }
  throw new Error("expected a domain error");
};

describe("plan card (T2.5)", () => {
  it("refuses to rename a plan card: the brain owns the title", async () => {
    const { key } = await setup();
    const card = await getTask(ctx(), `${key}-2`);
    expect(card.planRef).toBe("T0.2");

    const error = await errorOf(updateTask(ctx(), card.id, { title: "Outro nome" }));
    expect(error).toBeInstanceOf(DomainError);
    expect(error.code).toBe("validation_failed");
    expect(JSON.stringify(error.details)).toContain("O título vem do plano");
    expect((await getTask(ctx(), card.id)).title).toBe("T0.2 — Banco");

    // The same title is no change, and everything else stays editable.
    const after = await updateTask(ctx(), card.id, {
      title: "T0.2 — Banco",
      descriptionMd: "Minhas notas",
      priority: "high",
    });
    expect(after.descriptionMd).toBe("Minhas notas");
    expect(after.priority).toBe("high");
  });

  it("lets a card gone from the plan, or a manual one, be renamed", async () => {
    const { key } = await setup();
    await importPlan(ctx(), key, {
      markdown: PLAN.split("### T0.2")[0],
      source: "upload",
    });
    const gone = await getTask(ctx(), `${key}-2`);
    expect(gone.planRemovedAt).not.toBeNull();
    expect((await updateTask(ctx(), gone.id, { title: "Banco (antigo)" })).title).toBe(
      "Banco (antigo)",
    );

    const manual = await createTask(ctx(), { project: key, title: "Manual" });
    expect((await updateTask(ctx(), manual.id, { title: "Renomeado" })).title).toBe("Renomeado");
  });

  it("gives the panel the phase, the dependencies and the brain", async () => {
    const { key } = await setup();
    await updateProjectLink(
      ctx(),
      key,
      {
        appRepo: null,
        brainSource: "upload",
        brainRepo: null,
        planPath: "produto/plano.md",
        questionsPath: null,
        decisionsPath: null,
        brainLocalPath: "~/dev/horta/brain",
        automationEnabled: false,
      },
      {},
    );
    const card = await getTask(ctx(), `${key}-2`);
    const plan = await getTaskPlanContext(ctx(), card);
    expect(plan.epic).toEqual({ planRef: "FASE 0", title: "FASE 0 — Fundação" });
    expect(plan.dependencies).toEqual([
      expect.objectContaining({
        ref: `${key}-1`,
        number: 1,
        projectKey: key,
        title: "T0.1 — Esqueleto",
        status: "done",
        planRef: "T0.1",
        source: "plan",
      }),
    ]);
    expect(plan.brain).toEqual({
      source: "upload",
      repo: null,
      planPath: "produto/plano.md",
      localPath: "~/dev/horta/brain",
    });
    expect(card.planPendencies).toEqual(["**PENDÊNCIA:** quem apaga? Ver P3."]);
    expect(card.planNotes).toContain("Ainda nada.");
  });

  it("gives an Inbox card no brain and no plan", async () => {
    const card = await createTask(ctx(), { title: "Ideia solta" });
    const plan = await getTaskPlanContext(ctx(), card);
    expect(plan).toEqual({
      epic: null,
      dependencies: [],
      brain: { source: null, repo: null, planPath: null, localPath: null },
    });
  });
});
