// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { DigestCard } from "@/components/digests/digest-card";
import {
  digestNotice,
  isMonday,
  previousWeek,
  renderDigestEmail,
  weekLabel,
  weekStarting,
  type DigestView,
} from "@/lib/digest";

// T3.3: the week a digest covers, and the one model of its content that the screen and the
// e-mail both render. Synthetic data.

// Unmount after each test: `next/link` schedules work that would otherwise run after jsdom is gone.
afterEach(() => {
  cleanup();
});

describe("the digest's week (São Paulo)", () => {
  it("is the last complete Monday-to-Sunday before now", () => {
    // Monday 08:00 in São Paulo (11:00 UTC): the week that just ended.
    expect(previousWeek(new Date("2026-12-28T11:00:00Z"))).toMatchObject({
      start: "2026-12-21",
      end: "2026-12-27",
    });
    // Sunday 23:30 there is already Monday 02:30 UTC: still the week before.
    expect(previousWeek(new Date("2026-12-28T02:30:00Z")).start).toBe("2026-12-14");
    // Monday 00:00 there (03:00 UTC): the new week has begun.
    expect(previousWeek(new Date("2026-12-28T03:00:00Z")).start).toBe("2026-12-21");
    // Mid-week: the last complete one.
    expect(previousWeek(new Date("2026-12-31T15:00:00Z")).start).toBe("2026-12-21");
  });

  it("runs from Monday 00:00 to the next Monday 00:00 there, across a year", () => {
    const w = weekStarting("2026-12-28");
    expect(w.startAt.toISOString()).toBe("2026-12-28T03:00:00.000Z");
    expect(w.endAt.toISOString()).toBe("2027-01-04T03:00:00.000Z");
    expect(w.end).toBe("2027-01-03");
    expect(weekLabel("2026-12-28")).toBe("28 de dez. de 2026 a 3 de jan. de 2027");
    expect(weekLabel("2026-12-21")).toBe("21 a 27 de dez. de 2026");
    expect(isMonday("2026-12-21")).toBe(true);
    expect(isMonday("2026-12-22")).toBe(false);
  });
});

const view = (overrides: Partial<DigestView> = {}): DigestView => ({
  id: "00000000-0000-4000-8000-000000000001",
  project: { key: "HORTA", name: "Horta & <Cia>" },
  periodStart: "2026-12-21",
  status: "ok",
  error: null,
  content: {
    summary: "Semana de plantio.",
    done: [
      {
        text: "Canteiro preparado.",
        cards: [{ ref: "HORTA-1", href: "/projects/HORTA/tasks/1", title: "Preparar" }],
        pullRequests: [
          { ref: "joao/horta#7", href: "https://github.com/joao/horta/pull/7", title: "Adubo" },
        ],
      },
    ],
    blocked: [{ text: "Irrigação espera a vazão.", cards: [], pullRequests: [] }],
    nextSteps: [],
    risks: [{ text: "Chuva <forte>.", cards: [], pullRequests: [] }],
  },
  stalled: [{ key: "POMAR", name: "Pomar", days: 20 }],
  stats: {
    cardsCreated: 2,
    cardsDone: 1,
    cardsMoved: 3,
    pullsOpened: 1,
    pullsMerged: 1,
    openQuestions: 1,
  },
  suggestions: [
    {
      id: "00000000-0000-4000-8000-000000000002",
      kind: "move_task",
      rationale: "Parado.",
      projectKey: "HORTA",
    },
  ],
  costUsd: 0.0421,
  aiRunIds: ["00000000-0000-4000-8000-000000000003"],
  emailStatus: "not_configured",
  generatedAt: new Date("2026-12-28T11:05:00Z"),
  ...overrides,
});

/** Visible lines of the screen, in order. */
function screenLines(v: DigestView) {
  const { container } = render(<DigestCard digest={v} />);
  const lines = [...container.querySelectorAll("h3, h4, p, li")]
    .filter((el) => !el.querySelector("li"))
    .map((el) => el.textContent!.replace(/\s+/g, " ").trim());
  const links = [...container.querySelectorAll("a")].map((a) => a.getAttribute("href")!);
  return { lines, links };
}

describe("screen and e-mail say the same", () => {
  const BASE = "https://doozy.test";

  for (const [name, v] of [
    ["a generated digest", view()],
    ["one the cap blocked", view({ status: "blocked_budget", content: null, stats: null })],
    [
      "a general one with no AI project",
      view({ project: null, status: "skipped", error: "no_ai_projects", content: null }),
    ],
  ] as const) {
    it(name, () => {
      const email = renderDigestEmail([v], BASE);
      const { lines, links } = screenLines(v);
      const html = new DOMParser().parseFromString(email.html, "text/html");
      const htmlText = html.body.textContent!.replace(/\s+/g, " ");
      // Every line of the screen but its footer (generation time, e-mail state) is in both.
      for (const line of lines.filter((l) => !l.startsWith("Custo:"))) {
        expect(email.text.replace(/ <https?:\/\/[^>]+>/g, "")).toContain(line);
        expect(htmlText).toContain(line);
      }
      // Every link of the screen goes to the same place from the e-mail, made absolute.
      const emailLinks = [...html.querySelectorAll("a")].map((a) => a.getAttribute("href"));
      expect(links.length).toBeGreaterThan(0);
      for (const href of links) expect(emailLinks).toContain(new URL(href, BASE).toString());
      expect(email.text).toContain("Custo: US$ 0.0421");
    });
  }

  it("escapes the digest's text in the HTML", () => {
    const email = renderDigestEmail([view()], "https://doozy.test");
    expect(email.html).toContain("Horta &amp; &lt;Cia&gt;");
    expect(email.html).toContain("Chuva &lt;forte&gt;.");
    expect(email.html).not.toContain("<forte>");
    expect(email.subject).toBe("Doozy — resumo da semana de 21 a 27 de dez. de 2026");
  });

  it("puts the general digest first", () => {
    const email = renderDigestEmail(
      [view(), view({ id: "g", project: null, stalled: [] })],
      "https://doozy.test",
    );
    expect(email.text.indexOf("== Resumo geral ==")).toBeLessThan(
      email.text.indexOf("== HORTA — Horta & <Cia> =="),
    );
  });

  it("says why a digest has no content", () => {
    expect(digestNotice({ status: "blocked_budget", error: "ai_budget_reached" })).toMatch(
      /Teto mensal de IA atingido/,
    );
    expect(digestNotice({ status: "error", error: "ai_invalid_output" })).toMatch(/inválida/);
    expect(digestNotice({ status: "ok", error: null })).toBeNull();
  });
});
