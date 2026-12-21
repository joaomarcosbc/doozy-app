import { createHash } from "node:crypto";

import { expect, test } from "@playwright/test";

import { SESSION_SECRET, signIn, withAppDb } from "./helpers/session";

test.skip(!SESSION_SECRET, "needs BETTER_AUTH_SECRET (and the server's DATABASE_URL)");

test("create a token, see it once, copy it, and revoke it", async ({ page, context, baseURL }) => {
  const signOut = await signIn(context, baseURL!);
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const name = `E2E ${Date.now()}`;

  try {
    await page.goto("/");
    await page.getByRole("link", { name: "Tokens" }).click();
    await expect(page).toHaveURL(/\/settings\/tokens$/);
    await expect(page).toHaveTitle("Tokens de agente · Doozy");

    await page.getByLabel("Nome").fill(name);
    await page.getByLabel("Leitura e escrita").check();
    await page.getByRole("button", { name: "Criar token" }).click();

    const shown = page.getByTestId("new-token-value");
    await expect(shown).toHaveText(/^dz_[0-9A-Za-z]{43}$/);
    const value = (await shown.textContent())!;

    await page.getByRole("button", { name: "Copiar" }).click();
    await expect(page.getByRole("button", { name: "Copiado" })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(value);

    const row = page.getByRole("row").filter({ hasText: name });
    await expect(row).toContainText("Leitura e escrita");
    await expect(row).toContainText(`…${value.slice(-4)}`);
    await expect(row).toContainText("Nunca");

    // Only the hash is stored.
    const stored = await withAppDb((db) =>
      db.query<{ token_hash: string }>("SELECT token_hash FROM agent_tokens WHERE name = $1", [
        name,
      ]),
    );
    expect(stored.rows[0].token_hash).toBe(createHash("sha256").update(value).digest("hex"));

    // Shown once: a reload doesn't bring the value back.
    await page.reload();
    await expect(page.getByRole("row").filter({ hasText: name })).toBeVisible();
    await expect(page.getByTestId("new-token-value")).toHaveCount(0);
    expect(await page.content()).not.toContain(value);

    page.once("dialog", (dialog) => dialog.accept());
    await page.getByRole("button", { name: `Revogar ${name}` }).click();
    await expect(page.getByRole("row").filter({ hasText: name })).toHaveCount(0);
    const revoked = await withAppDb((db) =>
      db.query<{ revoked_at: Date | null }>("SELECT revoked_at FROM agent_tokens WHERE name = $1", [
        name,
      ]),
    );
    expect(revoked.rows[0].revoked_at).not.toBeNull();
  } finally {
    await signOut();
  }
});

test("dismissing the confirmation keeps the token", async ({ page, context, baseURL }) => {
  const signOut = await signIn(context, baseURL!);
  const name = `E2E keep ${Date.now()}`;
  try {
    await page.goto("/settings/tokens");
    await page.getByLabel("Nome").fill(name);
    await page.getByRole("button", { name: "Criar token" }).click();
    await expect(page.getByTestId("new-token-value")).toBeVisible();
    const row = page.getByRole("row").filter({ hasText: name });
    await expect(row).toContainText("Leitura");

    page.once("dialog", (dialog) => dialog.dismiss());
    await page.getByRole("button", { name: `Revogar ${name}` }).click();
    await page.reload();
    await expect(page.getByRole("row").filter({ hasText: name })).toBeVisible();
  } finally {
    await withAppDb((db) =>
      db.query("UPDATE agent_tokens SET revoked_at = now() WHERE name = $1", [name]),
    );
    await signOut();
  }
});
