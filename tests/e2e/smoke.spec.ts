import { expect, test } from "@playwright/test";

test("anonymous visitors are sent to the login page", async ({ page }) => {
  await page.goto("/");
  await expect(page).toHaveURL(/\/login$/);
  await expect(page).toHaveTitle("Entrar · Doozy");
  await expect(page.getByRole("button", { name: "Entrar com GitHub" })).toBeVisible();
});

test("a stale session cookie doesn't get past the app layout", async ({
  page,
  context,
  baseURL,
}) => {
  await context.addCookies([
    { name: "better-auth.session_token", value: "stale.token", url: baseURL! },
  ]);
  await page.goto("/");
  await expect(page).toHaveURL(/\/login$/);
});

test("a refused account sees 'Acesso restrito'", async ({ page }) => {
  await page.goto("/login?error=access_restricted");
  await expect(page.getByRole("alert").filter({ hasText: "Acesso restrito" })).toBeVisible();
});

test("login page switches theme and keeps it after a reload", async ({ page }) => {
  await page.goto("/login");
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

  await page.reload();
  await expect(html).toHaveClass(/dark/);
});

test("security headers are set and the CSP blocks nothing the app needs", async ({ page }) => {
  const violations: string[] = [];
  page.on("console", (msg) => {
    if (/Content.Security.Policy|Refused to/i.test(msg.text())) violations.push(msg.text());
  });
  const response = await page.goto("/login");
  const headers = response!.headers();
  expect(headers["content-security-policy"]).toContain("frame-ancestors 'none'");
  expect(headers["x-content-type-options"]).toBe("nosniff");
  expect(headers["referrer-policy"]).toBe("strict-origin-when-cross-origin");
  expect(headers["x-powered-by"]).toBeUndefined();
  // Hydration works under the CSP: the theme toggle reacts to clicks.
  const toggle = page.getByRole("button", { name: /Tema/ });
  await expect(async () => {
    await toggle.click();
    await expect(toggle).toHaveAttribute("data-theme-choice", "light", { timeout: 500 });
  }).toPass();
  expect(violations).toEqual([]);
});
