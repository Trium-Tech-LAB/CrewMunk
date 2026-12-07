import { test } from "@playwright/test";
test("public privacy interruption", async ({ page }) => {
  await page.setContent('<label>Public password<input type="password" /></label>');
  await page.getByLabel("Public password").fill(["PUBLIC", "E3", "PASSWORD", "SENTINEL"].join("_"));
  console.log("PUBLIC_E3_INTERRUPT_READY");
  await new Promise<void>((resolve) => process.once("SIGTERM", () => resolve()));
});
