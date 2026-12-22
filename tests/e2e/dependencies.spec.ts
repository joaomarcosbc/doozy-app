import { expect, test, uniqueKey } from "./fixtures/auth";
import { withToken } from "./fixtures/tokens";

const PLAN = [
  "## FASE 0 — Base",
  "",
  "### T0.1 — Fundação",
  "**Prompt:**",
  "> Um.",
  "",
  "## FASE 1 — Recursos",
  "",
  "### T1.1 — Primeiro recurso",
  "**Depende de:** T0.1",
  "**Prompt:**",
  "> Dois.",
  "",
  "### T1.2 — Segundo recurso",
  "**Prompt:**",
  "> Três.",
  "",
].join("\n");

test("dependencies: add by hand, refuse a cycle, warn on the board; filter and lanes by phase", async ({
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
    await api.post("/api/v1/projects", { data: { key, name: `Deps ${key}` } });
    await api.post(`/api/v1/projects/${key}/brain-sync`, { data: { plan: PLAN } });
    await api.post("/api/v1/tasks", { data: { project: key, title: "Avulso" } });

    // T1.2 waits on the manual card.
    await page.goto(`/projects/${key}/tasks/3`);
    const panel = page.getByRole("complementary");
    const deps = panel.getByRole("region", { name: "Bloqueada por" });
    await expect(deps.getByText("Nenhuma.")).toBeVisible();
    await deps.getByRole("button", { name: "Adicionar dependência" }).click();
    await deps.getByRole("textbox", { name: /CHAVE-N/ }).fill(`${key}-4`);
    await deps.getByRole("button", { name: "Adicionar" }).click();
    await expect(deps.getByRole("link", { name: new RegExp(`${key}-4 Avulso`) })).toBeVisible();
    await expect(deps.getByText("1 aberta")).toBeVisible();

    // The manual card can't wait on T1.2 now: that would close a cycle.
    await page.goto(`/projects/${key}/tasks/4`);
    const other = page.getByRole("complementary").getByRole("region", { name: "Bloqueada por" });
    await other.getByRole("button", { name: "Adicionar dependência" }).click();
    await other.getByRole("textbox", { name: /CHAVE-N/ }).fill(`${key}-3`);
    await other.getByRole("button", { name: "Adicionar" }).click();
    await expect(other.getByRole("alert")).toHaveText(
      `Criaria um ciclo: ${key}-4 → ${key}-3 → ${key}-4`,
    );

    // On the board: the warning on both waiting cards.
    await page.goto(`/projects/${key}`);
    const card = (n: number) => page.getByRole("article", { name: new RegExp(`^${key}-${n}:`) });
    await expect(card(2).getByText("Depende de 1 aberta")).toBeVisible();
    await expect(card(3).getByText("Depende de 1 aberta")).toBeVisible();
    await expect(card(1).getByText(/Depende de/)).toHaveCount(0);

    // Filter by phase: only that phase's cards.
    await page.getByRole("combobox", { name: "Fase" }).selectOption({ label: "FASE 1 — Recursos" });
    await expect(page).toHaveURL(/fase=FASE(\+|%20)1/);
    await expect(card(2)).toBeVisible();
    await expect(card(3)).toBeVisible();
    await expect(card(1)).toHaveCount(0);
    await expect(card(4)).toHaveCount(0);
    // Opening a card and closing it keeps the filter (the board stays filtered behind it).
    await card(2).click();
    await expect(page).toHaveURL(new RegExp(`/projects/${key}/tasks/2\\?fase=`));
    await expect(card(1)).toHaveCount(0);
    await page.getByRole("complementary").getByRole("link", { name: "Fechar" }).click();
    await expect(page).toHaveURL(new RegExp(`/projects/${key}\\?fase=`));
    await expect(card(1)).toHaveCount(0);
    await expect(page.getByRole("button", { name: /Adicionar cartão/ })).toHaveCount(0);
    await page.getByRole("combobox", { name: "Fase" }).selectOption({ label: "Sem fase" });
    await expect(card(4)).toBeVisible();
    await expect(card(2)).toHaveCount(0);

    // Lanes: one per phase with cards.
    await page.getByRole("combobox", { name: "Fase" }).selectOption({ label: "Todas" });
    await page.getByRole("checkbox", { name: "Raias por fase" }).check();
    const lane = (name: string) => page.getByRole("region", { name: `Raia ${name}` });
    await expect(lane("FASE 0 — Base").getByRole("article")).toHaveCount(1);
    await expect(lane("FASE 1 — Recursos").getByRole("article")).toHaveCount(2);
    await expect(lane("Sem fase").getByRole("article")).toHaveCount(1);
    await page.reload();
    await expect(lane("FASE 1 — Recursos")).toBeVisible();
  });
});
