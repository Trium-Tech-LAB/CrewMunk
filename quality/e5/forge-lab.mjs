import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, expect } from "@playwright/test";
import { buildApp } from "../../apps/api/dist/app.js";
import { prepareLocalGallery } from "../../apps/api/dist/local-gallery/routes.js";
import { preview } from "../../apps/web/node_modules/vite/dist/node/index.js";
import { createDatabase, migrateDatabase } from "../../packages/db/dist/index.js";
import { initializeWorkflowQueue } from "../../packages/domain/dist/index.js";
import { ROOT, availablePort, createPostgresResource } from "../e2/run.mjs";
import { openProject } from "../e2e/project-rail.mjs";

export async function settings(page, name) {
  await openProject(page, name);
  await page.getByRole("link", { name: "Paramètres", exact: true }).click();
  await page.getByRole("button", { name: "Paramètres du projet" }).click();
  return page.getByRole("region", { name: "Dépôts GitHub" });
}

export async function session(browser, web, person) {
  const page = await browser.newPage({ locale: "fr-FR" });
  await page.goto(web);
  await page.getByLabel("Identifiant de recette").fill(person.email);
  await page.getByLabel("Mot de passe").fill(person.password);
  await page.getByRole("button", { name: "Se connecter", exact: true }).click();
  // The session opens on the Chat of a project (D45): the sign-out button proves the sign-in. Under
  // 760 px it waits in the sheet behind the project button (D46 L9), so it is in the page, shown or not.
  await expect(
    page.getByRole("button", { name: "Se déconnecter", exact: true, includeHidden: true }),
  ).toBeAttached();
  return page;
}

export async function openForgeApp(
  config,
  clean,
  reader,
  provisioner,
  prReviews,
  publication,
  integration,
  gitlab,
  onApp,
) {
  const gallery = await prepareLocalGallery({
    directory: join(ROOT, "quality/e5/gallery"),
    correctedDirectory: join(ROOT, "quality/e6/gallery"),
    additionalScreens: config.additionalScreens,
    port: await availablePort(),
    fixturePath: config.fixturePath,
  });
  const app = buildApp(
    config,
    { artifactRoot: join(config.artifactRoot, "e2"), simulationOnly: true },
    { ...config, gitReader: reader },
    gallery,
    undefined,
    reader.directory,
    provisioner,
    prReviews,
    publication,
    integration,
    gitlab,
  );
  clean.defer(() => app.close());
  await app.listen({ host: "127.0.0.1", port: Number(new URL(config.apiOrigin).port) });
  onApp?.(app);
  const webServer = await preview({
    configFile: false,
    root: join(ROOT, "apps/web"),
    logLevel: "error",
    preview: {
      host: "127.0.0.1",
      port: Number(new URL(config.webOrigin).port),
      strictPort: true,
      proxy: { "/api": config.apiOrigin },
    },
  });
  clean.defer(() => webServer.close());
  const browser = await chromium.launch();
  clean.defer(() => browser.close());
  return browser;
}

export async function runForgeLab(scenario, exercise) {
  const clean = new AsyncDisposableStack();
  const lab = await realpath(await mkdtemp(join(tmpdir(), `crewmunk-${scenario}-`)));
  let exerciseError;
  let result;
  try {
    clean.defer(() => rm(lab, { force: true, recursive: true }));
    const stateRoot = join(lab, "postgres");
    await mkdir(stateRoot, { mode: 0o700 });
    const resource = await createPostgresResource({ stateRoot, evidenceDir: join(lab, "logs") });
    clean.defer(() => resource.destroy());
    const config = {
      ...resource.handoff,
      stateRoot,
      artifactRoot: join(stateRoot, "artifacts"),
      fixturePath: join(stateRoot, "fixture.json"),
      simulationOnly: true,
      apiOrigin: `http://127.0.0.1:${await availablePort()}`,
      webOrigin: `http://127.0.0.1:${await availablePort()}`,
    };
    await mkdir(config.artifactRoot, { mode: 0o700 });
    const { pool, db } = createDatabase(config.databaseUrl);
    // pool.end() resolves before its clients' sockets close, and the native resource's fast stop
    // that follows can end a closing session with "terminating connection due to administrator
    // command": pg reports it as an idle client error, fatal to a pool without a listener, and the
    // process died before printing the recipe's own failure. An idle connection lost is not the
    // recipe's concern; a query that fails still rejects.
    pool.on("error", () => {});
    clean.defer(() => pool.end());
    await migrateDatabase(db, join(ROOT, "packages/db/migrations"));
    await initializeWorkflowQueue(pool);
    result = await exercise(config, pool, clean);
  } catch (error) {
    exerciseError = error;
  }
  try {
    await clean.disposeAsync();
  } catch (error) {
    if (exerciseError)
      throw new AggregateError(
        [exerciseError, error],
        "Échec de la recette et du nettoyage local.",
      );
    throw error;
  }
  if (exerciseError) throw exerciseError;
  return result;
}
