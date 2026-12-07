import { readFileSync, statSync } from "node:fs";
import { ProjectResponseSchema, SessionResponseSchema } from "@crewmunk/contracts";
import { type BrowserContext, type Locator, type Page, expect, test } from "@playwright/test";
import { projectHeading, projectLink, projectLinks } from "./project-rail.mjs";

test.use({ trace: "off", screenshot: "off", video: "off" });

type Identity = { id: string; email: string; password: string };
type Fixture = { projects: { a: string; b: string }; identities: { a: Identity; b: Identity } };

function fixture(): Fixture {
  const path = process.env.CREWMUNK_E1_FIXTURE_PATH;
  if (!path) throw new Error("Le runner E1 doit fournir le fichier privé de recette.");
  try {
    const data = JSON.parse(readFileSync(path, "utf8")) as Fixture;
    if ((statSync(path).mode & 0o077) !== 0) throw new Error();
    if (
      ![
        data.projects.a,
        data.projects.b,
        data.identities.a.id,
        data.identities.a.email,
        data.identities.a.password,
        data.identities.b.id,
        data.identities.b.email,
        data.identities.b.password,
      ].every((value) => typeof value === "string" && value.length > 0)
    )
      throw new Error();
    return data;
  } catch {
    throw new Error("Le fichier privé de recette E1 est invalide ou insuffisamment protégé.");
  }
}

async function fillSecret(locator: Locator, value: string) {
  try {
    await locator.fill(value);
  } catch {
    throw new Error("Le champ secret de recette n’est pas accessible.");
  }
}

async function signIn(page: Page, identity: Identity) {
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Se connecter", exact: true })).toBeEnabled();
  await page.getByLabel("Identifiant de recette").fill(identity.email);
  await fillSecret(page.getByLabel("Mot de passe", { exact: true }), identity.password);
  await page.getByRole("button", { name: "Se connecter", exact: true }).click();
  await expect(page.getByRole("button", { name: "Se déconnecter", exact: true })).toBeVisible();
}

async function readProject(context: BrowserContext, id: string) {
  try {
    const response = await context.request.get(
      `${process.env.CREWMUNK_API_ORIGIN ?? "http://127.0.0.1:3201"}/api/e1/projects/${id}`,
    );
    if (response.status() !== 200) throw new Error();
    return ProjectResponseSchema.parse(await response.json()).project;
  } catch {
    throw new Error("Le projet de recette n’est pas accessible avec cette identité.");
  }
}

async function readIdentity(context: BrowserContext) {
  try {
    const response = await context.request.get(
      `${process.env.CREWMUNK_API_ORIGIN ?? "http://127.0.0.1:3201"}/api/e1/session`,
    );
    if (response.status() !== 200) throw new Error();
    return SessionResponseSchema.parse(await response.json()).user;
  } catch {
    throw new Error("La session de recette n’est pas accessible.");
  }
}

test("formulaire de connexion français accessible au clavier", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Connexion", level: 1 })).toBeVisible();
  await expect(page.getByLabel("Identifiant de recette")).toBeVisible();
  await expect(page.getByLabel("Mot de passe", { exact: true })).toHaveAttribute(
    "type",
    "password",
  );
  await expect(page.getByRole("button", { name: "Se connecter", exact: true })).toBeEnabled();
  await page.getByLabel("Identifiant de recette").focus();
  await page.keyboard.press("Tab");
  await expect(page.getByLabel("Mot de passe", { exact: true })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Se connecter", exact: true })).toBeFocused();
  await page.setViewportSize({ width: 375, height: 812 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
});

test("deux identités réelles : invitation, retrait de A, accès B conservé et déconnexion", async ({
  browser,
}) => {
  const data = fixture();
  const options = {
    baseURL: process.env.CREWMUNK_WEB_ORIGIN ?? "http://127.0.0.1:4173",
    locale: "fr-FR",
  };
  const contextA = await browser.newContext(options);
  const contextB = await browser.newContext(options);
  try {
    const a = await contextA.newPage();
    const b = await contextB.newPage();
    await signIn(a, data.identities.a);
    await signIn(b, data.identities.b);
    const projectA = await readProject(contextA, data.projects.a);
    const projectB = await readProject(contextB, data.projects.b);
    const identityB = await readIdentity(contextB);
    expect(projectA.id).toBe(data.projects.a);
    expect(projectB.id).toBe(data.projects.b);
    await expect(projectLinks(a)).toHaveCount(1);
    await expect(projectLinks(b)).toHaveCount(1);
    await projectLink(a, projectA.name).click();
    await expect(projectHeading(a, projectA.name)).toBeVisible();
    // Team, access and invitations live in the Settings layer (Access).
    await a.getByRole("link", { name: "Paramètres", exact: true }).click();
    await a.getByLabel("Identifiant de la personne invitée").fill(data.identities.b.email);
    await a.getByRole("button", { name: "Créer l’invitation locale" }).click();
    const tokenInput = a.getByLabel("Jeton d’invitation locale");
    await expect(tokenInput).toBeVisible();
    const token = await tokenInput.inputValue();
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error("Le jeton local a un format invalide.");
    await a.getByRole("button", { name: "Effacer le jeton" }).click();
    await expect(tokenInput).toHaveCount(0);
    // The invitation form lives in the new-project page (L4); b has no right to create projects.
    await b.getByRole("button", { name: "Rejoindre un projet", exact: true }).click();
    await fillSecret(b.getByLabel("Jeton reçu"), token);
    await b.getByRole("button", { name: "Accepter l’invitation", exact: true }).click();
    await expect(projectHeading(b, projectA.name)).toBeVisible();
    await expect(projectLinks(b)).toHaveCount(2);
    await expect(
      b.getByRole("heading", { name: "Inviter dans ce projet", exact: true }),
    ).toHaveCount(0);
    // Settings is a layer without the project tools: Back returns to the screen that opened it.
    await a.getByRole("button", { name: "Retour", exact: true }).click();
    await a.getByRole("button", { name: "Actualiser mes accès" }).click();
    await projectLink(a, projectA.name).click();
    await a.getByRole("link", { name: "Paramètres", exact: true }).click();
    await a
      .getByRole("button", { name: `Retirer l’accès de ${identityB.name}`, exact: true })
      .click();
    // Lot 2b-3: Remove access asks first (it also cancels pending invitations).
    await a.getByRole("button", { name: "Confirmer le retrait", exact: true }).click();
    await expect(
      a.getByText("L’accès a été retiré et les invitations en attente ont été annulées.", {
        exact: true,
      }),
    ).toBeVisible();
    await b.getByRole("button", { name: "Actualiser mes accès" }).click();
    await expect(projectLink(b, projectA.name)).toHaveCount(0);
    await projectLink(b, projectB.name).click();
    await expect(projectHeading(b, projectB.name)).toBeVisible();
    // The invitation form lives in the new-project page (L4); b has no right to create projects.
    await b.getByRole("button", { name: "Rejoindre un projet", exact: true }).click();
    await fillSecret(b.getByLabel("Jeton reçu"), token);
    await b.getByRole("button", { name: "Accepter l’invitation", exact: true }).click();
    await expect(b.getByRole("alert")).toContainText("Cette invitation a déjà été utilisée.");
    await expect(projectLink(b, projectA.name)).toHaveCount(0);
    await expect(projectLink(b, projectB.name)).toBeVisible();
    await b.getByRole("button", { name: "Se déconnecter", exact: true }).click();
    await expect(
      b.getByRole("heading", { level: 1, name: "Connexion", exact: true }),
    ).toBeVisible();
    await expect(b.getByRole("navigation")).toHaveCount(0);
    await expect(b.getByText(identityB.email, { exact: true })).toHaveCount(0);
    await expect(b.getByLabel("Jeton reçu")).toHaveCount(0);
    // Still in the Settings layer, which has no top bar: Back first, then sign out.
    await a.getByRole("button", { name: "Retour", exact: true }).click();
    await a.getByRole("button", { name: "Se déconnecter", exact: true }).click();
    await signIn(a, data.identities.b);
    await expect(projectLink(a, projectA.name)).toHaveCount(0);
    await expect(projectLink(a, projectB.name)).toBeVisible();
    await expect(
      a.getByRole("heading", { name: "Inviter dans ce projet", exact: true }),
    ).toHaveCount(0);
  } finally {
    await contextA.close();
    await contextB.close();
  }
});

test("une réponse réelle retardée de l’ancienne identité ne réapparaît pas après déconnexion", async ({
  browser,
}) => {
  const data = fixture();
  const context = await browser.newContext({
    baseURL: process.env.CREWMUNK_WEB_ORIGIN ?? "http://127.0.0.1:4173",
    locale: "fr-FR",
  });
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reached = () => {};
  const sourceReady = new Promise<void>((resolve) => {
    reached = resolve;
  });
  let delivered = () => {};
  const deliveryDone = new Promise<void>((resolve) => {
    delivered = resolve;
  });
  let sourceStatus = 0;
  try {
    const page = await context.newPage();
    // The session lands on the Chat of its only project (D45): that read is the one held, so the
    // route is set before the sign-in rather than by a click on a project that is already open.
    await page.route(`**/api/e1/projects/${data.projects.a}`, async (route) => {
      try {
        const response = await route.fetch();
        sourceStatus = response.status();
        reached();
        await gate;
        await route.fulfill({ response });
      } catch {
        reached();
      } finally {
        delivered();
      }
    });
    await signIn(page, data.identities.a);
    const projectA = await readProject(context, data.projects.a);
    await sourceReady;
    expect(sourceStatus).toBe(200);
    await page.getByRole("button", { name: "Se déconnecter", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Connexion", exact: true })).toBeVisible();
    await signIn(page, data.identities.b);
    release();
    await deliveryDone;
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    await expect(projectHeading(page, projectA.name)).toHaveCount(0);
    await expect(projectLink(page, projectA.name)).toHaveCount(0);
  } finally {
    release();
    await context.close();
  }
});

test("un HTTP401 réel avec corps proxy non JSON purge les anciennes données affichées", async ({
  browser,
}) => {
  const data = fixture();
  const webOrigin = process.env.CREWMUNK_WEB_ORIGIN ?? "http://127.0.0.1:4173";
  const apiOrigin = process.env.CREWMUNK_API_ORIGIN ?? "http://127.0.0.1:3201";
  const context = await browser.newContext({ baseURL: webOrigin, locale: "fr-FR" });
  try {
    const page = await context.newPage();
    await signIn(page, data.identities.a);
    const projectA = await readProject(context, data.projects.a);
    await projectLink(page, projectA.name).click();
    await expect(projectHeading(page, projectA.name)).toBeVisible();
    // The member list, with the e-mail to purge, is in the Settings layer (Access).
    await page.getByRole("link", { name: "Paramètres", exact: true }).click();
    await expect(page.getByText(data.identities.a.email, { exact: true })).toBeVisible();
    let logoutStatus = 0;
    try {
      const logout = await context.request.post(`${apiOrigin}/api/e1/logout`, {
        headers: { Origin: webOrigin, "x-crewmunk-csrf": "1" },
        data: {},
      });
      logoutStatus = logout.status();
    } catch {
      throw new Error("La révocation serveur de préparation n’a pas pu être exécutée.");
    }
    expect(logoutStatus).toBe(200);
    let realStatus = 0;
    // The page is in the Settings layer (no project directory): the revoked session is met by
    // opening the project settings, which reads `/test-settings` and `/repositories` at once. Both
    // get the proxy's HTML body, so whichever answer lands first is the non-JSON 401.
    await page.route(`**/api/e1/projects/${data.projects.a}/**`, async (route) => {
      try {
        const response = await route.fetch();
        realStatus = response.status();
        await route.fulfill({
          status: realStatus,
          contentType: "text/html",
          body: "<html>Session indisponible</html>",
        });
      } catch {
        await route.abort();
      }
    });
    await page.getByRole("button", { name: "Paramètres du projet", exact: true }).press("Enter");
    await expect(
      page.getByRole("heading", { level: 1, name: "Connexion", exact: true }),
    ).toBeVisible();
    expect(realStatus).toBe(401);
    await expect(page.getByRole("navigation")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Se déconnecter", exact: true })).toHaveCount(0);
    await expect(page.getByText(data.identities.a.email, { exact: true })).toHaveCount(0);
    await expect(page.getByRole("alert")).toContainText(
      "Le service local ne répond pas correctement.",
    );
  } finally {
    await context.close();
  }
});
