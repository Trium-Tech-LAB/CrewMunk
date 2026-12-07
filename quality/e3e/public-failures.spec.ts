import { expect, test } from "@playwright/test";
const sentinel = ["PUBLIC", "E3", "PASSWORD", "SENTINEL"].join("_");
for (const mode of ["throw", "matcher"])
  test(`public privacy ${mode}`, async ({ page }) => {
    await page.setContent('<label>Public password<input type="password" /></label>');
    await page.getByLabel("Public password").fill(sentinel);
    console.log(`PUBLIC_E3_FAILURE_ENTERED_${mode}`);
    if (mode === "throw") throw new Error(sentinel);
    await expect(page.getByLabel("Public password")).toHaveValue(["OTHER", "PUBLIC"].join("_"), {
      timeout: 500,
    });
  });
