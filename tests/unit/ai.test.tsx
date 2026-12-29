import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { AiUsageView } from "@/components/settings/ai-usage-view";
import { describeActivity } from "@/lib/activity";
import {
  aiSuggestionsOutput,
  newSuggestionInput,
  SUGGESTION_ACTIONS,
} from "@/lib/schemas/suggestion";
import { editedAction } from "@/lib/suggestion-edit";
import { aiConfig, DEFAULT_MONTHLY_BUDGET_USD } from "@/server/ai/config";
import { escapeContextAttribute, escapeContextText, unescapeAiOutput } from "@/server/ai/escape";
import { costOf, DEFAULT_AI_MODEL, MODEL_PRICES, priceOf } from "@/server/ai/pricing";
import { BASE_SYSTEM, buildAiRequest } from "@/server/services/ai";
import type { AiUsage } from "@/server/services/ai-usage";

vi.mock("next/link", () => ({
  default: ({ href, children, ...props }: { href: string; children: ReactNode }) =>
    createElement("a", { href, ...props }, children),
}));

const usage = (tokens: Partial<Parameters<typeof costOf>[0]>) => ({
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWrite5mTokens: 0,
  cacheWrite1hTokens: 0,
  ...tokens,
});

describe("pricing (RF-50)", () => {
  it("prices the default model per million tokens", () => {
    expect(DEFAULT_AI_MODEL).toBe("claude-opus-5-5");
    const opus = priceOf("claude-opus-5-5")!;
    expect(costOf(usage({ inputTokens: 1_000_000 }), opus)).toBe(4);
    expect(costOf(usage({ outputTokens: 1_000_000 }), opus)).toBe(20);
    expect(costOf(usage({ cacheReadTokens: 1_000_000 }), opus)).toBe(0.2);
    // Cache writes: 1.25× input (5 minutes), 2× (1 hour).
    expect(costOf(usage({ cacheWrite5mTokens: 1_000_000 }), opus)).toBe(5);
    expect(costOf(usage({ cacheWrite1hTokens: 1_000_000 }), opus)).toBe(8);
    expect(costOf(usage({ inputTokens: 1_000, outputTokens: 200 }), opus)).toBe(0.008);
  });

  it("uses the long-context rates above the threshold, and knows no unlisted model", () => {
    const haiku = MODEL_PRICES["claude-haiku-5-5"];
    expect(costOf(usage({ inputTokens: 100_000 }), haiku)).toBe(0.01);
    expect(costOf(usage({ inputTokens: 200_000 }), haiku)).toBe(0.1);
    expect(priceOf("claude-unknown")).toBeNull();
    expect(priceOf("toString")).toBeNull();
  });
});

describe("aiConfig", () => {
  it("defaults: no key, Opus 5.5, US$ 10", () => {
    expect(aiConfig({})).toEqual({
      apiKey: null,
      model: "claude-opus-5-5",
      budgetUsd: DEFAULT_MONTHLY_BUDGET_USD,
    });
    expect(DEFAULT_MONTHLY_BUDGET_USD).toBe(10);
  });

  it("reads the key, model and cap; an unreadable cap keeps the default", () => {
    expect(
      aiConfig({
        ANTHROPIC_API_KEY: " k ",
        AI_MODEL: "claude-sonnet-5-5",
        AI_MONTHLY_BUDGET_USD: "25.5",
      }),
    ).toEqual({ apiKey: "k", model: "claude-sonnet-5-5", budgetUsd: 25.5 });
    expect(aiConfig({ AI_MONTHLY_BUDGET_USD: "muito" }).budgetUsd).toBe(10);
    expect(aiConfig({ AI_MONTHLY_BUDGET_USD: "-1" }).budgetUsd).toBe(10);
    expect(aiConfig({ AI_MONTHLY_BUDGET_USD: "0" }).budgetUsd).toBe(0);
  });
});

describe("buildAiRequest", () => {
  it("puts the rules and the feature's instructions in system, the context (cached) in the message", () => {
    const request = buildAiRequest({
      model: "claude-opus-5-5",
      system: "Ache lacunas.",
      contextText: '<project key="ABC">…</project>',
      prompt: "O que falta?",
      schema: aiSuggestionsOutput,
    });
    expect(request).toMatchObject({
      model: "claude-opus-5-5",
      max_tokens: 16_000,
      system: [{ type: "text", text: `${BASE_SYSTEM}\n\nAche lacunas.` }],
      messages: [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: '<context>\n<project key="ABC">…</project>\n</context>',
              cache_control: { type: "ephemeral" },
            },
            { type: "text", text: "O que falta?" },
          ],
        },
      ],
      output_config: { effort: "medium", format: { type: "json_schema" } },
    });
    // No assistant prefill, no thinking config, no sampling: Opus 5.5 rejects them.
    expect(request).not.toHaveProperty("thinking");
    expect(request).not.toHaveProperty("temperature");
  });

  it("the suggestions output is a valid structured-output schema (objects closed)", () => {
    const { schema } = buildAiRequest({
      model: "m",
      system: "",
      contextText: "",
      prompt: "",
      schema: aiSuggestionsOutput,
    }).output_config!.format as { schema: Record<string, unknown> };
    const text = JSON.stringify(schema);
    expect(text).toContain('"additionalProperties":false');
    expect(text).not.toContain('"additionalProperties":true');
    expect(schema.type).toBe("object");
  });
});

describe("suggestion schemas", () => {
  it("every kind's AI output passes the kind's own schema when well-formed", () => {
    const output = aiSuggestionsOutput.parse({
      suggestions: [
        {
          kind: "split_task",
          project_key: "ABC",
          task_ref: "ABC-1",
          rationale: "r",
          action: { tasks: [{ title: "a" }, { title: "b", criteria: ["c"] }] },
        },
      ],
    });
    expect(SUGGESTION_ACTIONS.split_task.safeParse(output.suggestions[0].action).success).toBe(
      true,
    );
  });

  it("card kinds need a card; others can't have one (a note may name one)", () => {
    const base = { origin: "digest", rationale: "r" } as const;
    expect(
      newSuggestionInput.safeParse({ ...base, kind: "move_task", action: { status: "done" } })
        .success,
    ).toBe(false);
    expect(
      newSuggestionInput.safeParse({ ...base, kind: "note", task: "ABC-1", action: { text: "x" } })
        .success,
    ).toBe(true);
    expect(
      newSuggestionInput.safeParse({
        ...base,
        kind: "create_task",
        task: "ABC-1",
        action: { title: "x" },
      }).success,
    ).toBe(false);
    expect(
      newSuggestionInput.safeParse({ ...base, kind: "update_task", task: "ABC-1", action: {} })
        .success,
    ).toBe(false);
    expect(
      newSuggestionInput.safeParse({
        ...base,
        kind: "update_task",
        task: "ABC-1",
        action: { priority: "high" },
      }).success,
    ).toBe(true);
  });
});

describe("context escaping", () => {
  it("the model's output is decoded: entities copied from the context become characters", () => {
    const original = `Tom & Jerry <b> "x" &lt;literal&gt;`;
    const escaped = escapeContextAttribute(original);
    expect(escaped).not.toMatch(/[<>"]/);
    expect(unescapeAiOutput(escaped)).toBe(original);
    expect(
      unescapeAiOutput({
        suggestions: [{ title: "A &amp; B &lt;v2&gt;", criteria: ["&quot;ok&quot;"], n: 1 }],
      }),
    ).toEqual({ suggestions: [{ title: "A & B <v2>", criteria: ['"ok"'], n: 1 }] });
    expect(escapeContextText("</project>")).toBe("&lt;/project&gt;");
    expect(BASE_SYSTEM).toContain("&lt;");
  });
});

describe('editedAction ("Editar e aceitar")', () => {
  // The card's form for a create_task always has these fields.
  const form = (over: Record<string, string> = {}) => ({
    mode: "edit",
    title: "Podar",
    descriptionMd: "",
    priority: "none",
    criteria: "",
    ...over,
  });

  it("unchanged fields give back the original; blank means none, never an empty list", () => {
    expect(editedAction("create_task", { title: "Podar" }, form())).toEqual({ title: "Podar" });
    const full = { title: "Podar", descriptionMd: "a\nb", priority: "high", criteria: ["x", "y"] };
    expect(
      editedAction(
        "create_task",
        full,
        form({ descriptionMd: "a\r\nb", priority: "high", criteria: "x\r\ny\r\n" }),
      ),
    ).toEqual(full);
    expect(editedAction("create_task", full, form({ priority: "high" }))).toEqual({
      title: "Podar",
      priority: "high",
    });
    expect(
      editedAction(
        "create_task",
        { title: "Podar" },
        form({ criteria: " A \n\n B ", priority: "low" }),
      ),
    ).toEqual({ title: "Podar", criteria: ["A", "B"], priority: "low" });
  });
});

describe("history lines", () => {
  it("describes suggestion decisions in PT-BR", () => {
    expect(
      describeActivity({
        action: "suggestion.accepted",
        diff: { kind: "create_task", edited: false, tasks: ["ABC-3"] },
      }).summary,
    ).toBe("aceitou a sugestão (novo cartão): ABC-3");
    expect(
      describeActivity({ action: "suggestion.accepted", diff: { kind: "move_task", edited: true } })
        .summary,
    ).toBe("editou e aceitou a sugestão (mover cartão)");
    expect(
      describeActivity({ action: "suggestion.dismissed", diff: { kind: "note" } }).summary,
    ).toBe("descartou a sugestão (nota)");
    expect(
      describeActivity({
        action: "suggestions.created",
        diff: { count: 2, origin: "brain_health" },
      }).summary,
    ).toBe("fez 2 sugestões (Saúde do brain)");
    expect(
      describeActivity({
        action: "project.updated",
        diff: { aiEnabled: { from: false, to: true } },
      }).changes,
    ).toEqual([{ field: "análise por IA externa", from: "não", to: "sim" }]);
  });
});

describe("usage screen (T3.1)", () => {
  const base: AiUsage = {
    month: "2026-12",
    spentUsd: 3.5,
    budgetUsd: 10,
    reached: false,
    blocked: 0,
    rows: [
      {
        project: { id: "p", key: "ABC", name: "Abc" },
        purpose: "gap_analysis",
        runs: 2,
        errors: 0,
        inputTokens: 1_000,
        outputTokens: 200,
        costUsd: 3.5,
      },
    ],
    recent: [],
  };
  const setup = { configured: true, model: "claude-opus-5-5", modelPriced: true, budgetUsd: 10 };
  const render = (u: AiUsage, s = setup) =>
    renderToStaticMarkup(createElement(AiUsageView, { usage: u, setup: s }));

  it("shows the month's spend by project and purpose, against the cap", () => {
    const html = render(base);
    expect(html).toContain("Gasto em 12/2026");
    expect(html).toContain("O que está faltando");
    expect(html).toContain('href="/projects/ABC"');
    expect(html).not.toContain('role="alert"');
  });

  it("warns when the cap is reached", () => {
    const html = render({ ...base, spentUsd: 10.2, reached: true, blocked: 3 });
    expect(html).toContain('role="alert"');
    expect(html).toContain("Teto mensal de IA atingido.");
    expect(html).toContain("3 chamadas foram bloqueadas neste mês.");
  });

  it("says when the AI isn't configured", () => {
    expect(render(base, { ...setup, configured: false })).toContain(
      "falta a variável ANTHROPIC_API_KEY",
    );
  });
});

// The AI output schema must stay representable: zod → JSON schema without transforms.
it("aiSuggestionsOutput has no transforms", () => {
  expect(() => z.toJSONSchema(aiSuggestionsOutput)).not.toThrow();
});
