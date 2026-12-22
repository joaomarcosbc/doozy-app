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

test("a plan card shows the plan read-only and copies the agent prompt", async ({
  page,
  context,
  playwright,
  baseURL,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await withToken(async (token) => {
    const api = await playwright.request.newContext({
      baseURL,
      extraHTTPHeaders: { authorization: `Bearer ${token}` },
    });
    const key = uniqueKey();
    await api.post("/api/v1/projects", { data: { key, name: `Prompt ${key}` } });
    const plan = PLAN(false).replace(
      "- [ ] Feita.\n",
      "- [ ] Feita.\n\n**Como ficou:**\n- Nota do plano.\n\n> ⚠️ **PENDÊNCIA:** falta decidir P9.\n",
    );
    await api.post(`/api/v1/projects/${key}/brain-sync`, { data: { plan } });

    await page.goto(`/projects/${key}/tasks/2`);
    const panel = page.getByRole("complementary");
    const section = panel.getByRole("region", { name: /Do plano/ });
    await expect(section.getByText("FASE 0 — Base")).toBeVisible();
    await expect(section.getByText("Faça a segunda.")).toBeVisible();
    await expect(section.getByRole("list", { name: "Critérios de aceite do plano" })).toHaveText(
      /Feita\./,
    );
    await expect(section.getByText(/falta decidir P9/)).toBeVisible();
    await expect(section.getByText("Nota do plano.")).toBeVisible();
    await expect(section.getByText("Editar no brain")).toBeVisible();
    const deps = panel.getByRole("region", { name: "Bloqueada por" });
    const dep = deps.getByRole("link", { name: /T0\.1 — Primeira tarefa/ });
    await expect(dep).toHaveAttribute("href", `/projects/${key}/tasks/1`);
    await expect(deps.getByText("do plano")).toBeVisible();

    // The brain owns the plan text: no way to edit the title or the plan content here.
    await expect(panel.getByRole("button", { name: "Editar título" })).toHaveCount(0);
    await expect(section.getByRole("textbox")).toHaveCount(0);
    await expect(section.getByRole("button")).toHaveCount(0);

    await panel.getByRole("button", { name: "Copiar prompt para agente" }).click();
    await expect(panel.getByRole("button", { name: "Prompt copiado" })).toBeVisible();
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    expect(copied).toContain(`Trabalhe na tarefa T0.2 — Segunda tarefa do projeto Prompt ${key}`);
    expect(copied).toContain("Critérios de aceite:\n- [ ] Feita.");
    expect(copied).toContain(`claim_task("${key}-2")`);
  });
});
