import { describe, expect, it } from "vitest";

import { criteriaBlock, splitBlock } from "@/lib/ai-actions";
import { criteriaOutput, nextTaskOutput, splitOutput } from "@/server/services/ai-actions";
import { buildAiRequest } from "@/server/services/ai";

const card = {
  projectId: "p",
  archivedAt: null,
  status: "backlog",
  planRef: null,
  planRemovedAt: null,
  planCriteria: null,
};

describe("which cards the actions take (T3.5)", () => {
  it("split: project cards, not done or archived", () => {
    expect(splitBlock(card)).toBeNull();
    expect(splitBlock({ ...card, projectId: null })).toBe("task_in_inbox");
    expect(splitBlock({ ...card, status: "done" })).toBe("card_done");
    expect(splitBlock({ ...card, archivedAt: new Date() })).toBe("card_archived");
  });

  it("criteria: manual cards, or plan cards without criteria (or out of the plan)", () => {
    const plan = { ...card, planRef: "T1.1", planCriteria: [{ text: "x" }] };
    expect(criteriaBlock(card)).toBeNull();
    expect(criteriaBlock(plan)).toBe("criteria_in_plan");
    expect(criteriaBlock({ ...plan, planCriteria: [] })).toBeNull();
    expect(criteriaBlock({ ...plan, planRemovedAt: new Date() })).toBeNull();
  });
});

describe("output schemas", () => {
  const part = { title: "A", prompt: "a", criteria: ["a"] };

  it("next task: only a candidate", () => {
    const schema = nextTaskOutput(["ABC-1", "ABC-2"]);
    expect(schema.safeParse({ task_ref: "ABC-2", rationale: "r" }).success).toBe(true);
    expect(schema.safeParse({ task_ref: "ABC-3", rationale: "r" }).success).toBe(false);
    expect(schema.safeParse({ task_ref: "ABC-1", rationale: "  " }).success).toBe(false);
  });

  it("split: 2 to 6 parts, each with 1 to 10 criteria", () => {
    const ok = (tasks: unknown[]) => splitOutput.safeParse({ rationale: "r", tasks }).success;
    expect(ok([part, part])).toBe(true);
    expect(ok(Array(6).fill(part))).toBe(true);
    expect(ok([part])).toBe(false);
    expect(ok(Array(7).fill(part))).toBe(false);
    expect(ok([part, { ...part, criteria: [] }])).toBe(false);
  });

  it("criteria: 1 to 10", () => {
    const ok = (n: number) =>
      criteriaOutput.safeParse({ rationale: "r", criteria: Array(n).fill("c") }).success;
    expect([ok(0), ok(1), ok(10), ok(11)]).toEqual([false, true, true, false]);
  });

  it("each is a valid structured-output schema (objects closed, enum kept)", () => {
    for (const schema of [nextTaskOutput(["ABC-1"]), splitOutput, criteriaOutput]) {
      const format = buildAiRequest({
        model: "m",
        system: "",
        contextText: "",
        prompt: "",
        schema,
      }).output_config!.format as { schema: Record<string, unknown> };
      const text = JSON.stringify(format.schema);
      expect(text).toContain('"additionalProperties":false');
      expect(text).not.toContain('"additionalProperties":true');
    }
    const next = buildAiRequest({
      model: "m",
      system: "",
      contextText: "",
      prompt: "",
      schema: nextTaskOutput(["ABC-1", "ABC-2"]),
    }).output_config!.format;
    expect(JSON.stringify(next)).toContain('"enum":["ABC-1","ABC-2"]');
  });
});
