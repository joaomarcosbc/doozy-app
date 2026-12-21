import type { Page } from "@playwright/test";

import { expect, test, uniqueKey, withAppDb } from "./fixtures/auth";

async function createProject(page: Page) {
  const key = uniqueKey();
  await page.goto("/projects/new");
  await page.getByRole("textbox", { name: "Nome" }).fill(`Histórico ${key}`);
  await page.getByRole("textbox", { name: "Chave" }).fill(key);
  await page.getByRole("button", { name: "Criar projeto" }).click();
  await expect(page).toHaveURL(`/projects/${key}`);
  return key;
}

async function addCard(page: Page, column: string, title: string) {
  await page.getByRole("button", { name: `Adicionar cartão em ${column}` }).click();
  const input = page.getByRole("textbox", { name: `Título do novo cartão em ${column}` });
  await input.fill(title);
  await input.press("Enter");
  await expect(page.getByRole("article", { name: new RegExp(`: ${title}$`) })).toBeVisible();
  await input.press("Escape");
}

const panel = (page: Page) => page.getByRole("complementary");

/** A comment written by an agent (the API comes in T1.10): straight into the database. */
async function agentComment(key: string, body: string) {
  await withAppDb((db) =>
    db.query(
      `insert into comments (task_id, body_md, actor_type, actor_id, actor_name)
         select t.id, $2, 'agent', 'e2e-agent', 'claude-code'
           from tasks t join projects p on p.id = t.project_id where p.key = $1 and t.number = 1`,
      [key, body],
    ),
  );
}

test("comment in Markdown, edit and delete my own; an agent's has its icon and no edit", async ({
  page,
}) => {
  const key = await createProject(page);
  await addCard(page, "Backlog", "Com comentários");
  await agentComment(key, "Comentário do **agente**");
  await page.goto(`/projects/${key}/tasks/1`);
  const card = panel(page);
  const comments = card.getByRole("list", { name: "Comentários" });

  const box = card.getByRole("textbox", { name: "Novo comentário" });
  await box.fill("Primeiro **comentário**");
  await box.press("ControlOrMeta+Enter");
  await expect(box).toHaveValue("");
  const mine = comments.getByRole("listitem").filter({ hasText: "Primeiro" });
  await expect(mine.locator("strong")).toHaveText("comentário"); // rendered Markdown
  await expect(mine).toContainText("João (E2E)");

  const theirs = comments.getByRole("listitem").filter({ hasText: "Comentário do agente" });
  await expect(theirs.locator("[data-actor=agent]")).toContainText("claude-code");
  await expect(theirs.getByRole("button", { name: "Editar" })).toHaveCount(0);

  await mine.getByRole("button", { name: "Editar" }).click();
  const edit = mine.getByRole("textbox", { name: "Editar comentário" });
  await edit.fill("Primeiro, corrigido");
  await mine.getByRole("button", { name: "Salvar comentário" }).click();
  const edited = comments.getByRole("listitem").filter({ hasText: "Primeiro, corrigido" });
  await expect(edited).toContainText("(editado)");

  await edited.getByRole("button", { name: "Excluir" }).click();
  await edited.getByRole("button", { name: "Confirmar exclusão" }).click();
  await expect(comments.getByRole("listitem")).toHaveCount(1);

  const history = card.getByRole("list", { name: "Histórico do cartão" });
  await expect(history.getByRole("listitem").first()).toContainText("excluiu um comentário");
  await expect(history).toContainText("editou um comentário");
  await expect(history).toContainText("comentou");
});

test("the card's history and the project's Atividade show who changed what, before → after", async ({
  page,
}) => {
  const key = await createProject(page);
  await addCard(page, "Backlog", "Rastreado");
  await page.getByRole("link", { name: `${key}-1: Rastreado` }).click();
  const card = panel(page);
  await card.getByRole("combobox", { name: "Prioridade" }).selectOption({ label: "Alta" });
  const history = card.getByRole("list", { name: "Histórico do cartão" });
  await expect(history.getByRole("listitem").first()).toContainText("prioridade: Nenhuma → Alta");
  await card.getByRole("combobox", { name: "Status" }).selectOption({ label: "Fazendo" });
  await expect(history.getByRole("listitem").first()).toContainText("status: Backlog → Fazendo");
  await expect(history.getByRole("listitem").first()).toContainText("coluna: Backlog → Fazendo");
  await expect(history.locator(":scope > li").last()).toContainText(`João (E2E)criou ${key}-1`);

  await page.goto(`/projects/${key}`);
  await page.getByRole("link", { name: "Atividade" }).click();
  await expect(page).toHaveURL(`/projects/${key}/activity`);
  const feed = page.getByRole("list", { name: new RegExp(`Atividade de Histórico ${key}`) });
  const entries = feed.locator(":scope > li");
  await expect(entries).toHaveCount(4);
  await expect(entries.first()).toContainText(`${key}-1`);
  await expect(entries.last()).toContainText(`criou o projeto ${key}`);
  await feed
    .getByRole("link", { name: `${key}-1` })
    .first()
    .click();
  await expect(page).toHaveURL(`/projects/${key}/tasks/1`);
});
