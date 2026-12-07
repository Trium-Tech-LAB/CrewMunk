import { createHash, randomUUID } from "node:crypto";
import {
  AttachmentResponseSchema,
  AttemptResponseSchema,
  ConversationResponseSchema,
  E2ErrorResponseSchema,
  MembersResponseSchema,
  PreviewResponseSchema,
  SourcesResponseSchema,
  canonicalJson,
} from "@crewmunk/contracts";
import { type Page, expect, test } from "@playwright/test";
import { railNavigation } from "./project-rail.mjs";
// These cases cover the standard T3/T4 flows. The UI evidence records earlier variants.
import {
  WEB_ORIGIN,
  catalog,
  chooseTopic,
  committedFrame,
  createTopic,
  details,
  editWorkshopDraft,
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

test("préparer une modification en privé reste une voie facultative utilisable au clavier", async ({
  page,
}) => {
  const fixture = recipeFixture();
  await signIn(page, fixture.identities.a);
  await selectProject(page, fixture.projects.a);
  const entry = page.getByRole("button", {
    name: "Préparer une modification en privé",
    exact: true,
  });
  await expect(entry).toBeVisible({ timeout: 1500 });
  await entry.click();
  await expect(
    page.getByText("Simulation locale — aucune IA réelle", { exact: true }),
  ).toBeVisible();
  const panel = page.getByRole("region", {
    name: "Préparation privée d’une modification",
    exact: true,
  });
  await expect(panel).toBeVisible();
  await expect(
    panel.getByRole("heading", { name: "Préparation privée d’une modification", exact: true }),
  ).toBeFocused();
  const close = panel.getByRole("button", { name: "Fermer la préparation privée", exact: true });
  await close.focus();
  await page.keyboard.press("Enter");
  await expect(panel).toHaveCount(0);
  await expect(entry).toBeFocused();
  await expect(entry).toHaveAttribute("aria-expanded", "false");
  await page.setViewportSize({ width: 375, height: 812 });
  await page.keyboard.press("Enter");
  await expect(panel).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
});

async function saveDraft(page: Page, projectId: string, conversationId: string, expected: number) {
  const response = page.waitForResponse(
    (item) =>
      item.request().method() === "PUT" &&
      new URL(item.url()).pathname ===
        `/api/e2/projects/${projectId}/conversations/${conversationId}/draft`,
  );
  await page.getByRole("button", { name: "Enregistrer le brouillon", exact: true }).click();
  expect((await response).status()).toBe(expected);
}

test("T3 message persistant, PJ TXT/MD réelles et choix explicite d’ancienne source ASCII", async ({
  page,
}) => {
  test.setTimeout(60000);
  const fixture = recipeFixture();
  const forbidden: string[] = [];
  page.on("request", (request) => {
    if (/\/api\/e2\/.*\/(?:previews|attempts)(?:\/|$)/.test(new URL(request.url()).pathname))
      forbidden.push(request.method());
  });
  await signIn(page, fixture.identities.a);
  await selectProject(page, fixture.projects.a);
  await workshop(page);
  const title = "Modifier le parcours public de recette";
  const conversation = await createTopic(page, fixture.projects.a, title);
  const text = "La modification conserve la valeur saisie. <script>PUBLIC_NO_EXECUTION</script>";
  await privateFill(
    page.getByRole("textbox", { name: "Message à enregistrer", exact: true }),
    text,
  );
  await page.getByRole("button", { name: "Enregistrer le message", exact: true }).click();
  await expect(
    page.getByText("Message enregistré. Aucune simulation n’a été lancée.", { exact: true }),
  ).toBeVisible();
  await expect(page.getByText(text, { exact: true })).toBeVisible();
  expect(
    await page
      .locator("script")
      .evaluateAll((items) => items.some((item) => item.textContent === "PUBLIC_NO_EXECUTION")),
  ).toBe(false);
  await reloadTopic(page, fixture.projects.a, title);
  await expect(page.getByText(text, { exact: true })).toBeVisible();
  for (const [name, mimeType] of [
    ["exigence-publique.txt", "text/plain"],
    ["note-publique.md", "text/markdown"],
  ] as const) {
    const bytes = Buffer.from("Exigence publique 😀e\u0301\r\n", "utf8");
    await page
      .getByLabel("Joindre un fichier TXT ou MD", { exact: true })
      .setInputFiles({ name, mimeType, buffer: bytes });
    await page.getByRole("button", { name: "Joindre le fichier", exact: true }).click();
    await expect(
      page.getByText("Fichier texte enregistré dans ce sujet privé.", { exact: true }),
    ).toBeVisible();
    const downloadReady = page.waitForEvent("download");
    await page.getByRole("button", { name: `Télécharger ${name}`, exact: true }).click();
    const download = await downloadReady;
    try {
      expect((await download.failure()) === null).toBe(true);
      const stream = await download.createReadStream();
      if (!stream) throw new Error("Téléchargement de recette indisponible.");
      const chunks: Buffer[] = [];
      for await (const chunk of stream)
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      expect(Buffer.compare(Buffer.concat(chunks), bytes) === 0).toBe(true);
    } finally {
      await download.delete();
    }
  }
  await reloadTopic(page, fixture.projects.a, title);
  await expect(
    page.getByRole("button", { name: "Télécharger exigence-publique.txt", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Télécharger note-publique.md", exact: true }),
  ).toBeVisible();
  const sourceResponse = await page.request.get(
    `${WEB_ORIGIN}/api/e2/projects/${fixture.projects.a}/sources`,
  );
  expect(sourceResponse.status()).toBe(200);
  const { sources } = SourcesResponseSchema.parse(await sourceResponse.json());
  const previous = sources.find((item) => item.status === "superseded");
  if (!previous) throw new Error("Ancienne version synthétique absente.");
  expect(
    sources.some(
      (item) =>
        item.sourceId === previous.sourceId &&
        item.version === previous.latestVersion &&
        item.status === "active",
    ),
  ).toBe(true);
  await page
    .getByRole("button", { name: `${previous.title} · version ${previous.version}`, exact: true })
    .click();
  await page.getByLabel("Début de l’extrait", { exact: true }).fill("1");
  await page.getByLabel("Fin de l’extrait", { exact: true }).fill("12");
  await page.getByRole("button", { name: "Choisir cet extrait", exact: true }).click();
  const chosen = page.getByRole("region", { name: "Extraits choisis localement", exact: true });
  await expect(chosen).toBeVisible();
  expect(
    (await chosen.locator("pre").textContent()) === Array.from(previous.text).slice(1, 12).join(""),
  ).toBe(true);
  await expect(
    chosen.getByText(`${previous.title} · version ${previous.version} · positions 1–12`, {
      exact: true,
    }),
  ).toBeVisible();
  const detailResponse = await page.request.get(
    `${WEB_ORIGIN}/api/e2/projects/${fixture.projects.a}/conversations/${conversation.id}`,
  );
  expect(detailResponse.status()).toBe(200);
  const detail = ConversationResponseSchema.parse(await detailResponse.json());
  expect(
    detail.messages.length === 1 &&
      detail.messages[0]?.text === text &&
      detail.attachments.length === 2 &&
      detail.attempts.length === 0 &&
      detail.sharePackets.length === 0,
  ).toBe(true);
  expect(forbidden.length).toBe(0);
  await page.setViewportSize({ width: 375, height: 812 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await editWorkshopDraft(page);
  await page.getByRole("textbox", { name: "Modification souhaitée", exact: true }).focus();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("textbox", { name: "Résultat attendu", exact: true })).toBeFocused();
  const savedByKeyboard = page.waitForResponse(
    (response) =>
      response.request().method() === "PUT" &&
      new URL(response.url()).pathname ===
        `/api/e2/projects/${fixture.projects.a}/conversations/${conversation.id}/draft`,
  );
  await page.getByRole("button", { name: "Enregistrer le brouillon", exact: true }).focus();
  await page.keyboard.press("Enter");
  expect((await savedByKeyboard).status()).toBe(200);
  await expect(
    page.getByText("Brouillon enregistré. Il reste privé et n’a pas été transmis.", {
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Enregistrer le brouillon", exact: true }),
  ).toBeFocused();
  const focusGate = await heldResponse(
    page,
    `**/api/e2/projects/${fixture.projects.a}/conversations/${conversation.id}/draft`,
  );
  try {
    await page.keyboard.press("Enter");
    expect(await focusGate.ready).toBe(200);
    await expect(
      page.getByRole("button", { name: "Enregistrer le brouillon", exact: true }),
    ).toBeDisabled();
    const chosenClose = page.getByRole("button", {
      name: "Fermer la préparation privée",
      exact: true,
    });
    await chosenClose.focus();
    focusGate.release();
    await focusGate.done;
    await expect(
      page.getByText("Brouillon enregistré. Il reste privé et n’a pas été transmis.", {
        exact: true,
      }),
    ).toBeVisible();
    await expect(chosenClose).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(
      page.getByRole("region", { name: "Préparation privée d’une modification", exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Préparer une modification en privé", exact: true }),
    ).toBeFocused();
  } finally {
    await focusGate.close();
  }
});

test("T3 brouillon direct sans message et vrai409 entre deux pages sans écrasement", async ({
  page,
  context,
}) => {
  test.setTimeout(60000);
  const fixture = recipeFixture();
  await signIn(page, fixture.identities.a);
  await selectProject(page, fixture.projects.a);
  await workshop(page);
  const title = "Modifier une validation par brouillon direct";
  const conversation = await createTopic(page, fixture.projects.a, title);
  const second = await context.newPage();
  try {
    await second.goto(WEB_ORIGIN);
    await expect(second.getByRole("button", { name: "Se déconnecter", exact: true })).toBeVisible();
    await selectProject(second, fixture.projects.a);
    await workshop(second);
    await chooseTopic(second, title);
    await editWorkshopDraft(second);
    await editWorkshopDraft(page);
    await expect(
      second.getByRole("textbox", { name: "Modification souhaitée", exact: true }),
    ).toHaveValue("");
    const objective = "Modifier le libellé existant sans ajouter de message.";
    await privateFill(
      page.getByRole("textbox", { name: "Modification souhaitée", exact: true }),
      objective,
    );
    await privateFill(
      page.getByRole("textbox", { name: "Résultat attendu", exact: true }),
      "Libellé explicite.",
    );
    await page.getByRole("button", { name: "Ajouter un critère", exact: true }).click();
    await privateFill(
      page.getByLabel("Critère 1", { exact: true }),
      "La valeur saisie est conservée.",
    );
    await privateFill(
      page.getByRole("textbox", { name: "Impacts à prévoir", exact: true }),
      "Validation existante.",
    );
    await saveDraft(page, fixture.projects.a, conversation.id, 200);
    await expect(
      page.getByText("Brouillon enregistré. Il reste privé et n’a pas été transmis.", {
        exact: true,
      }),
    ).toBeVisible();
    const local = "Modification locale de la seconde page à conserver.";
    await privateFill(
      second.getByRole("textbox", { name: "Modification souhaitée", exact: true }),
      local,
    );
    await saveDraft(second, fixture.projects.a, conversation.id, 409);
    await expect(second.getByRole("alert")).toContainText("La version a changé.");
    await expect(second.getByRole("alert")).toBeFocused();
    await expect(
      second.getByRole("link", { name: "Examiner le partage", exact: true }),
    ).toHaveCount(0);
    expect(
      (await second
        .getByRole("textbox", { name: "Modification souhaitée", exact: true })
        .inputValue()) === local,
    ).toBe(true);
    await second
      .getByRole("button", { name: "Remplacer ma saisie par la version serveur", exact: true })
      .click();
    await expect(
      second.getByText("Votre saisie a été remplacée par la version serveur.", { exact: true }),
    ).toBeVisible();
    expect(
      (await second
        .getByRole("textbox", { name: "Modification souhaitée", exact: true })
        .inputValue()) === objective,
    ).toBe(true);
    await reloadTopic(page, fixture.projects.a, title);
    await editWorkshopDraft(page);
    expect(
      (await page
        .getByRole("textbox", { name: "Modification souhaitée", exact: true })
        .inputValue()) === objective,
    ).toBe(true);
    const response = await page.request.get(
      `${WEB_ORIGIN}/api/e2/projects/${fixture.projects.a}/conversations/${conversation.id}`,
    );
    expect(response.status()).toBe(200);
    const detail = ConversationResponseSchema.parse(await response.json());
    expect(
      detail.messages.length === 0 &&
        detail.draft.objective === objective &&
        detail.draft.criteria.length === 1 &&
        detail.attempts.length === 0,
    ).toBe(true);
  } finally {
    await second.close();
  }
});

test("T3 deux propriétaires read+atelier sur le même projet ne voient pas les sujets d’autrui", async ({
  browser,
}) => {
  test.setTimeout(60000);
  const fixture = recipeFixture();
  const a = await browser.newContext({ locale: "fr-FR" });
  const b = await browser.newContext({ locale: "fr-FR" });
  try {
    const pa = await a.newPage();
    const pb = await b.newPage();
    await signIn(pa, fixture.identities.a);
    await selectProject(pa, fixture.projects.a);
    await workshop(pa);
    await signIn(pb, fixture.identities.b);
    await selectProject(pb, fixture.projects.a);
    await workshop(pb);
    const ca = await createTopic(pa, fixture.projects.a, "Modification privée propriétaire A");
    const cb = await createTopic(pb, fixture.projects.a, "Modification privée propriétaire B");
    await expect(
      pa
        .getByRole("navigation", { name: "Sujets privés", exact: true })
        .getByRole("button", { name: cb.title, exact: true }),
    ).toHaveCount(0);
    await expect(
      pb
        .getByRole("navigation", { name: "Sujets privés", exact: true })
        .getByRole("button", { name: ca.title, exact: true }),
    ).toHaveCount(0);
    // Check server state after submitting the real forms. All logins go through the UI.
    for (const [page, foreign] of [
      [pa, cb.id],
      [pb, ca.id],
    ] as const) {
      const response = await page.request.get(
        `${WEB_ORIGIN}/api/e2/projects/${fixture.projects.a}/conversations/${foreign}`,
      );
      expect(response.status()).toBe(404);
      expect(E2ErrorResponseSchema.parse(await response.json()).error.code === "NOT_FOUND").toBe(
        true,
      );
    }
  } finally {
    await a.close();
    await b.close();
  }
});

test("C9 caractérisation : draftdirty reste après message et détail serveur ancien", async ({
  page,
}) => {
  const fixture = recipeFixture();
  await signIn(page, fixture.identities.a);
  await selectProject(page, fixture.projects.a);
  await workshop(page);
  const conversation = await createTopic(page, fixture.projects.a, "Modification publique C9");
  await editWorkshopDraft(page);
  const local = "Brouillon local public non sauvegardé.";
  await privateFill(
    page.getByRole("textbox", { name: "Modification souhaitée", exact: true }),
    local,
  );
  await privateFill(
    page.getByRole("textbox", { name: "Message à enregistrer", exact: true }),
    "Message public de caractérisation.",
  );
  await page.getByRole("button", { name: "Enregistrer le message", exact: true }).click();
  await expect(
    page.getByText("Message enregistré. Aucune simulation n’a été lancée.", { exact: true }),
  ).toBeVisible();
  expect(
    (await page
      .getByRole("textbox", { name: "Modification souhaitée", exact: true })
      .inputValue()) === local,
  ).toBe(true);
  await expect(page.getByText(/Version 1.*Saisie non enregistrée/)).toBeVisible();
  const response = await page.request.get(
    `${WEB_ORIGIN}/api/e2/projects/${fixture.projects.a}/conversations/${conversation.id}`,
  );
  expect(response.status()).toBe(200);
  const detail = ConversationResponseSchema.parse(await response.json());
  expect(
    detail.draft.revision === 1 && detail.draft.objective === "" && detail.messages.length === 1,
  ).toBe(true);
});

test("révocation UI réelle retire le fichier et refuse le téléchargement", async ({ page }) => {
  const fixture = recipeFixture();
  await signIn(page, fixture.identities.a);
  await selectProject(page, fixture.projects.a);
  await workshop(page);
  const conversation = await createTopic(
    page,
    fixture.projects.a,
    "Modification publique avec révocation de pièce",
  );
  await page.getByLabel("Joindre un fichier TXT ou MD", { exact: true }).setInputFiles({
    name: "piece-publique.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("Pièce publique synthétique."),
  });
  const uploaded = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname.endsWith("/attachments"),
  );
  await page.getByRole("button", { name: "Joindre le fichier", exact: true }).click();
  const uploadResponse = await uploaded;
  expect(uploadResponse.status()).toBe(201);
  const { attachment } = AttachmentResponseSchema.parse(await uploadResponse.json());
  await expect(
    page.getByText("Fichier texte enregistré dans ce sujet privé.", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Télécharger piece-publique.txt", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Révoquer piece-publique.txt", exact: true }),
  ).toBeVisible({ timeout: 1500 });
  const revoked = page.waitForResponse(
    (response) =>
      response.request().method() === "DELETE" &&
      new URL(response.url()).pathname.endsWith(`/attachments/${attachment.id}`),
  );
  await page.getByRole("button", { name: "Révoquer piece-publique.txt", exact: true }).click();
  expect((await revoked).status()).toBe(200);
  await expect(
    page.getByText("Pièce jointe révoquée. Elle ne peut plus être téléchargée.", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Télécharger piece-publique.txt", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Révoquer piece-publique.txt", exact: true }),
  ).toHaveCount(0);
  const rejected = await page.request.get(
    `${WEB_ORIGIN}/api/e2/projects/${fixture.projects.a}/conversations/${conversation.id}/attachments/${attachment.id}`,
  );
  expect(rejected.status()).toBe(404);
});

async function begin(page: Page, who: "a" | "b", project: "a" | "b", title: string) {
  const fixture = recipeFixture();
  await signIn(page, fixture.identities[who]);
  await selectProject(page, fixture.projects[project]);
  await workshop(page);
  return { fixture, conversation: await createTopic(page, fixture.projects[project], title) };
}

for (const channel of ["e1", "e2"] as const)
  test(`refus401 réel puis corps proxy malformé courant (${channel}) purge identité/projet/atelier`, async ({
    page,
  }) => {
    const { fixture, conversation } = await begin(
      page,
      "a",
      "a",
      `Modification publique401${channel}`,
    );
    await editWorkshopDraft(page);
    await privateFill(
      page.getByRole("textbox", { name: "Modification souhaitée", exact: true }),
      "Saisie publique à purger après refus réel.",
    );
    const logout = await page.request.post(`${WEB_ORIGIN}/api/e1/logout`, {
      headers: mutationHeaders,
      data: {},
    });
    expect(logout.status()).toBe(200);
    const suffix =
      channel === "e1"
        ? "/api/e1/session"
        : `/api/e2/projects/${fixture.projects.a}/conversations/${conversation.id}/messages`;
    const held = await heldResponse(page, `**${suffix}`, true);
    try {
      if (channel === "e1")
        await page.getByRole("button", { name: "Actualiser mes accès", exact: true }).click();
      else await page.getByRole("button", { name: "Enregistrer le message", exact: true }).click();
      expect(await held.ready).toBe(401);
      held.release();
      await held.done;
      await expect(page.getByRole("heading", { name: "Connexion", exact: true })).toBeVisible();
      await expect(page.getByRole("alert")).toBeFocused();
      await expect(railNavigation(page)).toHaveCount(0);
      await expect(
        page.getByRole("region", { name: "Préparation privée d’une modification", exact: true }),
      ).toHaveCount(0);
      await expect(
        page.getByRole("textbox", { name: "Modification souhaitée", exact: true }),
      ).toHaveCount(0);
    } finally {
      await held.close();
    }
  });

test("retour réel200 retardé d’un ancien projet ne remonte pas dans le projet courant", async ({
  page,
}) => {
  const { fixture, conversation } = await begin(
    page,
    "b",
    "a",
    "Modification publique ancienne portée",
  );
  const held = await heldResponse(
    page,
    `**/api/e2/projects/${fixture.projects.a}/conversations/${conversation.id}`,
  );
  try {
    await page
      .getByRole("navigation", { name: "Sujets privés", exact: true })
      .getByRole("button", { name: conversation.title, exact: true })
      .click();
    expect(await held.ready).toBe(200);
    await selectProject(page, fixture.projects.b);
    held.release();
    await held.done;
    await committedFrame(page);
    await expect(
      page.getByRole("heading", { name: conversation.title, exact: true, level: 3 }),
    ).toHaveCount(0);
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Se déconnecter", exact: true })).toBeVisible();
  } finally {
    await held.close();
  }
});

test("retour réel200 retardé de l’ancienne identité ne remonte pas chez B", async ({ page }) => {
  const { fixture, conversation } = await begin(
    page,
    "a",
    "a",
    "Modification publique ancienne identité",
  );
  const held = await heldResponse(
    page,
    `**/api/e2/projects/${fixture.projects.a}/conversations/${conversation.id}`,
  );
  try {
    await page
      .getByRole("navigation", { name: "Sujets privés", exact: true })
      .getByRole("button", { name: conversation.title, exact: true })
      .click();
    expect(await held.ready).toBe(200);
    await page.getByRole("button", { name: "Se déconnecter", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Connexion", exact: true })).toBeVisible();
    await signIn(page, fixture.identities.b);
    await selectProject(page, fixture.projects.b);
    await workshop(page);
    const current = await createTopic(
      page,
      fixture.projects.b,
      "Modification publique identité courante",
    );
    held.release();
    await held.done;
    await committedFrame(page);
    await expect(
      page.getByRole("heading", { name: conversation.title, exact: true, level: 3 }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("heading", { name: current.title, exact: true, level: 3 }),
    ).toBeVisible();
    await expect(page.getByRole("alert")).toHaveCount(0);
  } finally {
    await held.close();
  }
});

test("ancien401 réel malformé et retardé ne déconnecte pas la nouvelle identité", async ({
  page,
}) => {
  const { fixture, conversation } = await begin(page, "a", "a", "Modification publique ancien401");
  const logout = await page.request.post(`${WEB_ORIGIN}/api/e1/logout`, {
    headers: mutationHeaders,
    data: {},
  });
  expect(logout.status()).toBe(200);
  const held = await heldResponse(
    page,
    `**/api/e2/projects/${fixture.projects.a}/conversations/${conversation.id}`,
    true,
  );
  try {
    await page
      .getByRole("navigation", { name: "Sujets privés", exact: true })
      .getByRole("button", { name: conversation.title, exact: true })
      .click();
    expect(await held.ready).toBe(401);
    await page.getByRole("button", { name: "Se déconnecter", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Connexion", exact: true })).toBeVisible();
    await signIn(page, fixture.identities.b);
    await selectProject(page, fixture.projects.b);
    await workshop(page);
    const current = await createTopic(
      page,
      fixture.projects.b,
      "Modification publique après ancien refus",
    );
    held.release();
    await held.done;
    await committedFrame(page);
    await expect(
      page.getByRole("heading", { name: current.title, exact: true, level: 3 }),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Se déconnecter", exact: true })).toBeVisible();
    await expect(page.getByRole("alert")).toHaveCount(0);
  } finally {
    await held.close();
  }
});

test("fermeture puis réouverture n’applique pas l’ancienne sélection retardée", async ({
  page,
}) => {
  const { fixture, conversation } = await begin(
    page,
    "a",
    "a",
    "Modification publique avant fermeture",
  );
  const held = await heldResponse(
    page,
    `**/api/e2/projects/${fixture.projects.a}/conversations/${conversation.id}`,
  );
  try {
    await page
      .getByRole("navigation", { name: "Sujets privés", exact: true })
      .getByRole("button", { name: conversation.title, exact: true })
      .click();
    expect(await held.ready).toBe(200);
    await page.getByRole("button", { name: "Fermer la préparation privée", exact: true }).click();
    await expect(
      page.getByRole("region", { name: "Préparation privée d’une modification", exact: true }),
    ).toHaveCount(0);
    await workshop(page);
    await expect(
      page.getByRole("heading", { name: "Choisir un sujet", exact: true, level: 3 }),
    ).toBeVisible();
    held.release();
    await held.done;
    await committedFrame(page);
    await expect(
      page.getByRole("heading", { name: conversation.title, exact: true, level: 3 }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("heading", { name: "Choisir un sujet", exact: true, level: 3 }),
    ).toBeVisible();
  } finally {
    await held.close();
  }
});

// T4 keeps preparation, confirmation and launch as three distinct user actions.

test("T4 catalogue réel bloqué, aucun profil choisi silencieusement", async ({ page }) => {
  const { fixture } = await selectedSubject(page, "Stage A public — catalogue");
  const profiles = await catalog(page, fixture.projects.a);
  const real = profiles.find((item) => item.kind === "real");
  const local = profiles.find((item) => item.kind === "simulated");
  if (!real || !local) throw new Error("Précondition catalogue local/réel absente.");
  expect(real.available).toBe(false);
  expect(real.blockedReason).toBe("REAL_AI_DISABLED");
  await expect(page.getByRole("radio", { name: real.label, exact: true })).toBeVisible();
  await expect(page.getByRole("radio", { name: real.label, exact: true })).toBeDisabled();
  await expect(page.getByRole("radio", { name: local.label, exact: true })).not.toBeChecked();
  await expect(
    page.getByRole("button", { name: "Préparer l’aperçu de simulation", exact: true }),
  ).toBeDisabled();
  await expect(
    page.getByText("Simulation locale — aucune IA réelle", { exact: true }),
  ).toBeVisible();
});

test("T4 sélection exacte, confirmation et admission explicites, résultat et provenance sans attente automatique", async ({
  page,
}) => {
  const { fixture, base } = await selectedSubject(page, "Stage A public — sélection exacte");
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
  await reloadTopic(page, fixture.projects.a, "Stage A public — sélection exacte");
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
  expect(canonicalJson(manifest)).toBe(preview.canonicalJson);
  expect(createHash("sha256").update(preview.canonicalJson).digest("hex")).toBe(preview.sha256);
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
  expect(extraRequests).toEqual([]);
  let completed = attempt;
  if (attempt.state === "running") {
    const waiting = page.waitForResponse(
      (response) =>
        response.request().method() === "GET" &&
        new URL(response.url()).pathname ===
          `${new URL(base).pathname}/attempts/${attempt.id}/wait`,
    );
    await history.getByRole("button", { name: "Attendre le résultat", exact: true }).click();
    const response = await waiting;
    expect(response.status()).toBe(200);
    completed = AttemptResponseSchema.parse(await response.json()).attempt;
    expect(extraRequests).toEqual(["GET"]);
  } else {
    expect(attempt.state).toBe("completed");
    await expect(
      history.getByRole("button", { name: "Attendre le résultat", exact: true }),
    ).toHaveCount(0);
  }
  expect(completed.state).toBe("completed");
  expect(completed.message?.role).toBe("assistant");
  const provenance = completed.message?.provenance;
  if (!provenance || !completed.message)
    throw new Error("Résultat local et provenance serveur requis.");
  expect(provenance).toEqual({
    kind: "simulated",
    profileId: "local-deterministic",
    profileVersion: 1,
    manifestHash: preview.sha256,
    citations: [{ sourceId: old.sourceId, version: old.version }],
    externalCalls: 0,
    modelTokens: null,
    modelLatencyMs: null,
    localExternalSpendEur: "0.00",
  });
  await expect(history.getByText("État reçu : Terminée", { exact: true })).toBeVisible();
  await expect(history.getByText(completed.message.text, { exact: true })).toBeVisible();
  await expect(history.getByText(provenance.manifestHash, { exact: true })).toBeVisible();
  await expect(history.getByText("Appels externes : 0", { exact: true })).toBeVisible();
  await expect(
    history.getByText("Tokens et latence d’un modèle réel : inconnus.", { exact: true }),
  ).toBeVisible();
  await expect(history.getByText("Dépense externe locale : 0 €.", { exact: true })).toBeVisible();
  const waitRequests = [...extraRequests];
  expect(attemptRequests).toBe(1);
  expect(extraRequests).toEqual(waitRequests);
  await expect(
    page.getByRole("button", { name: "Lancer la simulation locale", exact: true }),
  ).toHaveCount(0);
  await reloadTopic(page, fixture.projects.a, "Stage A public — sélection exacte");
  await expect(history.getByText(attempt.id, { exact: true })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Lancer la simulation locale", exact: true }),
  ).toHaveCount(0);
  expect(attemptRequests).toBe(1);
  expect(extraRequests).toEqual(waitRequests);
});

test("T4 paquet direct sans message : accord distinct, prêt pour E3 et non transmis", async ({
  page,
}) => {
  const { fixture, conversation, base } = await selectedSubject(
    page,
    "Stage A public — paquet direct",
  );
  const objective = page.getByRole("textbox", { name: "Modification souhaitée", exact: true });
  await expect(objective).toHaveCount(0);
  const disclosure = await editWorkshopDraft(page);
  const review = page.getByRole("link", { name: "Examiner le partage", exact: true });
  await privateFill(objective, "PUBLIC_OBJECTIF");
  await expect(disclosure).toHaveAttribute("aria-disabled", "true");
  await expect(review).toHaveCount(0);
  await privateFill(
    page.getByRole("textbox", { name: "Résultat attendu", exact: true }),
    "PUBLIC_RESULTAT",
  );
  await page.getByRole("button", { name: "Ajouter un critère", exact: true }).click();
  await privateFill(page.getByLabel("Critère 1", { exact: true }), "PUBLIC_CRITERE");
  await saveDraft(page, fixture.projects.a, conversation.id, 200);
  await expect(page.getByRole("button", { name: "Enregistrer le brouillon" })).toBeFocused();
  await disclosure.press("Enter");
  await expect(disclosure).toBeFocused();
  await expect(objective).toHaveCount(0);
  await expect(page.getByRole("definition").filter({ hasText: /^PUBLIC_OBJECTIF$/ })).toBeVisible();
  const detail = await details(page, base);
  expect(detail.messages).toHaveLength(0);
  await expect(
    page.getByRole("checkbox", { name: "Inclure le titre enregistré du sujet", exact: true }),
  ).not.toBeChecked();
  const responsePromise = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === `${new URL(base).pathname}/previews/share`,
  );
  let attemptRequests = 0;
  let shareRequests = 0;
  page.on("request", (request) => {
    if (request.method() === "POST" && /\/attempts(?:$|\/)/.test(new URL(request.url()).pathname))
      attemptRequests++;
    if (
      request.method() === "POST" &&
      new URL(request.url()).pathname === `${new URL(base).pathname}/previews/share`
    )
      shareRequests++;
  });
  await review.press("Enter");
  await expect(
    page.getByRole("heading", { name: "Paquet privé pour une future demande E3", exact: true }),
  ).toBeFocused();
  expect(shareRequests).toBe(0);
  await page.getByRole("button", { name: "Préparer le paquet privé pour E3", exact: true }).click();
  const response = await responsePromise;
  expect(shareRequests).toBe(1);
  expect(response.status()).toBe(201);
  expect(response.request().postDataJSON()).toEqual({
    expectedRevision: detail.conversation.revision,
    draftRevision: detail.draft.revision,
    includeTitle: false,
    messageIds: [],
    attachmentIds: [],
    excerpts: [],
  });
  const preview = PreviewResponseSchema.parse(await response.json()).preview;
  expect(preview.purpose).toBe("share");
  expect(preview.confirmed).toBe(false);
  const manifest = JSON.parse(preview.canonicalJson);
  expect(canonicalJson(manifest)).toBe(preview.canonicalJson);
  expect(createHash("sha256").update(preview.canonicalJson).digest("hex")).toBe(preview.sha256);
  expect(manifest.title).toBeNull();
  expect(manifest.objective).toBe("PUBLIC_OBJECTIF");
  expect(manifest.result).toBe("PUBLIC_RESULTAT");
  expect(manifest.criteria).toEqual(["PUBLIC_CRITERE"]);
  expect(manifest.messages).toEqual([]);
  expect(manifest.attachments).toEqual([]);
  expect(manifest.sources).toEqual([]);
  await expect(
    page.getByRole("heading", { name: "Contenu exact du paquet privé", exact: true }),
  ).toBeFocused();
  expect(
    await page.getByLabel("Canonical JSON share intégral", { exact: true }).textContent(),
  ).toBe(preview.canonicalJson);
  await expect(page.getByText(preview.sha256, { exact: true })).toBeVisible();
  expect(attemptRequests).toBe(0);
  const confirmationResponse = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname ===
        `${new URL(base).pathname}/previews/${preview.id}/confirm`,
  );
  await page.getByRole("button", { name: "Confirmer ce paquet privé", exact: true }).click();
  const confirmation = await confirmationResponse;
  expect(confirmation.status()).toBe(200);
  expect(confirmation.request().postDataJSON()).toEqual({ sha256: preview.sha256 });
  const acknowledged = PreviewResponseSchema.parse(await confirmation.json()).preview;
  expect(acknowledged.purpose).toBe("share");
  expect(acknowledged.id).toBe(preview.id);
  expect(acknowledged.canonicalJson).toBe(preview.canonicalJson);
  expect(acknowledged.sha256).toBe(preview.sha256);
  expect(acknowledged.confirmed).toBe(true);
  await expect(page.getByText("Prêt pour E3 — non transmis", { exact: true })).toBeVisible();
  expect(
    await page.getByLabel("Canonical JSON share intégral", { exact: true }).textContent(),
  ).toBe(preview.canonicalJson);
  await expect(
    page.getByRole("button", { name: "Confirmer ce paquet privé", exact: true }),
  ).toHaveCount(0);
  expect(attemptRequests).toBe(0);
  await expect(
    page.getByRole("button", { name: "Lancer la simulation locale", exact: true }),
  ).toHaveCount(0);
  expect((await details(page, base)).attempts).toEqual([]);
});

test("T4 une mutation réelle invalide l’aperçu : confirmation409 sans simulation", async ({
  page,
}) => {
  const { fixture, conversation, base } = await selectedSubject(
    page,
    "T4 public — aperçu devenu ancien",
  );
  await editWorkshopDraft(page);
  await privateFill(
    page.getByRole("textbox", { name: "Modification souhaitée", exact: true }),
    "PUBLIC_OBJECTIF_ANCIEN",
  );
  await privateFill(
    page.getByRole("textbox", { name: "Résultat attendu", exact: true }),
    "PUBLIC_RESULTAT_REQUIS",
  );
  await page.getByRole("button", { name: "Ajouter un critère", exact: true }).click();
  await privateFill(page.getByLabel("Critère 1", { exact: true }), "PUBLIC_CRITERE_REQUIS");
  await saveDraft(page, fixture.projects.a, conversation.id, 200);
  const preparing = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === `${new URL(base).pathname}/previews/share`,
  );
  await page.getByRole("button", { name: "Préparer le paquet privé pour E3", exact: true }).click();
  const prepared = await preparing;
  expect(prepared.status()).toBe(201);
  const preview = PreviewResponseSchema.parse(await prepared.json()).preview;
  const detail = await details(page, base);
  // A separate request changes the fixture while the browser keeps the old preview.
  const mutation = await page.request.post(`${base}/messages`, {
    headers: mutationHeaders,
    data: {
      requestKey: randomUUID(),
      expectedRevision: detail.conversation.revision,
      text: "PUBLIC_MUTATION_APRES_PREPARATION",
    },
  });
  expect(mutation.status()).toBe(201);
  const confirming = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname ===
        `${new URL(base).pathname}/previews/${preview.id}/confirm`,
  );
  await page.getByRole("button", { name: "Confirmer ce paquet privé", exact: true }).click();
  const refused = await confirming;
  expect(refused.status()).toBe(409);
  expect(E2ErrorResponseSchema.parse(await refused.json()).error.code).toBe("PREVIEW_STALE");
  await expect(page.getByRole("alert")).toContainText("Cet aperçu n’est plus valide.");
  await expect(page.getByRole("region", { name: "Paquet privé préparé", exact: true })).toHaveCount(
    0,
  );
  expect((await details(page, base)).attempts).toEqual([]);
});

test("T4 confirmation réelle200 retardée d’un ancien projet ne restaure pas son paquet", async ({
  page,
}) => {
  const { fixture, conversation, base } = await selectedSubject(
    page,
    "T4 public — ancienne confirmation",
    "b",
  );
  await editWorkshopDraft(page);
  await privateFill(
    page.getByRole("textbox", { name: "Modification souhaitée", exact: true }),
    "PUBLIC_OBJECTIF_PORTEE",
  );
  await privateFill(
    page.getByRole("textbox", { name: "Résultat attendu", exact: true }),
    "PUBLIC_RESULTAT_REQUIS",
  );
  await page.getByRole("button", { name: "Ajouter un critère", exact: true }).click();
  await privateFill(page.getByLabel("Critère 1", { exact: true }), "PUBLIC_CRITERE_REQUIS");
  await saveDraft(page, fixture.projects.a, conversation.id, 200);
  const preparing = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === `${new URL(base).pathname}/previews/share`,
  );
  await page.getByRole("button", { name: "Préparer le paquet privé pour E3", exact: true }).click();
  const prepared = await preparing;
  expect(prepared.status()).toBe(201);
  const preview = PreviewResponseSchema.parse(await prepared.json()).preview;
  const held = await heldResponse(
    page,
    `**${new URL(base).pathname}/previews/${preview.id}/confirm`,
  );
  try {
    await page.getByRole("button", { name: "Confirmer ce paquet privé", exact: true }).click();
    expect(await held.ready).toBe(200);
    await selectProject(page, fixture.projects.b);
    held.release();
    await held.done;
    await committedFrame(page);
    await expect(
      page.getByRole("region", { name: "Paquet privé préparé", exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("heading", { name: conversation.title, exact: true, level: 3 }),
    ).toHaveCount(0);
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Se déconnecter", exact: true })).toBeVisible();
    expect((await details(page, base)).attempts).toEqual([]);
  } finally {
    await held.close();
  }
});

// Run this last because it changes B's actual access and never restores the grants.
test("retrait E1 réel de B provoque404 et purge de son atelier, projetB conservé", async ({
  browser,
}) => {
  const fixture = recipeFixture();
  const a = await browser.newContext({ locale: "fr-FR" });
  const b = await browser.newContext({ locale: "fr-FR" });
  try {
    const pa = await a.newPage();
    const pb = await b.newPage();
    await signIn(pa, fixture.identities.a);
    await selectProject(pa, fixture.projects.a);
    await signIn(pb, fixture.identities.b);
    await selectProject(pb, fixture.projects.a);
    await workshop(pb);
    const conversation = await createTopic(
      pb,
      fixture.projects.a,
      "Modification publique avant retrait réel",
    );
    await editWorkshopDraft(pb);
    await privateFill(
      pb.getByRole("textbox", { name: "Modification souhaitée", exact: true }),
      "Saisie privée synthétique à purger.",
    );
    const members = await pa.request.get(
      `${WEB_ORIGIN}/api/e1/projects/${fixture.projects.a}/members`,
    );
    expect(members.status()).toBe(200);
    const list = MembersResponseSchema.parse(await members.json());
    const target = list.members.find(
      (item: { user: { id: string; name: string } }) => item.user.id === fixture.identities.b.id,
    );
    if (!target) throw new Error("Identité synthétique à retirer absente.");
    const removed = pa.waitForResponse(
      (response) =>
        response.request().method() === "DELETE" &&
        new URL(response.url()).pathname ===
          `/api/e1/projects/${fixture.projects.a}/members/${fixture.identities.b.id}`,
    );
    await pa.getByRole("link", { name: "Paramètres", exact: true }).click();
    await pa
      .getByRole("button", { name: `Retirer l’accès de ${target.user.name}`, exact: true })
      .click();
    // Lot 2b-3: Remove access asks first (it also cancels pending invitations).
    await pa.getByRole("button", { name: "Confirmer le retrait", exact: true }).click();
    expect((await removed).status()).toBe(200);
    const refused = pb.waitForResponse(
      (response) =>
        response.request().method() === "PUT" &&
        new URL(response.url()).pathname ===
          `/api/e2/projects/${fixture.projects.a}/conversations/${conversation.id}/draft`,
    );
    await pb.getByRole("button", { name: "Enregistrer le brouillon", exact: true }).click();
    expect((await refused).status()).toBe(404);
    await expect(
      pb.getByRole("region", { name: "Préparation privée d’une modification", exact: true }),
    ).toHaveCount(0);
    await expect(
      pb.getByRole("textbox", { name: "Modification souhaitée", exact: true }),
    ).toHaveCount(0);
    await expect(pb.getByRole("alert")).toBeFocused();
    const e1Refusal = await pb.request.get(`${WEB_ORIGIN}/api/e1/projects/${fixture.projects.a}`);
    expect(e1Refusal.status()).toBe(404);
    await pb.getByRole("button", { name: "Actualiser mes accès", exact: true }).click();
    await selectProject(pb, fixture.projects.b);
    await expect(
      pb.getByRole("button", { name: "Préparer une modification en privé", exact: true }),
    ).toBeVisible();
  } finally {
    await a.close();
    await b.close();
  }
});
