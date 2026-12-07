import { lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import {
  ConversationDtoSchema,
  ConversationResponseSchema,
  ProfilesResponseSchema,
  ProjectResponseSchema,
} from "@crewmunk/contracts";
import { type Locator, type Page, expect } from "@playwright/test";
import { openProjectRequests } from "./project-rail.mjs";

type RecipeIdentity = { id: string; email: string; password: string };
type RecipeFixture = {
  fixtureVersion: 2;
  instanceId: string;
  projects: { a: string; b: string };
  identities: { a: RecipeIdentity; b: RecipeIdentity };
};
export const WEB_ORIGIN = process.env.CREWMUNK_WEB_ORIGIN ?? "http://127.0.0.1:4174";
export const mutationHeaders = { origin: WEB_ORIGIN, "x-crewmunk-csrf": "1" };

export function recipeFixture(): RecipeFixture {
  try {
    const file = process.env.CREWMUNK_E2_FIXTURE_PATH;
    if (!file) throw new Error();
    const info = lstatSync(file);
    if (
      !info.isFile() ||
      info.isSymbolicLink() ||
      (info.mode & 0o777) !== 0o600 ||
      info.size > 65536 ||
      (lstatSync(path.dirname(realpathSync(file))).mode & 0o077) !== 0
    )
      throw new Error();
    const fixture = JSON.parse(readFileSync(file, "utf8"));
    if (
      fixture.fixtureVersion !== 2 ||
      !fixture.projects?.a ||
      !fixture.projects?.b ||
      !fixture.identities?.a?.password ||
      !fixture.identities?.b?.password
    )
      throw new Error();
    return fixture;
  } catch {
    throw new Error("Fixture E2 privée indisponible ; aucun identifiant affiché.");
  }
}

export async function privateFill(input: Locator, value: string) {
  try {
    await input.fill(value);
  } catch {
    throw new Error("La saisie confidentielle n’a pas pu être effectuée.");
  }
}

// D46 L9: under 760 px the foot waits in the sheet behind the project button, so a signed-in page
// is proved by the sign-out button being in the page, shown or not.
const signOutButton = (page: Page) =>
  page.getByRole("button", { name: "Se déconnecter", exact: true, includeHidden: true });

export async function signIn(page: Page, identity: RecipeIdentity) {
  await page.goto(WEB_ORIGIN);
  await privateFill(page.getByLabel("Identifiant de recette"), identity.email);
  await privateFill(page.getByLabel("Mot de passe", { exact: true }), identity.password);
  await page.getByRole("button", { name: "Se connecter", exact: true }).click();
  await expect(signOutButton(page)).toBeAttached();
}

export async function selectProject(page: Page, projectId: string) {
  // GET complement only: identities are always authenticated by the real UI form.
  const response = await page.request.get(`${WEB_ORIGIN}/api/e1/projects/${projectId}`);
  expect(response.status()).toBe(200);
  const { project } = ProjectResponseSchema.parse(await response.json());
  expect(project.capabilities).toContain("project.read");
  expect(project.capabilities).toContain("project.use_workshop");
  // The rail lists the projects and opens one on its Chat (D45, D46); these suites work from its
  // request list.
  await openProjectRequests(page, project.name);
}

export async function workshop(page: Page) {
  await page
    .getByRole("button", { name: "Préparer une modification en privé", exact: true })
    .click();
  await expect(
    page.getByRole("region", { name: "Préparation privée d’une modification", exact: true }),
  ).toBeVisible();
}

export async function createTopic(page: Page, projectId: string, title: string) {
  await privateFill(page.getByLabel("Nom du sujet", { exact: true }), title);
  const response = page.waitForResponse(
    (item) =>
      item.request().method() === "POST" &&
      new URL(item.url()).pathname === `/api/e2/projects/${projectId}/conversations`,
  );
  await page.getByRole("button", { name: "Créer le sujet privé", exact: true }).click();
  const created = await response;
  expect(created.status()).toBe(201);
  const data = await created.json();
  expect(Object.keys(data).join() === "conversation").toBe(true);
  const conversation = ConversationDtoSchema.parse(data.conversation);
  await expect(page.getByRole("heading", { level: 3, name: title, exact: true })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Enregistrer le message", exact: true }),
  ).toBeEnabled();
  return conversation;
}

export async function chooseTopic(page: Page, title: string) {
  await page
    .getByRole("navigation", { name: "Sujets privés", exact: true })
    .getByRole("button", { name: title, exact: true })
    .click();
  await expect(page.getByRole("heading", { level: 3, name: title, exact: true })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Enregistrer le message", exact: true }),
  ).toBeEnabled();
}

export async function editWorkshopDraft(page: Page) {
  const disclosure = page.getByText("Modifier le brouillon", { exact: true });
  await disclosure.press("Enter");
  return disclosure;
}

export async function reloadTopic(page: Page, projectId: string, title: string) {
  await page.reload();
  await expect(signOutButton(page)).toBeAttached();
  await selectProject(page, projectId);
  await workshop(page);
  await chooseTopic(page, title);
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (cause?: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  promise.catch(() => {});
  return { promise, resolve, reject };
}

export async function heldResponse(page: Page, pattern: string, malformed401 = false) {
  const ready = deferred<number>();
  const gate = deferred<void>();
  const finished = deferred<void>();
  let seen = false;
  await page.route(
    pattern,
    async (route) => {
      seen = true;
      try {
        const real = await route.fetch({ timeout: 8000 });
        const status = real.status();
        ready.resolve(status);
        await gate.promise;
        if (malformed401 && status === 401)
          await route.fulfill({
            response: real,
            headers: { "content-type": "text/html", "cache-control": "no-store" },
            body: "<html>PUBLIC_PROXY_BODY</html>",
          });
        else await route.fulfill({ response: real });
      } catch {
        ready.reject(new Error("Réponse réelle retenue indisponible."));
      } finally {
        finished.resolve();
      }
    },
    { times: 1 },
  );
  return {
    ready: ready.promise,
    release: () => gate.resolve(),
    done: finished.promise,
    async close() {
      gate.resolve();
      if (seen) await finished.promise;
      await page.unroute(pattern);
    },
  };
}

export async function committedFrame(page: Page) {
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
}

export async function selectedSubject(page: Page, title: string, who: "a" | "b" = "a") {
  const fixture = recipeFixture();
  await signIn(page, fixture.identities[who]);
  await selectProject(page, fixture.projects.a);
  await workshop(page);
  const conversation = await createTopic(page, fixture.projects.a, title);
  const base = `${WEB_ORIGIN}/api/e2/projects/${fixture.projects.a}/conversations/${conversation.id}`;
  return { fixture, conversation, base };
}

export async function details(page: Page, base: string) {
  const response = await page.request.get(base);
  expect(response.status()).toBe(200);
  return ConversationResponseSchema.parse(await response.json());
}

export async function catalog(page: Page, projectId: string) {
  const response = await page.request.get(`${WEB_ORIGIN}/api/e2/projects/${projectId}/profiles`);
  expect(response.status()).toBe(200);
  return ProfilesResponseSchema.parse(await response.json()).profiles;
}

export async function publicMessage(page: Page, text: string) {
  await privateFill(
    page.getByRole("textbox", { name: "Message à enregistrer", exact: true }),
    text,
  );
  await page.getByRole("button", { name: "Enregistrer le message", exact: true }).click();
  await expect(
    page.getByText("Message enregistré. Aucune simulation n’a été lancée.", { exact: true }),
  ).toBeVisible();
}
