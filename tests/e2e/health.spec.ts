import type { Page } from "@playwright/test";

import { expect, test, uniqueKey, withAppDb } from "./fixtures/auth";
import { audit } from "./fixtures/axe";
import { withToken } from "./fixtures/tokens";

// T3.2: the project's Saúde panel, after an upload brain-sync (synthetic plan and files).

const PLAN = [
  "## FASE 1 — Canteiros",
  "",
  "### T1.1 — Cadastro",
  "**Depende de:** —",
  "**Prompt:**",
  "> Cadastre.",
  "",
].join("\n");

const noSideScroll = async (page: Page) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
    await page.evaluate(() => window.innerWidth),
  );

test("the health panel shows a light per rule, the findings and runs on demand", async ({
  page,
  playwright,
  baseURL,
}) => {
  await withToken(async (token) => {
    const api = await playwright.request.newContext({
      baseURL,
      extraHTTPHeaders: { authorization: `Bearer ${token}` },
    });
    const key = uniqueKey();
    expect(
      (await api.post("/api/v1/projects", { data: { key, name: `Saúde ${key}` } })).status(),
    ).toBe(201);
    await withAppDb((db) =>
      db.query(
        "UPDATE projects SET brain_source = 'upload', plan_path = 'plano.md', decisions_path = 'decisoes.md' WHERE key = $1",
        [key],
      ),
    );
    const sync = await api.post(`/api/v1/projects/${key}/brain-sync`, {
      data: {
        plan: PLAN,
        brain_files: {
          files: [
            { path: "AGENTS.md", exists: false },
            { path: "README.md", exists: true },
            { path: "decisoes.md", exists: true },
            { path: "plano.md", exists: true },
          ],
          adr_dir: "arquitetura/adr",
          adrs: null,
        },
      },
    });
    expect(sync.status()).toBe(200);

    try {
      await page.goto(`/projects/${key}`);
      await page.getByRole("link", { name: "Saúde" }).click();
      await expect(page).toHaveURL(new RegExp(`/projects/${key}/health$`));
      await expect(page.getByRole("heading", { name: "Saúde do brain" })).toBeVisible();
      await expect(page.getByText(/depois da importação do plano/)).toBeVisible();

      const rules = page.getByRole("list", { name: "Regras" });
      const files = rules.getByRole("listitem", { name: /Arquivos esperados/ });
      await expect(files).toContainText("vermelho");
      await expect(files).toContainText("AGENTS.md não está no brain.");
      const criteria = rules.getByRole("listitem", { name: /critérios de aceite/ });
      await expect(criteria).toContainText("amarelo");
      await expect(criteria.getByRole("link", { name: `${key}-1` })).toHaveAttribute(
        "href",
        `/projects/${key}/tasks/1`,
      );
      const adrs = rules.getByRole("listitem", { name: /ADRs propostos/ });
      await expect(adrs).toContainText("sem dados");
      await expect(rules.getByRole("listitem", { name: /PRs mergeados/ })).toContainText(
        "sem dados",
      );

      await page.getByRole("button", { name: "Rodar agora" }).click();
      await expect(page.getByRole("status").filter({ hasText: "Verificado" })).toContainText(
        "1 regra com erro",
      );
      await expect(page.getByText(/pelo Rodar agora/)).toBeVisible();

      // The findings are suggestions too.
      await page.goto(`/projects/${key}/suggestions`);
      await expect(page.getByText("Arquivo esperado ausente no brain: AGENTS.md.")).toBeVisible();

      await page.goto(`/projects/${key}/health`);
      await audit(page, "health panel");

      // On the phone (CLAUDE.md, 375 px): nothing scrolls sideways.
      await page.setViewportSize({ width: 375, height: 800 });
      await page.reload();
      await expect(page.getByRole("heading", { name: "Saúde do brain" })).toBeVisible();
      await noSideScroll(page);
    } finally {
      await api.dispose();
    }
  });
});
