import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { questionRefs } from "@/lib/plan";
import type { Actor } from "@/server/auth/actor";
import { parsePlan } from "@/server/brain/plan-parser";
import { parseQuestions } from "@/server/brain/questions-parser";
import { nextTask } from "@/server/services/agent-work";
import { importPlan } from "@/server/services/plan-import";
import { createProject } from "@/server/services/projects";

import { setupTestDb } from "../helpers/db";

// João's own Doozy plan, when the brain is on this machine (never in CI). Only refs are compared:
// nothing of the brain's text is kept here.
const BRAIN = join(homedir(), "dev/doozy/brain");
const PLAN = join(BRAIN, "produto/Plano-Implementacao.md");
const QUESTIONS = join(BRAIN, "operacao/perguntas-em-aberto.md");

const testDb = setupTestDb();
const JOAO: Actor = { type: "user", id: "u-joao", name: "João" };

/**
 * The expected pick, from the parsed files alone: the plan's first task (by phase, then task
 * number) that isn't done, whose dependencies are all done and whose pendencies cite only
 * answered questions.
 */
function expectedNext(planMd: string, questionsMd: string | null): string | null {
  const plan = parsePlan(planMd);
  const answered = new Set(
    (questionsMd ? parseQuestions(questionsMd).questions : [])
      .filter((q) => q.state === "answered")
      .map((q) => q.ref),
  );
  const byRef = new Map(plan.tasks.map((t) => [t.ref, t]));
  const phaseOrder = new Map(plan.phases.map((p) => [p.ref, p.position]));
  const deps = (t: (typeof plan.tasks)[number]) => {
    const on = new Set(t.dependsOn);
    for (const phase of t.dependsOnPhases) {
      for (const other of plan.tasks) {
        if (other.phaseRef === phase && (phase !== t.phaseRef || other.position < t.position)) {
          on.add(other.ref);
        }
      }
    }
    on.delete(t.ref);
    return [...on];
  };
  const minor = (ref: string) => Number(/^[A-Z]+\d+\.(\d+)/i.exec(ref)?.[1] ?? Infinity);
  const ordered = [...plan.tasks].sort(
    (a, b) =>
      (phaseOrder.get(a.phaseRef ?? "") ?? Infinity) -
        (phaseOrder.get(b.phaseRef ?? "") ?? Infinity) ||
      minor(a.ref) - minor(b.ref) ||
      a.position - b.position,
  );
  const ready = ordered.find(
    (t) =>
      !t.done &&
      deps(t).every((d) => byRef.get(d)?.done) &&
      t.pendencies.every((p) => {
        const refs = questionRefs(p);
        return refs.length > 0 && refs.every((r) => answered.has(r));
      }),
  );
  return ready?.ref ?? null;
}

describe.skipIf(!existsSync(PLAN))("next_task on the Doozy plan (real brain)", () => {
  it("returns the first task not done whose dependencies are all done", async () => {
    const planMd = readFileSync(PLAN, "utf8");
    const questionsMd = existsSync(QUESTIONS) ? readFileSync(QUESTIONS, "utf8") : null;
    const svc = { db: testDb.db, actor: JOAO };
    await createProject(svc, { key: "DOOZY", name: "Doozy" });
    await importPlan(svc, "DOOZY", {
      markdown: planMd,
      source: "upload",
      questions: questionsMd
        ? { markdown: questionsMd, path: "operacao/perguntas-em-aberto.md" }
        : null,
    });

    const expected = expectedNext(planMd, questionsMd);
    const next = await nextTask(svc, "DOOZY");
    expect(next.task?.planRef ?? null).toBe(expected);
    if (next.task) {
      expect(next.task.status).not.toBe("done");
      expect(next.task.dependencies.every((d) => d.status === "done")).toBe(true);
      expect(next.reason).toContain(next.task.planRef!);
    }
  });
});
