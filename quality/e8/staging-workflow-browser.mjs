import assert from "node:assert/strict";
import { X509Certificate, createHash } from "node:crypto";
import { chromium, expect } from "@playwright/test";
import { totp } from "../e1/totp.mjs";
import { openProjectRequests } from "../e2e/project-rail.mjs";

const live = expect.configure({ timeout: 12_000 });
const details = (page) => page.getByRole("article", { name: "Fiche de la demande", exact: true });
const list = (page) => page.getByRole("navigation", { name: "Demandes du projet", exact: true });
// UI-FLOW U4: the request's forms sit in its one « Détails »; open it once, never toggle it shut.
async function openMore(view) {
  const more = view.locator("details.workflow-request-more");
  if (!(await more.evaluate((node) => node.open))) await more.locator(":scope > summary").click();
}

function responseFor(page, method, path) {
  return page.waitForResponse(
    (response) =>
      response.request().method() === method && new URL(response.url()).pathname === path,
    { timeout: 12_000 },
  );
}

async function createRequest(page, requests, title) {
  await page.getByRole("button", { name: "Nouvelle demande", exact: true }).click();
  const form = page.getByRole("region", { name: "Nouvelle demande", exact: true });
  for (const [name, value] of [
    ["Titre de la nouvelle demande", title],
    ["Modification souhaitée", "Suivre une demande synthétique sous HTTPS"],
    ["Résultat attendu", "Deux lecteurs retrouvent la version serveur"],
    ["Critères — un par ligne", "La révision est visible sans recharger la page"],
  ])
    await form.getByRole("textbox", { name, exact: true }).fill(value);
  const previews = requests.replace(/\/requests$/, "/submission-previews");
  const prepared = responseFor(page, "POST", previews);
  await form.getByRole("button", { name: "Préparer l’aperçu de soumission", exact: true }).click();
  const result = await prepared;
  assert.equal(result.status(), 201);
  const { preview } = await result.json();
  assert.equal(createHash("sha256").update(preview.canonicalJson).digest("hex"), preview.sha256);
  const region = page.getByRole("region", { name: "Aperçu de soumission au projet", exact: true });
  const sent = region.getByRole("button", { name: "Transmettre au projet", exact: true });
  await live(sent).toBeDisabled();
  const confirming = responseFor(page, "POST", `${previews}/${preview.id}/confirm`);
  await region.getByRole("button", { name: "Confirmer cette soumission", exact: true }).click();
  assert.equal((await confirming).status(), 200);
  const transmitting = responseFor(page, "POST", requests);
  await sent.click();
  const saved = await transmitting;
  assert.equal(saved.status(), 201);
  return (await saved.json()).request;
}

async function revise(page, path, title) {
  const view = details(page);
  const input = view.getByRole("textbox", { name: "Titre de la demande", exact: true });
  await openMore(view);
  if (!(await input.isVisible()))
    await view.getByText("Modifier la demande", { exact: true }).click();
  await input.fill(title);
  const changed = responseFor(page, "PUT", `${path}/revision`);
  await view.getByRole("button", { name: "Enregistrer la demande", exact: true }).click();
  const saved = await changed;
  assert.equal(saved.status(), 200);
  return (await saved.json()).request;
}

export async function verifyStagingWorkflow({
  webOrigin,
  certificate,
  fixture,
  signal,
  cssPath,
  restartWorkflow,
}) {
  const hostname = new URL(webOrigin).hostname;
  const spki = new X509Certificate(certificate).publicKey.export({ type: "spki", format: "der" });
  const pin = createHash("sha256").update(spki).digest("base64");
  signal.throwIfAborted();
  const browser = await chromium.launch({
    timeout: 12_000,
    args: [
      `--ignore-certificate-errors-spki-list=${pin}`,
      `--host-resolver-rules=MAP ${hostname} 127.0.0.1, MAP * ~NOTFOUND`,
      "--no-proxy-server",
      "--disable-background-networking",
    ],
  });
  const stop = () => void browser.close().catch(() => {});
  signal.addEventListener("abort", stop, { once: true });
  try {
    signal.throwIfAborted();
    const projectId = fixture.projects.a;
    const requests = `/api/e3/projects/${projectId}/requests`;
    const stream = `/api/e6/projects/${projectId}/stream`;
    async function enter(person) {
      const context = await browser.newContext({ locale: "fr-FR", serviceWorkers: "block" });
      await context.route("**/*", (route) =>
        new URL(route.request().url()).origin === webOrigin ? route.continue() : route.abort(),
      );
      const page = await context.newPage();
      page.setDefaultTimeout(12_000);
      const style = responseFor(page, "GET", cssPath);
      assert.equal((await page.goto(webOrigin)).status(), 200);
      assert.equal((await style).status(), 200);
      await page.getByLabel(/^(Adresse e-mail|Identifiant de recette)$/).fill(person.email);
      await page.getByLabel("Mot de passe", { exact: true }).fill(person.password);
      await page.getByRole("button", { name: "Se connecter", exact: true }).click();
      // D10: the HTTP phase enrolled this identity; the second step takes its current code.
      await page.getByLabel("Code de vérification", { exact: true }).fill(totp(person.totpUri));
      await page.getByRole("button", { name: "Vérifier", exact: true }).click();
      await live(page.getByRole("button", { name: "Se déconnecter", exact: true })).toBeVisible();
      // S6: the request list (and its live stream) opens with the project, in Requests.
      const opening = responseFor(page, "GET", stream);
      await openProjectRequests(page, /^Projet A(?: |$)/);
      assert.equal((await opening).status(), 200);
      await live(list(page)).toBeVisible();
      return { context, page };
    }
    const { page: owner } = await enter(fixture.identities.a);
    const { context: readerContext, page: reader } = await enter(fixture.identities.b);
    for (const page of [owner, reader]) {
      await live(page.getByText(/Collaboration connectée.*2 personnes en ligne/)).toBeVisible();
      await live(
        page.getByRole("button", { name: "Préparer une modification en privé", exact: true }),
      ).toHaveCount(0);
      await live(page.getByRole("region", { name: "Galerie de référence" })).toHaveCount(0);
    }
    let readerNavigations = 0;
    reader.on("framenavigated", (frame) => {
      if (frame === reader.mainFrame()) readerNavigations++;
    });

    const title = "Demande E3 sous HTTPS";
    const created = await createRequest(owner, requests, title);
    const path = `${requests}/${created.id}`;
    await live(details(owner).getByRole("heading", { name: title, exact: true })).toBeVisible();
    await list(reader).getByText(title, { exact: true }).click();
    const heading = (name) => details(reader).getByRole("heading", { name, exact: true });
    await live(heading(title)).toBeVisible();
    await live(reader.getByRole("button", { name: "Nouvelle demande", exact: true })).toHaveCount(
      0,
    );

    await openMore(details(owner));
    const qualifier = details(owner).getByText("Qualification", { exact: true });
    await qualifier.click();
    await details(owner)
      .getByRole("combobox", { name: /^Canal/ })
      .selectOption("application");
    const triage = responseFor(owner, "PUT", `${path}/triage`);
    await details(owner)
      .getByRole("button", { name: "Enregistrer le triage", exact: true })
      .click();
    const routed = await triage;
    assert.equal(routed.status(), 200);
    assert.equal((await routed.json()).request.channel, "application");

    const nextTitle = "Révision diffusée sans rechargement";
    const next = await revise(owner, path, nextTitle);
    assert.equal(next.revision, created.revision + 1);
    await live(heading(nextTitle)).toBeVisible();

    await readerContext.setOffline(true);
    await live(reader.getByText("Reconnexion à la collaboration…", { exact: true })).toBeVisible();
    const offlineTitle = "Révision retrouvée à la reconnexion";
    const offline = await revise(owner, path, offlineTitle);
    assert.equal(offline.revision, next.revision + 1);
    await live(heading(offlineTitle)).toHaveCount(0);
    await restartWorkflow();
    const reopening = responseFor(reader, "GET", stream);
    await readerContext.setOffline(false);
    assert.equal((await reopening).status(), 200);
    await live(heading(offlineTitle)).toBeVisible();
    assert.equal(readerNavigations, 0);

    const status = async (page, path, method = "GET") =>
      page.evaluate(
        async ({ method, path }) => {
          const response = await fetch(path, {
            method,
            headers: method === "DELETE" ? { "x-crewmunk-csrf": "1" } : {},
          });
          return { status: response.status, code: (await response.json()).error?.code };
        },
        { method, path },
      );
    assert.deepEqual(
      await status(
        owner,
        `/api/e1/projects/${projectId}/members/${fixture.identities.b.id}`,
        "DELETE",
      ),
      { status: 200, code: undefined },
    );
    assert.deepEqual(await status(reader, path), { status: 404, code: "NOT_FOUND" });
    await live(details(reader)).toHaveCount(0);
    return {
      chromium: browser.version(),
      reactSameOrigin: true,
      directRequestAndTriage: true,
      revisionReachedReaderWithoutNavigation: true,
      offlineRevisionRecoveredWithoutNavigation: true,
      persistedWorkflowAfterRestartAndPreservedUnreferencedFile: true,
      revokedReaderDenied: true,
      revokedReaderDetailsCleared: true,
    };
  } finally {
    signal.removeEventListener("abort", stop);
    await browser.close();
  }
}
