import { execFileSync } from "node:child_process";

import { expect, test, uniqueKey } from "./fixtures/auth";

async function createProject(page: import("@playwright/test").Page) {
  const key = uniqueKey();
  await page.goto("/projects/new");
  await page.getByRole("textbox", { name: "Nome" }).fill(`Quadro ${key}`);
  await page.getByRole("textbox", { name: "Chave" }).fill(key);
  await page.getByRole("button", { name: "Criar projeto" }).click();
  await expect(page).toHaveURL(`/projects/${key}`);
  return key;
}

const columnNames = (page: import("@playwright/test").Page) =>
  page.getByRole("list", { name: "Quadro" }).getByRole("heading", { level: 2 });

test("manage columns: add, rename, move, and refuse deleting the last of a status", async ({
  page,
}) => {
  await createProject(page);
  const add = page.getByRole("form", { name: "Nova coluna" });
  await add.getByRole("textbox", { name: "Nova coluna" }).fill("Fazendo — Claude");
  await add.getByRole("combobox").selectOption("in_progress");
  await add.getByRole("button", { name: "Adicionar coluna" }).click();
  await expect(columnNames(page)).toHaveText([
    /^Backlog/,
    /^A fazer/,
    /^Fazendo/,
    /^Revisão/,
    /^Feito/,
    /^Fazendo — Claude/,
  ]);

  // Rename
  await page.getByRole("button", { name: "Opções da coluna Fazendo — Claude" }).click();
  await page.getByRole("menuitem", { name: "Renomear" }).click();
  const name = page.getByRole("textbox", { name: "Nome da coluna" });
  await name.fill("Claude");
  await name.press("Enter");
  await expect(columnNames(page).last()).toHaveText(/^Claude/);

  // Move left, and the order survives a reload
  await page.getByRole("button", { name: "Opções da coluna Claude" }).click();
  await page.getByRole("menuitem", { name: "Mover para a esquerda" }).click();
  await expect(columnNames(page).nth(4)).toHaveText(/^Claude/);
  await page.reload();
  await expect(columnNames(page).nth(4)).toHaveText(/^Claude/);

  // The last "Revisão" column can't be deleted
  await page.getByRole("button", { name: "Opções da coluna Revisão" }).click();
  await page.getByRole("menuitem", { name: "Excluir coluna" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Excluir" }).click();
  await expect(
    page.getByRole("alert").filter({ hasText: "última coluna desse status" }),
  ).toBeVisible();

  // An extra empty column can
  await page.getByRole("button", { name: "Opções da coluna Claude" }).click();
  await page.getByRole("menuitem", { name: "Excluir coluna" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Excluir" }).click();
  await expect(columnNames(page)).toHaveCount(5);
});

test("the 300-card board becomes interactive fast", async ({ page }) => {
  execFileSync("pnpm", ["db:seed:load"], { stdio: "ignore" });
  // Warm up the route (first request compiles in dev and fills caches in production).
  await page.goto("/projects/CARGA");
  await expect(page.getByTestId("task-card")).toHaveCount(300);

  const start = Date.now();
  await page.goto("/projects/CARGA");
  // Interactive = hydrated: opening a column menu needs React's event handlers.
  await expect(async () => {
    await page.getByRole("button", { name: "Opções da coluna Feito" }).click({ timeout: 100 });
    await expect(page.getByRole("menu")).toBeVisible({ timeout: 100 });
  }).toPass({ intervals: [10] });
  const elapsed = Date.now() - start;
  const nav = await page.evaluate(() => {
    const [entry] = performance.getEntriesByType("navigation") as PerformanceNavigationTiming[];
    return {
      ttfb: Math.round(entry.responseStart),
      domInteractive: Math.round(entry.domInteractive),
    };
  });
  console.log(`[board-300] interactive in ${elapsed} ms`, nav);
  test.info().annotations.push({ type: "board-300-ms", description: String(elapsed) });
  // PRD target: < 1 s on a local production build. CI runners are slower and shared.
  // E2E_PROD=1 (with CI=1, so the server is `next build && next start`) asserts the real target.
  expect(elapsed).toBeLessThan(process.env.E2E_PROD ? 1000 : process.env.CI ? 3000 : 10_000);
});
