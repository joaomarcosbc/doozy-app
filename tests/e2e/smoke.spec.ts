import { expect, test } from "@playwright/test";

test("home page renders and switches theme", async ({ page }) => {
  await page.goto("/");
  await expect(page).toHaveTitle("Doozy");
  await expect(page.getByRole("heading", { level: 1, name: "Doozy" })).toBeVisible();

  const html = page.locator("html");
  await page.getByRole("button", { name: /Tema do sistema/ }).click();
  await page.getByRole("button", { name: /Tema claro/ }).click();
  await expect(html).toHaveClass(/dark/);

  // The choice survives a reload without flashing (set in <head> before paint).
  await page.reload();
  await expect(html).toHaveClass(/dark/);
});
