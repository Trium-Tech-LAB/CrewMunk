import { randomUUID } from "node:crypto";
import {
  ConversationResponseSchema,
  E3AdmitResponseSchema,
  E3ConfigResponseSchema,
  E3ErrorResponseSchema,
  type E3RequestDto,
  E3RequestResponseSchema,
  E3RolesResponseSchema,
  E3SubmissionPreviewResponseSchema,
  E3TriageBodySchema,
  PreviewResponseSchema,
  ProjectTestSettingsSchema,
} from "@crewmunk/contracts";
import { type Page, expect, test } from "@playwright/test";
import { createDatabase } from "../../packages/db/dist/index.js";
import { projectHeading } from "../e2e/project-rail.mjs";
import { createTopic, editWorkshopDraft, workshop } from "../e2e/workshop-helpers.js";
import { readE3Context } from "../e3/context.mjs";
import {
  WEB,
  base,
  chooseRequest,
  committedFrame,
  confirmAndTransmit,
  createDirect,
  detail,
  fixture,
  heldResponse,
  mutationHeaders,
  openAs,
  openRequestDetails,
  openRequests,
  planThroughUi,
  prepareDirect,
  privateFill,
  responseFor,
  ruleByAnotherManager,
  selectProject,
  signIn,
  toArea,
  view,
} from "./helpers.js";
import { terminalObserver } from "./terminal-observer.js";

for (const viewport of [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
]) {
  test(`Iris · navigation du projet au clavier sur ${viewport.width} px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const fitsViewport = async () =>
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        viewport.width,
      );
    const f = fixture();
    await signIn(page, f.identities.a);
    // The rail lists the projects and opens one on its Chat (D45, D46): this test starts from the
    // request list.
    await selectProject(page, f.projects.a);
    // Restyle lot 2b-2: the rail is one column, or one row of tabs under 760 px, with every entry a
    // link; Settings is a layer of its own that Esc and Back leave.
    const nav = page.getByRole("navigation", { name: "Projets et navigation", exact: true });
    const entry = (name: string | RegExp) =>
      nav.getByRole("link", { name, exact: typeof name === "string" });
    const chatLink = entry("Chat");
    // The private preparation keeps its own button in the page; Chat took the navigation entry.
    const workshopButton = page.getByRole("button", {
      name: "Préparer une modification en privé",
      exact: true,
    });
    const boardLink = entry("Travail");
    await expect(entry("Demandes")).toHaveAttribute("aria-current", "page");
    // Work at the top, then Usage and Settings (D46 L8: Apps, Channels and Vault wait out of the
    // rail, and the maps are tabs of Work).
    for (const name of ["Chat", "Demandes", "Travail", /^Revue/, "Usage", "Paramètres"])
      await expect(entry(name)).toBeVisible();
    for (const name of ["Branches", "Architecture", /^Apps/, /^Canaux/, /^Coffre/])
      await expect(entry(name)).toHaveCount(0);
    await fitsViewport();

    const topics = responseFor(page, "GET", `/api/e2/projects/${f.projects.a}/conversations`);
    await workshopButton.press("Enter");
    expect((await topics).status()).toBe(200);
    await expect(workshopButton).toHaveAttribute("aria-expanded", "true");
    const workshop = page.getByRole("region", { name: "Préparation privée d’une modification" });
    await expect(
      workshop.getByRole("heading", { name: "Préparation privée d’une modification" }),
    ).toBeFocused();
    await fitsViewport();
    await workshop.getByRole("button", { name: "Fermer la préparation privée" }).press("Enter");
    await expect(workshop).toHaveCount(0);
    await expect(workshopButton).toBeFocused();
    await expect(workshopButton).toHaveAttribute("aria-expanded", "false");

    // S6: Work opens the work board; the workspace stays open from Requests.
    // Focus left the navigation with the private preparation; the Tab order starts at Chat.
    await chatLink.focus();
    for (const step of ["Demandes", "Travail"]) {
      await page.keyboard.press("Tab");
      await expect(entry(step)).toBeFocused();
    }
    await boardLink.press("Enter");
    await expect(boardLink).toHaveAttribute("aria-current", "page");
    const board = page.getByRole("region", { name: "Demandes et décisions du projet" });
    // Each area titles its workspace with its own name; "Tableau de travail" names the list in Work
    // only, for screen readers (UI-FLOW §5).
    await expect(page.locator("main#content h1")).toBeFocused();
    await expect(board.getByRole("heading", { name: "Travail", exact: true })).toBeVisible();
    await expect(
      board.getByRole("heading", { name: "Tableau de travail", level: 2, exact: true }),
    ).toBeVisible();
    // TASK-KANBAN K2: Work's list is the board of the project's plan tasks.
    await expect(board.getByRole("navigation", { name: "Tâches du projet" })).toBeVisible();
    await fitsViewport();
    await boardLink.focus();

    // Keyboard order: the maps are tabs above the title of Work, and Tableau leads back to the board.
    const tabs = page.getByRole("navigation", { name: "Vues du travail", exact: true });
    const tab = (name: string) => tabs.getByRole("link", { name, exact: true });
    for (const [name, heading, order] of [
      ["Branches", "Branches du projet", ["Branches"]],
      ["Architecture", "Architecture du projet", ["Branches", "Architecture"]],
    ] as const) {
      const trigger = tab(name);
      await tab("Tableau").focus();
      for (const step of order) {
        await page.keyboard.press("Tab");
        await expect(tab(step)).toBeFocused();
      }
      await trigger.press("Enter");
      await expect(trigger).toHaveAttribute("aria-current", "page");
      await expect(boardLink).toHaveAttribute("aria-current", "page");
      await expect(page.getByRole("heading", { name: heading, exact: true })).toBeFocused();
      await fitsViewport();
      await tab("Tableau").press("Enter");
      await expect(page.locator("main#content h1")).toBeFocused();
      await expect(trigger).not.toHaveAttribute("aria-current", "page");
    }

    // Tab from Review goes through the other projects of the list, then its last line (New project,
    // or Join a project), then the lower group to Settings, last.
    const settingsLink = entry("Paramètres");
    const settingsToggle = page.getByRole("button", { name: "Paramètres du projet", exact: true });
    const create = nav.getByRole("button", { name: /^(?:Nouveau projet|Rejoindre un projet)$/ });
    await entry(/^Revue/).focus();
    // D46 L9: under 760 px the other projects and the last line wait in the sheet behind the project
    // button, so the row of tabs goes from Review straight to Usage.
    if (viewport.width > 760) {
      for (
        let step = 0;
        step < 20 && !(await create.evaluate((el) => el === document.activeElement));
        step++
      )
        await page.keyboard.press("Tab");
      await expect(create).toBeFocused();
    }
    for (const step of ["Usage", "Paramètres"]) {
      await page.keyboard.press("Tab");
      await expect(entry(step)).toBeFocused();
    }
    await settingsLink.press("Enter");
    // The layer replaces the whole view: its title is focused, and there is no rail and no top bar.
    await expect(
      page.getByRole("heading", { name: "Paramètres", level: 1, exact: true }),
    ).toBeFocused();
    await expect(nav).toHaveCount(0);
    await expect(page.getByRole("banner")).toHaveCount(0);
    await fitsViewport();
    const settings = responseFor(page, "GET", `/api/e1/projects/${f.projects.a}/test-settings`);
    await settingsToggle.press("Enter");
    expect((await settings).status()).toBe(200);
    await expect(settingsToggle).toHaveAttribute("aria-expanded", "true");
    await fitsViewport();
    await page.keyboard.press("Enter");
    await expect(settingsToggle).toBeFocused();
    await expect(settingsToggle).toHaveAttribute("aria-expanded", "false");
    // Esc leaves the layer and hands the focus back to the rail's Settings entry.
    await page.keyboard.press("Escape");
    await expect(nav).toBeVisible();
    await expect(settingsLink).toBeFocused();
    await settingsLink.press("Enter");
    await page.getByRole("button", { name: "Retour", exact: true }).press("Enter");
    await expect(settingsLink).toBeFocused();

    // An area link moves focus to the area heading; Back restores the area and the focus.
    await entry(/^Revue/).press("Enter");
    await expect(page.locator("main#content h1")).toBeFocused();
    await expect(entry(/^Revue/)).toHaveAttribute("aria-current", "page");
    await page.goBack();
    await expect(entry("Travail")).toHaveAttribute("aria-current", "page");
    await expect(entry(/^Revue/)).toBeFocused();
  });
}

// A render that commits just before the Enter must not take the focus the link asked for. React
// yields for a paint after every commit, so a data commit's passive effects run in the next task;
// a press that lands in the microtask before them (here, from the observer below, right after the
// project read commits) finds them still pending, whatever the machine load.
test("Iris · Paramètres au clavier : un rendu qui atterrit juste avant garde le focus sur le titre", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const f = fixture();
  await signIn(page, f.identities.a);
  await selectProject(page, f.projects.a);
  await page.addInitScript(() => {
    const armed = window as unknown as { pressSettings?: boolean };
    new MutationObserver(() => {
      const link = document.getElementById("nav-area-settings");
      if (armed.pressSettings && link) {
        armed.pressSettings = false;
        link.click();
      }
    }).observe(document, { childList: true, subtree: true });
  });
  const held = await heldResponse(page, `**/api/e1/projects/${f.projects.a}`);
  await page.reload();
  expect(await held.ready).toBe(200);
  await page.evaluate(() => {
    (window as unknown as { pressSettings: boolean }).pressSettings = true;
  });
  held.release();
  const title = page.getByRole("heading", { name: "Paramètres", level: 1, exact: true });
  await expect(title).toBeVisible();
  await expect(title).toBeFocused();
  await held.close();
});

test("PAR01 : deux membres partagent un cadrage et retrouvent la même première demande", async ({
  page,
  browser,
}) => {
  const f = fixture();
  const second = await browser.newContext({ locale: "fr-FR" });
  const colleague = await second.newPage();
  const name = `Catalogue ${randomUUID().slice(0, 8)}`;
  const criterion = "Après validation, la fiche apparaît dans le catalogue.";
  try {
    await Promise.all([signIn(page, f.identities.a), signIn(colleague, f.identities.b)]);
    await page.getByRole("button", { name: "Nouveau projet", exact: true }).click();
    await page.getByLabel("Nom du projet", { exact: true }).fill(name);
    await page.getByText("Détails (facultatif)", { exact: true }).click();
    await page.getByLabel("Public visé", { exact: true }).fill("Clients sur téléphone");
    await page.getByLabel("Besoin", { exact: true }).fill("Consulter une fiche sur téléphone");
    await page
      .getByLabel("Premier résultat attendu", { exact: true })
      .fill("Ouvrir la fiche depuis la liste");
    const creating = responseFor(page, "POST", "/api/e3/idea/projects");
    await page.getByRole("button", { name: "Créer le projet et partager le cadrage" }).click();
    const created = await creating;
    expect(created.status()).toBe(201);
    const projectId: string = (await created.json()).project.id;
    // A created project opens on its Chat (D45); this test goes on from its Requests.
    await expect(page.locator("#chat-title")).toHaveText(`Chat · ${name}`);
    await toArea(page, "requests");
    const briefPath = `/api/e3/projects/${projectId}/idea`;
    const prepare = (p: typeof page) =>
      p.getByRole("button", { name: "Préparer la première demande", exact: true });
    await expect(projectHeading(page, name)).toBeVisible();
    await expect(prepare(page)).toBeDisabled();
    expect((await colleague.request.get(WEB + briefPath)).status()).toBe(404);

    await page.getByRole("link", { name: "Paramètres", exact: true }).click();
    await privateFill(page.getByLabel("Identifiant de la personne invitée"), f.identities.b.email);
    await page.getByLabel("Autoriser la contribution au cadrage et aux demandes").check();
    await page.getByRole("button", { name: "Créer l’invitation locale" }).click();
    const token = await page.getByLabel("Jeton d’invitation locale").inputValue();
    // The invitation form lives in the new-project page; the colleague cannot create projects.
    await colleague.getByRole("button", { name: "Rejoindre un projet", exact: true }).click();
    await privateFill(colleague.getByLabel("Jeton reçu"), token);
    await colleague.getByRole("button", { name: "Accepter l’invitation" }).click();
    await expect(projectHeading(colleague, name)).toBeVisible();
    // An accepted invitation opens the Chat; the brief is in Requests.
    await colleague.getByRole("link", { name: "Demandes", exact: true }).click();
    await page.getByRole("button", { name: "Retour", exact: true }).click();
    const unsaved = "Vérifier la confirmation sur un petit écran.";
    await page.getByRole("button", { name: "Modifier le cadrage" }).click();
    await page.getByLabel(/Critères de réussite/).fill(unsaved);
    await colleague.getByRole("button", { name: "Modifier le cadrage" }).click();
    await colleague.getByLabel(/Critères de réussite/).fill(criterion);
    const saving = responseFor(colleague, "PUT", briefPath);
    await colleague.getByRole("button", { name: "Enregistrer le cadrage" }).click();
    expect((await saving).status()).toBe(200);

    await prepare(colleague).click();
    await colleague.getByRole("button", { name: "Confirmer cette soumission" }).click();
    const submission = responseFor(colleague, "POST", `/api/e3/projects/${projectId}/requests`);
    await colleague.getByRole("button", { name: "Transmettre au projet" }).click();
    const submitted = await submission;
    expect(submitted.status()).toBe(201);
    const { request } = E3RequestResponseSchema.parse(await submitted.json());
    expect(request.content.criteria).toEqual([criterion]);
    const replay = await colleague.request.post(`${base(projectId)}/requests`, {
      headers: mutationHeaders,
      data: submitted.request().postDataJSON(),
    });
    expect(replay.status()).toBe(200);
    expect((await replay.json()).request.id).toBe(request.id);

    const stale = responseFor(page, "PUT", briefPath);
    await page.getByRole("button", { name: "Enregistrer le cadrage" }).click();
    expect((await stale).status()).toBe(409);
    await expect(
      page.getByText(/Votre saisie est conservée ici et peut être copiée/),
    ).toBeVisible();
    await expect(page.getByLabel(/Critères de réussite/)).toHaveJSProperty("readOnly", true);
    await page.getByRole("button", { name: "Ouvrir la première demande" }).click();
    await expect(view(page).getByText(criterion, { exact: true }).first()).toBeVisible();
    await expect(page.getByLabel(/Critères de réussite/)).toHaveValue(unsaved);
    await page.getByRole("button", { name: "Abandonner ma saisie" }).click();
    await expect(page.getByLabel(/Critères de réussite/)).toHaveCount(0);

    for (const [member, identity] of [
      [page, f.identities.a],
      [colleague, f.identities.b],
    ] as const) {
      await member.getByRole("button", { name: "Se déconnecter" }).click();
      await expect(member.getByRole("button", { name: "Se connecter", exact: true })).toBeVisible();
      await signIn(member, identity);
      await selectProject(member, projectId);
      const heading = member.getByRole("heading", { name: "Cadrage partagé", exact: true });
      await expect(heading).toBeVisible();
      await expect(member.getByText(criterion, { exact: true }).first()).toBeVisible();
      await member.getByRole("button", { name: "Ouvrir la première demande" }).click();
      await expect(view(member).getByText(criterion, { exact: true }).first()).toBeVisible();
      const list = await member.request.get(`${base(projectId)}/requests`);
      expect((await list.json()).requests.map((r: { id: string }) => r.id)).toEqual([request.id]);
    }
  } finally {
    await second.close();
  }
});

test("une panne du cadrage laisse accessibles les projets et les invitations", async ({ page }) => {
  const f = fixture();
  for (const route of ["**/api/e3/idea/organizations", "**/api/e3/projects/*/idea"]) {
    await page.route(route, (request) => request.fulfill({ status: 503 }));
  }
  await signIn(page, f.identities.accessOnly);
  await expect(page.getByText(/La création de projet est indisponible/)).toBeVisible();
  await selectProject(page, f.projects.a);
  await expect(page.getByText(/Le cadrage est indisponible/)).toBeVisible();
  await page.getByRole("link", { name: "Paramètres", exact: true }).click();
  await expect(page.getByRole("button", { name: "Créer l’invitation locale" })).toBeEnabled();
});

test("paramètres du projet : choix au clavier, conflit entre onglets et lecture seule", async ({
  page,
  browser,
}) => {
  const f = fixture();
  const path = `/api/e1/projects/${f.projects.a}/test-settings`;
  const automatic = (p: typeof page) =>
    p.getByRole("radio", { name: "Ajouter et exécuter les tests", exact: true });
  const save = (p: typeof page) => p.getByRole("button", { name: "Enregistrer le réglage" });
  async function settings(p: typeof page, projectId = f.projects.a) {
    // Settings is a layer without the rail: Back returns to the screen that opened it.
    const back = p.getByRole("button", { name: "Retour", exact: true });
    const directory = p.getByRole("navigation", { name: "Projets et navigation", exact: true });
    // After a reload on Settings the rail shows until the project loads, then the layer opens:
    // wait for the layer, or the rail would be clicked as it hides.
    if (new URL(p.url()).searchParams.get("area") === "settings") await expect(back).toBeVisible();
    else await expect(back.or(directory)).toBeVisible();
    if (await back.isVisible()) await back.click();
    await selectProject(p, projectId);
    await p.getByRole("link", { name: "Paramètres", exact: true }).click();
    const loaded = responseFor(p, "GET", `/api/e1/projects/${projectId}/test-settings`);
    await p.getByRole("button", { name: "Paramètres du projet", exact: true }).press("Enter");
    expect((await loaded).status()).toBe(200);
  }
  await signIn(page, f.identities.a);
  await settings(page);
  const second = await page.context().newPage();
  const reader = await browser.newContext({ locale: "fr-FR" });
  try {
    await second.goto(WEB);
    await settings(second);
    for (const p of [page, second]) {
      const proposal = p.getByRole("radio", { name: "Proposer les tests", exact: true });
      await expect(proposal).toBeChecked();
      await proposal.press("ArrowRight");
      await expect(automatic(p)).toBeChecked();
    }
    const updated = responseFor(page, "PUT", path);
    await save(page).press("Enter");
    expect((await updated).status()).toBe(200);
    await expect(page.getByText("Réglage enregistré.", { exact: true })).toBeVisible();
    const stale = responseFor(second, "PUT", path);
    await save(second).press("Enter");
    expect((await stale).status()).toBe(409);
    await expect(
      second.getByText("Le réglage a changé. La valeur actuelle a été rechargée."),
    ).toBeVisible();
    await expect(save(second)).toBeDisabled();
    await page.reload();
    await settings(page);
    await expect(automatic(page)).toBeChecked();

    const readPage = await reader.newPage();
    await signIn(readPage, f.identities.b);
    await settings(readPage);
    await expect(
      readPage.getByText("Tests suggérés par la mémoire · Ajouter et exécuter les tests"),
    ).toBeVisible();
    await expect(automatic(readPage)).toHaveCount(0);
    await expect(save(readPage)).toHaveCount(0);
    await settings(readPage, f.projects.b);
    await expect(
      readPage.getByText("Tests suggérés par la mémoire · Proposer les tests"),
    ).toBeVisible();
  } finally {
    await reader.close();
    await second.close();
    const current = await page.request.get(`${WEB}${path}`);
    expect(current.status()).toBe(200);
    const { revision, mode } = ProjectTestSettingsSchema.parse(await current.json());
    if (mode !== "propose") {
      const reset = await page.request.put(`${WEB}${path}`, {
        headers: mutationHeaders,
        data: { mode: "propose", expectedRevision: revision },
      });
      expect(reset.status()).toBe(200);
    }
  }
});

// Settings › Memory (D32 personal memory): learning is off by server setting here, so the section
// says so; each person's switch is their own, a manager's included.
test("Paramètres › Mémoire : une phrase, l’interrupteur au clavier, propre à chaque personne", async ({
  page,
  browser,
}) => {
  const f = fixture();
  const memory = `/api/chat/projects/${f.projects.a}/memory`;
  async function open(p: typeof page) {
    await p.getByRole("link", { name: "Paramètres", exact: true }).click();
    await p.getByRole("button", { name: "Mémoire", exact: true }).click();
    const pane = p.getByRole("region", { name: "Mémoire", exact: true });
    await expect(pane.getByRole("heading", { name: "Mémoire", level: 2 })).toBeFocused();
    return pane;
  }
  await signIn(page, f.identities.a);
  await selectProject(page, f.projects.a);
  const loaded = responseFor(page, "GET", memory);
  const pane = await open(page);
  expect((await loaded).status()).toBe(200);
  await expect(
    pane.getByText(
      "L’apprentissage est activé pour vous. Iris commencera quand l’apprentissage sera activé pour ce projet ; d’ici là, rien de ce que vous écrivez ici n’est lu pour des notes.",
      { exact: true },
    ),
  ).toBeVisible();
  await expect(pane.getByText(/^Aucune note pour l’instant\./)).toBeVisible();
  await expect(pane.getByRole("button", { name: "Oublier toutes les notes" })).toHaveCount(0);
  const toggle = pane.getByRole("switch", { name: "Apprendre de mes messages", exact: true });
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  const manager = await browser.newContext({ locale: "fr-FR" });
  try {
    for (const [on, word] of [
      [false, "L’apprentissage est coupé."],
      [true, "L’apprentissage est activé."],
    ] as const) {
      const sent = responseFor(page, "PUT", memory);
      await toggle.press("Space");
      expect((await sent).status()).toBe(200);
      await expect(pane.getByRole("status")).toHaveText(word);
      await expect(toggle).toHaveAttribute("aria-checked", String(on));
      await expect(toggle).toBeFocused();
      // Turned off, it stays a's own: someone who manages the project still has theirs on.
      if (!on) {
        const other = await manager.newPage();
        await signIn(other, f.identities.accessOnly);
        await selectProject(other, f.projects.a);
        const theirs = await open(other);
        await expect(
          theirs.getByRole("switch", { name: "Apprendre de mes messages", exact: true }),
        ).toHaveAttribute("aria-checked", "true");
      }
    }
  } finally {
    await manager.close();
  }

  // Forget all asks first (re-review of ec060434). The read answers one note, so the button shows
  // (a real note needs a live budget binding, whose caps would reach the fixture's other projects);
  // the delete itself goes to the real route.
  const at = new Date().toISOString();
  const seeded = {
    id: randomUUID(),
    text: "Préfère des réponses courtes.",
    createdAt: at,
    updatedAt: at,
    source: {
      messageId: randomUUID(),
      conversationId: randomUUID(),
      sequence: 1,
      text: "Réponds court, s’il te plaît.",
      createdAt: at,
    },
  };
  let notes = [seeded];
  await page.route(`**${memory}`, (route) =>
    route.request().method() === "GET"
      ? route.fulfill({ json: { enabled: true, learning: false, notes } })
      : route.fallback(),
  );
  const deletes: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "DELETE") deletes.push(new URL(request.url()).pathname);
  });
  const reopen = async () => {
    await page.getByRole("button", { name: "Retour", exact: true }).click();
    const shown = await open(page);
    await expect(shown.getByText(seeded.text, { exact: true })).toBeVisible();
    return shown;
  };
  try {
    let shown = await reopen();
    const forgetAll = shown.getByRole("button", { name: "Oublier toutes les notes", exact: true });
    const question = shown.getByText(/^Oublier votre note \?/);
    // The button only asks; Keep and Esc keep the note.
    await forgetAll.click();
    await expect(question).toBeVisible();
    await expect(forgetAll).toHaveAttribute("aria-expanded", "true");
    await shown.getByRole("button", { name: "Garder mes notes", exact: true }).click();
    await expect(question).toHaveCount(0);
    await expect(forgetAll).toBeFocused();
    await forgetAll.press("Enter");
    await expect(question).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(question).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Paramètres", level: 1 })).toBeVisible();
    await expect(shown.getByText(seeded.text, { exact: true })).toBeVisible();
    expect(deletes).toEqual([]);
    // The answer deletes, once, through the real route.
    shown = await reopen();
    await shown.getByRole("button", { name: "Oublier toutes les notes", exact: true }).click();
    notes = [];
    const forgot = responseFor(page, "DELETE", `${memory}/notes`);
    await shown.getByRole("button", { name: "Tout oublier", exact: true }).click();
    expect((await forgot).status()).toBe(204);
    expect(deletes).toEqual([`${memory}/notes`]);
    await expect(shown.getByText(/^Aucune note pour l’instant\./)).toBeVisible();
  } finally {
    await page.unroute(`**${memory}`);
  }
});

test("demande directe sans atelier : audience exacte, confirmation distincte, lecteur du projet", async ({
  page,
  browser,
}) => {
  const f = await openAs(page, "c");
  await expect(
    page.getByRole("button", { name: "Préparer une modification en privé", exact: true }),
  ).toHaveCount(0);
  const preview = await prepareDirect(page, f.projects.a, "Direct sans atelier");
  const region = page.getByRole("region", { name: "Aperçu de soumission au projet", exact: true });
  await region.getByText("Version et empreinte du contenu exact", { exact: true }).click();
  expect(await region.getByLabel("Canonical JSON de soumission intégral").textContent()).toBe(
    preview.canonicalJson,
  );
  expect((await page.request.get(`${base(f.projects.a)}/requests`)).status()).toBe(200);
  const r = await confirmAndTransmit(page, f.projects.a, preview);
  expect(r.target.kind).toBe("unqualified");
  const reader = await browser.newContext({ locale: "fr-FR" });
  try {
    const p = await reader.newPage();
    await openAs(p, "e");
    const navigation = p.getByRole("navigation", { name: "Projets et navigation", exact: true });
    await expect(navigation.getByRole("link", { name: "Travail", exact: true })).toBeVisible();
    await expect(
      p.getByRole("button", { name: "Préparer une modification en privé", exact: true }),
    ).toHaveCount(0);
    await chooseRequest(p, r.title);
    await expect(p.getByRole("button", { name: "Nouvelle demande", exact: true })).toHaveCount(0);
    // UI-FLOW U2: a reader reads the plan; there is no editor to open.
    for (const name of ["Enregistrer le plan", "Modifier le plan", "Écrire le plan"])
      await expect(view(p).getByRole("button", { name, exact: true })).toHaveCount(0);
    expect(
      (
        await p.request.post(`${base(f.projects.a)}/submission-previews`, {
          headers: { origin: WEB, "x-crewmunk-csrf": "1" },
          data: {
            requestKey: randomUUID(),
            source: {
              kind: "direct",
              title: "Refus lecteur",
              objective: "Non",
              result: "Non",
              criteria: ["Non"],
              impacts: "",
              target: { kind: "unqualified" },
            },
          },
        })
      ).status(),
    ).toBe(403);
  } finally {
    await reader.close();
  }
});

test("révision optimiste : vrai409, saisie conservée, rebase explicite et historique", async ({
  page,
}) => {
  const f = await openAs(page, "c");
  const r = await createDirect(page, f.projects.a, "Conflit examiné");
  const second = await page.context().newPage();
  try {
    await second.goto(WEB as string);
    await selectProject(second, f.projects.a);
    await openRequests(second, f.projects.a);
    await chooseRequest(second, r.title);
    for (const p of [page, second]) {
      await openRequestDetails(view(p));
      await view(p).getByText("Modifier la demande", { exact: true }).click();
    }
    await privateFill(
      view(page).getByRole("textbox", { name: "Titre de la demande", exact: true }),
      "Version du premier onglet",
    );
    let saved = responseFor(
      page,
      "PUT",
      `/api/e3/projects/${f.projects.a}/requests/${r.id}/revision`,
    );
    await view(page).getByRole("button", { name: "Enregistrer la demande", exact: true }).click();
    expect((await saved).status()).toBe(200);
    const input = view(second).getByRole("textbox", { name: "Titre de la demande", exact: true });
    await privateFill(input, "Saisie du second onglet conservée");
    saved = responseFor(
      second,
      "PUT",
      `/api/e3/projects/${f.projects.a}/requests/${r.id}/revision`,
    );
    await view(second).getByRole("button", { name: "Enregistrer la demande", exact: true }).click();
    expect((await saved).status()).toBe(409);
    await expect(input).toHaveValue("Saisie du second onglet conservée");
    await view(second)
      .getByRole("button", { name: "Actualiser cette demande", exact: true })
      .click();
    await expect(
      view(second).getByRole("button", {
        name: "Reprendre sur la version serveur en conservant ma saisie",
        exact: true,
      }),
    ).toBeVisible();
    await view(second)
      .getByRole("button", {
        name: "Reprendre sur la version serveur en conservant ma saisie",
        exact: true,
      })
      .click();
    await expect(input).toHaveValue("Saisie du second onglet conservée");
    saved = responseFor(
      second,
      "PUT",
      `/api/e3/projects/${f.projects.a}/requests/${r.id}/revision`,
    );
    await view(second).getByRole("button", { name: "Enregistrer la demande", exact: true }).click();
    expect((await saved).status()).toBe(200);
    await openRequestDetails(view(second));
    await view(second).getByText("Historique", { exact: true }).click();
    await view(second).getByRole("button", { name: "Examiner la révision 1", exact: true }).click();
    await expect(
      view(second).getByRole("region", { name: "Version historique examinée" }),
    ).toBeVisible();
  } finally {
    await second.close();
  }
});

test("triage concurrent : le brouillon exige une reprise explicite et conserve les champs distants", async ({
  page,
}) => {
  const f = await openAs(page, "a");
  const projectId = f.projects.a;
  const request = await createDirect(page, projectId, "Triage concurrent");
  const triagePath = `/api/e3/projects/${projectId}/requests/${request.id}/triage`;
  const second = await page.context().newPage();
  try {
    await second.goto(WEB);
    await selectProject(second, projectId);
    await openRequests(second, projectId);
    await chooseRequest(second, request.title);
    for (const p of [page, second]) {
      await openRequestDetails(view(p));
      await view(p).getByText("Qualification", { exact: true }).click();
    }

    const priority = view(second).getByRole("spinbutton", { name: /^Priorité/ });
    const save = (p: typeof page) =>
      view(p).getByRole("button", { name: "Enregistrer le triage", exact: true });
    await privateFill(priority, "4");
    await view(page).getByRole("combobox", { name: "Risque", exact: true }).selectOption("medium");
    const updated = responseFor(page, "PUT", triagePath);
    await save(page).click();
    const latest = E3RequestResponseSchema.parse(await (await updated).json()).request;

    const stale = responseFor(second, "PUT", triagePath);
    await save(second).click();
    const refused = await stale;
    expect(refused.status()).toBe(409);
    expect(E3TriageBodySchema.parse(refused.request().postDataJSON()).expectedVersion).toBe(
      request.version,
    );
    await view(second).getByRole("button", { name: "Actualiser cette demande" }).click();
    const rebase = view(second).getByRole("button", {
      name: "Reprendre le triage sur la version actuelle",
      exact: true,
    });
    await expect(rebase).toBeVisible();
    await expect(save(second)).toBeDisabled();
    await expect(priority).toHaveValue("4");
    await expect(view(second).getByRole("combobox", { name: "Risque", exact: true })).toHaveValue(
      "medium",
    );
    await rebase.focus();
    await rebase.press("Enter");
    await expect(view(second).getByRole("combobox", { name: "Canal", exact: true })).toBeFocused();
    const rebased = responseFor(second, "PUT", triagePath);
    await save(second).focus();
    await save(second).press("Enter");
    const saved = await rebased;
    expect(saved.status()).toBe(200);
    expect(E3TriageBodySchema.parse(saved.request().postDataJSON())).toMatchObject({
      expectedVersion: latest.version,
      risk: "medium",
      priority: 4,
    });
  } finally {
    await second.close();
  }
});

test("F08 : atelier privé facultatif vers nouvelle audience, sans historique caché ni reload initial", async ({
  page,
  browser,
}) => {
  const f = fixture();
  await signIn(page, f.identities.a);
  await selectProject(page, f.projects.a);
  await workshop(page);
  const c = await createTopic(page, f.projects.a, "Modification à partager explicitement");
  const C = `/api/e2/projects/${f.projects.a}/conversations/${c.id}`;
  for (const text of ["PUBLIC_ELEMENT_CHOISI", "PUBLIC_ELEMENT_NON_CHOISI"]) {
    await privateFill(
      page.getByRole("textbox", { name: "Message à enregistrer", exact: true }),
      text,
    );
    const pending = responseFor(page, "POST", `${C}/messages`);
    await page.getByRole("button", { name: "Enregistrer le message", exact: true }).click();
    expect((await pending).status()).toBe(201);
  }
  await editWorkshopDraft(page);
  await privateFill(
    page.getByRole("textbox", { name: "Modification souhaitée", exact: true }),
    "Modifier le champ décrit",
  );
  await privateFill(
    page.getByRole("textbox", { name: "Résultat attendu", exact: true }),
    "Un besoin partagé explicitement",
  );
  await page.getByRole("button", { name: "Ajouter un critère", exact: true }).click();
  await privateFill(page.getByLabel("Critère 1", { exact: true }), "Copie figée minimale");
  let pending = responseFor(page, "PUT", `${C}/draft`);
  await page.getByRole("button", { name: "Enregistrer le brouillon", exact: true }).click();
  expect((await pending).status()).toBe(200);
  const local = ConversationResponseSchema.parse(
    await (await page.request.get(`${WEB}${C}`)).json(),
  );
  const chosen = local.messages.find((m) => m.text === "PUBLIC_ELEMENT_CHOISI");
  if (!chosen) throw new Error("Message sélectionnable absent.");
  await page
    .getByRole("checkbox", { name: "Inclure le titre enregistré du sujet", exact: true })
    .check();
  const share = page.getByRole("group", { name: "Choix pour le paquet privé", exact: true });
  await share
    .getByRole("checkbox", {
      name: `Votre message ${chosen.sequence} : PUBLIC_ELEMENT_CHOISI`,
      exact: true,
    })
    .check();
  pending = responseFor(page, "POST", `${C}/previews/share`);
  await page.getByRole("button", { name: "Préparer le paquet privé pour E3", exact: true }).click();
  const packet = PreviewResponseSchema.parse(await (await pending).json()).preview;
  pending = responseFor(page, "POST", `${C}/previews/${packet.id}/confirm`);
  await page.getByRole("button", { name: "Confirmer ce paquet privé", exact: true }).click();
  expect((await pending).status()).toBe(200);
  pending = responseFor(page, "POST", `/api/e3/projects/${f.projects.a}/submission-previews`);
  await page
    .getByRole("button", { name: "Examiner la transmission au projet", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Transmettre depuis l’atelier privé", exact: true }),
  ).toBeVisible();
  await page
    .getByRole("region", { name: "Nouvelle demande", exact: true })
    .getByRole("button", { name: "Préparer l’aperçu de soumission", exact: true })
    .click();
  const received = await pending;
  expect(received.status()).toBe(201);
  const preview = E3SubmissionPreviewResponseSchema.parse(await received.json()).preview;
  const payload = JSON.parse(preview.canonicalJson);
  expect(payload.title).toBe(c.title);
  expect(payload.packet.messages.map((m: { text: string }) => m.text)).toEqual([
    "PUBLIC_ELEMENT_CHOISI",
  ]);
  expect(preview.canonicalJson.includes("PUBLIC_ELEMENT_NON_CHOISI")).toBe(false);
  await expect(page.getByRole("region", { name: "Aperçu de soumission au projet" })).toBeVisible();
  const r = await confirmAndTransmit(page, f.projects.a, preview);
  const reader = await browser.newContext({ locale: "fr-FR" });
  try {
    const p = await reader.newPage();
    await openAs(p, "b");
    expect((await p.request.get(`${WEB}${C}`)).status()).toBe(404);
    await chooseRequest(p, r.title);
    await openRequestDetails(view(p));
    await view(p).getByText("Éléments joints", { exact: true }).click();
    await expect(view(p).getByText("PUBLIC_ELEMENT_CHOISI", { exact: true })).toBeVisible();
    await expect(view(p).getByText("PUBLIC_ELEMENT_NON_CHOISI", { exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "Se déconnecter", exact: true }).click();
    const refresh = responseFor(p, "GET", `/api/e3/projects/${f.projects.a}/requests/${r.id}`);
    await view(p).getByRole("button", { name: "Actualiser cette demande", exact: true }).click();
    expect((await refresh).status()).toBe(200);
    await expect(view(p).getByText("PUBLIC_ELEMENT_CHOISI", { exact: true })).toBeVisible();
  } finally {
    await reader.close();
  }
});

test("plan lié : nouvelle version remappe seulement les arêtes locales et conserve l’ancienne", async ({
  page,
}) => {
  const f = await openAs(page, "a");
  let r = await createDirect(page, f.projects.a, "Plan avec dépendance locale");
  r = await planThroughUi(page, f.projects.a, r, { secondTask: true });
  const article = view(page);
  // UI-FLOW U2: a saved plan reads first; each change opens the editor again.
  const modify = article.getByRole("button", { name: "Modifier le plan", exact: true });
  const save = article.getByRole("button", { name: "Enregistrer le plan", exact: true });
  // E10: the register is read when its section opens, not with the editor (counted from here).
  const conventionsPath = `/api/e6/projects/${f.projects.a}/conventions`;
  const referencesPath = `/api/e6/projects/${f.projects.a}/references`;
  const registerPaths = [conventionsPath, referencesPath];
  const registerReads: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (registerPaths.includes(pathname)) registerReads.push(pathname);
  });
  await modify.click();
  await expect(save).toBeDisabled();
  await expect(article.getByText("Aucun changement à enregistrer.", { exact: true })).toBeVisible();
  expect(registerReads).toEqual([]);
  // E10 lot 2c: the decisions and conventions open beside the plan; Enter there searches and
  // neither changes nor saves the plan. Lot 3: then the request's title suggests decisions.
  const references = article.locator("details.plan-references");
  const conventions = responseFor(page, "GET", conventionsPath);
  const suggested = responseFor(page, "GET", referencesPath);
  await references.locator(":scope > summary").click();
  expect((await conventions).status()).toBe(200);
  const suggestion = await suggested;
  expect(suggestion.status()).toBe(200);
  expect(new URL(suggestion.url()).searchParams.get("q")).toBe(
    "plan or avec or dépendance or locale",
  );
  expect(registerReads).toEqual(registerPaths);
  // Nothing close: no suggestion section.
  await expect(references.getByText("Décisions proches de cette demande")).toHaveCount(0);
  await expect(
    references.getByText("Aucune convention n’est en vigueur dans ce projet.", { exact: true }),
  ).toBeVisible();
  const words = references.getByRole("searchbox", { name: "Mots à chercher", exact: true });
  await words.fill("l’archivage");
  const found = responseFor(page, "GET", `/api/e6/projects/${f.projects.a}/references`);
  await words.press("Enter");
  const search = await found;
  expect(search.status()).toBe(200);
  expect(new URL(search.url()).searchParams.get("q")).toBe("l’archivage");
  await expect(
    references.getByText("Aucune décision acceptée ne parle de « l’archivage ».", { exact: true }),
  ).toBeVisible();
  await expect(save).toBeDisabled();
  await article.getByText("Ajouter une dépendance à la tâche 2", { exact: true }).click();
  const dep = article
    .locator("details")
    .filter({ has: page.getByText("Ajouter une dépendance à la tâche 2", { exact: true }) });
  await dep.getByRole("combobox", { name: /^Tâche requise/ }).selectOption("verification-locale");
  await dep.getByRole("button", { name: "Ajouter la dépendance", exact: true }).click();
  let pending = responseFor(page, "PUT", `/api/e3/projects/${f.projects.a}/requests/${r.id}/plan`);
  await save.click();
  r = E3RequestResponseSchema.parse(await (await pending).json()).request;
  expect(r.plan?.revision).toBe(2);
  expect(r.plan?.payload.tasks[1]?.dependencies[0]?.planRevision).toBe(2);
  await modify.click();
  await privateFill(
    article.getByRole("textbox", { name: "Titre de la tâche 1", exact: true }),
    "Première tâche réexaminée",
  );
  pending = responseFor(page, "PUT", `/api/e3/projects/${f.projects.a}/requests/${r.id}/plan`);
  await save.click();
  r = E3RequestResponseSchema.parse(await (await pending).json()).request;
  expect(r.plan?.revision).toBe(3);
  expect(r.plan?.payload.tasks[1]?.dependencies[0]?.planRevision).toBe(3);
  await openRequestDetails(article);
  await article.getByText("Historique", { exact: true }).click();
  await article.getByRole("button", { name: "Examiner le plan 2", exact: true }).click();
  await expect(article.getByRole("region", { name: "Version historique examinée" })).toBeVisible();
});

test("décision retenue : une décision acceptée devient un contrôle de tâche, sans run", async ({
  page,
  browser,
}) => {
  const f = await openAs(page, "a");
  const project = f.projects.a;
  const e3 = base(project);
  const context = readE3Context(process.env.CREWMUNK_E3_CONTEXT_PATH);
  if (!context.stateRoot.includes("crewmunk-e3-recipe-"))
    throw new Error("Recette QA jetable requise.");
  const { pool } = createDatabase(context.databaseUrl);
  // b reviews and c accepts the architecture decision; both rights are lent for this test only.
  const lent = (
    await pool.query(
      `INSERT INTO project_capabilities(project_id,user_id,capability)
       VALUES($1,$2,'project.review_document'),($1,$3,'project.accept_document')
       ON CONFLICT DO NOTHING RETURNING user_id,capability`,
      [project, f.identities.b.id, f.identities.c.id],
    )
  ).rows;
  const reviewer = await browser.newContext({ locale: "fr-FR" });
  const acceptor = await browser.newContext({ locale: "fr-FR" });
  let decision: E3RequestDto | undefined;
  const send = async (p: Page, method: string, url: string, data?: object) => {
    const response = await p.request.fetch(url, { method, data, headers: mutationHeaders });
    expect(response.status(), await response.text()).toBeLessThan(300);
    return response.json();
  };
  try {
    const b = await reviewer.newPage();
    const c = await acceptor.newPage();
    await signIn(b, f.identities.b);
    await signIn(c, f.identities.c);
    // The accepted decision, through the API: an architecture request, its plan and its ADR.
    const { preview } = await send(page, "POST", `${e3}/submission-previews`, {
      requestKey: randomUUID(),
      source: {
        kind: "direct",
        title: "Barre d’outils en haut de l’écran",
        objective: "Consigner une décision d’architecture",
        result: "Décision acceptée",
        criteria: ["Décision argumentée"],
        impacts: "",
        target: { kind: "unqualified" },
      },
    });
    await send(page, "POST", `${e3}/submission-previews/${preview.id}/confirm`, {
      sha256: preview.sha256,
    });
    const created = (
      await send(page, "POST", `${e3}/requests`, {
        requestKey: randomUUID(),
        previewId: preview.id,
        sha256: preview.sha256,
      })
    ).request;
    const triaged = (
      await send(page, "PUT", `${e3}/requests/${created.id}/triage`, {
        requestKey: randomUUID(),
        expectedVersion: created.version,
        channel: "architecture",
        risk: "low",
        priority: 0,
      })
    ).request;
    decision = E3RequestResponseSchema.parse(
      await send(page, "PUT", `${e3}/requests/${created.id}/plan`, {
        requestKey: randomUUID(),
        expectedVersion: triaged.version,
        plan: {
          format: "e3-plan-v1",
          tasks: [
            {
              key: "adr",
              title: "Rédiger la décision",
              deliverable: "Note d’architecture",
              criteria: ["Décision argumentée"],
              dependencies: [],
            },
          ],
        },
      }),
    ).request;
    const url = `${WEB}/api/e6/projects/${project}/requests/${created.id}/document`;
    let current = await send(page, "GET", url);
    const step = async (p: Page, data: object) => {
      current = await send(p, "POST", url, {
        requestKey: randomUUID(),
        expectedVersion: current.version,
        expectedRequestVersion: current.requestVersion,
        ...data,
      });
    };
    await step(page, {
      kind: "draft",
      text: "La barre d’outils reste en haut de l’écran, sur ordinateur comme sur mobile.",
      architecture: {
        kind: "adr",
        task: { requestId: created.id, planRevision: 1, taskKey: "adr" },
        code: { commitSha: "b".repeat(40), path: "apps/web/src/main.tsx" },
      },
    });
    await step(page, {
      kind: "mandate",
      reviewerId: f.identities.b.id,
      acceptorId: f.identities.c.id,
    });
    const observed = () => ({ sha256: current.draft.sha256, basis: current.basis });
    await step(b, { kind: "review", outcome: "approved", note: "", ...observed() });
    await step(c, { kind: "accept", ...observed() });
    expect(current.status).toBe("accepted");
    const accepted = { draftVersion: current.draft.version, sha256: current.draft.sha256 };

    // The team writes a plan; the request's title finds the decision, which a task retains.
    let r = await createDirect(page, project, "Déplacer la barre d’outils");
    r = await planThroughUi(page, project, r);
    const article = view(page);
    await article.getByRole("button", { name: "Modifier le plan", exact: true }).click();
    const references = article.locator("details.plan-references");
    const suggested = responseFor(page, "GET", `/api/e6/projects/${project}/references`);
    await references.locator(":scope > summary").click();
    expect(new URL((await suggested).url()).searchParams.get("q")).toBe(
      "déplacer or barre or outils",
    );
    await expect(
      references.getByText("1 décision acceptée partage des mots avec le titre de cette demande.", {
        exact: true,
      }),
    ).toBeVisible();
    const retain = references.getByRole("button", {
      name: "Retenir « Barre d’outils en haut de l’écran » comme contrôle de la tâche choisie",
      exact: true,
    });
    await retain.click();
    await expect(retain).toBeDisabled();
    await expect(retain).toHaveText("Déjà retenue");
    const checks = article.getByRole("group", {
      name: "Décisions retenues par la tâche 1",
      exact: true,
    });
    const check = checks.getByRole("textbox", { name: "Contrôle 1", exact: true });
    await expect(check).toHaveValue(
      "La livraison respecte la décision « Barre d’outils en haut de l’écran ».",
    );
    await expect(
      checks.getByRole("link", { name: "Barre d’outils en haut de l’écran", exact: true }),
    ).toHaveAttribute("target", "_blank");
    await privateFill(check, "La barre reste en haut sur mobile");
    // Lot 3 box 2: the task also lets the agent add checks on its own, within limits; the plan
    // records the project's test setting, read when the section opens and again at save.
    const settingsPath = `/api/e1/projects/${project}/test-settings`;
    const opened = responseFor(page, "GET", settingsPath);
    await article.getByText("Vérifications supplémentaires de la tâche 1", { exact: true }).click();
    const setting = await (await opened).json();
    await article
      .getByRole("checkbox", { name: "Autoriser l’agent à ajouter des vérifications à la tâche 1" })
      .check();
    await expect(
      article.getByRole("checkbox", { name: "tests unitaires", exact: true }),
    ).toBeDisabled();
    await article.getByRole("checkbox", { name: "accessibilité", exact: true }).check();
    await article
      .getByRole("spinbutton", { name: "Nombre maximal de vérifications de la tâche 1" })
      .fill("2");
    // A cost in cents saves (it binds in cents, PR 23 review).
    await article
      .getByRole("spinbutton", { name: "Coût maximal total de la tâche 1, en euros" })
      .fill("1.5");
    const reread = responseFor(page, "GET", settingsPath);
    const pending = responseFor(page, "PUT", `/api/e3/projects/${project}/requests/${r.id}/plan`);
    await article.getByRole("button", { name: "Enregistrer le plan", exact: true }).click();
    expect((await reread).status()).toBe(200);
    r = E3RequestResponseSchema.parse(await (await pending).json()).request;
    expect(r.plan?.revision).toBe(2);
    expect(r.plan?.payload.tasks[0]?.references).toEqual([
      { requestId: created.id, ...accepted, check: "La barre reste en haut sur mobile" },
    ]);
    expect(r.plan?.payload.tasks[0]?.extraChecks).toEqual({
      families: ["unit", "accessibility"],
      maxChecks: 2,
      maxMinutes: 15,
      maxCostEur: 1.5,
    });
    expect(r.plan?.payload.testSettings).toEqual({
      mode: setting.mode,
      revision: setting.revision,
    });
    // The saved plan reads them, and so does the plan card the approver decides on.
    for (const shown of [
      article.getByRole("region", { name: "Plan", exact: true }),
      article.getByRole("list", { name: "Tâches du plan", exact: true }),
    ]) {
      await expect(
        shown.getByText("Contrôle : La barre reste en haut sur mobile", { exact: true }),
      ).toBeVisible();
      await expect(
        shown.getByText(
          /^Vérifications supplémentaires autorisées : tests unitaires et accessibilité · 2 au plus/,
        ),
      ).toBeVisible();
    }
    await expect(
      article
        .getByRole("region", { name: "Plan", exact: true })
        .getByText(/^Réglage des tests lors du plan : /),
    ).toBeVisible();
    // A retained check is part of the plan the usual circuit approves: it starts no run.
    const runs = await pool.query("SELECT 1 FROM workflow_runs WHERE request_id=$1", [r.id]);
    expect(runs.rowCount).toBe(0);
  } finally {
    // The decision leaves the project's queues: no later test meets it.
    if (decision)
      await send(page, "POST", `${e3}/requests/${decision.id}/cancel`, {
        requestKey: randomUUID(),
        expectedVersion: (await detail(page, project, decision.id)).version,
      });
    for (const row of lent)
      await pool.query(
        "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability=$3",
        [project, row.user_id, row.capability],
      );
    await Promise.all([reviewer.close(), acceptor.close()]);
    await pool.end();
  }
});

test("questions bornées, décision B indépendante, vraie file et reçu simulé, détail mobile/clavier", async ({
  page,
  browser,
}) => {
  const f = await openAs(page, "a");
  let r = await createDirect(page, f.projects.a, "Questions par tâche et recette réelle");
  // D16: c, a manager who does not write the plan, sets its rule.
  r = await ruleByAnotherManager(page, browser, f.projects.a, r, f.identities.b.id);
  r = await planThroughUi(page, f.projects.a, r, { secondTask: true });
  // S6: questions and the plan vote are Review; admissions and runs are Work.
  await toArea(page, "review");
  const article = view(page);
  await article.getByText("Poser une question", { exact: true }).click();
  const form = article
    .locator("details")
    .filter({ has: page.getByText("Poser une question", { exact: true }) });
  await privateFill(
    form.getByRole("textbox", { name: "Question", exact: true }),
    "Confirmer le premier livrable",
  );
  await form
    .getByRole("combobox", { name: /^Destinataire habilité/ })
    .selectOption(f.identities.b.id);
  await form.getByRole("checkbox", { name: "Vérifier la recette locale", exact: true }).check();
  let pending = responseFor(
    page,
    "POST",
    `/api/e3/projects/${f.projects.a}/requests/${r.id}/questions`,
  );
  await form.getByRole("button", { name: "Enregistrer la question", exact: true }).click();
  expect((await pending).status()).toBe(201);
  // a wrote the plan and the rule names b: a sees no vote, only who decides (S5).
  await expect(article.getByRole("button", { name: "Approuver le plan", exact: true })).toHaveCount(
    0,
  );
  const other = await browser.newContext({ locale: "fr-FR" });
  try {
    const p = await other.newPage();
    await openAs(p, "b");
    await chooseRequest(p, r.title);
    await toArea(p, "review");
    await expect(
      view(p).getByRole("button", { name: "Approuver le plan", exact: true }),
    ).toBeEnabled();
    pending = responseFor(p, "POST", `/api/e3/projects/${f.projects.a}/requests/${r.id}/decisions`);
    await view(p).getByRole("button", { name: "Approuver le plan", exact: true }).click();
    expect((await pending).status()).toBe(201);
    pending = responseFor(page, "GET", `/api/e3/projects/${f.projects.a}/requests/${r.id}`);
    await article.getByRole("button", { name: "Actualiser cette demande", exact: true }).click();
    expect((await pending).status()).toBe(200);
    await toArea(page, "work");
    // TASK-KANBAN K2: the board files each task as the server reads it for this reader; the
    // question holds the second task, with one short line.
    const tasks = page.getByRole("navigation", { name: "Tâches du projet", exact: true });
    await expect(
      tasks
        .getByRole("region", { name: "À lancer", exact: true })
        .getByRole("button", { name: `Tâche 1 ${r.title}`, exact: true }),
    ).toBeVisible();
    await expect(
      tasks.getByRole("region", { name: "Bloquées", exact: true }).getByRole("button", {
        name: `Vérifier la recette locale ${r.title} Attend une réponse`,
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      article.getByRole("button", {
        name: "Lancer « Vérifier la recette locale »",
        exact: true,
      }),
    ).toBeDisabled();
    const admit = article.getByRole("button", { name: "Lancer « Tâche 1 »", exact: true });
    await expect(admit).toBeEnabled();
    const observer = await terminalObserver();
    try {
      pending = responseFor(
        page,
        "POST",
        `/api/e3/projects/${f.projects.a}/requests/${r.id}/tasks/task-1/runs`,
      );
      await admit.click();
      const response = await pending;
      expect(response.status()).toBe(202);
      const admitted = E3AdmitResponseSchema.parse(await response.json());
      expect(await observer.committed(admitted.run.id)).toBe("simulated");
      pending = responseFor(page, "GET", `/api/e3/projects/${f.projects.a}/requests/${r.id}`);
      await article.getByRole("button", { name: "Actualiser cette demande", exact: true }).click();
      expect((await pending).status()).toBe(200);
      // S6: the run card says it ran as a simulation; its receipt waits behind Details.
      const simulated = article
        .locator("section.work-card")
        .filter({ hasText: "a été simulée en local, sans appel externe." });
      await simulated.getByText("Détails", { exact: true }).click();
      await expect(
        article.getByRole("region", { name: "Reçu de simulation", exact: true }),
      ).toBeVisible();
      await expect(article.getByText("Appels externes : 0", { exact: true })).toBeVisible();
    } finally {
      await observer.close();
    }
    await privateFill(
      view(p).getByRole("textbox", { name: "Votre réponse", exact: true }),
      "Premier livrable clarifié",
    );
    pending = responseFor(
      p,
      "POST",
      `/api/e3/projects/${f.projects.a}/requests/${r.id}/questions/${(await detail(p, f.projects.a, r.id)).questions[0]?.id}/answers`,
    );
    await view(p).getByRole("button", { name: "Répondre à la question", exact: true }).click();
    // A's real admission advanced the request version after B's decision.
    expect((await pending).status()).toBe(409);
    pending = responseFor(p, "GET", `/api/e3/projects/${f.projects.a}/requests/${r.id}`);
    await view(p).getByRole("button", { name: "Actualiser cette demande", exact: true }).click();
    expect((await pending).status()).toBe(200);
    await privateFill(
      view(p).getByRole("textbox", { name: "Votre réponse", exact: true }),
      "Premier livrable clarifié",
    );
    pending = responseFor(
      p,
      "POST",
      `/api/e3/projects/${f.projects.a}/requests/${r.id}/questions/${(await detail(p, f.projects.a, r.id)).questions[0]?.id}/answers`,
    );
    await view(p).getByRole("button", { name: "Répondre à la question", exact: true }).click();
    expect((await pending).status()).toBe(201);
    await page.setViewportSize({ width: 375, height: 812 });
    await article.getByRole("button", { name: "Actualiser cette demande", exact: true }).focus();
    pending = responseFor(page, "GET", `/api/e3/projects/${f.projects.a}/requests/${r.id}`);
    await page.keyboard.press("Enter");
    expect((await pending).status()).toBe(200);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await expect(
      article.getByRole("button", {
        name: "Lancer « Vérifier la recette locale »",
        exact: true,
      }),
    ).toBeEnabled();
  } finally {
    await other.close();
  }
});

test("retour200 retenu puis changement de projet : aucune ancienne fiche réaffichée", async ({
  page,
}) => {
  const f = await openAs(page, "b");
  const r = await createDirect(page, f.projects.a, "Fiche à purger au changement");
  const held = await heldResponse(page, `**/api/e3/projects/${f.projects.a}/requests/${r.id}`);
  try {
    await view(page).getByRole("button", { name: "Actualiser cette demande", exact: true }).click();
    expect(await held.ready).toBe(200);
    await selectProject(page, f.projects.b);
    held.release();
    await held.done;
    await committedFrame(page);
    await expect(
      page.getByRole("article", { name: "Fiche de la demande", exact: true }),
    ).toHaveCount(0);
  } finally {
    await held.close();
  }
});

test("vrai401 serveur puis corps proxy malformé : purge session et fiche", async ({ page }) => {
  const f = await openAs(page, "c");
  const r = await createDirect(page, f.projects.a, "Fiche avant session retirée");
  expect(
    (
      await page.request.post(`${WEB}/api/e1/logout`, {
        headers: { origin: WEB, "x-crewmunk-csrf": "1" },
        data: {},
      })
    ).status(),
  ).toBe(200);
  const held = await heldResponse(
    page,
    `**/api/e3/projects/${f.projects.a}/requests/${r.id}`,
    true,
  );
  try {
    await view(page).getByRole("button", { name: "Actualiser cette demande", exact: true }).click();
    expect(await held.ready).toBe(401);
    held.release();
    await held.done;
    await expect(page.getByRole("button", { name: "Se connecter", exact: true })).toBeVisible();
    await expect(view(page)).toHaveCount(0);
  } finally {
    await held.close();
  }
});

test("rôles cumulables distincts des droits : lecteur nommé produit reste sans soumission", async ({
  page,
  browser,
}) => {
  const f = await openAs(page, "a");
  const config = E3ConfigResponseSchema.parse(
    await (await page.request.get(`${base(f.projects.a)}/config`)).json(),
  );
  const before = E3RolesResponseSchema.parse(
    await (await page.request.get(`${base(f.projects.a)}/roles`)).json(),
  );
  const member = before.assignments.find((m) => m.user.id === f.identities.e.id);
  const role = config.roles.find((r) => r.id === "product");
  if (!member || !role)
    throw new Error("Préconditions du membre lecteur et rôle produit absentes.");
  // D37: with formal approval roles on (this project), the role panel is in People & access.
  await page.getByRole("link", { name: "Paramètres", exact: true }).click();
  await page.getByText("Rôles, droits et personnes du projet", { exact: true }).click();
  const row = page
    .locator("li")
    .filter({ has: page.getByRole("heading", { name: member.user.name, exact: true, level: 4 }) });
  const pending = responseFor(
    page,
    "PUT",
    `/api/e3/projects/${f.projects.a}/roles/${member.user.id}/product`,
  );
  await row.getByRole("checkbox", { name: role.label, exact: true }).click();
  const response = await pending;
  expect(response.status()).toBe(200);
  await expect(row.getByRole("checkbox", { name: role.label, exact: true })).toBeChecked();
  expect(await response.json()).toEqual({ changed: true });
  const after = E3RolesResponseSchema.parse(
    await (await page.request.get(`${base(f.projects.a)}/roles`)).json(),
  ).assignments.find((m) => m.user.id === member.user.id);
  expect(after?.roles).toContain("product");
  expect(after?.capabilities).toEqual(member.capabilities);
  const reader = await browser.newContext({ locale: "fr-FR" });
  try {
    const p = await reader.newPage();
    await openAs(p, "e");
    await expect(p.getByRole("button", { name: "Nouvelle demande", exact: true })).toHaveCount(0);
    const current = E3ConfigResponseSchema.parse(
      await (await p.request.get(`${base(f.projects.a)}/config`)).json(),
    );
    expect(current.capabilities.current).not.toContain("project.submit_requests");
  } finally {
    await reader.close();
  }
});

test("F08 handoff tardif pendant le premier config200 retenu relance le chargement sans reload manuel", async ({
  page,
}) => {
  const f = fixture();
  await signIn(page, f.identities.a);
  // S6: the request list opens with the project, so its first config read is the one held.
  const path = `/api/e3/projects/${f.projects.a}/config`;
  let configRequests = 0;
  page.on("request", (request) => {
    if (request.method() === "GET" && new URL(request.url()).pathname === path) configRequests++;
  });
  const retained = await heldResponse(page, `**${path}`);
  try {
    await selectProject(page, f.projects.a);
    expect(await retained.ready).toBe(200); // Real server response; only its delivery is held once.
    await workshop(page);
    const conversation = await createTopic(
      page,
      f.projects.a,
      "Handoff après ouverture des demandes",
    );
    const C = `/api/e2/projects/${f.projects.a}/conversations/${conversation.id}`;
    await editWorkshopDraft(page);
    await privateFill(
      page.getByRole("textbox", { name: "Modification souhaitée", exact: true }),
      "PUBLIC_LATE_HANDOFF_OBJECTIVE",
    );
    await privateFill(
      page.getByRole("textbox", { name: "Résultat attendu", exact: true }),
      "PUBLIC_LATE_HANDOFF_RESULT",
    );
    await page.getByRole("button", { name: "Ajouter un critère", exact: true }).click();
    await privateFill(
      page.getByLabel("Critère 1", { exact: true }),
      "PUBLIC_LATE_HANDOFF_CRITERION",
    );
    let pending = responseFor(page, "PUT", `${C}/draft`);
    await page.getByRole("button", { name: "Enregistrer le brouillon", exact: true }).click();
    expect((await pending).status()).toBe(200);
    pending = responseFor(page, "POST", `${C}/previews/share`);
    await page
      .getByRole("button", { name: "Préparer le paquet privé pour E3", exact: true })
      .click();
    const prepared = await pending;
    expect(prepared.status()).toBe(201);
    const packet = PreviewResponseSchema.parse(await prepared.json()).preview;
    pending = responseFor(page, "POST", `${C}/previews/${packet.id}/confirm`);
    await page.getByRole("button", { name: "Confirmer ce paquet privé", exact: true }).click();
    expect((await pending).status()).toBe(200);
    expect(configRequests).toBe(1);
    await expect(
      page.getByRole("region", { name: "Demandes et décisions du projet", exact: true }),
    ).toBeVisible();
    await page
      .getByRole("button", { name: "Examiner la transmission au projet", exact: true })
      .click();
    await expect(
      page.getByRole("heading", { name: "Transmettre depuis l’atelier privé", exact: true }),
    ).toBeVisible();
    expect(configRequests).toBe(2);
    retained.release();
    await retained.done;
    await committedFrame(page);
    expect(configRequests).toBe(2); // No retry/poll loop or release of stale data into the new handoff.
    pending = responseFor(page, "POST", `/api/e3/projects/${f.projects.a}/submission-previews`);
    await page
      .getByRole("region", { name: "Nouvelle demande", exact: true })
      .getByRole("button", { name: "Préparer l’aperçu de soumission", exact: true })
      .click();
    const response = await pending;
    expect(response.status()).toBe(201);
    const preview = E3SubmissionPreviewResponseSchema.parse(await response.json()).preview;
    expect(preview.sourceKind).toBe("workshop");
    const payload = JSON.parse(preview.canonicalJson);
    expect(payload.objective).toBe("PUBLIC_LATE_HANDOFF_OBJECTIVE");
    expect(payload.result).toBe("PUBLIC_LATE_HANDOFF_RESULT");
    expect(payload.criteria).toEqual(["PUBLIC_LATE_HANDOFF_CRITERION"]);
    await expect(
      page.getByRole("region", { name: "Aperçu de soumission au projet", exact: true }),
    ).toBeVisible();
  } finally {
    await retained.close();
  }
});

test("cycle de préparation explicite : nouvelle intention puis expiration réelle et nouvelle clé", async ({
  page,
}) => {
  const f = await openAs(page, "c");
  const context = readE3Context(process.env.CREWMUNK_E3_CONTEXT_PATH);
  if (!context.stateRoot.includes("crewmunk-e3-recipe-"))
    throw new Error("Recette QA jetable requise.");
  const { pool } = createDatabase(context.databaseUrl);
  const name = `e3_expiry_${randomUUID().replaceAll("-", "")}`;
  const path = `/api/e3/projects/${f.projects.a}/submission-previews`;
  const sent: Array<{ requestKey: string; source: unknown }> = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === path)
      sent.push(request.postDataJSON());
  });
  const sqlLiteral = (value: string) => `'${value.replaceAll("'", "''")}'`;
  let installed = false;
  const pattern = `**${path}`;
  await page.route(
    pattern,
    async (route) => {
      const body = route.request().postDataJSON();
      expect(body.requestKey).toMatch(/^[0-9a-f-]{36}$/);
      // Only the two known test INSERT intentions, never an UPDATE of an immutable row.
      await pool.query(
        `CREATE OR REPLACE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.request_key=${sqlLiteral(body.requestKey)}::uuid AND NEW.project_id=${sqlLiteral(f.projects.a)}::uuid AND NEW.owner_id=${sqlLiteral(f.identities.c.id)} THEN NEW.expires_at=clock_timestamp()+interval '3 seconds'; END IF; RETURN NEW; END $$`,
      );
      if (!installed) {
        await pool.query(
          `CREATE TRIGGER ${name} BEFORE INSERT ON workflow_submission_previews FOR EACH ROW EXECUTE FUNCTION ${name}()`,
        );
        installed = true;
      }
      await route.continue(); // Real request and real auth; no fabricated response.
    },
    { times: 2 },
  );
  try {
    const first = await prepareDirect(
      page,
      f.projects.a,
      "Préparation identique examinée explicitement",
    );
    const previewRegion = page.getByRole("region", {
      name: "Aperçu de soumission au projet",
      exact: true,
    });
    let pending = responseFor(page, "POST", `${path}/${first.id}/confirm`);
    await previewRegion
      .getByRole("button", { name: "Confirmer cette soumission", exact: true })
      .click();
    expect((await pending).status()).toBe(200);
    const form = page.getByRole("region", { name: "Nouvelle demande", exact: true });
    pending = responseFor(page, "POST", path);
    await form
      .getByRole("button", { name: "Préparer l’aperçu de soumission", exact: true })
      .click();
    const secondResponse = await pending;
    expect.soft(secondResponse.status()).toBe(201);
    const second = E3SubmissionPreviewResponseSchema.parse(await secondResponse.json()).preview;
    expect.soft(second.id).not.toBe(first.id);
    expect.soft(second.confirmed).toBe(false);
    expect.soft(sent[1]?.requestKey).not.toBe(sent[0]?.requestKey);
    expect(sent[1]?.source).toEqual(sent[0]?.source);
    if (!second.confirmed) {
      pending = responseFor(page, "POST", `${path}/${second.id}/confirm`);
      await previewRegion
        .getByRole("button", { name: "Confirmer cette soumission", exact: true })
        .click();
      expect((await pending).status()).toBe(200);
    }
    const remaining = (
      await pool.query(
        "SELECT GREATEST(0,extract(epoch from (expires_at-clock_timestamp()))*1000)::float8 ms FROM workflow_submission_previews WHERE id=$1",
        [second.id],
      )
    ).rows[0].ms;
    expect(remaining).toBeLessThanOrEqual(3000);
    if (remaining > 0)
      await new Promise((resolve) => setTimeout(resolve, Math.ceil(remaining) + 20));
    expect(
      (
        await pool.query(
          "SELECT expires_at<=clock_timestamp() expired FROM workflow_submission_previews WHERE id=$1",
          [second.id],
        )
      ).rows[0].expired,
    ).toBe(true);
    pending = responseFor(page, "POST", `/api/e3/projects/${f.projects.a}/requests`);
    await previewRegion.getByRole("button", { name: "Transmettre au projet", exact: true }).click();
    const stale = await pending;
    expect(stale.status()).toBe(409);
    expect(E3ErrorResponseSchema.parse(await stale.json()).error.code).toBe("SUBMISSION_STALE");
    await expect(previewRegion).toHaveCount(0);
    expect(sent).toHaveLength(2); // No automatic retry after the definitive refusal.
    await expect(
      form.getByRole("textbox", { name: "Titre de la nouvelle demande", exact: true }),
    ).toHaveValue("Préparation identique examinée explicitement");
    pending = responseFor(page, "POST", path);
    await form
      .getByRole("button", { name: "Préparer l’aperçu de soumission", exact: true })
      .click();
    const thirdResponse = await pending;
    expect(thirdResponse.status()).toBe(201);
    const third = E3SubmissionPreviewResponseSchema.parse(await thirdResponse.json()).preview;
    expect(third.id).not.toBe(second.id);
    expect(third.confirmed).toBe(false);
    expect(sent).toHaveLength(3);
    expect(sent[2]?.source).toEqual(sent[1]?.source);
    expect(sent[2]?.requestKey).not.toBe(sent[1]?.requestKey);
    expect(
      (
        await pool.query(
          "SELECT expires_at>clock_timestamp() fresh FROM workflow_submission_previews WHERE id=$1",
          [third.id],
        )
      ).rows[0].fresh,
    ).toBe(true);
  } finally {
    await page.unroute(pattern);
    await pool.query(
      `DROP TRIGGER IF EXISTS ${name} ON workflow_submission_previews; DROP FUNCTION IF EXISTS ${name}()`,
    );
    await pool.end();
  }
});

test("un catalogue Git révoqué pendant que l’onglet est masqué disparaît au retour", async ({
  page,
}) => {
  const privateRepo = "exercice/depot-prive";
  const availableRepo = "exercice/depot-public";
  const sha = "a".repeat(40);
  let permitted = true;
  await page.route("**/api/e3/git/repositories?*", (route) =>
    route.fulfill({
      json: { repositories: permitted ? [privateRepo, availableRepo] : [availableRepo] },
    }),
  );
  await page.route("**/api/e3/git/branches?*", (route) =>
    route.fulfill({ json: { branches: [{ name: "equipe/recette", sha }] } }),
  );
  await signIn(page, fixture().identities.a);
  await page.getByRole("button", { name: "Nouveau projet", exact: true }).click();
  await page.getByRole("radio", { name: "Un dépôt Git", exact: true }).check();
  const repo = page.getByRole("combobox", { name: "Dépôt GitHub", exact: true });
  const branch = page.getByRole("combobox", { name: "Branche", exact: true });
  await repo.selectOption(privateRepo);
  await branch.selectOption("equipe/recette");
  await expect(page.getByText(sha, { exact: true })).toBeVisible();
  const name = page.getByLabel("Nom du projet", { exact: true });
  const objective = page.getByLabel("Besoin", { exact: true });
  await name.fill("Espace de recette");
  await objective.fill("Préparer la première demande");
  const changeVisibility = (hidden: boolean) =>
    page.evaluate((hidden) => {
      Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
  await changeVisibility(true);
  await expect(repo).toHaveCount(0);
  await expect(page.getByText(sha, { exact: true })).toHaveCount(0);
  permitted = false;
  await changeVisibility(false);
  await expect(repo.getByRole("option", { name: availableRepo })).toHaveCount(1);
  await expect(repo.getByRole("option", { name: privateRepo })).toHaveCount(0);
  await expect(branch).toHaveCount(0);
  await expect(page.getByText(sha, { exact: true })).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Créer le projet depuis ce dépôt" }),
  ).toBeDisabled();
  await expect(name).toHaveValue("Espace de recette");
  await expect(objective).toHaveValue("Préparer la première demande");
});
