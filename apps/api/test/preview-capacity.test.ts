import { createServer } from "node:net";
import Fastify from "fastify";
import { expect, test, vi } from "vitest";
import { type PreviewScope, registerPreview } from "../src/local-gallery/preview.js";

const scope = {
  projectId: "fixture",
  userId: "fixture-user",
  sessionId: "fixture-session",
  generation: "1",
  build: "base",
} as const;
const html = Buffer.from("<!doctype html><title>Galerie synthétique</title>");

function deferred() {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((release) => {
    resolve = release;
  });
  return { promise, resolve };
}

async function localPort() {
  const listener = createServer();
  return new Promise<number>((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", () => {
      const address = listener.address();
      listener.close((error) => {
        if (error || !address || typeof address === "string")
          reject(error ?? new Error("Adresse de recette absente."));
        else resolve(address.port);
      });
    });
  });
}

function grantKey(preview: ReturnType<typeof registerPreview>, context: PreviewScope = scope) {
  const launch = preview.launch(context);
  if (!launch) throw new Error("Saturation du témoin de recette.");
  return launch.url.slice(preview.launchPath.length + 1);
}

function open(preview: ReturnType<typeof registerPreview>, key = grantKey(preview)) {
  return preview.open(key, scope.userId, scope.sessionId);
}

test("un lien de candidate déjà ouvert retrouve uniquement sa vue et son échéance initiales", async () => {
  const app = Fastify();
  const preview = registerPreview(app, await localPort(), async () => html);
  await app.ready();
  let now = Date.now();
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  const get = (url: string, cookie?: string) =>
    fetch(url, { redirect: "manual", headers: cookie ? { cookie } : {} });
  try {
    const key = grantKey(preview, { ...scope, build: "candidate", requestRevision: 1 });
    now += 1_000;
    const handoff = await open(preview, key);
    await expect(open(preview, key)).rejects.toMatchObject({ code: "NOT_FOUND" });
    const redeem = await get(handoff);
    expect(redeem.status).toBe(303);
    const location = redeem.headers.get("location");
    const cookie = redeem.headers.getSetCookie()[0]?.split(";")[0];
    if (!location || !cookie) throw new Error("Vue de recette absente.");
    const view = new URL(location, handoff).href;
    expect((await get(handoff)).status).toBe(404);
    await expect(preview.open(key, scope.userId, "autre-session")).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    now += 5 * 60_000 - 1_001;
    expect((await open(preview, key)) === view).toBe(true);
    expect((await get(view)).status).toBe(404);
    const result = await get(view, cookie);
    expect(result.status).toBe(200);
    expect(result.headers.getSetCookie()).toEqual([]);
    expect(Buffer.from(await result.arrayBuffer())).toEqual(html);
    now++;
    await expect(open(preview, key)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await get(view, cookie)).status).toBe(200);
    now += 1_000;
    expect((await get(view, cookie)).status).toBe(404);
  } finally {
    clock.mockRestore();
    await app.close();
  }
});

test("la capacité des transmissions d’aperçu ne consomme pas l’accès en attente", async () => {
  const app = Fastify();
  const port = await localPort();
  let gate: ReturnType<typeof deferred> | undefined;
  const preview = registerPreview(app, port, async () => {
    await gate?.promise;
    return html;
  });
  await app.ready();
  try {
    const firstKey = grantKey(preview);
    const firstHandoff = await open(preview, firstKey);
    for (let i = 1; i < 255; i++) await open(preview);
    const keys = [grantKey(preview), grantKey(preview)];
    gate = deferred();
    const pending = keys.map((key) => open(preview, key).then(() => "Accès transmis"));
    gate.resolve();
    const results = await Promise.allSettled(pending);
    expect(results.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
    const refused = results.findIndex(({ status }) => status === "rejected");
    expect(results[refused]).toMatchObject({ reason: { code: "CAPACITY_BUSY" } });
    const heldGrant = keys[refused];
    await expect(open(preview, heldGrant).then(() => "Accès transmis")).rejects.toMatchObject({
      code: "CAPACITY_BUSY",
    });

    const redeemed = await fetch(firstHandoff, {
      redirect: "manual",
      signal: AbortSignal.timeout(2000),
    });
    expect(redeemed.status).toBe(303);
    await expect(open(preview, firstKey)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(open(preview, heldGrant)).resolves.toMatch(/\/redeem\//);
  } finally {
    await app.close();
  }
});

test("deux validations concurrentes ne dépassent pas le plafond des vues", async () => {
  const app = Fastify();
  const port = await localPort();
  const finishAuthorization = deferred();
  let holding = false;
  let pending = 0;
  const preview = registerPreview(app, port, async () => {
    if (holding) {
      pending++;
      await finishAuthorization.promise;
    }
    return html;
  });
  await app.ready();
  const redeem = (url: string) =>
    fetch(url, { redirect: "manual", signal: AbortSignal.timeout(2000) });
  try {
    for (let i = 0; i < 255; i++) expect((await redeem(await open(preview))).status).toBe(303);
    const contenders = [await open(preview), await open(preview)];
    holding = true;
    const responses = contenders.map(redeem);
    await vi.waitFor(() => expect(pending).toBe(2), { timeout: 1500 });
    finishAuthorization.resolve();
    expect((await Promise.all(responses)).map(({ status }) => status).sort()).toEqual([303, 404]);
  } finally {
    finishAuthorization.resolve();
    await app.close();
  }
});
