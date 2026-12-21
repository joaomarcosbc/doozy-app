import { randomBytes } from "node:crypto";

import type { Page } from "@playwright/test";

import { expect, test, uniqueKey } from "./fixtures/auth";

/**
 * The MVP's main path, end to end, one step after the other (T1.12): login → project → quick
 * capture → triage → drag → detail → comment → search → Hoje. Each step has its own spec in
 * detail; this one checks they work together.
 */

/** Presses a key until `then` shows: a key pressed before the page hydrates goes nowhere. */
async function pressUntil(page: Page, key: string, then: ReturnType<Page["getByRole"]>) {
  await expect(async () => {
    await page.locator("body").press(key);
    await expect(then).toBeVisible({ timeout: 1000 });
  }).toPass();
}

async function announced(page: Page, key: string, text: RegExp) {
  await page.keyboard.press(key);
  await expect(page.locator('[id^="DndLiveRegion"]')).toHaveText(text);
}

test("anonymous: the app sends you to the GitHub login", async ({ browser }) => {
  const context = await browser.newContext(); // no session cookie
  const page = await context.newPage();
  await page.goto("/inbox");
  await expect(page).toHaveURL(/\/login/);
  await expect(page.getByRole("button", { name: /GitHub/ })).toBeVisible();
  await context.close();
});

test("the main path: project, capture, triage, drag, detail, comment, search, Hoje", async ({
  page,
}) => {
  const key = uniqueKey();
  const word = randomBytes(4).toString("hex");
  const title = `Configurar deploy ${word}`;

  // Project.
  await page.goto("/projects/new");
  await page.getByRole("textbox", { name: "Nome" }).fill(`Jornada ${key}`);
  await page.getByRole("textbox", { name: "Chave" }).fill(key);
  await page.getByRole("button", { name: "Criar projeto" }).click();
  await expect(page).toHaveURL(`/projects/${key}`);

  // Quick capture into the Inbox.
  const capture = page.getByRole("dialog", { name: "Captura rápida" });
  await pressUntil(page, "c", capture);
  await capture.getByRole("textbox", { name: "Título" }).fill(title);
  await capture.getByRole("textbox", { name: "Título" }).press("Enter");
  await expect(capture).toBeHidden();

  // Triage it into the project.
  await page.goto("/inbox");
  const row = page
    .getByRole("list", { name: "Cartões da Inbox" })
    .getByRole("listitem", { name: new RegExp(`: ${title}$`) });
  await row.getByRole("combobox").selectOption({ label: `${key} · Jornada ${key}` });
  await row.getByRole("button", { name: /^Mover INBOX-\d+$/ }).click();
  await expect(page.getByRole("status").filter({ hasText: `como ${key}-1` })).toBeVisible();

  // Drag it with the keyboard: Backlog → A fazer → Fazendo.
  await page.goto(`/projects/${key}`);
  const card = page.getByRole("link", { name: new RegExp(`^${key}-1:`) });
  await card.focus();
  await announced(page, "Space", new RegExp(`^${key}-1 em Backlog`));
  await announced(page, "ArrowRight", /em A fazer/);
  await announced(page, "ArrowRight", /em Fazendo/);
  await announced(page, "Space", /solto em Fazendo/);
  const doing = page
    .getByRole("list", { name: "Quadro" })
    .getByRole("listitem", { name: "Fazendo", exact: true });
  await expect(doing.getByRole("article")).toHaveText([new RegExp(title)]);

  // Detail and a comment.
  await card.focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(`/projects/${key}/tasks/1`);
  const panel = page.getByRole("complementary");
  await expect(panel.getByRole("heading", { name: title })).toBeVisible();
  const box = panel.getByRole("textbox", { name: "Novo comentário" });
  await box.fill(`Falta o domínio ${word}`);
  await box.press("ControlOrMeta+Enter");
  await expect(panel.getByRole("list", { name: "Comentários" })).toContainText(
    `Falta o domínio ${word}`,
  );

  // Search finds it by a comment word, accents ignored.
  await page.goto("/today");
  const palette = page.getByRole("combobox", { name: "Buscar" });
  await pressUntil(page, "/", palette);
  await palette.fill(`dominio ${word}`);
  await expect(page.getByRole("option")).toHaveCount(1);
  await expect(page.getByRole("option").first()).toContainText(`${key}-1`);
  await palette.press("Enter");
  await expect(page).toHaveURL(`/projects/${key}/tasks/1`);

  // Hoje shows it as in progress.
  await page.goto("/today");
  const group = page.getByRole("region", { name: new RegExp(`Jornada ${key}`) });
  await expect(group.getByRole("link")).toHaveText([new RegExp(`${title}.*Fazendo`)]);
});
