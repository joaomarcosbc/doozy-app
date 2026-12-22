import type { Page } from "@playwright/test";

import { expect, test, uniqueKey, withAppDb } from "./fixtures/auth";
import { audit } from "./fixtures/axe";
import { withToken } from "./fixtures/tokens";

// T2.9: the project's repo panel (RF-30), from rows the webhooks and the sync would store.
// Synthetic repo and data only; the GitHub App isn't configured here, so "Sincronizar" says so.

const DAY = 86_400_000;

async function seed(key: string) {
  const repo = `exemplo/${key.toLowerCase()}-app`;
  const head = "a".repeat(40);
  await withAppDb(async (db) => {
    await db.query("UPDATE projects SET app_repo = $1 WHERE key = $2", [repo, key]);
    await db.query(
      `INSERT INTO repo_commits (repo, sha, message, author_name, author_login, url, committed_at)
       VALUES ($1, $2, 'Painel do repo no projeto', 'João', 'joao', $3, $4),
              ($1, $5, 'Commit de anteontem', 'João', 'joao', $3, $6),
              ($1, $7, 'Commit de dez dias atrás', 'João', 'joao', $3, $8)`,
      [
        repo,
        "1".repeat(40),
        `https://github.com/${repo}/commit/1`,
        new Date(Date.now() - 60_000),
        "2".repeat(40),
        new Date(Date.now() - 2 * DAY),
        "3".repeat(40),
        new Date(Date.now() - 10 * DAY),
      ],
    );
    await db.query(
      `INSERT INTO repo_pull_requests (repo, number, title, url, state, draft, head_sha, head_ref, author_login, event_at)
       VALUES ($1, 41, 'Atividade do repo', $2, 'open', false, $3, 't2.9-repo-activity', 'joao', now()),
              ($1, 40, 'Rascunho de PR', $2, 'open', true, null, 'rascunho', 'joao', now() - interval '1 day')`,
      [repo, `https://github.com/${repo}/pull/41`, head],
    );
    await db.query(
      `INSERT INTO commit_checks (repo, sha, key, name, state) VALUES ($1, $2, 'status:ci', 'ci', 'failure')`,
      [repo, head],
    );
    await db.query(
      `INSERT INTO repo_deployments (repo, environment, deployment_id, sha, ref, state, url, deployed_at, status_at)
       VALUES ($1, 'Production', 1, $2, 'main', 'success', 'https://exemplo.example.app', now(), now())`,
      [repo, "1".repeat(40)],
    );
  });
  return repo;
}

async function cleanup(repo: string) {
  await withAppDb(async (db) => {
    for (const table of [
      "repo_commits",
      "repo_pull_requests",
      "repo_deployments",
      "commit_checks",
    ]) {
      await db.query(`DELETE FROM ${table} WHERE repo = $1`, [repo]);
    }
  });
}

const noSideScroll = async (page: Page) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
    await page.evaluate(() => window.innerWidth),
  );

test("the repo panel shows deploys, open PRs with CI and the week's commits", async ({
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
    expect(
      (await api.post("/api/v1/projects", { data: { key, name: `Repo ${key}` } })).status(),
    ).toBe(201);
    const repo = await seed(key);
    try {
      await page.goto(`/projects/${key}`);
      await page.getByRole("link", { name: "Repo" }).click();
      await expect(page).toHaveURL(new RegExp(`/projects/${key}/repo$`));
      await expect(page.getByRole("heading", { name: "Atividade do repo" })).toBeVisible();
      await expect(page.getByRole("link", { name: repo })).toHaveAttribute(
        "href",
        `https://github.com/${repo}`,
      );
      await expect(page.getByText("ainda não sincronizado")).toBeVisible();

      const deploy = page.getByRole("listitem", { name: "Deploy em Production" });
      await expect(deploy).toContainText("no ar");
      await expect(deploy.getByRole("link", { name: "Abrir" })).toHaveAttribute(
        "href",
        "https://exemplo.example.app",
      );

      const pulls = page.getByRole("region", { name: "PRs abertos (2)" });
      await expect(pulls.getByRole("listitem")).toHaveCount(2);
      const first = pulls.getByRole("listitem").first();
      await expect(first.getByRole("link", { name: "#41 Atividade do repo" })).toBeVisible();
      await expect(first).toContainText("CI falhou");
      await expect(pulls.getByRole("listitem").nth(1)).toContainText("rascunho");

      const commits = page.getByRole("region", { name: "Commits dos últimos 7 dias (2)" });
      await expect(commits.getByRole("heading", { name: "Hoje (1)" })).toBeVisible();
      await expect(commits).toContainText("Painel do repo no projeto");
      await expect(commits).toContainText("Commit de anteontem");
      await expect(commits).not.toContainText("dez dias");

      await page.getByRole("button", { name: "Sincronizar" }).click();
      await expect(page.getByRole("status").filter({ hasText: "GitHub App" })).toHaveText(
        "A GitHub App não está configurada neste servidor.",
      );

      await audit(page, "repo panel");

      // On the phone (CLAUDE.md, 375 px): nothing scrolls sideways.
      await page.setViewportSize({ width: 375, height: 800 });
      await page.reload();
      await expect(page.getByRole("heading", { name: "Atividade do repo" })).toBeVisible();
      await noSideScroll(page);
    } finally {
      await cleanup(repo);
      await api.dispose();
    }
  });
});

test("a project without an app repo points to its settings", async ({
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
    expect(
      (await api.post("/api/v1/projects", { data: { key, name: `Sem repo ${key}` } })).status(),
    ).toBe(201);
    await page.goto(`/projects/${key}/repo`);
    await expect(page.getByText("Este projeto não tem repo do app.")).toBeVisible();
    await expect(page.getByRole("link", { name: "Vincule um nas configurações" })).toHaveAttribute(
      "href",
      `/projects/${key}/settings`,
    );
    await expect(page.getByRole("button", { name: "Sincronizar" })).toHaveCount(0);
    await api.dispose();
  });
});
