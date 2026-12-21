import { expect, test, uniqueKey } from "./fixtures/auth";
import { withToken } from "./fixtures/tokens";

test("the REST API through the real server: token, create, read, errors, OpenAPI", async ({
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
    const created = await api.post("/api/v1/projects", { data: { key, name: `API ${key}` } });
    expect(created.status()).toBe(201);
    const task = await api.post("/api/v1/tasks", {
      data: { project: key, title: "Pela API", status: "in_progress" },
      headers: { "idempotency-key": `e2e-${key}` },
    });
    expect(task.status()).toBe(201);
    expect(await task.json()).toMatchObject({ ref: `${key}-1`, status: "in_progress" });
    const again = await api.post("/api/v1/tasks", {
      data: { project: key, title: "Pela API", status: "in_progress" },
      headers: { "idempotency-key": `e2e-${key}` },
    });
    expect(again.headers()["idempotent-replayed"]).toBe("true");

    const read = await api.get(`/api/v1/tasks/${key.toLowerCase()}-1`);
    expect((await read.json()).url).toMatch(new RegExp(`/projects/${key}/tasks/1$`));
    const missing = await api.get("/api/v1/nao-existe");
    expect(missing.status()).toBe(404);
    expect((await missing.json()).error.code).toBe("not_found");

    const anonymous = await playwright.request.newContext({ baseURL });
    expect((await anonymous.get("/api/v1/me")).status()).toBe(401);
    const spec = await anonymous.get("/api/v1/openapi.json");
    expect((await spec.json()).openapi).toBe("3.1.0");

    // What the agent did shows on the board, by the token's name.
    await page.goto(`/projects/${key}/tasks/1`);
    const history = page.getByRole("list", { name: "Histórico do cartão" });
    await expect(history.locator("[data-actor=agent]").first()).toContainText("e2e-api");

    await page.goto("/docs/api");
    await expect(page.getByRole("heading", { name: "API", level: 1 })).toBeVisible();
    await expect(
      page.getByRole("heading", { name: /post\s*\/api\/v1\/tasks\s*— Create a card/i }),
    ).toBeVisible();
  });
});
