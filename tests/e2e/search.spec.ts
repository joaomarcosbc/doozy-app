import type { Page } from "@playwright/test";

import { expect, test, uniqueKey } from "./fixtures/auth";

async function createProject(page: Page, name: string) {
  const key = uniqueKey();
  await page.goto("/projects/new");
  await page.getByRole("textbox", { name: "Nome" }).fill(`${name} ${key}`);
  await page.getByRole("textbox", { name: "Chave" }).fill(key);
  await page.getByRole("button", { name: "Criar projeto" }).click();
  await expect(page).toHaveURL(`/projects/${key}`);
  return key;
}

async function addCard(page: Page, column: string, title: string) {
  await page.getByRole("button", { name: `Adicionar cartão em ${column}` }).click();
  const input = page.getByRole("textbox", { name: `Título do novo cartão em ${column}` });
  await input.fill(title);
  await input.press("Enter");
  await expect(page.getByRole("article", { name: new RegExp(`: ${title}$`) })).toBeVisible();
  await input.press("Escape");
}

/** Presses a global shortcut once the page is ready to take it (hydrated). */
async function openPalette(page: Page) {
  const palette = page.getByRole("combobox", { name: "Buscar" });
  await expect(async () => {
    await page.locator("body").press("/");
    await expect(palette).toBeVisible({ timeout: 1000 });
  }).toPass();
  return palette;
}

test("`/` finds a card while typing, accents ignored; Enter opens it", async ({ page }) => {
  const key = await createProject(page, "Busca");
  const word = key.toLowerCase();
  await addCard(page, "Backlog", `Migração do banco ${word}`);

  const palette = await openPalette(page);
  await expect(palette).toHaveValue(""); // the "/" isn't typed
  await palette.fill(`migracao ${word}`);
  const options = page.getByRole("option");
  await expect(options).toHaveCount(1);
  await expect(options.first()).toContainText(`${key}-1`);
  await expect(options.first()).toContainText(`Migração do banco ${word}`);
  await palette.press("Enter");
  await expect(page).toHaveURL(`/projects/${key}/tasks/1`);
  await expect(palette).toBeHidden();
});

test("`/` with KEY-N in any case goes straight to the card", async ({ page }) => {
  const key = await createProject(page, "Chave");
  await addCard(page, "Backlog", "Primeiro");
  await addCard(page, "Backlog", "Segundo");

  const palette = await openPalette(page);
  await palette.fill(`${key.toLowerCase()}-2`);
  await expect(page.getByRole("option").first()).toContainText(`${key}-2`);
  await expect(page.getByRole("option").first()).toContainText("Segundo");
  await palette.press("Enter");
  await expect(page).toHaveURL(`/projects/${key}/tasks/2`);
});

test("Enter right after typing KEY-N waits for that card instead of the search page", async ({
  page,
}) => {
  const key = await createProject(page, "Rapido");
  await addCard(page, "Backlog", "Único");

  const palette = await openPalette(page);
  await palette.fill(`${key}-1`);
  await palette.press("Enter"); // before the debounced search has answered
  await expect(page).toHaveURL(`/projects/${key}/tasks/1`);
});

test("the search page filters by status and keeps the filters in the URL", async ({ page }) => {
  const key = await createProject(page, "Filtros");
  const word = key.toLowerCase();
  await addCard(page, "Backlog", `Relatório ${word} parado`);
  await addCard(page, "Fazendo", `Relatório ${word} andando`);

  const palette = await openPalette(page);
  await palette.fill(`relatorio ${word}`);
  await expect(page.getByRole("option")).toHaveCount(2);
  await page.getByRole("button", { name: "Busca com filtros" }).click();
  await expect(page).toHaveURL(`/search?q=relatorio+${word}`);

  const results = page.getByRole("list", { name: "Resultados" });
  await expect(results.getByRole("link")).toHaveCount(2);
  await page.getByRole("combobox", { name: "Status" }).selectOption({ label: "Fazendo" });
  await page.getByRole("button", { name: "Buscar", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`status=in_progress`));
  await expect(results.getByRole("link")).toHaveCount(1);
  await expect(results.getByRole("link")).toContainText(`Relatório ${word} andando`);
});

test("g h, g i, g p navigate; ? lists every shortcut", async ({ page }) => {
  await page.goto("/today");
  await expect(page.getByRole("heading", { name: "Hoje", level: 1 })).toBeVisible();

  const help = page.getByRole("dialog", { name: "Atalhos de teclado" });
  await expect(async () => {
    await page.locator("body").press("?");
    await expect(help).toBeVisible({ timeout: 1000 });
  }).toPass();
  for (const label of [
    "Capturar uma tarefa",
    "Buscar",
    "Ir para Hoje",
    "Ir para a Inbox",
    "Ir para Projetos",
    "Mostrar os atalhos",
  ]) {
    await expect(help.getByText(label, { exact: true })).toBeVisible();
  }
  await page.keyboard.press("Escape");
  await expect(help).toBeHidden();

  await page.keyboard.press("g");
  await page.keyboard.press("i");
  await expect(page).toHaveURL("/inbox");
  await page.keyboard.press("g");
  await page.keyboard.press("p");
  await expect(page).toHaveURL("/projects");
  await page.keyboard.press("g");
  await page.keyboard.press("h");
  await expect(page).toHaveURL("/today");

  // A lone "i" or "p" does nothing; typing in a field never navigates.
  await page.keyboard.press("i");
  await expect(page).toHaveURL("/today");
  const palette = await openPalette(page);
  await palette.press("g");
  await palette.press("i");
  await expect(page).toHaveURL("/today");
  await expect(palette).toHaveValue("gi");
});
