import assert from "node:assert/strict";
import { expect } from "@playwright/test";

export async function checkTrackingOffline(page, { revokePrivate, restorePrivate }) {
  const panel = page.getByRole("region", { name: "Suivi des PR GitHub" });
  const refresh = panel.getByRole("button", { name: "Actualiser le suivi des PR" });
  const nextRead = (url) =>
    page.waitForResponse(
      (response) =>
        response.request().method() === "GET" &&
        response.status() === 200 &&
        (url
          ? response.url() === url
          : /^\/api\/e3\/projects\/[^/]+\/requests\/[^/]+\/forge-pulls$/.test(
              new URL(response.url()).pathname,
            )),
    );
  await page.bringToFront();
  const [initial] = await Promise.all([nextRead(), refresh.click()]);
  const mixed = await initial.json();
  const privatePulls = mixed.pulls.filter((pull) => pull.visibility === "private");
  const publicPulls = mixed.pulls.filter((pull) => pull.visibility === "public");
  assert.ok(privatePulls.length && publicPulls.length);
  await expect(panel.getByRole("article")).toHaveCount(mixed.pulls.length);

  const clean = new AsyncDisposableStack();
  try {
    // The private body was read before disconnection. Aborting the transport cannot undo that read.
    await page.evaluate((url) => {
      const original = Response.prototype.json;
      const delayed = Promise.withResolvers();
      const probe = {
        captured: false,
        hasPrivate: false,
        release: delayed.resolve,
        restore() {
          Response.prototype.json = original;
          delayed.resolve();
          Reflect.deleteProperty(window, "forge05ReadProbe");
        },
      };
      window.forge05ReadProbe = probe;
      Response.prototype.json = async function () {
        const data = await original.call(this);
        if (this.url === url && !probe.captured) {
          probe.captured = true;
          probe.hasPrivate = data.pulls.some((pull) => pull.visibility === "private");
          await delayed.promise;
        }
        return data;
      };
    }, initial.url());
    clean.defer(() => page.evaluate(() => window.forge05ReadProbe.restore()));
    await refresh.click();
    await page.waitForFunction(() => window.forge05ReadProbe.captured);
    assert.equal(await page.evaluate(() => window.forge05ReadProbe.hasPrivate), true);
    await expect(panel.getByRole("article")).toHaveCount(0);

    clean.defer(() => page.context().setOffline(false));
    await page.context().setOffline(true);
    await expect(panel.getByRole("alert")).toContainText("Connexion interrompue");
    await expect(panel.getByRole("combobox")).toHaveCount(0);
    clean.defer(restorePrivate);
    await revokePrivate();
    const [reconnected] = await Promise.all([
      nextRead(initial.url()),
      page.context().setOffline(false),
    ]);
    const limited = await reconnected.json();
    assert.deepEqual(
      limited.pulls.map((pull) => [pull.repositoryId, pull.number]),
      publicPulls.map((pull) => [pull.repositoryId, pull.number]),
    );
    await expect(panel.getByRole("article")).toHaveCount(publicPulls.length);
    await page.evaluate(async () => {
      window.forge05ReadProbe.release();
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
    });
    await expect(panel.getByRole("article")).toHaveCount(publicPulls.length);
    const markup = await panel.evaluate((element) => element.outerHTML);
    const accessibility = await panel.ariaSnapshot();
    for (const pull of privatePulls) {
      assert.ok(!markup.includes(pull.fullName) && !accessibility.includes(pull.fullName));
      await expect(panel.locator(`option[value="${pull.repositoryId}"]`)).toHaveCount(0);
    }
    assert.ok(!accessibility.includes("dépôt sur"));
  } finally {
    await clean.disposeAsync();
  }
  await Promise.all([nextRead(initial.url()), refresh.click()]);
  await expect(panel.getByRole("article")).toHaveCount(mixed.pulls.length);
}
