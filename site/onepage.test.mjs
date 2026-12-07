import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "@playwright/test";

const home = new URL("./public/index.html", import.meta.url).href;

test("the bilingual demo keeps its screenshot and roadmap position", async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ locale: "fr-FR", reducedMotion: "reduce" });
    await page.goto(home);
    assert.equal(await page.locator("html").getAttribute("lang"), "en");

    for (const [lang, width] of [
      ["en", 1280],
      ["fr", 390],
    ]) {
      await page.setViewportSize({ width, height: 800 });
      assert.equal(await page.locator("html").getAttribute("lang"), lang);
      assert.equal(await page.locator(".phase li").count(), 11);
      assert.deepEqual(
        await page
          .locator(".phase")
          .evaluateAll((phases) => phases.map((phase) => phase.querySelectorAll("li").length)),
        [2, 4, 2, 3],
      );
      assert.match(await page.locator(".release-body").innerText(), /11.*GitHub.*E11/);
      await page.locator("#pick-request").click();
      await page.keyboard.press(width < 680 ? "ArrowRight" : "ArrowDown");
      assert.equal(await page.locator("#pick-trial").getAttribute("aria-selected"), "true");
      await page.locator("#frame-trial [data-zoom]").click();
      assert.equal(await page.locator("dialog").isVisible(), true);
      assert.match(await page.locator("#light-original").getAttribute("href"), /gallery\.webp$/);
      await page.keyboard.press("Escape");
      assert.equal(
        await page
          .locator("#frame-trial [data-zoom]")
          .evaluate((link) => link === document.activeElement),
        true,
      );

      const feature = page.locator("#feature-6");
      await feature.evaluate((item) => item.scrollIntoView({ block: "start" }));
      await page.locator("[data-language-link]").click();
      assert.equal(new URL(page.url()).hash, "#feature-6");
      assert.equal(await page.locator("#pick-trial").getAttribute("aria-selected"), "true");
      assert.ok(await feature.evaluate((item) => item.getBoundingClientRect().top < 150));
    }
  } finally {
    await browser.close();
  }
});
