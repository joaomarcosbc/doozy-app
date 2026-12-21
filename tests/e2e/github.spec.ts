import { createHmac, randomInt } from "node:crypto";

import { expect, test, withAppDb } from "./fixtures/auth";

// The App's webhook secret and slug come from the env (CI sets throwaway ones; locally, .env.local).
const SECRET = process.env.GITHUB_APP_WEBHOOK_SECRET;
const SLUG = process.env.GITHUB_APP_SLUG;

const sign = (body: string) => `sha256=${createHmac("sha256", SECRET!).update(body).digest("hex")}`;

test("installation webhooks show up in /settings/github", async ({ page, request }) => {
  test.skip(!SECRET, "GITHUB_APP_WEBHOOK_SECRET is not set");
  const installationId = randomInt(1_000_000, 2_000_000_000);
  const name = `e2e-${installationId}`;
  const body = JSON.stringify({
    action: "created",
    installation: {
      id: installationId,
      account: { login: "joaomarcosbc", type: "User" },
      repository_selection: "selected",
      suspended_at: null,
    },
    repositories: [{ id: installationId, name, full_name: `joaomarcosbc/${name}`, private: true }],
  });
  const delivery = `e2e-delivery-${installationId}`;
  const post = (signature: string) =>
    request.post("/api/github/webhook", {
      headers: {
        "content-type": "application/json",
        "x-github-event": "installation",
        "x-github-delivery": delivery,
        "x-hub-signature-256": signature,
      },
      data: body,
    });

  try {
    const forged = await post(`sha256=${"0".repeat(64)}`);
    expect(forged.status()).toBe(401);

    const first = await post(sign(body));
    expect(first.status()).toBe(200);
    expect(await first.json()).toEqual({ duplicate: false, handled: "installation.created" });
    const again = await post(sign(body));
    expect(await again.json()).toEqual({ duplicate: true, handled: "duplicate" });

    await page.goto("/");
    await page.getByRole("link", { name: "GitHub" }).click();
    await expect(page).toHaveURL(/\/settings\/github$/);
    const group = page.getByRole("group", { name: "Instalação em joaomarcosbc" }).filter({
      hasText: `joaomarcosbc/${name}`,
    });
    await expect(group.getByRole("link", { name: `joaomarcosbc/${name}` })).toHaveAttribute(
      "href",
      `https://github.com/joaomarcosbc/${name}`,
    );
    await expect(group).toContainText("Repositórios escolhidos");
    if (SLUG) {
      await expect(page.getByRole("link", { name: "Instalar" })).toHaveAttribute(
        "href",
        `https://github.com/apps/${SLUG}/installations/new`,
      );
    }
  } finally {
    await withAppDb(async (db) => {
      await db.query("delete from github_installations where installation_id = $1", [
        installationId,
      ]);
      await db.query("delete from github_deliveries where delivery_id = $1", [delivery]);
    });
  }
});
