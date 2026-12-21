import type { Page } from "@playwright/test";

import { expect, test, uniqueKey, withAppDb } from "./fixtures/auth";

async function createProject(page: Page) {
  const key = uniqueKey();
  await page.goto("/projects/new");
  await page.getByRole("textbox", { name: "Nome" }).fill(`Cartões ${key}`);
  await page.getByRole("textbox", { name: "Chave" }).fill(key);
  await page.getByRole("button", { name: "Criar projeto" }).click();
  await expect(page).toHaveURL(`/projects/${key}`);
  return key;
}

async function addCard(page: Page, column: string, title: string) {
  // After a card is added the field stays open for the next one.
  const input = page.getByRole("textbox", { name: `Título do novo cartão em ${column}` });
  if (!(await input.isVisible())) {
    await page.getByRole("button", { name: `Adicionar cartão em ${column}` }).click();
  }
  await input.fill(title);
  await input.press("Enter");
  await expect(page.getByRole("article", { name: new RegExp(`: ${title}$`) })).toBeVisible();
}

const panel = (page: Page) => page.getByRole("complementary");

test("create a card, open it and edit its fields", async ({ page }) => {
  const key = await createProject(page);
  await addCard(page, "A fazer", "Escrever o parser");
  await addCard(page, "A fazer", "Segundo cartão");
  await expect(page.getByRole("article", { name: `${key}-2: Segundo cartão` })).toBeVisible();

  await page.getByRole("link", { name: `${key}-1: Escrever o parser` }).click();
  await expect(page).toHaveURL(`/projects/${key}/tasks/1`);
  const card = panel(page);
  await expect(card.getByRole("heading", { name: "Escrever o parser" })).toBeVisible();

  // Title
  await card.getByRole("button", { name: "Editar título" }).click();
  const title = card.getByRole("textbox", { name: "Título" });
  await title.fill("Escrever o parser do plano");
  await title.press("Enter");
  await expect(card.getByRole("heading", { name: "Escrever o parser do plano" })).toBeVisible();

  // Status moves the card to the first column with it
  await card.getByRole("combobox", { name: "Status" }).selectOption("in_progress");
  await expect(card.getByText("Coluna: Fazendo")).toBeVisible();

  // Priority, due date, labels
  await card.getByRole("combobox", { name: "Prioridade" }).selectOption("high");
  await expect(card.getByRole("combobox", { name: "Prioridade" })).toHaveValue("high");
  // Typed digit by digit, the way a person does: partial dates ("0002-01-01" after the first digit
  // of the year) must not be saved. Day = month = 01, because the segment order follows the OS
  // locale on Linux Chromium, not the browser's.
  const dueField = card.getByLabel("Prazo");
  await dueField.focus();
  await dueField.pressSequentially("01012030");
  await dueField.press("Enter");
  await expect.poll(() => dbTask(key, 1).then((t) => t.due_date)).toBe("2030-01-01");
  const label = card.getByRole("combobox", { name: "Adicionar etiqueta" });
  await label.fill("parser");
  await label.press("Enter");
  await expect(card.getByRole("button", { name: "Remover etiqueta parser" })).toBeVisible();

  // Blocked needs a reason
  await card.getByRole("button", { name: "Marcar como bloqueado" }).click();
  await card.getByRole("textbox", { name: "Por que está bloqueado?" }).fill("Esperando o PRD");
  await card.getByRole("textbox", { name: "Por que está bloqueado?" }).press("Enter");
  // The reason (the history below repeats it).
  await expect(card.getByText("Esperando o PRD").first()).toBeVisible();

  // Checklist
  const item = card.getByRole("textbox", { name: "Novo item do checklist" });
  await item.fill("Fases");
  await item.press("Enter");
  await expect(card.getByRole("checkbox", { name: "Fases" })).toBeVisible();
  // Controlled by the saved state: it ticks once the server has it.
  await card.getByRole("checkbox", { name: "Fases" }).click();
  await expect(card.getByRole("checkbox", { name: "Fases" })).toBeChecked();
  await expect(card.getByRole("heading", { name: /Checklist 1\/1/ })).toBeVisible();

  // The board shows the new state underneath; it survives a reload.
  await page.reload();
  const onBoard = page.getByRole("article", { name: `${key}-1: Escrever o parser do plano` });
  await expect(onBoard).toBeVisible();
  await expect(onBoard).toContainText("parser");
  const row = await dbTask(key, 1);
  expect(row).toMatchObject({ status: "in_progress", priority: "high", blocked: true });

  // Escape closes the panel
  await panel(page).getByRole("heading", { level: 2 }).first().focus();
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(`/projects/${key}`);
  await expect(panel(page)).toHaveCount(0);
});

test("the description is Markdown, rendered without raw HTML or script URLs", async ({ page }) => {
  const key = await createProject(page);
  await addCard(page, "Backlog", "Com descrição");
  await page.goto(`/projects/${key}/tasks/1`);
  const card = panel(page);
  await card.getByRole("button", { name: "Editar descrição" }).click();
  await card
    .getByRole("textbox", { name: "Descrição em Markdown" })
    .fill(
      [
        "## Contexto",
        "",
        "- [x] feito",
        "- **negrito** e [site](https://example.com)",
        "",
        '<img src=x onerror="window.__xss=1"><script>window.__xss=1</script>',
        "",
        "[clique](javascript:window.__xss=1)",
      ].join("\n"),
    );
  await card.getByRole("tab", { name: "Prévia" }).click();
  await expect(card.getByRole("tabpanel").getByRole("heading", { name: "Contexto" })).toBeVisible();
  await card.getByRole("button", { name: "Salvar" }).click();

  const view = card.locator(".markdown");
  await expect(view.getByRole("heading", { name: "Contexto" })).toBeVisible();
  await expect(view.locator("strong")).toHaveText("negrito");
  const link = view.getByRole("link", { name: "site" });
  await expect(link).toHaveAttribute("href", "https://example.com");
  await expect(link).toHaveAttribute("rel", /noopener/);
  await expect(view.locator("img, script")).toHaveCount(0);
  const unsafe = view.getByText("clique");
  await expect(unsafe).toBeVisible();
  expect(await unsafe.evaluate((el) => el.closest("a")?.getAttribute("href") ?? "")).not.toMatch(
    /javascript:/i,
  );
  expect(await page.evaluate(() => (window as { __xss?: number }).__xss)).toBeUndefined();
});

test("a stale tab gets a warning and the current card", async ({ page }) => {
  const key = await createProject(page);
  await addCard(page, "A fazer", "Disputado");
  const url = `/projects/${key}/tasks/1`;
  await page.goto(url);

  const other = await page.context().newPage();
  await other.goto(url);
  await expect(panel(other).getByRole("heading", { name: "Disputado" })).toBeVisible();

  // Tab 1 saves first
  await panel(page).getByRole("button", { name: "Editar título" }).click();
  await panel(page).getByRole("textbox", { name: "Título" }).fill("Versão da aba 1");
  await panel(page).getByRole("textbox", { name: "Título" }).press("Enter");
  await expect(panel(page).getByRole("heading", { name: "Versão da aba 1" })).toBeVisible();

  // Tab 2 still holds version 1
  await panel(other).getByRole("combobox", { name: "Prioridade" }).selectOption("urgent");
  await expect(panel(other).getByRole("alert")).toContainText(/alterado/i);
  await expect(panel(other).getByRole("heading", { name: "Versão da aba 1" })).toBeVisible();
  await expect(panel(other).getByRole("combobox", { name: "Prioridade" })).toHaveValue("none");
  expect((await dbTask(key, 1)).priority).toBe("none");

  // After the reload, the same edit goes through
  await panel(other).getByRole("combobox", { name: "Prioridade" }).selectOption("urgent");
  await expect.poll(() => dbTask(key, 1).then((t) => t.priority)).toBe("urgent");
});

async function dbTask(key: string, n: number) {
  return withAppDb(async (db) => {
    const { rows } = await db.query<{
      status: string;
      priority: string;
      blocked: boolean;
      due_date: string | null;
    }>(
      `select t.status, t.priority, t.blocked, to_char(t.due_date, 'YYYY-MM-DD') as due_date
         from tasks t join projects p on p.id = t.project_id
        where p.key = $1 and t.number = $2`,
      [key, n],
    );
    return rows[0];
  });
}
