import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { parsePlan } from "@/server/brain/plan-parser";

// The real plans live in private brains on João's machine. This file holds only their paths and
// counts, never their text, and skips each plan that isn't there (CI). Counts from 18/12/2026
// (`grep -cE '^### [TS][0-9]+\.[0-9]+[a-z]?\b'`); the Doozy plan's from 21/12/2026.
const PLANS = [
  { name: "SCA", path: "dev/sca/brain/produto/Plano-Implementacao.md", tasks: 44, withPrompt: 41 },
  {
    name: "LabVet",
    path: "dev/univet/brain/produto/labvet/Plano-Implementacao-LabVet.md",
    tasks: 38,
    withPrompt: 38,
  },
  {
    name: "PLANVET",
    path: "dev/univet/brain/produto/planvet/Plano-Implementacao-PLANVET.md",
    tasks: 34,
    withPrompt: 34,
  },
  {
    name: "Doozy",
    path: "dev/doozy/brain/produto/Plano-Implementacao.md",
    tasks: 40,
    withPrompt: 40,
  },
];

describe("parsePlan on the real plans", () => {
  for (const plan of PLANS) {
    const file = join(homedir(), plan.path);

    it.skipIf(!existsSync(file))(`${plan.name}: counts, no errors`, () => {
      const markdown = readFileSync(file, "utf8");
      const parsed = parsePlan(markdown);

      expect(parsed.errors).toEqual([]);
      expect(parsed.tasks).toHaveLength(plan.tasks);
      expect(parsed.tasks.filter((t) => t.prompt !== null)).toHaveLength(plan.withPrompt);
      expect(parsed.phases.length).toBeGreaterThan(0);
      expect(parsed.tasks.every((t) => t.phaseRef !== null)).toBe(true);

      // Every task with a `**Prompt:**` has a prompt; every task with criteria has them all, with the
      // plan's checked state. Compared with the raw lines of each task, not with copied text.
      const lines = markdown.split("\n");
      for (const task of parsed.tasks) {
        const own = lines.slice(task.line, task.endLine);
        if (own.some((l) => l.startsWith("**Prompt:**"))) expect(task.prompt?.trim()).toBeTruthy();
        const boxes = own.filter((l) => /^\s*- \[[ xX]\] /.test(l));
        expect(task.criteria.map((c) => c.done)).toEqual(boxes.map((l) => !/\[ \]/.test(l)));
      }
      expect(parsed.warnings.filter((w) => w.code === "missing_prompt")).toHaveLength(
        plan.tasks - plan.withPrompt,
      );
    });
  }
});
