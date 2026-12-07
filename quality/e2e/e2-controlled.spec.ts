import {
  AttachmentResponseSchema,
  AttemptResponseSchema,
  ConversationResponseSchema,
  E2ErrorResponseSchema,
  MembersResponseSchema,
  PreviewResponseSchema,
  SourcesResponseSchema,
} from "@crewmunk/contracts";
import { type Page, expect } from "@playwright/test";
// Browser test against the real API. Only the trusted constructor can inject controls. Authorization is real.
import {
  WEB_ORIGIN,
  catalog,
  committedFrame,
  details,
  heldResponse,
  mutationHeaders,
  privateFill,
  publicMessage,
  recipeFixture,
  reloadTopic,
  selectProject,
  selectedSubject,
  signIn,
  workshop,
} from "./workshop-helpers.js";

// Each test worker uses one API instance, injected through the trusted constructor.

import { test } from "../e2/controlled-browser-fixture.js";

async function runningThroughUi(
  page: Page,
  control: { entered(): Promise<string> },
  title: string,
  who: "a" | "b" = "a",
) {
  const { fixture, base } = await selectedSubject(page, title, who);
  await publicMessage(page, "PUBLIC_MESSAGE_CHOISI");
  await publicMessage(page, "PUBLIC_MESSAGE_EXCLU");
  const uploaded = await page.request.post(`${base}/attachments`, {
    headers: mutationHeaders,
    data: {
      name: "public-choisi.txt",
      mediaType: "text/plain",
      base64: Buffer.from("PUBLIC_PJ_CHOISIE").toString("base64"),
    },
  });
  expect(uploaded.status()).toBe(201);
  const attachment = AttachmentResponseSchema.parse(await uploaded.json()).attachment;
  // This flow starts with an uploaded fixture, so its browser coverage begins after upload.
  await reloadTopic(page, fixture.projects.a, title);
  const sourceResponse = await page.request.get(
    `${WEB_ORIGIN}/api/e2/projects/${fixture.projects.a}/sources`,
  );
  expect(sourceResponse.status()).toBe(200);
  const old = SourcesResponseSchema.parse(await sourceResponse.json()).sources.find(
    (item) => item.status === "superseded",
  );
  if (!old) throw new Error("Précondition source ancienne disponible absente.");
  await page
    .getByRole("button", { name: `${old.title} · version ${old.version}`, exact: true })
    .click();
  await privateFill(page.getByLabel("Début de l’extrait", { exact: true }), "0");
  await privateFill(page.getByLabel("Fin de l’extrait", { exact: true }), "10");
  await page.getByRole("button", { name: "Choisir cet extrait", exact: true }).click();
  const detail = await details(page, base);
  const m1 = detail.messages.find((item) => item.text === "PUBLIC_MESSAGE_CHOISI");
  const m2 = detail.messages.find((item) => item.text === "PUBLIC_MESSAGE_EXCLU");
  if (!m1 || !m2) throw new Error("Précondition messages enregistrés absente.");
  const profiles = await catalog(page, fixture.projects.a);
  const local = profiles.find((item) => item.kind === "simulated");
  if (!local) throw new Error("Précondition profil local absente.");
  const inference = page.getByRole("group", { name: "Choix pour la simulation", exact: true });
  const share = page.getByRole("group", { name: "Choix pour le paquet privé", exact: true });
  await expect(inference.getByRole("checkbox", { checked: true })).toHaveCount(0);
  await expect(share.getByRole("checkbox", { checked: true })).toHaveCount(0);
  await page.getByRole("radio", { name: local.label, exact: true }).check();
  await inference
    .getByRole("checkbox", {
      name: `Votre message ${m1.sequence} : PUBLIC_MESSAGE_CHOISI`,
      exact: true,
    })
    .check();
  await inference.getByRole("checkbox", { name: /public-choisi\.txt/ }).check();
  await inference
    .getByRole("checkbox", { name: new RegExp(`version ${old.version} · positions 0–10`) })
    .check();
  await expect(share.getByRole("checkbox", { checked: true })).toHaveCount(0);
  let attemptRequests = 0;
  page.on("request", (request) => {
    if (request.method() === "POST" && /\/attempts(?:$|\/)/.test(new URL(request.url()).pathname))
      attemptRequests++;
  });
  const responsePromise = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === `${new URL(base).pathname}/previews/inference`,
  );
  await page.getByRole("button", { name: "Préparer l’aperçu de simulation", exact: true }).click();
  const response = await responsePromise;
  expect(response.status()).toBe(201);
  expect(response.request().postDataJSON()).toEqual({
    expectedRevision: detail.conversation.revision,
    profileId: "local-deterministic",
    messageIds: [m1.id],
    attachmentIds: [attachment.id],
    excerpts: [{ sourceId: old.sourceId, version: old.version, start: 0, end: 10 }],
  });
  const preview = PreviewResponseSchema.parse(await response.json()).preview;
  expect(preview.purpose).toBe("inference");
  expect(preview.confirmed).toBe(false);
  const manifest = JSON.parse(preview.canonicalJson);
  expect(manifest.messages.map((item: { id: string }) => item.id)).toEqual([m1.id]);
  expect(manifest.attachments.map((item: { id: string }) => item.id)).toEqual([attachment.id]);
  expect(
    manifest.sources.map(
      (item: { sourceId: string; version: number; start: number; end: number }) => ({
        sourceId: item.sourceId,
        version: item.version,
        start: item.start,
        end: item.end,
      }),
    ),
  ).toEqual([{ sourceId: old.sourceId, version: old.version, start: 0, end: 10 }]);
  expect(manifest.sources[0].text).toBe(old.text.slice(0, 10)); // The test data is ASCII. Browser handling of Unicode is outside this check.
  await expect(
    page.getByRole("heading", { name: "Contenu exact de l’aperçu", exact: true }),
  ).toBeFocused();
  expect(
    await page.getByLabel("Canonical JSON inference intégral", { exact: true }).textContent(),
  ).toBe(preview.canonicalJson);
  await expect(page.getByText(preview.sha256, { exact: true })).toBeVisible();
  expect(attemptRequests).toBe(0);
  const confirmationResponse = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname ===
        `${new URL(base).pathname}/previews/${preview.id}/confirm`,
  );
  await page
    .getByRole("button", { name: "Confirmer cet aperçu de simulation", exact: true })
    .click();
  const confirmation = await confirmationResponse;
  expect(confirmation.status()).toBe(200);
  expect(confirmation.request().postDataJSON()).toEqual({ sha256: preview.sha256 });
  const acknowledged = PreviewResponseSchema.parse(await confirmation.json()).preview;
  expect(acknowledged.purpose).toBe("inference");
  expect(acknowledged.id).toBe(preview.id);
  expect(acknowledged.canonicalJson).toBe(preview.canonicalJson);
  expect(acknowledged.sha256).toBe(preview.sha256);
  expect(acknowledged.confirmed).toBe(true);
  await expect(
    page.getByText("Aperçu confirmé. Aucune simulation n’a été lancée.", { exact: true }),
  ).toBeVisible();
  expect(
    await page.getByLabel("Canonical JSON inference intégral", { exact: true }).textContent(),
  ).toBe(preview.canonicalJson);
  await expect(
    page.getByRole("button", { name: "Confirmer cet aperçu de simulation", exact: true }),
  ).toHaveCount(0);
  expect(attemptRequests).toBe(0);
  const extraRequests: string[] = [];
  page.on("request", (request) => {
    if (/\/attempts\/[^/]+\/(?:wait|cancel)$/.test(new URL(request.url()).pathname))
      extraRequests.push(request.method());
  });
  const admissionResponse = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === `${new URL(base).pathname}/attempts`,
  );
  const entered = control.entered();
  await page.getByRole("button", { name: "Lancer la simulation locale", exact: true }).click();
  const admission = await admissionResponse;
  expect([200, 202]).toContain(admission.status());
  const posted = admission.request().postDataJSON();
  expect(posted.previewId).toBe(preview.id);
  expect(posted.sha256).toBe(preview.sha256);
  expect(posted.requestKey).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  expect(Object.keys(posted).sort()).toEqual(["previewId", "requestKey", "sha256"]);
  const attempt = AttemptResponseSchema.parse(await admission.json()).attempt;
  expect(admission.status()).toBe(202);
  expect(attempt.state).toBe("running");
  const callId = await entered;
  const serverAttempt = await page.request.get(`${base}/attempts/${attempt.id}`);
  expect(serverAttempt.status()).toBe(200);
  expect(AttemptResponseSchema.parse(await serverAttempt.json()).attempt.state).toBe("running");
  expect(attempt.requestKey).toBe(posted.requestKey);
  const history = page.getByRole("region", {
    name: "Historique des tentatives privées",
    exact: true,
  });
  await expect(history.getByText(attempt.id, { exact: true })).toBeVisible();
  const stateLabels = {
    running: "En cours",
    completed: "Terminée",
    cancelled: "Annulée",
    failed: "Échec",
    uncertain: "Issue incertaine",
  };
  await expect(
    history.getByText(`État reçu : ${stateLabels[attempt.state]}`, { exact: true }),
  ).toBeVisible();
  if (attempt.message?.provenance) {
    await expect(
      history.getByText(attempt.message.provenance.manifestHash, { exact: true }),
    ).toBeVisible();
    await expect(history.getByText("Appels externes : 0", { exact: true })).toBeVisible();
  }
  expect(attemptRequests).toBe(1);
  expect(extraRequests).toEqual([]);
  await expect(
    page.getByRole("button", { name: "Lancer la simulation locale", exact: true }),
  ).toHaveCount(0);
  await reloadTopic(page, fixture.projects.a, title);
  await expect(history.getByText(attempt.id, { exact: true })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Lancer la simulation locale", exact: true }),
  ).toHaveCount(0);
  expect(attemptRequests).toBe(1);
  expect(extraRequests).toEqual([]);

  return { attempt, base, callId, initialRevision: detail.conversation.revision };
}

// Trigger the wait explicitly, without polling or retries.
function historyRegion(page: Page) {
  return page.getByRole("region", { name: "Historique des tentatives privées", exact: true });
}
function waitResponseFor(page: Page, base: string, id: string) {
  return page.waitForResponse(
    (response) =>
      response.request().method() === "GET" &&
      new URL(response.url()).pathname === `${new URL(base).pathname}/attempts/${id}/wait`,
    { timeout: 35000 },
  );
}
test("Stage D GREEN attente explicite unique puis résultat réel et détail rafraîchi", async ({
  page,
  control,
}) => {
  const { attempt, base, callId, initialRevision } = await runningThroughUi(
    page,
    control,
    "Recette publique résultat après attente",
  );
  let waits = 0;
  page.on("request", (request) => {
    if (
      request.method() === "GET" &&
      new URL(request.url()).pathname === `${new URL(base).pathname}/attempts/${attempt.id}/wait`
    )
      waits++;
  });
  const enteredWait = control.waitEntered(attempt.id);
  const waitResponse = waitResponseFor(page, base, attempt.id);
  const refreshed = page.waitForResponse(
    (response) =>
      response.request().method() === "GET" &&
      new URL(response.url()).pathname === new URL(base).pathname,
  );
  await historyRegion(page)
    .getByRole("button", { name: "Attendre le résultat", exact: true })
    .click();
  await enteredWait; // Real method entry observed; internal waiter registration is not asserted.
  await expect(
    historyRegion(page).getByRole("button", { name: "Attendre le résultat", exact: true }),
  ).toBeDisabled();
  await expect(
    historyRegion(page).getByRole("button", { name: "Annuler la tentative", exact: true }),
  ).toBeEnabled();
  await control.release(callId);
  const response = await waitResponse;
  expect(response.status()).toBe(200);
  const done = AttemptResponseSchema.parse(await response.json()).attempt;
  expect(done.state).toBe("completed");
  if (!done.message?.provenance) throw new Error("Précondition résultat simulé réel absente.");
  const fresh = await refreshed;
  expect(fresh.status()).toBe(200);
  const detail = ConversationResponseSchema.parse(await fresh.json());
  expect(detail.conversation.revision).toBeGreaterThan(initialRevision);
  expect(detail.messages.filter((message) => message.attemptId === attempt.id)).toHaveLength(1);
  await expect(
    historyRegion(page).getByText("État reçu : Terminée", { exact: true }),
  ).toBeVisible();
  await expect(historyRegion(page).getByText(done.message.text, { exact: true })).toBeVisible();
  await expect(
    historyRegion(page).getByText(done.message.provenance.manifestHash, { exact: true }),
  ).toBeVisible();
  await expect(historyRegion(page).getByText("Appels externes : 0", { exact: true })).toBeVisible();
  expect(waits).toBe(1);
});
test("annulation serveur pendant wait : DTO cancelled conservé au contrôle immédiat", async ({
  page,
  control,
}) => {
  const { attempt, base, callId } = await runningThroughUi(
    page,
    control,
    "Recette publique annulation pendant attente",
  );
  const enteredWait = control.waitEntered(attempt.id);
  const waitingResponse = waitResponseFor(page, base, attempt.id);
  await historyRegion(page)
    .getByRole("button", { name: "Attendre le résultat", exact: true })
    .click();
  await enteredWait;
  const abortObserved = control.aborted();
  const cancellation = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname ===
        `${new URL(base).pathname}/attempts/${attempt.id}/cancel`,
  );
  const refreshed = page.waitForResponse(
    (response) =>
      response.request().method() === "GET" &&
      new URL(response.url()).pathname === new URL(base).pathname,
  );
  await expect(
    historyRegion(page).getByRole("button", { name: "Annuler la tentative", exact: true }),
  ).toBeEnabled();
  await historyRegion(page)
    .getByRole("button", { name: "Annuler la tentative", exact: true })
    .click();
  const cancelled = await cancellation;
  expect(cancelled.status()).toBe(200);
  expect(AttemptResponseSchema.parse(await cancelled.json()).attempt.state).toBe("cancelled");
  expect(await abortObserved).toBe(callId);
  expect((await refreshed).status()).toBe(200);
  expect((await waitingResponse).status()).toBe(200);
  await control.release(callId); // Release is acknowledged here. Late processing may still be in progress.
  const read = await page.request.get(`${base}/attempts/${attempt.id}`);
  expect(read.status()).toBe(200);
  const terminal = AttemptResponseSchema.parse(await read.json()).attempt;
  expect(terminal.state).toBe("cancelled");
  expect(terminal.message).toBeNull();
  await expect(historyRegion(page).getByText("État reçu : Annulée", { exact: true })).toBeVisible();
  await expect(
    historyRegion(page).getByText("Résultat public de recette contrôlée.", { exact: true }),
  ).toHaveCount(0);
});

test("clavier mobile stopwait : focus logique conservé après retrait du contrôle", async ({
  page,
  control,
}) => {
  const { attempt, base } = await runningThroughUi(
    page,
    control,
    "Recette publique arrêt local attente",
  );
  await page.setViewportSize({ width: 375, height: 812 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  const enteredWait = control.waitEntered(attempt.id);
  let settled = false;
  const response = waitResponseFor(page, base, attempt.id).then(() => {
    settled = true;
  });
  void response.catch(() => {});
  await historyRegion(page)
    .getByRole("button", { name: "Attendre le résultat", exact: true })
    .focus();
  await page.keyboard.press("Enter");
  await enteredWait;
  await expect(
    historyRegion(page).getByText(
      "Attente en cours. L’annulation de la tentative reste une action distincte.",
      { exact: true },
    ),
  ).toBeVisible();
  expect(settled).toBe(false);
  let cancels = 0;
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      new URL(request.url()).pathname === `${new URL(base).pathname}/attempts/${attempt.id}/cancel`
    )
      cancels++;
  });
  await historyRegion(page)
    .getByRole("button", { name: "Arrêter l’attente locale", exact: true })
    .focus();
  await page.keyboard.press("Enter");
  await expect(
    historyRegion(page).getByRole("button", { name: "Annuler la tentative", exact: true }),
  ).toBeFocused();
  await expect(
    historyRegion(page).getByText(
      "Attente locale arrêtée. L’état de la tentative reste à vérifier auprès du serveur.",
      { exact: true },
    ),
  ).toBeVisible();
  const stillRunning = await page.request.get(`${base}/attempts/${attempt.id}`);
  expect(stillRunning.status()).toBe(200);
  expect(AttemptResponseSchema.parse(await stillRunning.json()).attempt.state).toBe("running");
  expect(cancels).toBe(0);
  await expect(
    historyRegion(page).getByRole("button", { name: "Attendre le résultat", exact: true }),
  ).toBeDisabled();
  const cancellation = page.waitForResponse(
    (item) =>
      item.request().method() === "POST" &&
      new URL(item.url()).pathname === `${new URL(base).pathname}/attempts/${attempt.id}/cancel`,
  );
  await historyRegion(page)
    .getByRole("button", { name: "Annuler la tentative", exact: true })
    .click();
  expect(AttemptResponseSchema.parse(await (await cancellation).json()).attempt.state).toBe(
    "cancelled",
  );
  expect(cancels).toBe(1);
});

test("actualisation manuelle après vraie borne25s et DTO running", async ({ page, control }) => {
  const { attempt, base } = await runningThroughUi(page, control, "Recette publique borne attente");
  let waits = 0;
  page.on("request", (request) => {
    if (
      request.method() === "GET" &&
      new URL(request.url()).pathname === `${new URL(base).pathname}/attempts/${attempt.id}/wait`
    )
      waits++;
  });
  const enteredWait = control.waitEntered(attempt.id);
  const waitingResponse = waitResponseFor(page, base, attempt.id);
  const started = performance.now();
  await historyRegion(page)
    .getByRole("button", { name: "Attendre le résultat", exact: true })
    .click();
  await enteredWait;
  const response = await waitingResponse;
  expect(response.status()).toBe(200);
  expect(AttemptResponseSchema.parse(await response.json()).attempt.state).toBe("running");
  expect(performance.now() - started).toBeGreaterThanOrEqual(24000);
  await expect(
    historyRegion(page).getByText(
      "Attente terminée : le serveur indique encore En cours. Aucun nouvel appel automatique.",
      { exact: true },
    ),
  ).toBeVisible();
  expect(waits).toBe(1);
  let reads = 0;
  page.on("request", (request) => {
    if (
      request.method() === "GET" &&
      new URL(request.url()).pathname === `${new URL(base).pathname}/attempts/${attempt.id}`
    )
      reads++;
  });
  const readResponse = page.waitForResponse(
    (item) =>
      item.request().method() === "GET" &&
      new URL(item.url()).pathname === `${new URL(base).pathname}/attempts/${attempt.id}`,
  );
  await historyRegion(page).getByRole("button", { name: "Actualiser l’état", exact: true }).click();
  const read = await readResponse;
  expect(read.status()).toBe(200);
  expect(AttemptResponseSchema.parse(await read.json()).attempt.state).toBe("running");
  await expect(
    historyRegion(page).getByText(
      "État actualisé depuis le serveur. Aucun nouvel appel automatique.",
      { exact: true },
    ),
  ).toBeVisible();
  expect(reads).toBe(1);
  expect(waits).toBe(1);
  await expect(
    historyRegion(page).getByRole("button", { name: "Attendre le résultat", exact: true }),
  ).toBeDisabled();
});

test("retour wait terminal réellement produit mais livré après fermeture ne ressuscite pas l’atelier", async ({
  page,
  control,
}) => {
  const { attempt, base, callId } = await runningThroughUi(
    page,
    control,
    "Retour attente après fermeture",
  );
  const entered = control.waitEntered(attempt.id);
  const held = await heldResponse(page, `**/attempts/${attempt.id}/wait`);
  try {
    await historyRegion(page)
      .getByRole("button", { name: "Attendre le résultat", exact: true })
      .click();
    await entered;
    await control.release(callId);
    expect(await held.ready).toBe(200); // A real HTTP response held only by the client transport.
    await page.getByRole("button", { name: "Fermer la préparation privée", exact: true }).click();
    await held.release();
    await committedFrame(page);
    await expect(
      page.getByRole("region", { name: "Préparation privée d’une modification", exact: true }),
    ).toHaveCount(0);
    await workshop(page);
    await expect(historyRegion(page)).toHaveCount(0);
  } finally {
    await held.close();
  }
});

// Revoke access for real in the last controlled case. Never regrant access or reseed.
test("retrait E1 pendant wait : retour404 purge B et conserve son projet B", async ({
  page,
  browser,
  control,
}) => {
  const fixture = recipeFixture();
  const { attempt, base, callId } = await runningThroughUi(
    page,
    control,
    "Attente B avant retrait",
    "b",
  );
  const entered = control.waitEntered(attempt.id);
  const waitingResponse = waitResponseFor(page, base, attempt.id);
  await historyRegion(page)
    .getByRole("button", { name: "Attendre le résultat", exact: true })
    .click();
  await entered;
  const a = await browser.newContext({ locale: "fr-FR" });
  try {
    const pa = await a.newPage();
    await signIn(pa, fixture.identities.a);
    await selectProject(pa, fixture.projects.a);
    const members = await pa.request.get(
      `${WEB_ORIGIN}/api/e1/projects/${fixture.projects.a}/members`,
    );
    expect(members.status()).toBe(200);
    const member = MembersResponseSchema.parse(await members.json()).members.find(
      (x) => x.user.id === fixture.identities.b.id,
    );
    if (!member) throw new Error("Membre synthétique cible absent.");
    const removal = pa.waitForResponse(
      (x) =>
        x.request().method() === "DELETE" &&
        new URL(x.url()).pathname ===
          `/api/e1/projects/${fixture.projects.a}/members/${fixture.identities.b.id}`,
    );
    await pa.getByRole("link", { name: "Paramètres", exact: true }).click();
    await pa
      .getByRole("button", { name: `Retirer l’accès de ${member.user.name}`, exact: true })
      .click();
    // Lot 2b-3: Remove access asks first (it also cancels pending invitations).
    await pa.getByRole("button", { name: "Confirmer le retrait", exact: true }).click();
    expect((await removal).status()).toBe(200);
    await control.release(callId); // The request was admitted earlier. Recheck access before returning its result.
    expect((await waitingResponse).status()).toBe(404);
    await expect(
      page.getByRole("region", { name: "Préparation privée d’une modification", exact: true }),
    ).toHaveCount(0);
    await expect(page.getByRole("alert")).toBeFocused();
    expect((await page.request.get(base)).status()).toBe(404);
    await page.getByRole("button", { name: "Actualiser mes accès", exact: true }).click();
    await selectProject(page, fixture.projects.b);
    await expect(
      page.getByRole("button", { name: "Préparer une modification en privé", exact: true }),
    ).toBeVisible();
  } finally {
    await a.close();
  }
});
