import { expect, test, uniqueKey } from "./fixtures/auth";
import { withToken } from "./fixtures/tokens";

test.describe("installable app", () => {
  test("manifest and icons are public and valid", async ({ request }) => {
    const res = await request.get("/manifest.webmanifest", { maxRedirects: 0 });
    expect(res.status()).toBe(200);
    const manifest = await res.json();
    expect(manifest).toMatchObject({
      name: "Doozy",
      start_url: "/today",
      display: "standalone",
    });
    const sizes = manifest.icons.map((i: { sizes: string }) => i.sizes);
    expect(sizes).toEqual(expect.arrayContaining(["192x192", "512x512"]));
    for (const path of [
      ...manifest.icons.map((i: { src: string }) => i.src),
      "/icons/apple-touch-icon.png",
      "/sw.js",
      "/offline.html",
    ]) {
      const asset = await request.get(path, { maxRedirects: 0 });
      expect(asset.status(), path).toBe(200);
    }
  });

  test("Chrome finds nothing blocking installation", async ({ page, context }) => {
    await page.goto("/today");
    await page.evaluate(() => navigator.serviceWorker.ready);
    const cdp = await context.newCDPSession(page);
    const { installabilityErrors } = await cdp.send("Page.getInstallabilityErrors");
    expect(installabilityErrors).toEqual([]);
  });

  test("without a connection: a banner in the app, an offline page on load", async ({
    page,
    context,
  }) => {
    await page.goto("/today");
    await page.evaluate(() => navigator.serviceWorker.ready);
    await page.reload(); // now controlled by the service worker
    await expect(page.getByRole("heading", { name: "Hoje", level: 1 })).toBeVisible();

    await context.setOffline(true);
    await expect(page.getByRole("status").filter({ hasText: "Sem conexão" })).toBeVisible();

    await page.goto("/inbox").catch(() => undefined);
    await expect(page.getByRole("heading", { name: "Sem conexão", level: 1 })).toBeVisible();

    await context.setOffline(false);
    // Retries the page that failed.
    await page.getByRole("link", { name: "Tentar de novo" }).click();
    await expect(page).toHaveURL(/\/inbox$/);
    await expect(page.getByRole("heading", { name: "Inbox", level: 1 })).toBeVisible({
      timeout: 15_000,
    });
  });
});

test.describe("on a 375 px phone", () => {
  test.use({ viewport: { width: 375, height: 740 }, isMobile: true, hasTouch: true });

  const noSideScroll = async (page: import("@playwright/test").Page) =>
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      375,
    );

  test("Hoje, Inbox, quick capture and card detail fit and work", async ({ page }) => {
    const title = `Celular ${uniqueKey()}`;
    await page.goto("/today");
    await expect(page.getByRole("heading", { name: "Hoje", level: 1 })).toBeVisible();
    await noSideScroll(page);

    // Quick capture from the header button (no keyboard on a phone).
    await page.getByRole("button", { name: "Capturar" }).tap();
    const dialog = page.getByRole("dialog", { name: "Captura rápida" });
    await dialog.getByRole("textbox", { name: "Título" }).fill(title);
    await dialog.getByRole("button", { name: "Salvar", exact: true }).tap();
    await expect(dialog).toBeHidden();

    await page
      .getByRole("navigation", { name: "Principal" })
      .getByRole("link", { name: "Inbox" })
      .tap();
    await expect(page).toHaveURL(/\/inbox$/, { timeout: 30_000 });
    await expect(page.getByRole("heading", { name: "Inbox", level: 1 })).toBeVisible();
    const item = page.getByRole("listitem", { name: new RegExp(`${title}$`) });
    await expect(item).toBeVisible();
    await noSideScroll(page);
    // Centered, clear of the dev-mode indicator in the bottom corner.
    await item.evaluate((e) => e.scrollIntoView({ block: "center" }));
    for (const control of [
      item.getByRole("combobox"),
      item.getByRole("button", { name: /^Mover/ }),
    ]) {
      await expect(control).toBeInViewport({ ratio: 1 });
    }

    // The "criado · Abrir" toast covers the bottom of the list for a few seconds.
    await expect(page.getByText(/ criado\.$/)).toBeHidden({ timeout: 15_000 });
    await item.getByRole("link").tap();
    await expect(page).toHaveURL(/\/inbox\/\d+$/, { timeout: 30_000 });
    const panel = page.getByRole("complementary");
    await expect(panel.getByRole("heading", { name: title })).toBeInViewport();
    await noSideScroll(page);
  });

  test("a project's board scrolls sideways inside itself, not the whole page", async ({ page }) => {
    const key = uniqueKey();
    await page.goto("/projects/new");
    await page.getByRole("textbox", { name: "Nome" }).fill(`Quadro ${key}`);
    await page.getByRole("textbox", { name: "Chave" }).fill(key);
    await page.getByRole("button", { name: "Criar projeto" }).tap();
    await expect(page).toHaveURL(`/projects/${key}`, { timeout: 30_000 });
    await expect(page.getByTestId("column").first()).toBeVisible();
    // Five columns and the "add column" form are far wider than the phone; only the board scrolls.
    await noSideScroll(page);
    expect(await page.evaluate(() => window.innerWidth)).toBe(375);
  });

  test("the tokens table scrolls inside itself, not the whole page", async ({ page }) => {
    await withToken(async () => {
      await page.goto("/settings/tokens");
      await expect(page.getByRole("table")).toBeVisible();
      await noSideScroll(page);
      expect(await page.evaluate(() => window.innerWidth)).toBe(375);
    });
  });

  test("a plan card's panel fits, even with long phase and dependency titles", async ({
    page,
    playwright,
    baseURL,
  }) => {
    await withToken(async (token) => {
      const api = await playwright.request.newContext({
        baseURL,
        extraHTTPHeaders: { authorization: `Bearer ${token}` },
      });
      const key = uniqueKey();
      await api.post("/api/v1/projects", { data: { key, name: `Celular ${key}` } });
      const long = "Integração com o GitHub e importação completa do brain do projeto";
      const plan = [
        `## FASE 0 — ${long}`,
        "",
        `### T0.1 — ${long} na primeira tarefa`,
        "**Prompt:**",
        "> Primeira.",
        "",
        "### T0.2 — Segunda",
        "**Depende de:** T0.1",
        "**Prompt:**",
        `> Segunda, com um caminho longo: \`src/server/github/brain-import-and-everything-else.ts\`.`,
        "",
        "**Critérios de aceite:**",
        "- [ ] Cabe na tela.",
        "",
      ].join("\n");
      await api.post(`/api/v1/projects/${key}/brain-sync`, { data: { plan } });

      await page.goto(`/projects/${key}/tasks/2`);
      const panel = page.getByRole("complementary");
      await expect(panel.getByRole("region", { name: /Do plano/ })).toBeVisible();
      await noSideScroll(page);
      const { scroll, client } = await panel.evaluate((el) => ({
        scroll: el.scrollWidth,
        client: el.clientWidth,
      }));
      expect(scroll).toBeLessThanOrEqual(client);
    });
  });
});
