import { expect, test, uniqueKey } from "./fixtures/auth";
import { withToken } from "./fixtures/tokens";

const PLAN = (doneSecond: boolean) =>
  [
    "# Plano",
    "",
    "## FASE 0 — Base",
    "",
    "### T0.1 — Primeira tarefa",
    "**Status:** FEITO 01/12/2026.",
    "**Prompt:**",
    "> Faça a primeira.",
    "",
    "**Critérios de aceite:**",
    "- [x] Feita.",
    "",
    "### T0.2 — Segunda tarefa",
    ...(doneSecond ? ["**Status:** FEITO 02/12/2026."] : []),
    "**Depende de:** T0.1",
    "**Prompt:**",
    "> Faça a segunda.",
    "",
    "**Critérios de aceite:**",
    "- [ ] Feita.",
    "",
  ].join("\n");

test("an uploaded plan becomes cards; done in the plan later shows a divergence to act on", async ({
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
      (await api.post("/api/v1/projects", { data: { key, name: `Plano ${key}` } })).status(),
    ).toBe(201);
    const first = await api.post(`/api/v1/projects/${key}/brain-sync`, {
      data: { plan: PLAN(false) },
    });
    expect(await first.json()).toMatchObject({ created: 2, updated: 0 });

    await page.goto(`/projects/${key}`);
    const done = page.getByTestId("column").filter({ hasText: "Feito" });
    await expect(done.getByRole("article", { name: /T0\.1 — Primeira tarefa/ })).toBeVisible();
    const second = page.getByRole("article", { name: /T0\.2 — Segunda tarefa/ });
    await expect(second).toBeVisible();
    await expect(second.getByText("Feita no plano")).toHaveCount(0);

    // The plan now says T0.2 is done: the card stays put, with a badge and an offer.
    const again = await api.post(`/api/v1/projects/${key}/brain-sync`, {
      data: { plan: PLAN(true) },
    });
    expect(await again.json()).toMatchObject({ created: 0, updated: 1 });
    await page.reload();
    await expect(second.getByText("Feita no plano")).toBeVisible();

    await page.goto(`/projects/${key}/tasks/2`);
    const panel = page.getByRole("complementary");
    await expect(panel.getByText(/O plano marca esta tarefa como feita/)).toBeVisible();
    await panel.getByRole("button", { name: "Mover para Feito" }).click();
    await expect(panel.getByRole("combobox", { name: "Status" })).toHaveValue("done");
    await expect(panel.getByText(/O plano marca esta tarefa como feita/)).toHaveCount(0);

    await page.goto(`/projects/${key}/settings`);
    const plan = page.getByRole("region", { name: "Plano de implementação" });
    await expect(
      plan.getByText(/0 criadas, 1 atualizada, 0 removidas, 1 sem mudança/),
    ).toBeVisible();
    await expect(plan.getByText(/brain-sync/)).toHaveCount(0); // no brain linked yet
    await expect(
      plan.getByText("Vincule um brain acima para importar o plano.", { exact: false }),
    ).toBeVisible();
  });
});
