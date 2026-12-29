import { randomUUID } from "node:crypto";

import { expect, test, uniqueKey, withAppDb } from "./fixtures/auth";
import { audit } from "./fixtures/axe";
import { withToken } from "./fixtures/tokens";

/** A pending suggestion, written straight into the database (no AI in E2E). */
async function suggest(key: string, kind: string, action: object, rationale: string) {
  await withAppDb((db) =>
    db.query(
      `insert into suggestions (project_id, kind, origin, rationale, action, fingerprint)
         select p.id, $2, 'review', $3, $4::jsonb, $5 from projects p where p.key = $1`,
      [key, kind, rationale, JSON.stringify(action), `e2e-${randomUUID()}`],
    ),
  );
}

test.describe("suggestions on a 375 px phone", () => {
  test.use({ viewport: { width: 375, height: 740 }, isMobile: true, hasTouch: true });

  test("accept a new card (history cites the suggestion), dismiss a note", async ({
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
        (await api.post("/api/v1/projects", { data: { key, name: `Sugestões ${key}` } })).status(),
      ).toBe(201);
    });
    await suggest(
      key,
      "create_task",
      { title: "Configurar backups", criteria: ["Backup diário"] },
      "O plano não cobre backups.",
    );
    await suggest(key, "note", { text: "Revisar a fase 1." }, "Fase parada há semanas.");

    // AI is off by default, and the suggestions page says so until it's turned on.
    await page.goto(`/projects/${key}/suggestions`);
    await expect(page.getByRole("heading", { name: "Sugestões", level: 1 })).toBeVisible();
    await expect(page.getByText(/análise por IA externa está desligada/)).toBeVisible();
    await page.goto(`/projects/${key}/settings`);
    const toggle = page.getByRole("checkbox", { name: "Permitir análise por IA externa" });
    await expect(toggle).not.toBeChecked();
    await toggle.check();
    await page.getByRole("button", { name: "Salvar opção de IA" }).click();
    await expect(page.getByText("Análise por IA ligada para este projeto.")).toBeVisible();
    await page.goto(`/projects/${key}/suggestions`);
    await expect(page.getByRole("heading", { name: "Sugestões", level: 1 })).toBeVisible();
    await expect(page.getByText(/análise por IA externa está desligada/)).toHaveCount(0);
    const pending = page.getByRole("list", { name: "Sugestões pendentes" });
    await expect(pending.locator(":scope > li")).toHaveCount(2);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      375,
    );
    await audit(page, "suggestions");

    const card = pending.getByRole("listitem", { name: "Novo cartão" });
    await expect(card).toContainText("Configurar backups");
    await expect(card).toContainText("O plano não cobre backups.");
    await card.getByRole("button", { name: "Aceitar", exact: true }).click();
    await expect(pending.locator(":scope > li")).toHaveCount(1);

    const note = pending.getByRole("listitem", { name: "Nota" });
    await note.getByRole("button", { name: "Descartar" }).click();
    await expect(page.getByText("Nenhuma sugestão pendente.")).toBeVisible();

    await page.getByRole("link", { name: "Resolvidas" }).click();
    const resolved = page.getByRole("list", { name: "Sugestões resolvidas" });
    await expect(resolved.getByRole("listitem", { name: "Novo cartão" })).toContainText("Aceita");
    await expect(resolved.getByRole("listitem", { name: "Nota" })).toContainText("Descartada");

    // The card exists, made by the system, and its history cites the suggestion.
    await page.goto(`/projects/${key}/tasks/1`);
    const panel = page.getByRole("complementary");
    await expect(panel.getByRole("heading", { name: "Configurar backups" })).toBeVisible();
    const history = panel.getByRole("list", { name: "Histórico do cartão" });
    await expect(history).toContainText("via sugestão");

    // A suggestion about that card from an older version of it: accepting asks first.
    await withAppDb((db) =>
      db.query(
        `insert into suggestions (project_id, task_id, task_version, kind, origin, rationale, action, fingerprint)
           select p.id, t.id, t.version - 1, 'update_task', 'review', 'Urgente.', $2::jsonb, $3
             from tasks t join projects p on p.id = t.project_id where p.key = $1 and t.number = 1`,
        [key, JSON.stringify({ priority: "urgent" }), `e2e-${randomUUID()}`],
      ),
    );
    await page.goto(`/projects/${key}/suggestions`);
    const update = pending.getByRole("listitem", { name: "Editar cartão" });
    await update.getByRole("button", { name: "Aceitar mesmo assim" }).click();
    await expect(page.getByText("Nenhuma sugestão pendente.")).toBeVisible();
    await page.goto(`/projects/${key}/tasks/1`);
    await expect(
      page.getByRole("complementary").getByRole("list", { name: "Histórico do cartão" }),
    ).toContainText("Urgente");
  });
});
