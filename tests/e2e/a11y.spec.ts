import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";

import { expect, test, uniqueKey } from "./fixtures/auth";

/** axe on a screen: no serious or critical violations (WCAG 2.1 A/AA rules). */
async function audit(page: Page, label: string) {
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  const bad = results.violations
    .filter((v) => v.impact === "serious" || v.impact === "critical")
    .map(
      (v) =>
        `${v.id} (${v.impact}, ${v.nodes.length}×): ${v.nodes
          .slice(0, 3)
          .map((n) => n.target.join(" "))
          .join(", ")}`,
    );
  expect(bad, `${label}\n${bad.join("\n")}`).toEqual([]);
}

async function setup(page: Page) {
  const key = uniqueKey();
  await page.goto("/projects/new");
  await page.getByRole("textbox", { name: "Nome" }).fill(`Acessível ${key}`);
  await page.getByRole("textbox", { name: "Chave" }).fill(key);
  await page.getByRole("button", { name: "Criar projeto" }).click();
  await expect(page).toHaveURL(`/projects/${key}`);
  await page.getByRole("button", { name: "Adicionar cartão em Fazendo" }).click();
  const input = page.getByRole("textbox", { name: "Título do novo cartão em Fazendo" });
  await input.fill("Cartão de exemplo");
  await input.press("Enter");
  await expect(page.getByRole("article", { name: /Cartão de exemplo$/ })).toBeVisible();
  await input.press("Escape");
  return key;
}

for (const theme of ["light", "dark"] as const) {
  test(`main screens have no serious axe violations (${theme})`, async ({ page }) => {
    test.setTimeout(120_000); // nine screens, axe on each
    await page.emulateMedia({ colorScheme: theme });
    const key = await setup(page);
    const screens = [
      "/today",
      "/inbox",
      "/projects",
      `/projects/${key}`,
      `/projects/${key}/tasks/1`,
      `/projects/${key}/activity`,
      "/search?q=exemplo",
      "/settings/tokens",
      "/docs/api",
    ];
    for (const path of screens) {
      await page.goto(path);
      await expect(page.locator("main").first()).toBeVisible();
      await audit(page, `${path} (${theme})`);
    }
    // Open dialogs too: quick capture, search, shortcuts.
    await page.goto("/today");
    for (const [key2, name] of [
      ["c", "Captura rápida"],
      ["/", "Buscar"],
      ["?", "Atalhos de teclado"],
    ] as const) {
      const target =
        name === "Buscar"
          ? page.getByRole("combobox", { name })
          : page.getByRole("dialog", { name });
      await expect(async () => {
        await page.locator("body").press(key2);
        await expect(target).toBeVisible({ timeout: 1000 });
      }).toPass();
      await audit(page, `${name} (${theme})`);
      await page.keyboard.press("Escape");
      await expect(target).toBeHidden();
    }
  });
}

test("the login page has no serious axe violations", async ({ browser }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto("/login");
  await audit(page, "/login");
  await context.close();
});
