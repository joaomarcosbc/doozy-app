import type { APIRequestContext, Page } from "@playwright/test";

import { expect, test, uniqueKey, withAppDb } from "./fixtures/auth";
import { audit } from "./fixtures/axe";
import { withToken } from "./fixtures/tokens";

// T2.7: the brain's questions and decisions, uploaded with the plan, in the project's tabs, on the
// card's pendencies and in "Precisa de mim". Synthetic content only.

const PLAN = [
  "## FASE 0 — Base",
  "",
  "### T0.1 — Canteiro",
  "**Prompt:**",
  "> Prepare o canteiro.",
  "",
  "> ⚠️ **PENDÊNCIA:** esperar P1 e P2.",
  "",
].join("\n");

const QUESTIONS = [
  "## Bloqueiam o canteiro",
  "",
  "| # | Pergunta | Quem | Por que importa | Resposta |",
  "|---|---|---|---|---|",
  "| P1 | Qual o tamanho do canteiro? | J/A | Planta do terreno | |",
  "| P2 | A rega é por gotejamento? | J | Caixa d'água | **10/11/2026:** sim |",
  "| P3 | Quem guarda a chave? | A | Acesso | |",
  "",
  "## Antes da colheita",
  "",
  "| # | Pergunta | Quem | Por que importa | Resposta |",
  "|---|---|---|---|---|",
  "| P4 | Doação ou venda? | JARDIM/J | Feira | **Parcial:** doação, falta a feira |",
].join("\n");

const DECISIONS = [
  "| Data | Decisão | ADR |",
  "|---|---|---|",
  "| 20/11/2026 | Gotejamento em todos os canteiros | [ADR-0002](arquitetura/adr/0002-rega.md) |",
  "| 12/11/2026 | Chave do portão com a coordenação | — |",
  "| out/2026 | Terreno cedido pela associação | |",
].join("\n");

/** A project with the plan, questions and decisions uploaded; its brain then marked as GitHub's. */
async function brainProject(
  playwright: { request: { newContext: (o: object) => Promise<APIRequestContext> } },
  baseURL: string | undefined,
  token: string,
) {
  const api = await playwright.request.newContext({
    baseURL,
    extraHTTPHeaders: { authorization: `Bearer ${token}` },
  });
  const key = uniqueKey();
  const name = `Horta ${key}`;
  expect((await api.post("/api/v1/projects", { data: { key, name } })).status()).toBe(201);
  const sync = await api.post(`/api/v1/projects/${key}/brain-sync`, {
    data: { plan: PLAN, questions: QUESTIONS, decisions: DECISIONS },
  });
  expect(await sync.json()).toMatchObject({ question_count: 4, decision_count: 3 });
  // The ADR links resolve on GitHub only for a GitHub brain.
  await withAppDb((db) =>
    db.query(
      `UPDATE projects SET brain_source = 'github', brain_repo = 'joaomarcosbc/horta-brain',
         questions_path = 'operacao/perguntas.md', decisions_path = 'decisoes.md' WHERE key = $1`,
      [key],
    ),
  );
  return { api, key, name };
}

const noSideScroll = async (page: Page) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
    await page.evaluate(() => window.innerWidth),
  );

test("Perguntas and Decisões tabs, and the question state on the card's pendency", async ({
  page,
  playwright,
  baseURL,
}) => {
  await withToken(async (token) => {
    const { key } = await brainProject(playwright, baseURL, token);

    await page.goto(`/projects/${key}`);
    const sections = page.getByRole("navigation", { name: "Seções do projeto" });
    await sections.getByRole("link", { name: "Perguntas" }).click();
    await expect(page).toHaveURL(`/projects/${key}/questions`);
    await expect(page.getByRole("heading", { name: "Perguntas", level: 1 })).toBeVisible();
    // Unanswered by default (open and partial), grouped by the ## heading.
    const blocking = page.getByRole("region", { name: "Bloqueiam o canteiro" });
    await expect(blocking.getByRole("listitem", { name: "P1: Aberta" })).toBeVisible();
    await expect(blocking.getByRole("listitem", { name: "P3: Aberta" })).toBeVisible();
    await expect(page.getByRole("listitem", { name: /^P2:/ })).toHaveCount(0);
    await expect(
      page.getByRole("region", { name: "Antes da colheita" }).getByRole("listitem", {
        name: "P4: Parcial",
      }),
    ).toContainText("doação, falta a feira");
    await page.getByRole("link", { name: "Todas (4)" }).click();
    await expect(page.getByRole("listitem", { name: "P2: Respondida" })).toContainText("sim");

    await page.goto(`/projects/${key}`);
    await sections.getByRole("link", { name: "Decisões" }).click();
    await expect(page).toHaveURL(`/projects/${key}/decisions`);
    const timeline = page.getByRole("list", { name: "Linha do tempo das decisões" });
    await expect(timeline.locator(":scope > li")).toHaveCount(3);
    await expect(timeline.getByRole("link", { name: "ADR-0002" })).toHaveAttribute(
      "href",
      "https://github.com/joaomarcosbc/horta-brain/blob/HEAD/arquitetura/adr/0002-rega.md",
    );
    // Filtered by text, accents ignored.
    await page.getByRole("searchbox", { name: "Filtrar decisões" }).fill("portao");
    await expect(timeline.locator(":scope > li")).toHaveCount(1);
    await expect(timeline).toContainText("Chave do portão");
    await expect(page.getByText("1 de 3 decisões")).toBeVisible();
    await page.getByRole("searchbox", { name: "Filtrar decisões" }).fill("nada disso");
    await expect(page.getByText("Nenhuma decisão com esse texto.")).toBeVisible();

    // The card's pendency shows each cited question's state, linking to it.
    await page.goto(`/projects/${key}/tasks/1`);
    const cited = page.getByRole("complementary").getByRole("list", { name: "Perguntas citadas" });
    await expect(cited.getByRole("link", { name: "P1: aberta" })).toHaveAttribute(
      "href",
      `/projects/${key}/questions#P1`,
    );
    await expect(cited.getByRole("link", { name: "P2: respondida" })).toHaveAttribute(
      "href",
      `/projects/${key}/questions?state=all#P2`,
    );
  });
});

test("Precisa de mim: João's open and partial questions, by project", async ({
  page,
  playwright,
  baseURL,
}) => {
  await withToken(async (token) => {
    const { key, name } = await brainProject(playwright, baseURL, token);

    await page.goto("/today");
    await page
      .getByRole("navigation", { name: "Principal" })
      .getByRole("link", { name: "Precisa de mim" })
      .click();
    await expect(page).toHaveURL("/me");
    await expect(page.getByRole("heading", { name: "Precisa de mim", level: 1 })).toBeVisible();
    const group = page.getByRole("region", { name: new RegExp(name) });
    // P1 (J/A, open) and P4 (JARDIM/J, partial); not P2 (answered) nor P3 (A).
    await expect(group.getByRole("listitem")).toHaveCount(2);
    await expect(group.getByRole("listitem", { name: "P1: Aberta" })).toBeVisible();
    await expect(group.getByRole("listitem", { name: "P4: Parcial" })).toBeVisible();
    await expect(group.getByRole("link", { name: key, exact: true })).toHaveAttribute(
      "href",
      `/projects/${key}/questions`,
    );
    // The slots for PRs (T2.8) and suggestions (Phase 3) are there, empty.
    await expect(page.getByRole("region", { name: "PRs esperando revisão" })).toBeVisible();
    await expect(page.getByRole("region", { name: "Sugestões" })).toBeVisible();
  });
});

for (const theme of ["light", "dark"] as const) {
  test(`the brain screens have no serious axe violations (${theme})`, async ({
    page,
    playwright,
    baseURL,
  }) => {
    await page.emulateMedia({ colorScheme: theme });
    await withToken(async (token) => {
      const { key, name } = await brainProject(playwright, baseURL, token);
      const screens: Array<[string, (p: Page) => ReturnType<Page["getByRole"]>]> = [
        ["/me", (p) => p.getByRole("region", { name: new RegExp(name) })],
        [
          `/projects/${key}/questions?state=all`,
          (p) => p.getByRole("listitem", { name: "P2: Respondida" }),
        ],
        [`/projects/${key}/decisions`, (p) => p.getByRole("link", { name: "ADR-0002" })],
        [`/projects/${key}/tasks/1`, (p) => p.getByRole("list", { name: "Perguntas citadas" })],
      ];
      for (const [path, loaded] of screens) {
        await page.goto(path);
        await expect(loaded(page)).toBeVisible();
        await audit(page, `${path} (${theme})`);
      }
    });
  });
}

test.describe("on a 375 px phone", () => {
  test.use({ viewport: { width: 375, height: 740 }, isMobile: true, hasTouch: true });

  test("Precisa de mim, Perguntas and Decisões fit; the header link is an icon", async ({
    page,
    playwright,
    baseURL,
  }) => {
    await withToken(async (token) => {
      const { key } = await brainProject(playwright, baseURL, token);

      await page.goto("/today");
      const link = page
        .getByRole("navigation", { name: "Principal" })
        .getByRole("link", { name: "Precisa de mim" });
      await expect(link).toBeInViewport({ ratio: 1 });
      await noSideScroll(page);
      await link.tap();
      await expect(page).toHaveURL("/me", { timeout: 30_000 });
      await expect(page.getByRole("heading", { name: "Precisa de mim", level: 1 })).toBeVisible();
      await noSideScroll(page);

      await page.goto(`/projects/${key}`);
      const sections = page.getByRole("navigation", { name: "Seções do projeto" });
      for (const name of ["Perguntas", "Decisões", "Atividade", "Configurações"]) {
        await expect(sections.getByRole("link", { name })).toBeInViewport({ ratio: 1 });
      }
      await noSideScroll(page);

      for (const path of ["questions?state=all", "decisions"]) {
        await page.goto(`/projects/${key}/${path}`);
        await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
        await noSideScroll(page);
      }
    });
  });
});
