import type { Page } from "@playwright/test";

import { expect, test, uniqueKey, withAppDb } from "./fixtures/auth";

async function createProject(page: Page) {
  const key = uniqueKey();
  await page.goto("/projects/new");
  await page.getByRole("textbox", { name: "Nome" }).fill(`Arrastar ${key}`);
  await page.getByRole("textbox", { name: "Chave" }).fill(key);
  await page.getByRole("button", { name: "Criar projeto" }).click();
  await expect(page).toHaveURL(`/projects/${key}`);
  return key;
}

async function addCards(page: Page, column: string, titles: string[]) {
  await page.getByRole("button", { name: `Adicionar cartão em ${column}` }).click();
  const input = page.getByRole("textbox", { name: `Título do novo cartão em ${column}` });
  for (const title of titles) {
    await input.fill(title);
    await input.press("Enter");
    await expect(page.getByRole("article", { name: new RegExp(`: ${title}$`) })).toBeVisible();
  }
  await input.press("Escape");
}

const column = (page: Page, name: string) =>
  page.getByRole("list", { name: "Quadro" }).getByRole("listitem", { name, exact: true });
const titlesIn = (page: Page, name: string) => column(page, name).getByRole("article");
const cardLink = (page: Page, key: string, n: number) =>
  page.getByRole("link", { name: new RegExp(`^${key}-${n}:`) });

/**
 * Presses a key during a keyboard drag and waits for the screen reader announcement it causes,
 * as a person would wait to hear it. After Space, that's the first "KEY-N em …" (not "pego"): only
 * then has dnd-kit measured where the card can go.
 */
async function press(page: Page, key: string, announced: RegExp) {
  await page.keyboard.press(key);
  await expect(page.locator('[id^="DndLiveRegion"]')).toHaveText(announced);
}

async function statusOf(key: string, n: number) {
  return withAppDb(async (db) => {
    const { rows } = await db.query<{ status: string }>(
      `select t.status from tasks t join projects p on p.id = t.project_id
        where p.key = $1 and t.number = $2`,
      [key, n],
    );
    return rows[0]?.status;
  });
}

test("keyboard: pick up, move and drop without a mouse", async ({ page }) => {
  const key = await createProject(page);
  await addCards(page, "A fazer", ["Primeiro", "Segundo"]);
  await expect(titlesIn(page, "A fazer")).toHaveText([/Primeiro/, /Segundo/]);

  // Reorder within the column: Space, ArrowDown, Space.
  await cardLink(page, key, 1).focus();
  await press(page, "Space", /^[A-Z]+-\d+ em A fazer, posição 1 de 2/);
  await press(page, "ArrowDown", /em A fazer, posição 2 de 2/);
  await press(page, "Space", /solto em A fazer, posição 2 de 2/);
  await expect(titlesIn(page, "A fazer")).toHaveText([/Segundo/, /Primeiro/]);

  // To the next column: Space, ArrowRight, Space. The status follows the column.
  await cardLink(page, key, 2).focus();
  await press(page, "Space", /^[A-Z]+-\d+ em A fazer, posição 1 de 2/);
  await press(page, "ArrowRight", /em Fazendo/);
  await press(page, "Space", /solto em Fazendo/);
  await expect(titlesIn(page, "Fazendo")).toHaveText([/Segundo/]);
  await expect.poll(() => statusOf(key, 2)).toBe("in_progress");

  // Both survive a reload.
  await page.reload();
  await expect(titlesIn(page, "A fazer")).toHaveText([/Primeiro/]);
  await expect(titlesIn(page, "Fazendo")).toHaveText([/Segundo/]);

  // Escape cancels a move; Enter still opens the card.
  await cardLink(page, key, 1).focus();
  await press(page, "Space", /^[A-Z]+-\d+ em A fazer, posição 1 de 1/);
  await press(page, "ArrowRight", /em Fazendo/);
  await press(page, "Escape", /cancelado/);
  await expect(titlesIn(page, "A fazer")).toHaveText([/Primeiro/]);
  await cardLink(page, key, 1).focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(`/projects/${key}/tasks/1`);
});

test("mouse: drag a card to another column", async ({ page }) => {
  const key = await createProject(page);
  await addCards(page, "Backlog", ["Arrastado"]);
  const card = cardLink(page, key, 1);
  const target = column(page, "Feito");
  const from = (await card.boundingBox())!;
  const to = (await target.boundingBox())!;
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + from.width / 2 + 10, from.y + from.height / 2, { steps: 3 });
  await page.mouse.move(to.x + to.width / 2, to.y + 80, { steps: 12 });
  await page.mouse.up();
  await expect(titlesIn(page, "Feito")).toHaveText([/Arrastado/]);
  await expect.poll(() => statusOf(key, 1)).toBe("done");
  // The drop didn't count as a click on the card.
  await expect(page).toHaveURL(`/projects/${key}`);
});

test("a move the server refuses is undone on screen", async ({ page }) => {
  const key = await createProject(page);
  await addCards(page, "A fazer", ["Fica"]);
  // The "Revisão" column disappears behind the board's back (another tab, an agent…): a second
  // review column keeps the project valid.
  await withAppDb(async (db) => {
    await db.query(
      `insert into columns (project_id, name, status, position)
         select id, 'Revisão 2', 'review', 99 from projects where key = $1`,
      [key],
    );
    await db.query(
      `delete from columns where name = 'Revisão' and project_id = (select id from projects where key = $1)`,
      [key],
    );
  });

  await cardLink(page, key, 1).focus();
  await press(page, "Space", /^[A-Z]+-\d+ em A fazer/);
  await press(page, "ArrowRight", /em Fazendo/);
  await press(page, "ArrowRight", /em Revisão/);
  await press(page, "Space", /solto em Revisão/);
  await expect(page.getByRole("alert").filter({ hasText: /Não encontrado/ })).toBeVisible();
  await expect(titlesIn(page, "A fazer")).toHaveText([/Fica/]);
  expect(await statusOf(key, 1)).toBe("todo");
});
