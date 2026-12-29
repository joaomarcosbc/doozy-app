import type { Page } from "@playwright/test";

import { expect, test, uniqueKey, withAppDb } from "./fixtures/auth";
import { audit } from "./fixtures/axe";
import { withToken } from "./fixtures/tokens";

// T3.6 (RF-49): an agent's session on a card, claim → comments → PR → merge, with durations.
// The analogue of DOOZY-14 (T3.1, claimed by claude-code, PR #32 merged), synthetic: the agent
// works through the API; GitHub's merge is written as the webhook would leave it.

const HOUR = 3_600_000;

const noSideScroll = async (page: Page) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
    await page.evaluate(() => window.innerWidth),
  );

test("the sessions screen shows the agent's path from claim to merge", async ({
  page,
  playwright,
  baseURL,
}) => {
  await withToken(
    async (token) => {
      const api = await playwright.request.newContext({
        baseURL,
        extraHTTPHeaders: { authorization: `Bearer ${token}` },
      });
      try {
        const key = uniqueKey();
        const repo = `exemplo/${key.toLowerCase()}-app`;
        expect(
          (await api.post("/api/v1/projects", { data: { key, name: `Sessões ${key}` } })).status(),
        ).toBe(201);
        const created = await api.post("/api/v1/tasks", {
          data: { project: key, title: "Base de IA e sugestões", status: "todo" },
        });
        expect(created.status()).toBe(201);
        const card = `${key}-1`;

        expect((await api.post(`/api/v1/tasks/${card}/claim`)).status()).toBe(200);
        expect(
          (
            await api.post(`/api/v1/tasks/${card}/comments`, {
              data: { body_md: "Cliente da Anthropic pronto; faltam os testes." },
            })
          ).status(),
        ).toBe(201);
        expect(
          (
            await api.post(`/api/v1/tasks/${card}/pull-requests`, {
              data: { url: `https://github.com/${repo}/pull/32` },
            })
          ).status(),
        ).toBe(200);
        expect(
          (await api.post(`/api/v1/tasks/${card}/move`, { data: { status: "done" } })).status(),
        ).toBe(200);

        // As GitHub's deliveries would leave it, spread over a working afternoon.
        const t0 = Date.now() - 4 * HOUR;
        await withAppDb(async (db) => {
          const { rows } = await db.query<{ id: string }>(
            `SELECT t.id FROM tasks t JOIN projects p ON p.id = t.project_id
             WHERE p.key = $1 AND t.number = 1`,
            [key],
          );
          const id = rows[0].id;
          await db.query(
            "UPDATE activity SET created_at = $2 WHERE task_id = $1 AND action = 'task.claimed'",
            [id, new Date(t0)],
          );
          await db.query("UPDATE comments SET created_at = $2 WHERE task_id = $1", [
            id,
            new Date(t0 + HOUR / 2),
          ]);
          await db.query(
            `UPDATE task_links SET state = 'merged', title = 'T3.1 — Base de IA e sugestões',
               created_at = $2, event_at = $3 WHERE task_id = $1`,
            [id, new Date(t0 + 2 * HOUR), new Date(t0 + 3 * HOUR)],
          );
          await db.query("UPDATE tasks SET completed_at = $2 WHERE id = $1", [
            id,
            new Date(t0 + 3 * HOUR),
          ]);
        });

        await page.goto(`/projects/${key}`);
        await page.getByRole("link", { name: "Sessões" }).click();
        await expect(page).toHaveURL(new RegExp(`/projects/${key}/sessions$`));
        await expect(page.getByRole("heading", { name: "Sessões de agente" })).toBeVisible();

        const session = page.getByRole("article", { name: `Sessão de claude-code em ${card}` });
        await expect(session).toBeVisible();
        const timeline = session.getByRole("list", { name: "Linha do tempo" });
        await expect(timeline.getByRole("listitem").first()).toContainText("Pegou o cartão");
        await expect(timeline).toContainText("Cliente da Anthropic pronto");
        await expect(timeline).toContainText("PR ligado");
        await expect(timeline).toContainText("PR mergeado");
        await expect(session.getByRole("link", { name: /#32/ }).first()).toHaveAttribute(
          "href",
          `https://github.com/${repo}/pull/32`,
        );
        await expect(session).toContainText("Claim → PR");
        await expect(session).toContainText("2 h");
        await expect(session).toContainText("3 h");

        const filter = page.getByRole("navigation", { name: "Filtrar por agente" });
        await filter.getByRole("link", { name: "claude-code" }).click();
        await expect(page).toHaveURL(/agente=claude-code/);
        await expect(session).toBeVisible();

        await audit(page, "agent sessions");

        // The card's panel shows the same session.
        await page.goto(`/projects/${key}/tasks/1`);
        const panel = page.getByRole("region", { name: "Sessões de agente" });
        await expect(
          panel.getByRole("article", { name: `Sessão de claude-code em ${card}` }),
        ).toBeVisible();

        // On the phone (CLAUDE.md, 375 px): nothing scrolls sideways.
        await page.setViewportSize({ width: 375, height: 800 });
        await page.goto(`/projects/${key}/sessions`);
        await expect(session).toBeVisible();
        await noSideScroll(page);
      } finally {
        await api.dispose();
      }
    },
    { name: "claude-code" },
  );
});
