import { expect, test } from "@playwright/test";

test("home page renders and switches theme", async ({ page }) => {
  await page.goto("/");
  await expect(page).toHaveTitle("Doozy");
  await expect(page.getByRole("heading", { level: 1, name: "Doozy" })).toBeVisible();

  const html = page.locator("html");
  const toggle = page.getByRole("button", { name: /Tema/ });
  // A click before hydration is lost, so retry until the choice actually changes.
  await expect(async () => {
    await toggle.click();
    await expect(toggle).toHaveAttribute("data-theme-choice", "light", { timeout: 500 });
  }).toPass();
  await toggle.click();
  await expect(toggle).toHaveAttribute("data-theme-choice", "dark");
  await expect(html).toHaveClass(/dark/);

  // The choice survives a reload without flashing (set in <head> before paint).
  await page.reload();
  await expect(html).toHaveClass(/dark/);
});
