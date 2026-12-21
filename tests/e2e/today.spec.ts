import type { Page } from "@playwright/test";

import { expect, test, uniqueKey } from "./fixtures/auth";

async function createProject(page: Page) {
  const key = uniqueKey();
  await page.goto("/projects/new");
  await page.getByRole("textbox", { name: "Nome" }).fill(`Hoje ${key}`);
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

test("Hoje is the home page: what's in progress, grouped by project; each item opens", async ({
  page,
}) => {
  const key = await createProject(page);
  await addCard(page, "Fazendo", "Em andamento agora");
  await addCard(page, "Backlog", "Fica fora do Hoje");

  await page.goto("/");
  await expect(page).toHaveURL("/today");
  await expect(page.getByRole("heading", { name: "Hoje", level: 1 })).toBeVisible();
  const group = page.getByRole("region", { name: new RegExp(`Hoje ${key}`) });
  await expect(group.getByRole("link")).toHaveText([/Em andamento agora.*Fazendo/]);
  await expect(group.getByRole("list", { name: `Contagens de Hoje ${key}` })).toHaveText(
    "Fazendo: 1",
  );

  await group.getByRole("link", { name: /Em andamento agora/ }).click();
  await expect(page).toHaveURL(`/projects/${key}/tasks/1`);
  await expect(
    page.getByRole("complementary").getByRole("heading", { name: "Em andamento agora" }),
  ).toBeVisible();
});
