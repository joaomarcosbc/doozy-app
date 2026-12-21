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
  // dnd-kit's keyboard sensor starts listening for arrows a tick after it announces the pick-up;
  // a person never presses that fast, and an arrow pressed sooner is dropped.
  await page.waitForTimeout(100);
}

/** Card numbers in a status's column, by rank (what a reload will show). */
async function orderOf(key: string, status: string) {
  return withAppDb(async (db) => {
    const { rows } = await db.query<{ number: number }>(
      `select t.number from tasks t join projects p on p.id = t.project_id
        where p.key = $1 and t.status = $2 order by t.rank collate "C"`,
      [key, status],
    );
    return rows.map((r) => r.number);
  });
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
  await expect.poll(() => orderOf(key, "todo")).toEqual([2, 1]); // saved before the reload below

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

async function drag(page: Page, from: { x: number; y: number }, to: { x: number; y: number }) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + 10, from.y, { steps: 3 });
  await page.mouse.move(to.x, to.y, { steps: 15 });
  await page.mouse.up();
}

test("mouse: the empty lower part of a column takes a drop, at the end", async ({ page }) => {
  const key = await createProject(page);
  await addCards(page, "Backlog", ["Vai"]);
  await addCards(page, "A fazer", ["Um", "Dois"]);
  const card = (await cardLink(page, key, 1).boundingBox())!;
  const target = (await column(page, "A fazer").boundingBox())!;
  // Well below the last card and its form, near the bottom of the column.
  await drag(
    page,
    { x: card.x + card.width / 2, y: card.y + card.height / 2 },
    { x: target.x + target.width / 2, y: target.y + target.height - 20 },
  );
  await expect(titlesIn(page, "A fazer")).toHaveText([/Um/, /Dois/, /Vai/]);
  await expect.poll(() => statusOf(key, 1)).toBe("todo");
  await page.reload();
  await expect(titlesIn(page, "A fazer")).toHaveText([/Um/, /Dois/, /Vai/]);
});

test("a failed request undoes the move and keeps the board", async ({ page }) => {
  const key = await createProject(page);
  await addCards(page, "A fazer", ["Offline"]);
  await page.context().setOffline(true);
  await cardLink(page, key, 1).focus();
  await press(page, "Space", /^[A-Z]+-\d+ em A fazer/);
  await press(page, "ArrowRight", /em Fazendo/);
  await press(page, "Space", /solto em Fazendo/);
  await expect(page.getByRole("alert").filter({ hasText: /Não foi possível mover/ })).toBeVisible();
  await expect(titlesIn(page, "A fazer")).toHaveText([/Offline/]);
  await expect(page.getByRole("list", { name: "Quadro" })).toBeVisible();
  expect(page.url()).toContain(`/projects/${key}`);
  await page.context().setOffline(false);
  expect(await statusOf(key, 1)).toBe("todo");
});

test("mouse: the card lands where the preview shows it, and stays there", async ({ page }) => {
  const key = await createProject(page);
  await addCards(page, "Backlog", ["Novo"]);
  await addCards(page, "A fazer", ["Um", "Dois", "Tres"]);
  const card = (await cardLink(page, key, 1).boundingBox())!;
  const last = (await cardLink(page, key, 4).boundingBox())!;
  await page.mouse.move(card.x + card.width / 2, card.y + card.height / 2);
  await page.mouse.down();
  await page.mouse.move(card.x + card.width / 2 + 10, card.y + card.height / 2, { steps: 3 });
  await page.mouse.move(last.x + last.width / 2, last.y + last.height * 0.75, { steps: 15 });
  await page.waitForTimeout(300); // let the preview settle
  // What's on screen: the column's cards (the faded one included) from top to bottom.
  const shown = await column(page, "A fazer")
    .locator("[data-card-id]")
    .evaluateAll((nodes) =>
      nodes
        .map((n) => ({ top: n.getBoundingClientRect().top, title: n.textContent ?? "" }))
        .sort((a, b) => a.top - b.top)
        .map((n) => n.title.replace(/^[A-Z]+-\d+/, "")),
    );
  expect(shown).toHaveLength(4);
  await page.mouse.up();
  await expect(titlesIn(page, "A fazer")).toHaveText(shown.map((t) => new RegExp(t)));
  await expect.poll(() => statusOf(key, 1)).toBe("todo"); // saved before reloading
  await page.reload();
  await expect(titlesIn(page, "A fazer")).toHaveText(shown.map((t) => new RegExp(t)));
});
