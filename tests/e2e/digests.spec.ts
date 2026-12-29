import { previousWeek } from "../../src/lib/digest";

import { expect, test, uniqueKey, withAppDb } from "./fixtures/auth";
import { audit } from "./fixtures/axe";
import { withToken } from "./fixtures/tokens";

// T3.3: the weekly digests screen. No AI in E2E: the digests are written straight into the
// database, as the service stores them. Synthetic content.

const WEEK = previousWeek().start;

test.describe("weekly digests on a 375 px phone", () => {
  test.use({ viewport: { width: 375, height: 740 }, isMobile: true, hasTouch: true });

  test("lists the week's digests with links, cost and the e-mail's state", async ({
    page,
    playwright,
    baseURL,
  }) => {
    const key = uniqueKey();
    await withToken(async (token) => {
      const api = await playwright.request.newContext({
        baseURL,
        extraHTTPHeaders: { authorization: `Bearer ${token}` },
      });
      expect(
        (await api.post("/api/v1/projects", { data: { key, name: `Resumo ${key}` } })).status(),
      ).toBe(201);
      expect(
        (
          await api.post("/api/v1/tasks", { data: { project: key, title: "Preparar canteiro" } })
        ).status(),
      ).toBe(201);
    });
    const content = {
      summary: `Semana de plantio ${key}.`,
      done: [
        {
          text: "Canteiro preparado.",
          cards: [
            { ref: `${key}-1`, href: `/projects/${key}/tasks/1`, title: "Preparar canteiro" },
          ],
          pullRequests: [],
        },
      ],
      blocked: [],
      nextSteps: [{ text: "Comprar sementes.", cards: [], pullRequests: [] }],
      risks: [],
    };
    await withAppDb(async (db) => {
      await db.query(`update projects set ai_enabled = true where key = $1`, [key]);
      await db.query(
        `insert into digests (project_id, period_start, status, content, stats, cost_usd, email_status)
           select id, $2, 'ok', $3::jsonb, $4::jsonb, 0.0421, 'not_configured' from projects where key = $1
         on conflict (project_id, period_start) do nothing`,
        [
          key,
          WEEK,
          JSON.stringify(content),
          JSON.stringify({
            cardsCreated: 1,
            cardsDone: 0,
            cardsMoved: 0,
            pullsOpened: 0,
            pullsMerged: 0,
            openQuestions: 0,
          }),
        ],
      );
    });

    await page.goto("/today");
    await page
      .getByRole("navigation", { name: "Principal" })
      .getByRole("link", { name: "Resumos" })
      .click();
    await expect(page.getByRole("heading", { name: "Resumos semanais", level: 1 })).toBeVisible();
    const digest = page.getByRole("article", { name: `${key} — Resumo ${key}` });
    await expect(digest).toContainText(`Semana de plantio ${key}.`);
    await expect(digest.getByRole("region", { name: "Feito" })).toContainText(
      "Canteiro preparado.",
    );
    await expect(digest.getByRole("region", { name: "Travado" })).toContainText(
      "Nada nesta semana.",
    );
    await expect(digest).toContainText("Custo: US$ 0.0421");
    await expect(digest).toContainText("E-mail não configurado");
    // No API key in E2E: "Gerar de novo" is off and says why.
    await expect(digest.getByRole("button", { name: "Gerar de novo" })).toBeDisabled();
    await expect(digest).toContainText("A IA não está configurada");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      375,
    );
    await audit(page, "digests");

    await digest.getByRole("link", { name: `${key}-1` }).click();
    await expect(page).toHaveURL(new RegExp(`/projects/${key}/tasks/1$`));
  });

  test("the API lists them; the schedule's endpoint refuses without its secret", async ({
    playwright,
    baseURL,
    request,
  }) => {
    await withToken(
      async (token) => {
        const api = await playwright.request.newContext({
          baseURL,
          extraHTTPHeaders: { authorization: `Bearer ${token}` },
        });
        const res = await api.get("/api/v1/digests?weeks=1");
        expect(res.status()).toBe(200);
        expect(Array.isArray((await res.json()).data)).toBe(true);
      },
      { name: "e2e-digests-read", scope: "read" },
    );
    const run = await request.post("/api/digests/run");
    expect([401, 503]).toContain(run.status());
  });
});
