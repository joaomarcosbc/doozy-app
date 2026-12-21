import { randomBytes } from "node:crypto";

import type { Page } from "@playwright/test";

import { expect, test, uniqueKey, withAppDb } from "./fixtures/auth";

// The Inbox is shared by every test running at once: titles are unique, and nothing here relies
// on what else is in it.
const unique = (label: string) => `${label} ${randomBytes(3).toString("hex")}`;

async function createProject(page: Page) {
  const key = uniqueKey();
  await page.goto("/projects/new");
  await page.getByRole("textbox", { name: "Nome" }).fill(`Inbox ${key}`);
  await page.getByRole("textbox", { name: "Chave" }).fill(key);
  await page.getByRole("button", { name: "Criar projeto" }).click();
  await expect(page).toHaveURL(`/projects/${key}`);
  return key;
}

const capture = (page: Page) => page.getByRole("dialog", { name: "Captura rápida" });

/** Presses `c` until the capture opens: a key pressed before the page hydrates goes nowhere. */
async function openCapture(page: Page) {
  await expect(async () => {
    await page.keyboard.press("c");
    await expect(capture(page)).toBeVisible({ timeout: 500 });
  }).toPass();
}

async function cardByTitle(title: string) {
  return withAppDb(async (db) => {
    const { rows } = await db.query<{
      project_key: string | null;
      number: number | null;
      inbox_number: number | null;
      status: string;
    }>(
      `select p.key as project_key, t.number, t.inbox_number, t.status
         from tasks t left join projects p on p.id = t.project_id where t.title = $1`,
      [title],
    );
    return rows[0];
  });
}

test("c, the title, Enter: captured into the Inbox from any screen", async ({ page }) => {
  const title = unique("Comprar café");
  await page.goto("/projects");
  await expect(page.getByRole("heading", { name: "Projetos" })).toBeVisible();
  await openCapture(page);
  // The "c" that opened it isn't in the title.
  await expect(capture(page).getByRole("textbox", { name: "Título" })).toHaveValue("");
  await page.keyboard.type(title);
  await page.keyboard.press("Enter");
  await expect(capture(page)).toBeHidden();
  const saved = page.getByRole("status").filter({ hasText: /INBOX-\d+ criado/ });
  await expect(saved).toBeVisible();

  const row = await cardByTitle(title);
  expect(row).toMatchObject({ project_key: null, number: null });
  await saved.getByRole("link", { name: "Abrir" }).click();
  await expect(page).toHaveURL(`/inbox/${row.inbox_number}`);
  await expect(page.getByRole("complementary").getByRole("heading", { name: title })).toBeVisible();
  await expect(
    page.getByRole("list", { name: "Cartões da Inbox" }).getByRole("listitem", {
      name: `INBOX-${row.inbox_number}: ${title}`,
    }),
  ).toBeVisible();
});

test("Shift+Enter saves into the chosen project and opens the card", async ({ page }) => {
  const key = await createProject(page);
  const title = unique("Revisar PR");
  await openCapture(page);
  await capture(page).getByRole("textbox", { name: "Título" }).fill(title);
  await capture(page)
    .getByRole("combobox", { name: "Projeto" })
    .selectOption({ label: `${key} · Inbox ${key}` });
  await capture(page).getByRole("textbox", { name: "Título" }).press("Shift+Enter");
  await expect(page).toHaveURL(`/projects/${key}/tasks/1`);
  await expect(page.getByRole("complementary").getByRole("heading", { name: title })).toBeVisible();
  expect(await cardByTitle(title)).toMatchObject({
    project_key: key,
    number: 1,
    status: "backlog",
  });
});

test("typing a c in a field doesn't open the capture", async ({ page }) => {
  await page.goto("/projects/new");
  await page.getByRole("textbox", { name: "Nome" }).fill("cccc");
  await expect(capture(page)).toBeHidden();
  await expect(page.getByRole("textbox", { name: "Nome" })).toHaveValue("cccc");
});

test("triage: one card, then several at once, get their KEY-N in backlog", async ({ page }) => {
  const key = await createProject(page);
  const titles = [unique("um"), unique("dois"), unique("três")];
  for (const title of titles) {
    await openCapture(page);
    await capture(page).getByRole("textbox", { name: "Título" }).fill(title);
    await capture(page).getByRole("textbox", { name: "Título" }).press("Enter");
    await expect(capture(page)).toBeHidden();
  }
  await page.goto("/inbox");
  const list = page.getByRole("list", { name: "Cartões da Inbox" });
  const rowOf = (title: string) => list.getByRole("listitem", { name: new RegExp(`: ${title}$`) });

  // One card, from its row.
  const first = await cardByTitle(titles[0]);
  await rowOf(titles[0])
    .getByRole("combobox")
    .selectOption({ label: `${key} · Inbox ${key}` });
  await rowOf(titles[0])
    .getByRole("button", { name: `Mover INBOX-${first.inbox_number}` })
    .click();
  await expect(page.getByRole("status").filter({ hasText: `como ${key}-1` })).toBeVisible();
  await expect(rowOf(titles[0])).toHaveCount(0);

  // The other two, in batch.
  for (const title of titles.slice(1)) {
    const { inbox_number } = await cardByTitle(title);
    await rowOf(title)
      .getByRole("checkbox", { name: `Selecionar INBOX-${inbox_number}` })
      .check();
  }
  const batch = page.getByRole("group", { name: "Triagem em lote" });
  await expect(batch).toContainText("2 selecionados");
  await batch
    .getByRole("combobox", { name: "Projeto dos selecionados" })
    .selectOption({ label: `${key} · Inbox ${key}` });
  await batch.getByRole("button", { name: "Mover selecionados" }).click();
  await expect(
    page.getByRole("status").filter({ hasText: `2 cartões foram para ${key}` }),
  ).toBeVisible();
  for (const title of titles.slice(1)) await expect(rowOf(title)).toHaveCount(0);

  const rows = await Promise.all(titles.map(cardByTitle));
  expect(rows.map((r) => [r.project_key, r.number, r.inbox_number, r.status])).toEqual([
    [key, 1, null, "backlog"],
    [key, 2, null, "backlog"],
    [key, 3, null, "backlog"],
  ]);
  await page.goto(`/projects/${key}`);
  await expect(
    page.getByRole("listitem", { name: "Backlog", exact: true }).getByRole("article"),
  ).toHaveCount(3);
});

test("an Inbox card's panel moves it to a project and opens it there", async ({ page }) => {
  const key = await createProject(page);
  const title = unique("pelo painel");
  await openCapture(page);
  await capture(page).getByRole("textbox", { name: "Título" }).fill(title);
  await capture(page).getByRole("textbox", { name: "Título" }).press("Shift+Enter");
  await expect(page).toHaveURL(/\/inbox\/\d+$/);
  const panel = page.getByRole("complementary");
  await panel
    .getByRole("combobox", { name: /Mover para o projeto/ })
    .selectOption({ label: `${key} · Inbox ${key}` });
  await panel.getByRole("button", { name: "Mover", exact: true }).click();
  await expect(page).toHaveURL(`/projects/${key}/tasks/1`);
  await expect(page.getByRole("complementary").getByRole("heading", { name: title })).toBeVisible();
});

test("c during a keyboard drag belongs to the drag, not the capture", async ({ page }) => {
  const key = await createProject(page);
  await page.getByRole("button", { name: "Adicionar cartão em A fazer" }).click();
  const input = page.getByRole("textbox", { name: "Título do novo cartão em A fazer" });
  await input.fill("Arrastando");
  await input.press("Enter");
  await input.press("Escape");
  await page.getByRole("link", { name: new RegExp(`^${key}-1:`) }).focus();
  await page.keyboard.press("Space");
  await expect(page.locator('[id^="DndLiveRegion"]')).toHaveText(/^[A-Z]+-\d+ em A fazer/);
  await page.keyboard.press("c");
  await expect(capture(page)).toBeHidden();
  await page.keyboard.press("Escape");
});

test("the capture starts in the Inbox even after one into a project", async ({ page }) => {
  const key = await createProject(page);
  await openCapture(page);
  await capture(page).getByRole("textbox", { name: "Título" }).fill(unique("no projeto"));
  await capture(page)
    .getByRole("combobox", { name: "Projeto" })
    .selectOption({ label: `${key} · Inbox ${key}` });
  await capture(page).getByRole("textbox", { name: "Título" }).press("Enter");
  await expect(capture(page)).toBeHidden();
  await openCapture(page);
  await expect(capture(page).getByRole("combobox", { name: "Projeto" })).toHaveValue("");
});
