import { expect, test, uniqueKey, withAppDb } from "./fixtures/auth";
import { audit } from "./fixtures/axe";

// T3.7 "Criar brain": the paths that need no GitHub. The action shows on a project without a brain
// (without the App's key it explains why it can't run), and goes once a brain is linked; the
// created brain's PR is shown, read from the history. Synthetic data only.

test("Criar brain shows only without a brain, and the created brain's PR after", async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 800 });
  const key = uniqueKey();
  await page.goto("/projects/new");
  await page.getByRole("textbox", { name: "Nome" }).fill(`Esqueleto ${key}`);
  await page.getByRole("textbox", { name: "Chave" }).fill(key);
  await page.getByRole("button", { name: "Criar projeto" }).click();
  await expect(page).toHaveURL(`/projects/${key}`);

  await page.goto(`/projects/${key}/settings`);
  const create = page.getByRole("region", { name: "Criar brain" });
  await expect(create).toBeVisible();
  if (!process.env.GITHUB_APP_ID) {
    await expect(
      create.getByText("A GitHub App não está configurada neste servidor"),
    ).toBeVisible();
    await expect(create.getByRole("button", { name: "Criar brain" })).toHaveCount(0);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  await audit(page, "settings with Criar brain");

  // What "Criar brain" leaves behind: the GitHub link and its history entry with the PR.
  await withAppDb(async (db) => {
    const { rows } = await db.query<{ id: string }>(
      `UPDATE projects SET brain_source = 'github', brain_repo = 'acme/esqueleto-brain',
         plan_path = 'produto/Plano-Implementacao.md',
         questions_path = 'operacao/perguntas-em-aberto.md', decisions_path = 'decisoes.md'
       WHERE key = $1 RETURNING id`,
      [key],
    );
    await db.query(
      `INSERT INTO activity (project_id, actor_type, actor_id, actor_name, action, entity_type,
         entity_id, diff)
       VALUES ($1, 'user', 'u-e2e', 'João', 'project.brain_created', 'project', $3, $2)`,
      [
        rows[0].id,
        JSON.stringify({
          repo: "acme/esqueleto-brain",
          pull_request: { number: 1, url: "https://github.com/acme/esqueleto-brain/pull/1" },
        }),
        rows[0].id,
      ],
    );
  });
  await page.reload();
  await expect(page.getByRole("region", { name: "Criar brain" })).toHaveCount(0);
  await expect(page.getByText("Brain criado em acme/esqueleto-brain.")).toBeVisible();
  await expect(page.getByRole("link", { name: "PR #1" })).toHaveAttribute(
    "href",
    "https://github.com/acme/esqueleto-brain/pull/1",
  );
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);

  await page.goto(`/projects/${key}/activity`);
  await expect(page.getByText("criou o brain em acme/esqueleto-brain (PR #1)")).toBeVisible();
});
