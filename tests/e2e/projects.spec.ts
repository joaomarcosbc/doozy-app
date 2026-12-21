import { expect, test, uniqueKey } from "./fixtures/auth";

test("create a project → it appears in the list and has the five default columns", async ({
  page,
}) => {
  const key = uniqueKey();
  const name = `Projeto ${key}`;
  await page.goto("/projects/new");
  await page.getByRole("textbox", { name: "Nome" }).fill(name);
  await page.getByRole("textbox", { name: "Chave" }).fill(key.toLowerCase());
  await page.getByRole("textbox", { name: "Ícone" }).fill("🚀");
  await page.getByRole("button", { name: "Criar projeto" }).click();

  await expect(page).toHaveURL(`/projects/${key}`);
  await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();
  await expect(page.getByTestId("column")).toHaveText([
    /Backlog/,
    /A fazer/,
    /Fazendo/,
    /Revisão/,
    /Feito/,
  ]);

  await page.getByRole("link", { name: "Projetos", exact: true }).click();
  await expect(page.getByRole("link", { name: new RegExp(name) })).toBeVisible();
});

test("rename the key, then the old key still opens the project", async ({ page }) => {
  const key = uniqueKey();
  const newKey = uniqueKey();
  await page.goto("/projects/new");
  await page.getByRole("textbox", { name: "Nome" }).fill(`Renomear ${key}`);
  await page.getByRole("textbox", { name: "Chave" }).fill(key);
  await page.getByRole("button", { name: "Criar projeto" }).click();
  await expect(page).toHaveURL(`/projects/${key}`);

  await page.getByRole("link", { name: "Configurações" }).click();
  await page.getByRole("textbox", { name: "Chave" }).fill(newKey);
  await page.getByRole("button", { name: "Salvar" }).click();
  await expect(page).toHaveURL(`/projects/${newKey}/settings?saved=1`);

  await page.goto(`/projects/${key}`);
  await expect(page).toHaveURL(`/projects/${newKey}`);
});

test("archive hides a project from the list; unarchive brings it back", async ({ page }) => {
  const key = uniqueKey();
  const name = `Arquivar ${key}`;
  await page.goto("/projects/new");
  await page.getByRole("textbox", { name: "Nome" }).fill(name);
  await page.getByRole("textbox", { name: "Chave" }).fill(key);
  await page.getByRole("button", { name: "Criar projeto" }).click();
  await expect(page).toHaveURL(`/projects/${key}`);

  await page.goto(`/projects/${key}/settings`);
  await page.getByRole("button", { name: "Arquivar projeto" }).click();
  await expect(page.getByText("Projeto arquivado.")).toBeVisible();
  await page.goto("/projects");
  await expect(page.getByRole("link", { name: new RegExp(name) })).toHaveCount(0);
  await page.goto("/projects?archived=1");
  await expect(page.getByRole("link", { name: new RegExp(name) })).toBeVisible();

  await page.goto(`/projects/${key}/settings`);
  await page.getByRole("button", { name: "Desarquivar" }).click();
  await expect(page.getByText("Projeto desarquivado.")).toBeVisible();
});

test("a taken key shows an error and keeps what was typed", async ({ page }) => {
  const key = uniqueKey();
  for (const name of ["Primeiro", "Segundo"]) {
    await page.goto("/projects/new");
    await page.getByRole("textbox", { name: "Nome" }).fill(`${name} ${key}`);
    await page.getByRole("textbox", { name: "Chave" }).fill(key);
    await page.getByRole("button", { name: "Criar projeto" }).click();
  }
  await expect(page.getByText("Essa chave já está em uso")).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Nome" })).toHaveValue(`Segundo ${key}`);
});
