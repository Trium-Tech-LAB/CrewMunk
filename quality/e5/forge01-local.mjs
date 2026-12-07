// FORGE01: use the Node version from .nvmrc, then run pnpm build and pnpm test:forge01.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { createFixtureE3 } from "../../apps/api/dist/fixture-e3.js";
import { createGitHubReader } from "../../apps/api/dist/workflow/git-reader.js";

import { openForgeApp, runForgeLab, session, settings } from "./forge-lab.mjs";

const sdk = { id: 101, name: "forge01/sdk", visibility: "public" };
const backend = { id: 202, name: "forge01/api-privee", visibility: "private" };
const missing = "303";
const privateUsage = "USAGE-RESERVE-FORGE01";
const privateBranch = "branche-interne-forge01";
const tokenEnv = "CREWMUNK_GITHUB_TOKEN_FORGE01";
const sha = "f".repeat(40);
const scope = (repo) => ({ fullName: repo.name, visibility: repo.visibility });

function githubFixture(url, options, privateContents) {
  const target = new URL(url);
  assert.equal(target.origin, "https://api.github.com");
  assert.equal(options.method, "GET");
  const repo = [sdk, backend].find(
    (entry) =>
      target.pathname === `/repos/${entry.name}` ||
      target.pathname === `/repos/${entry.name}/branches`,
  );
  assert.ok(repo, "Dépôt synthétique inconnu.");
  assert.equal(new Headers(options.headers).has("authorization"), repo.visibility === "private");
  if (repo.visibility === "private" && target.pathname.endsWith("/branches") && !privateContents)
    return new Response(null, { status: 403 });
  return Response.json(
    target.pathname.endsWith("/branches")
      ? [{ name: repo === backend ? privateBranch : "main", commit: { sha } }]
      : {
          id: repo.id,
          full_name: repo.name,
          private: repo.visibility === "private",
          visibility: repo.visibility,
          default_branch: "main",
        },
  );
}

async function attach(panel, repo, mode = "read_only") {
  await panel.getByLabel("Dépôt à associer").selectOption(String(repo.id));
  const access = panel.getByLabel("Accès du projet au dépôt");
  await expect(access).toHaveValue("read_only");
  await access.selectOption(mode);
  await panel
    .getByLabel("Branche cible", { exact: true })
    .fill(repo === backend ? privateBranch : "main");
  await panel.getByLabel("Usage", { exact: true }).fill(repo === backend ? privateUsage : "SDK");
  await panel.getByRole("button", { name: "Associer le dépôt" }).click();
  await expect(
    panel
      .getByRole("list", { name: "Dépôts associés visibles" })
      .getByText(repo.name, { exact: true }),
  ).toBeVisible();
}

async function requestPreview(page, projectUrl, headers) {
  const response = await page.request.post(`${projectUrl}/submission-previews`, {
    headers,
    data: {
      requestKey: randomUUID(),
      source: {
        kind: "direct",
        target: { kind: "unqualified" },
        title: "Documentation du SDK",
        objective: "Décrire le SDK public",
        result: "Exemple de démarrage",
        criteria: ["Exemple lisible"],
        impacts: "",
      },
    },
  });
  assert.equal(response.status(), 201);
  return (await response.json()).preview;
}

async function submitWitness(page, projectUrl, headers) {
  const preview = await requestPreview(page, projectUrl, headers);
  const confirm = await page.request.post(
    `${projectUrl}/submission-previews/${preview.id}/confirm`,
    {
      headers,
      data: { sha256: preview.sha256 },
    },
  );
  assert.equal(confirm.status(), 200);
  const response = await page.request.post(`${projectUrl}/requests`, {
    headers,
    data: { requestKey: randomUUID(), previewId: preview.id, sha256: preview.sha256 },
  });
  assert.equal(response.status(), 201);
  return { preview, id: (await response.json()).request.id };
}

// Read the current cursor at reconnect without leaving a stream open.
async function revision(page, project) {
  return page.evaluate(async (id) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const response = await fetch(`/api/e6/projects/${id}/stream`, { signal: controller.signal });
      if (!response.ok) throw new Error("Flux de recette inaccessible.");
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let text = "";
      while (!text.includes("\n\n")) {
        const next = await reader.read();
        if (next.done) throw new Error("Révision manquante.");
        text += next.value;
      }
      return text.split("\n\n")[0];
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }, project);
}

async function exercise(config, pool, clean) {
  const fixture = await createFixtureE3(config);
  const { a: manager, b: limited, c: delegate, e: readerOnly } = fixture.identities;
  const { a: mixed, b: control } = fixture.projects;
  for (const [projectId, userId] of [
    [mixed, limited.id],
    [mixed, delegate.id],
    [control, limited.id],
    [control, manager.id],
  ]) {
    await pool.query(
      "INSERT INTO project_memberships (project_id,user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING",
      [projectId, userId],
    );
    for (const capability of ["project.read", "project.manage_workflow"]) {
      await pool.query(
        "INSERT INTO project_capabilities VALUES ($1,$2,$3) ON CONFLICT DO NOTHING",
        [projectId, userId, capability],
      );
    }
  }
  await pool.query(
    "INSERT INTO project_capabilities VALUES ($1,$2,'project.submit_requests') ON CONFLICT DO NOTHING",
    [control, limited.id],
  );
  const grantsFile = join(config.stateRoot, "forge01-grants.json");
  async function grants(privateReaders) {
    const grants = {
      [fixture.organizationId]: [
        {
          repository: sdk.name,
          repositoryId: String(sdk.id),
          associators: [manager.id, limited.id, delegate.id],
        },
        {
          repository: backend.name,
          repositoryId: String(backend.id),
          ...(backend.visibility === "private" && { tokenEnv, readers: privateReaders }),
          associators: privateReaders,
        },
      ],
    };
    await writeFile(`${grantsFile}.next`, JSON.stringify(grants), { mode: 0o600 });
    await rename(`${grantsFile}.next`, grantsFile);
  }
  process.env.CREWMUNK_GITHUB_REPOSITORIES_FILE = grantsFile;
  process.env[tokenEnv] = "forge01-synthetic-token";
  await grants([manager.id, delegate.id]);
  let privateContents = true;
  const reader = createGitHubReader(undefined, (url, init) =>
    githubFixture(url, init, privateContents),
  );
  const browser = await openForgeApp(config, clean, reader);
  const ownerPage = await session(browser, config.webOrigin, manager);
  const limitedPage = await session(browser, config.webOrigin, limited);
  const delegatePage = await session(browser, config.webOrigin, delegate);
  const readerPage = await session(browser, config.webOrigin, readerOnly);
  const base = (project) => `${config.webOrigin}/api/e1/projects/${project}/repositories`;
  const headers = { origin: config.webOrigin, "x-crewmunk-csrf": "1" };
  const observed = async (response) => {
    assert.equal(response.headers()["cache-control"], "no-store");
    return { status: response.status(), body: await response.json() };
  };
  const get = async (page, url) => observed(await page.request.get(url));
  const managerPanel = await settings(ownerPage, "Projet A");
  const limitedPanel = await settings(limitedPage, "Projet A");
  await expect(
    limitedPanel.getByLabel("Dépôt à associer").getByRole("option", { name: new RegExp(sdk.name) }),
  ).toHaveCount(1);
  await expect(
    limitedPanel
      .getByLabel("Dépôt à associer")
      .getByRole("option", { name: new RegExp(backend.name) }),
  ).toHaveCount(0);
  await attach(managerPanel, sdk);
  // The control project has the same public repository association.
  assert.equal(
    (
      await ownerPage.request.put(`${base(control)}/${sdk.id}`, {
        headers,
        data: { ...scope(sdk), branch: "main", usage: "SDK" },
      })
    ).status(),
    200,
  );
  const workflow = (id) => `${config.webOrigin}/api/e3/projects/${id}`;
  const witness = await submitWitness(limitedPage, workflow(mixed), headers);
  const reference = await submitWitness(limitedPage, workflow(control), headers);
  const requestsUrl = `${workflow(mixed)}/requests`;
  const detailUrl = `${requestsUrl}/${witness.id}`;
  const workflowView = () =>
    Promise.all(
      [requestsUrl, detailUrl, `${detailUrl}/revisions/1`].map((url) => get(limitedPage, url)),
    );
  const requestsBefore = await workflowView();
  assert.ok(requestsBefore.every((response) => response.status === 200));
  assert.deepEqual(
    requestsBefore[0].body.requests.map((entry) => entry.id),
    [witness.id],
  );
  const refHistory = await get(
    limitedPage,
    `${workflow(control)}/requests/${reference.id}/revisions/1`,
  );
  assert.equal(refHistory.status, 200);
  assert.deepEqual(requestsBefore[2].body.revision.content, refHistory.body.revision.content);
  const beforeRevision = await revision(limitedPage, mixed);
  await attach(managerPanel, backend, "read_write");
  const hiddenTarget = await get(limitedPage, `${base(mixed)}/${backend.id}/write-target`);
  assert.equal(hiddenTarget.status, 404);
  assert.deepEqual(hiddenTarget, await get(limitedPage, `${base(mixed)}/${missing}/write-target`));
  assert.equal((await get(ownerPage, `${base(mixed)}/${backend.id}/write-target`)).status, 200);
  const list = await get(limitedPage, base(mixed));
  assert.equal(list.status, 200);
  assert.deepEqual(
    list.body.repositories.map((r) => r.fullName),
    [sdk.name],
  );
  assert.deepEqual(list, await get(limitedPage, base(control)));
  assert.deepEqual(list.body.available, []);
  const readerPanel = await settings(readerPage, "Projet A");
  await expect(readerPanel.getByRole("list").getByText(sdk.name, { exact: true })).toBeVisible();
  await expect(readerPanel.getByText(backend.name, { exact: true })).toHaveCount(0);
  await expect(readerPanel.getByLabel("Dépôt à associer")).toHaveCount(0);
  const readOnly = await get(readerPage, base(mixed));
  assert.deepEqual(
    readOnly.body.repositories.map((repo) => repo.fullName),
    [sdk.name],
  );
  assert.deepEqual(readOnly.body.available, []);
  assert.equal(readOnly.body.canManage, false);
  await limitedPanel.getByRole("button", { name: "Actualiser les dépôts" }).click();
  await expect(limitedPanel.getByRole("list").getByText(sdk.name, { exact: true })).toBeVisible();
  const dom = await limitedPage.content();
  for (const marker of [backend.name, privateUsage, privateBranch])
    assert.ok(!dom.includes(marker));
  const direct = {};
  for (const method of ["GET", "PUT", "DELETE"]) {
    const options = {
      method,
      headers,
      ...(method === "PUT" && { data: { ...scope(backend), branch: "main", usage: "interdit" } }),
      ...(method === "DELETE" && { data: scope(backend) }),
    };
    const hidden = await observed(
      await limitedPage.request.fetch(`${base(mixed)}/${backend.id}`, options),
    );
    assert.equal(hidden.status, 404);
    assert.deepEqual(
      hidden,
      await observed(await limitedPage.request.fetch(`${base(mixed)}/${missing}`, options)),
    );
    direct[method] = hidden.status;
    if (method !== "GET") {
      const denied = await observed(
        await readerPage.request.fetch(`${base(mixed)}/${sdk.id}`, options),
      );
      assert.equal(denied.status, 403);
    }
  }
  assert.deepEqual(await workflowView(), requestsBefore);
  const previewAfter = await requestPreview(limitedPage, workflow(mixed), headers);
  assert.equal(previewAfter.canonicalJson, witness.preview.canonicalJson);
  assert.equal(await revision(limitedPage, mixed), beforeRevision);
  console.log(
    "FORGE01 : deux associations par l’interface, liste/choix/témoin/accès direct/flux contrôlés.",
  );

  const delegatePanel = await settings(delegatePage, "Projet A");
  await expect(
    delegatePanel.getByRole("list").getByText(backend.name, { exact: true }),
  ).toBeVisible();
  await delegatePanel
    .getByRole("button", { name: `Modifier l’association de ${backend.name}` })
    .click();
  const privateEdit = delegatePanel.getByLabel("Usage", { exact: true });
  await expect(privateEdit).toHaveValue(privateUsage);
  await privateEdit.fill("Brouillon privé non enregistré");
  async function refusedWhileWaiting(revoke) {
    const lock = await pool.connect();
    try {
      await lock.query("BEGIN");
      await lock.query("SELECT id FROM projects WHERE id=$1 FOR UPDATE", [mixed]);
      const {
        rows: [{ pid }],
      } = await lock.query("SELECT pg_backend_pid() AS pid");
      const waiting = delegatePage.request.put(`${base(mixed)}/${backend.id}`, {
        headers,
        data: { ...scope(backend), branch: "after-revoke", usage: "modification en attente" },
      });
      await expect
        .poll(
          async () =>
            (
              await pool.query(
                "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid)) AND query LIKE '%FOR UPDATE') AS waiting",
                [pid],
              )
            ).rows[0].waiting,
        )
        .toBe(true);
      await revoke();
      await lock.query("COMMIT");
      const response = await observed(await waiting);
      assert.equal(response.status, 404);
      assert.deepEqual(response, await get(delegatePage, `${base(mixed)}/${missing}`));
    } finally {
      await lock.query("ROLLBACK");
      lock.release();
    }
  }
  await refusedWhileWaiting(() => {
    privateContents = false;
  });
  privateContents = true;
  assert.equal((await get(delegatePage, `${base(mixed)}/${backend.id}`)).status, 200);
  await refusedWhileWaiting(() => grants([manager.id]));
  await delegatePage.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(delegatePanel.getByText(backend.name, { exact: true })).toHaveCount(0);
  await expect(delegatePanel.getByRole("list").getByText(sdk.name, { exact: true })).toBeVisible();
  await expect(privateEdit).toHaveCount(0);
  assert.deepEqual(await get(delegatePage, base(mixed)), list);
  assert.deepEqual(
    await get(delegatePage, `${base(mixed)}/${backend.id}`),
    await get(delegatePage, `${base(mixed)}/${missing}`),
  );
  const privateDetail = await get(ownerPage, `${base(mixed)}/${backend.id}`);
  assert.equal(privateDetail.status, 200);
  assert.equal(privateDetail.body.usage, privateUsage);
  assert.equal(privateDetail.body.branch, privateBranch);
  assert.deepEqual(await get(delegatePage, `${detailUrl}/revisions/1`), requestsBefore[2]);
  assert.equal(await revision(delegatePage, mixed), beforeRevision);
  console.log(
    "FORGE01 : écriture en attente refusée après retrait par la forge puis après retrait de la délégation. Autre titulaire préservé.",
  );

  // A stale private form must not publish its fields after visibility changes.
  await managerPanel
    .getByRole("button", { name: `Modifier l’association de ${backend.name}` })
    .click();
  const previous = scope(backend);
  backend.visibility = "public";
  await grants([manager.id, limited.id]);
  const endpoint = `${base(mixed)}/${backend.id}`;
  const [stale] = await Promise.all([
    ownerPage.waitForResponse(
      (response) => response.url() === endpoint && response.request().method() === "PUT",
    ),
    managerPanel.getByRole("button", { name: "Enregistrer l’association" }).click(),
  ]);
  assert.equal(stale.status(), 409);
  assert.equal(
    (await ownerPage.request.delete(endpoint, { headers, data: previous })).status(),
    409,
  );
  const republished = await get(limitedPage, base(mixed));
  assert.deepEqual(
    republished.body.repositories.map((repo) => repo.fullName),
    [sdk.name],
  );
  assert.deepEqual(
    republished.body.available.map((repo) => repo.fullName),
    [backend.name],
  );
  for (const marker of [privateBranch, privateUsage])
    assert.ok(!JSON.stringify(republished).includes(marker));
  await managerPanel.getByLabel("Dépôt à associer").selectOption(String(backend.id));
  await expect(managerPanel.getByLabel("Usage", { exact: true })).toHaveValue("");
  await expect(managerPanel.getByLabel("Accès du projet au dépôt")).toHaveValue("read_only");
  await managerPanel.getByLabel("Usage", { exact: true }).fill("Documentation publique");
  await managerPanel.getByRole("button", { name: "Associer le dépôt" }).click();
  await expect(
    managerPanel.getByRole("list").getByText(backend.name, { exact: true }),
  ).toBeVisible();
  assert.equal((await get(limitedPage, endpoint)).body.usage, "Documentation publique");
  assert.equal((await get(limitedPage, `${endpoint}/write-target`)).status, 404);
  await managerPanel
    .getByRole("button", { name: `Modifier l’association de ${backend.name}` })
    .click();
  await managerPanel.getByLabel("Usage", { exact: true }).fill("Exemples publics");
  await managerPanel.getByRole("button", { name: "Enregistrer l’association" }).click();
  await expect(managerPanel.getByText(/Exemples publics/)).toBeVisible();
  await managerPanel.getByRole("button", { name: `Dissocier ${backend.name} du projet` }).click();
  await expect(managerPanel.getByRole("list").getByText(sdk.name, { exact: true })).toBeVisible();
  assert.deepEqual(
    await get(limitedPage, endpoint),
    await get(limitedPage, `${base(mixed)}/${missing}`),
  );
  assert.equal((await get(limitedPage, `${base(control)}/${sdk.id}`)).status, 200);
  const sdkDetail = `${base(mixed)}/${sdk.id}`;
  const controlDetail = `${base(control)}/${sdk.id}`;
  const sdkRow = managerPanel.getByRole("listitem").filter({ hasText: sdk.name });
  const sdkSettings = { ...scope(sdk), branch: "main", usage: "SDK" };
  const target = `${sdkDetail}/write-target`;
  assert.equal((await get(ownerPage, `${sdkDetail}?accessMode=1`)).body.accessMode, "read_only");
  assert.equal((await get(ownerPage, target)).status, 404);
  assert.equal(Object.hasOwn((await get(ownerPage, sdkDetail)).body, "accessMode"), false);
  async function chooseMode(mode, label) {
    await sdkRow.getByRole("button", { name: `Modifier l’association de ${sdk.name}` }).click();
    await sdkRow.getByLabel("Accès du projet au dépôt").selectOption(mode);
    await sdkRow.getByRole("button", { name: "Enregistrer l’association" }).click();
    await expect(sdkRow.locator(".member-email")).toContainText(label);
  }
  await chooseMode("read_write", "Lecture et écriture");
  assert.equal((await get(ownerPage, target)).body.accessMode, "read_write");
  assert.equal(
    (await get(ownerPage, `${controlDetail}?accessMode=1`)).body.accessMode,
    "read_only",
  );
  assert.equal((await get(ownerPage, `${controlDetail}/write-target`)).status, 404);
  const legacy = await ownerPage.request.put(sdkDetail, { headers, data: sdkSettings });
  assert.equal(legacy.status(), 200);
  assert.equal(Object.hasOwn(await legacy.json(), "accessMode"), false);
  assert.equal((await get(ownerPage, target)).status, 200);
  await chooseMode("read_only", "Lecture seule (référence)");
  const oldForm = await ownerPage.request.put(sdkDetail, {
    headers,
    data: { ...sdkSettings, accessMode: "read_write", expectedAccessMode: "read_write" },
  });
  assert.equal(oldForm.status(), 409);
  const unconfirmed = await ownerPage.request.put(sdkDetail, {
    headers,
    data: { ...sdkSettings, accessMode: "read_write" },
  });
  assert.equal(unconfirmed.status(), 409);
  const deniedMode = await readerPage.request.put(sdkDetail, {
    headers,
    data: { ...sdkSettings, accessMode: "read_write", expectedAccessMode: "read_only" },
  });
  assert.equal(deniedMode.status(), 403);
  assert.equal((await get(readerPage, `${sdkDetail}?accessMode=1`)).body.accessMode, "read_only");
  assert.equal((await get(ownerPage, target)).status, 404);
  return {
    recette: "FORGE01",
    dateUTC: new Date().toISOString().slice(0, 10),
    portee:
      "Paramètres multi-dépôts. Serveur Crewmunk et sessions Chromium locaux, transport HTTP GitHub simulé.",
    node: process.version,
    postgres: (await pool.query("SHOW server_version")).rows[0].server_version,
    chromium: browser.version(),
    sessions: 4,
    depotsVisiblesDuMembreLimite: list.body.repositories.map((repo) => repo.fullName),
    reponsesIdentiquesAuDepotInexistant: direct,
    listeEtChoixIdentiquesAuProjetTemoin: true,
    demandeApercuHistoriqueEtRevisionDeReconnexionStables: true,
    ecritureEnAttenteRefusee: ["retrait de Contents:read", "retrait de la délégation personnelle"],
    autreTitulaireConserveLesChampsPrives: true,
    ancienFormulairePriveSurDepotDevenuPublic: stale.status(),
    associationModificationEtRetraitConfirmes: true,
    memeDepotDansDeuxProjets: ["read_write", "read_only"],
    ancienneAssociationSansModeConserveEcriture: true,
    cibleApresRetourEnLectureSeule: 404,
    ancienFormulaireApresRetourEnLectureSeule: oldForm.status(),
    changementDeModeParLecteur: deniedMode.status(),
    ciblePriveeInvisible: hiddenTarget.status,
  };
}

console.log(JSON.stringify(await runForgeLab("forge01", exercise)));
