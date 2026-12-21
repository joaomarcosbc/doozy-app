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
  await page.getByRole("button", { name: "Salvar", exact: true }).click();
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

test("link a brain: defaults fill the paths, errors keep the form, saving shows the result", async ({
  page,
}) => {
  const key = uniqueKey();
  await page.goto("/projects/new");
  await page.getByRole("textbox", { name: "Nome" }).fill(`Vínculo ${key}`);
  await page.getByRole("textbox", { name: "Chave" }).fill(key);
  await page.getByRole("button", { name: "Criar projeto" }).click();
  await expect(page).toHaveURL(`/projects/${key}`);

  await page.goto(`/projects/${key}/settings`);
  const link = page.getByRole("region", { name: "Repositórios e brain" });
  await expect(link.getByRole("textbox", { name: "Plano de implementação" })).toHaveValue(
    "produto/Plano-Implementacao.md",
  );
  await expect(link.getByRole("textbox", { name: "Decisões" })).toHaveValue("decisoes.md");

  // GitHub source without a repo: the field says so, and what was typed stays.
  await link.getByRole("combobox", { name: "Fonte do brain" }).selectOption("github");
  await link.getByRole("textbox", { name: "Perguntas" }).fill("");
  await link.getByRole("button", { name: "Salvar vínculo" }).click();
  await expect(link.getByText("Escolha o repo do brain")).toBeVisible();
  await expect(link.getByRole("textbox", { name: "Perguntas" })).toHaveValue("");

  await link.getByRole("combobox", { name: "Fonte do brain" }).selectOption("upload");
  await link.getByRole("textbox", { name: "Caminho local do brain" }).fill("~/dev/exemplo/brain");
  await link.getByRole("checkbox", { name: /Automação de PR/ }).uncheck();
  await link.getByRole("button", { name: "Salvar vínculo" }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${key}/settings\\?saved=link`));
  await expect(link.getByText("Vínculo salvo.")).toBeVisible();

  // After saving, an empty questions path stays empty (not refilled with the default).
  await page.reload();
  await expect(link.getByRole("combobox", { name: "Fonte do brain" })).toHaveValue("upload");
  await expect(link.getByRole("textbox", { name: "Perguntas" })).toHaveValue("");
  await expect(link.getByRole("checkbox", { name: /Automação de PR/ })).not.toBeChecked();

  await page.goto(`/projects/${key}/activity`);
  await expect(page.getByText("fonte do brain").first()).toBeVisible();
});
