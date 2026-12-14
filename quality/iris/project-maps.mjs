// Run pnpm test:iris:cartes after pnpm build. Screenshots are saved in .cache/iris-cartes.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { ROOT } from "../e2/run.mjs";
import { openProject, openProjectRequests, projectLink } from "../e2e/project-rail.mjs";
import { runForgeLab, session } from "../e5/forge-lab.mjs";
import {
  http,
  archive,
  brief,
  codePath,
  contract,
  documentTitle,
  emptyProject,
  feature,
  gallery,
  helpRequest,
  privateRef,
  projectName,
  screenObjective,
  screenRequest,
  setupMaps,
  tip,
} from "./maps-fixture.mjs";

const output = join(ROOT, ".cache/iris-cartes");
const button = (scope, name) => scope.getByRole("button", { name, exact: true });
const rail = (page) => page.getByRole("navigation", { name: "Projets et navigation" });
const heading = (page, name) => page.getByRole("heading", { name, exact: true });
const panel = (page, name) => page.getByRole("region", { name: `${name} du projet`, exact: true });
const sources = (page) => page.getByRole("combobox", { name: "Dépôt", exact: true });

// Restyle lot 2b-2: every rail entry is a link, in one column or one row of tabs (no menu).
const entry = (page, name) => rail(page).getByRole("link", { name, exact: true });
// D46 L8: the two maps are tabs under the title of Work, not entries of the rail.
const tabs = (page) => page.getByRole("navigation", { name: "Vues du travail", exact: true });
const tab = (page, name) => tabs(page).getByRole("link", { name, exact: true });
// An entry is a link, but the last line of the project list is a button.
const stop = (page, step) =>
  rail(page)
    .locator("a, button")
    .filter({ hasText: new RegExp(`^${step}`) });
async function tabThrough(page, to) {
  for (const step of to) {
    await page.keyboard.press("Tab");
    await expect(stop(page, step)).toBeFocused();
  }
}
async function tabFrom(page, from, to) {
  await entry(page, from).focus();
  await tabThrough(page, to);
}
async function tabAcross(page, to) {
  for (const step of to) {
    await page.keyboard.press("Tab");
    await expect(tab(page, step)).toBeFocused();
  }
}

async function openMap(page, name) {
  if (!(await tabs(page).isVisible())) {
    await entry(page, "Travail").click();
    await tabs(page).waitFor();
  }
  await tab(page, name).press("Enter");
  await expect(heading(page, `${name} du projet`)).toBeFocused();
  return panel(page, name);
}

async function closeMap(page, name) {
  await tab(page, "Tableau").press("Enter");
  await expect(panel(page, name)).toHaveCount(0);
  await expect(page.locator("main#content h1")).toBeFocused();
}

async function capture(page, region, file) {
  await page.evaluate(() => document.fonts.ready);
  const { width } = page.viewportSize();
  const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
  assert.ok(scrollWidth <= width, `${file} : la page dépasse ${width} px (${scrollWidth} px)`);
  if (width < 500)
    await region.evaluate((node) =>
      window.scrollTo(0, window.scrollY + node.getBoundingClientRect().top - 12),
    );
  else await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: join(output, `${file}.png`), animations: "disabled" });
}

function responseFor(page, path, route) {
  return page.waitForResponse((response) => {
    const url = new URL(response.url());
    return (
      response.request().method() === "GET" &&
      url.pathname === path &&
      (!route || url.searchParams.get("route") === route)
    );
  });
}

async function branches(page, project, size) {
  const path = `/api/e1/projects/${project}/branch-map`;
  const [index, region] = await Promise.all([responseFor(page, path), openMap(page, "Branches")]);
  assert.equal(index.status(), 200);
  const visible = (await index.json()).repositories;
  assert.deepEqual(visible.map((repo) => repo.id).sort(), [gallery.id, archive.id]);
  await sources(page).selectOption(gallery.id);
  const branch = button(region, feature);
  await branch.press("Enter");
  await expect(branch).toHaveAttribute("aria-pressed", "true");
  await expect(region.getByRole("region", { name: "Branche consultée" })).toContainText(
    tip(feature),
  );
  await expect(region.getByRole("link", { name: "PR #12", exact: true })).toHaveAttribute(
    "href",
    `https://github.com/${gallery.fullName}/pull/12`,
  );
  await expect(region.locator("svg path[marker-end]")).toHaveCount(2);
  for (const [orientation, filename] of [
    ["Verticale", "verticales"],
    ["Horizontale", "horizontales"],
  ]) {
    const toggle = button(region, orientation);
    if (size === "mobile") await toggle.tap();
    else await toggle.press("Enter");
    await expect(button(region, orientation)).toHaveAttribute("aria-pressed", "true");
    await expect(branch).toHaveAttribute("aria-pressed", "true");
    const target = await button(region, "main").boundingBox();
    const head = await branch.boundingBox();
    const dx = Math.abs(target.x - head.x);
    const dy = Math.abs(target.y - head.y);
    assert.ok(
      orientation === "Verticale" ? dy > dx : dx > dy,
      `Disposition ${orientation} des branches`,
    );
    if (size === "mobile" && orientation === "Horizontale")
      await expect
        .poll(() =>
          branch.evaluate((node) => {
            const viewport = node.closest(".branch-scroll").getBoundingClientRect();
            const item = node.getBoundingClientRect();
            return item.left >= viewport.left - 1 && item.right <= viewport.right + 1;
          }),
        )
        .toBe(true);
    await capture(page, region, `branches-${filename}-${size}`);
  }
  await closeMap(page, "Branches");
  const reopened = await openMap(page, "Branches");
  await expect(button(reopened, "Horizontale")).toHaveAttribute("aria-pressed", "true");
  await closeMap(page, "Branches");
}

async function architecture(page, data, size) {
  const region = await openMap(page, "Architecture");
  const switchView = async (name) => {
    const toggle = button(region, name);
    if (size === "mobile") await toggle.tap();
    else await toggle.press("Enter");
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
  };
  await switchView("Marketing");
  await button(region, "Public visé").press("Enter");
  await expect(region.getByRole("complementary", { name: "Public visé" })).toContainText(
    brief.audience,
  );
  await button(region, "Objectif").press("Enter");
  await expect(region.getByRole("complementary", { name: "Objectif" })).toContainText(
    brief.objective,
  );
  await button(region, "Résultat attendu").press("Enter");
  await expect(region.getByRole("complementary", { name: "Résultat attendu" })).toContainText(
    brief.result,
  );
  await capture(page, region, `architecture-marketing-${size}`);
  const source = region.getByRole("combobox", { name: "Source du parcours" });
  await source.selectOption(data.screenRequestId);
  await button(region, "Objectif").press("Enter");
  await expect(region.getByRole("complementary", { name: "Objectif" })).toContainText(
    screenObjective,
  );

  const screens = [data.screen, data.help];
  await switchView("Front-end");
  for (const screen of screens) {
    const picture = region.getByRole("img", { name: `Capture de référence · ${screen.screen}` });
    // S6: the Requests list (and its screen reference) may already have loaded the same capture,
    // which the browser then serves from its cache: read the exact bytes the image points to.
    const source = new URL((await picture.getAttribute("src")) ?? "", page.url());
    assert.equal(source.pathname, `/api/e5/projects/${data.projects.a}/captures/base`);
    assert.equal(source.searchParams.get("route"), screen.route);
    const response = await page.request.get(source.href);
    assert.equal(response.status(), 200);
    assert.equal(
      createHash("sha256")
        .update(await response.body())
        .digest("hex"),
      screen.base.captureSha256,
    );
    await expect
      .poll(() => picture.evaluate((img) => img.complete && img.naturalWidth > 0))
      .toBe(true);
  }
  await expect(region.getByRole("complementary", { name: data.screen.screen })).toContainText(
    screenRequest,
  );
  await capture(page, region, `architecture-front-end-${size}`);
  await button(region, `${data.help.screen} · Catalogue vérifié`).press("Enter");
  const help = region.getByRole("complementary", { name: data.help.screen });
  await expect(help).toContainText(helpRequest);
  await expect(help).not.toContainText(screenRequest);

  await switchView("Back-end");
  await button(region, `${contract.title} · Contrat`).press("Enter");
  await expect(region.getByRole("complementary", { name: contract.title })).toContainText(
    contract.path,
  );
  await button(region, `${documentTitle} · Décision d’architecture`).press("Enter");
  await expect(region).toContainText(codePath);
  await button(region, "Lire le document versionné").press("Enter");
  await expect(region).toContainText(data.decision.text);
  await button(region, "Lire la tâche du plan").press("Enter");
  await expect(region).toContainText(data.decision.taskTitle);
  await capture(page, region, `architecture-back-end-${size}`);

  await switchView("Marketing");
  await button(region, "Ouvrir la demande").press("Enter");
  // S6: the linked request opens in Requests; the map is one tab of Work away.
  const request = page.getByRole("article", { name: "Fiche de la demande" });
  await expect(request).toContainText(projectName);
  await openMap(page, "Architecture");
  await closeMap(page, "Architecture");
}

async function verifyIsolation(config, pool, data) {
  const { page, projects, fixture } = data;
  const call = http(page, config.webOrigin);
  const base = `/api/e1/projects/${projects.a}/branch-map`;
  const populated = await openMap(page, "Branches");
  await button(populated, feature).press("Enter");
  const inspected = populated.getByRole("region", { name: "Branche consultée" });
  await expect(inspected).toContainText(tip(feature));
  fixture.featureSha = tip("nouvelle-tete");
  await button(populated, "Actualiser la carte").press("Enter");
  await expect(inspected).toContainText(fixture.featureSha);
  await sources(page).selectOption(archive.id);
  await button(panel(page, "Branches"), privateRef).press("Enter");
  await expect(panel(page, "Branches")).toContainText(tip(privateRef));
  // Delay project B’s request while keeping the real server response.
  const release = Promise.withResolvers();
  const projectB = `${config.webOrigin}/api/e1/projects/${projects.b}`;
  await page.route(
    projectB,
    async (route) => {
      await release.promise;
      await route.continue();
    },
    { times: 1 },
  );
  try {
    await Promise.all([page.waitForRequest(projectB), projectLink(page, emptyProject).click()]);
    await expect(page.getByText(privateRef, { exact: true })).toHaveCount(0);
    await expect(page.getByText(tip(privateRef), { exact: true })).toHaveCount(0);
  } finally {
    release.resolve();
  }
  // D46 L5: the rail opens a project on its Chat, so its map is opened from the rail.
  const empty = await openMap(page, "Branches");
  await expect(empty).toContainText(emptyProject);
  await expect(empty).toContainText(/Aucun dépôt/i);
  await expect(empty).not.toContainText(gallery.fullName);
  await call("GET", `/api/e1/projects/${projects.b}/branch-map/${archive.id}`, undefined, 404);
  const other = await openMap(page, "Architecture");
  await expect(other).toContainText(emptyProject);
  await expect(other).toContainText(/Aucun cadrage/i);
  await button(other, "Front-end").press("Enter");
  await expect(other).toContainText(/Aucune route d’écran/i);
  await expect(other).not.toContainText(screenRequest);
  await button(other, "Back-end").press("Enter");
  await expect(other).toContainText(/Aucune décision ni contrat/i);
  await expect(other).not.toContainText(codePath);

  await projectLink(page, projectName).click();
  const again = await openMap(page, "Architecture");
  await expect(again).toContainText(projectName);
  // Isolation: nothing of project B's map comes back with the switch (its Back-end view, its
  // empty-register texts), so the map opens on its default view and shows A's own content.
  await expect(again).not.toContainText(emptyProject);
  await expect(again).not.toContainText(/Aucun cadrage/i);
  await expect(button(again, "Back-end")).toHaveAttribute("aria-pressed", "false");
  await button(again, "Back-end").press("Enter");
  await expect(button(again, "Back-end")).toHaveAttribute("aria-pressed", "true");
  await button(again, `${documentTitle} · Décision d’architecture`).press("Enter");
  await expect(again.getByRole("complementary", { name: documentTitle })).toContainText(codePath);
  await openMap(page, "Branches");
  await sources(page).selectOption(archive.id);
  await button(panel(page, "Branches"), privateRef).press("Enter");
  fixture.privateContents = false;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(
    sources(page).getByRole("option", { name: new RegExp(archive.fullName) }),
  ).toHaveCount(0);
  await expect(button(panel(page, "Branches"), feature)).toBeVisible();
  await expect(panel(page, "Branches")).not.toContainText(privateRef);
  const revoked = await call("GET", `${base}/${archive.id}`, undefined, 404);
  assert.deepEqual(revoked, await call("GET", `${base}/999`, undefined, 404));

  await expect(button(populated, "Horizontale")).toHaveAttribute("aria-pressed", "true");
  await button(page, "Se déconnecter").press("Enter");
  await expect(heading(page, "Connexion")).toBeVisible();
  // Verify a second identity has a separate preference in the same browser storage.
  const reader = await session(page.context(), config.webOrigin, data.identities.e);
  await openProject(reader, projectName);
  const readerMap = await openMap(reader, "Branches");
  await expect(button(readerMap, "Verticale")).toHaveAttribute("aria-pressed", "true");
  const protectedPanel = await openMap(reader, "Architecture");
  await button(protectedPanel, "Back-end").press("Enter");
  await button(protectedPanel, `${documentTitle} · Décision d’architecture`).press("Enter");
  await expect(protectedPanel).toContainText(codePath);
  await pool.query(
    "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability='project.read'",
    [projects.a, data.identities.e.id],
  );
  await reader.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(protectedPanel).toHaveCount(0);
  await expect(reader.getByText(codePath, { exact: true })).toHaveCount(0);
  await http(reader, config.webOrigin)(
    "GET",
    `/api/e6/projects/${projects.a}/architecture-register`,
    undefined,
    404,
  );
  await reader.close();
}

await mkdir(output, { recursive: true });
await rm(join(output, "recette.json"), { force: true });
const receipt = await runForgeLab("iris-project-maps", async (config, pool, clean) => {
  const data = await setupMaps(config, pool, clean);
  const call = http(data.page, config.webOrigin);
  const repo = await call("GET", `/api/e1/projects/${data.projects.a}/branch-map/${gallery.id}`);
  assert.ok(repo.branches.some((b) => b.name === feature && b.sha === tip(feature)));
  assert.deepEqual(repo.reviews.map(({ number, state }) => [number, state]).sort(), [
    [12, "open"],
    [18, "draft"],
  ]);
  for (const [size, viewport] of [
    ["desktop", { width: 1440, height: 900 }],
    ["mobile", { width: 390, height: 844 }],
  ]) {
    const mobile = size === "mobile";
    const context = mobile
      ? await data.browser.newContext({
          viewport,
          isMobile: true,
          hasTouch: true,
          deviceScaleFactor: 1,
          locale: "fr-FR",
          reducedMotion: "reduce",
        })
      : null;
    const page = context ? await session(context, config.webOrigin, data.identities.a) : data.page;
    if (context) assert.ok(await page.evaluate(() => navigator.maxTouchPoints > 0));
    else await page.setViewportSize(viewport);
    await openProjectRequests(page, projectName);
    // D46 L8: the maps are tabs above the title of Work, which the rail's Work entry opens.
    await entry(page, "Travail").press("Enter");
    await expect(page.locator("main#content h1")).toBeFocused();
    await tab(page, "Tableau").focus();
    await tabAcross(page, ["Branches"]);
    await branches(page, data.projects.a, size);
    await tab(page, "Branches").focus();
    await tabAcross(page, ["Architecture"]);
    await architecture(page, data, size);
    // D46 L5: after Review come the projects listed below the open one (if any) and the last line of
    // the list, then Usage and Settings.
    // P3 lot F: Scheduled closes the project's areas.
    await tabFrom(page, "Travail", ["Revue", "Planifié"]);
    // D46 L9: under 760 px the other projects and the last line wait in the sheet behind the project
    // button, so the row of tabs goes from Review straight to Apps (P3 lot A), then Usage.
    if (!mobile) {
      const create = stop(page, "(?:Nouveau projet|Rejoindre un projet)");
      for (
        let step = 0;
        step < 5 && !(await create.evaluate((el) => el === document.activeElement));
        step++
      )
        await page.keyboard.press("Tab");
      await expect(create).toBeFocused();
    }
    await tabThrough(page, ["Apps", "Usage", "Paramètres"]);
    await context?.close();
  }
  await verifyIsolation(config, pool, data);
  return {
    postgres: (await pool.query("SHOW server_version")).rows[0].server_version,
    chromium: data.browser.version(),
    viewports: ["1440 × 900", "390 × 844"],
    projet: projectName,
    forge:
      "Transport GitHub simulé. Une nouvelle tête de branche est relue au rafraîchissement. Demandes, PR, cadrage, catalogue et registre servis par l’API locale.",
    branches: repo.branches.map((branch) => branch.name),
    pulls: repo.reviews.map((review) => review.number),
    lectures: ["Marketing", "Front-end", "Back-end"],
    routes: [data.screen.route, data.help.route],
    registre: [documentTitle, contract.title],
    droits: [
      "changement de projet pendant le chargement",
      "refus du contenu GitHub privé",
      "retrait du droit de lecture projet",
    ],
  };
});
await writeFile(join(output, "recette.json"), `${JSON.stringify(receipt, null, 2)}\n`);
console.log(JSON.stringify(receipt));
