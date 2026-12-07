import { expect, test } from "@playwright/test";

test("shell français React rendu par un vrai serveur Vite", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  await expect(page).toHaveTitle("Crewmunk");
  await expect(page.locator("html")).toHaveAttribute("lang", "fr");
  const title = page.getByRole("heading", { name: "Connexion", level: 1 });
  const fontSize = () => title.evaluate((el) => Number.parseFloat(getComputedStyle(el).fontSize));
  await expect(title).toBeVisible();
  await expect(page.getByText(/identifiants synthétiques/)).toBeVisible();
  // DIRECTION §5: page title 34 px, 27 px on narrow screens.
  expect(await fontSize()).toBeCloseTo(34, 1);
  await page.setViewportSize({ width: 375, height: 812 });
  expect(await fontSize()).toBeCloseTo(27, 1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  expect(errors).toEqual([]);
});

test("santé Fastify via un vrai socket HTTP local", async ({ request }) => {
  const response = await request.get("http://127.0.0.1:3201/healthz");
  expect(response.status()).toBe(200);
  expect(await response.json()).toEqual({ status: "ok", service: "api", version: "0.0.0" });
});
