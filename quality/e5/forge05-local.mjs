import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { createFixtureE3 } from "../../apps/api/dist/fixture-e3.js";
import { createGitHubReader } from "../../apps/api/dist/workflow/git-reader.js";
import { createGithubProvisioner } from "../../apps/api/dist/workflow/github-creation.js";
import { createGithubIntegration } from "../../apps/api/dist/workflow/github-integration.js";
import { createGithubPr } from "../../apps/api/dist/workflow/github-pr.js";
import { createGithubPublication } from "../../apps/api/dist/workflow/github-publication.js";
import { createPrModel } from "../../apps/api/dist/workflow/pr-model.js";
import { checkTrackingOffline } from "../../apps/web/test/github-tracking-lifecycle.mjs";
import { openProjectRequests } from "../e2e/project-rail.mjs";
import { asRuleManager } from "../e6/rule-manager.mjs";
import { openForgeApp, runForgeLab, session } from "./forge-lab.mjs";
import { bareRepository, guardOrigin, localForge } from "./forge05-fixture.mjs";

async function writeJson(path, value) {
  await writeFile(`${path}.next`, JSON.stringify(value), { mode: 0o600 });
  await rename(`${path}.next`, path);
}

async function panelFor(page, title) {
  await page.bringToFront();
  await openProjectRequests(page, "Projet A");
  await page
    .getByRole("navigation", { name: "Demandes du projet" })
    .getByRole("button", { name: new RegExp(title) })
    .click();
  // S6: chosen in Requests, then followed; the PR tracking is part of the Work area.
  await page
    .getByRole("navigation", { name: "Projets et navigation", exact: true })
    .getByRole("link", { name: "Travail", exact: true })
    .click();
  const panel = page.getByRole("region", { name: "Suivi des PR GitHub" });
  await panel.getByRole("button", { name: "Ouvrir le suivi des PR GitHub" }).click();
  return panel;
}

async function approvedRequest(call, manager, voter, reviewerId, base, title, ruler) {
  const { preview } = await call(
    manager,
    "POST",
    `${base}/submission-previews`,
    {
      requestKey: randomUUID(),
      source: {
        kind: "direct",
        target: { kind: "unqualified" },
        title,
        objective: title,
        result: "Changements de code intégrés",
        criteria: ["PR vérifiées"],
        impacts: "",
      },
    },
    201,
  );
  await call(manager, "POST", `${base}/submission-previews/${preview.id}/confirm`, {
    sha256: preview.sha256,
  });
  let { request } = await call(
    manager,
    "POST",
    `${base}/requests`,
    {
      requestKey: randomUUID(),
      previewId: preview.id,
      sha256: preview.sha256,
    },
    201,
  );
  const url = `${base}/requests/${request.id}`;
  async function edit(page, method, path, payload, status = 200) {
    ({ request } = await call(
      page,
      method,
      `${url}/${path}`,
      {
        requestKey: randomUUID(),
        expectedVersion: request.version,
        ...payload,
      },
      status,
    ));
  }
  await edit(manager, "PUT", "triage", { channel: "application", risk: "medium", priority: 2 });
  // D16: a manager who does not write the plan sets its rule.
  await ruler.lend(() =>
    edit(ruler.page, "PUT", "decision-rule", {
      rule: {
        mode: "named",
        reviewerIds: [reviewerId],
        businessReviewerIds: [],
        technicalReviewerIds: [],
        independent: true,
      },
    }),
  );
  await edit(manager, "PUT", "plan", {
    plan: {
      format: "e3-plan-v1",
      tasks: [
        {
          key: "integrer",
          title: "Préparer les changements",
          deliverable: "Candidate locale",
          criteria: ["Relue"],
          dependencies: [],
        },
      ],
    },
  });
  await edit(
    voter,
    "POST",
    "decisions",
    { basisHash: request.approvalBasisHash, choice: "approve", comment: "Plan accepté" },
    201,
  );
  return { id: request.id, tracking: `${url}/forge-pulls` };
}

async function exercise(config, pool, clean) {
  const fixture = await createFixtureE3(config);
  const project = fixture.projects.a;
  const { a: owner, b: reviewer, e: sdkReader } = fixture.identities;
  const sdk = bareRepository(config.stateRoot, "101", "forge05/sdk", "public", [7, 8, 9]);
  const api = bareRepository(config.stateRoot, "202", "forge05/api-interne", "private", [7]);
  const privateRead = randomUUID();
  const guardToken = randomUUID();
  const directory = join(config.stateRoot, "repositories.json");
  const manifest = join(config.stateRoot, "integrations.json");
  const readTokenEnv = "CREWMUNK_GITHUB_TOKEN_FORGE05_PRIVATE";
  process.env[readTokenEnv] = privateRead;
  process.env.CREWMUNK_GITHUB_REPOSITORIES_FILE = directory;
  process.env.CREWMUNK_GITHUB_MERGE_POLICIES_FILE = manifest;
  process.env.CREWMUNK_GITHUB_MERGE_GUARD_URL = guardOrigin;
  process.env.CREWMUNK_GITHUB_MERGE_GUARD_TOKEN = guardToken;
  const grants = (readers) =>
    writeJson(directory, {
      [fixture.organizationId]: [sdk, api].map((r) => ({
        repository: r.name,
        repositoryId: r.id,
        associators: [owner.id],
        ...(r === api && { readers, tokenEnv: readTokenEnv }),
      })),
    });
  await grants([owner.id]);
  const policies = [];
  await writeJson(manifest, policies);
  const forge = localForge([sdk, api], privateRead, guardToken);
  const reader = createGitHubReader(undefined, forge.transport);
  const browser = await openForgeApp(
    config,
    clean,
    reader,
    createGithubProvisioner(reader.creationGrants, forge.transport),
    { github: createGithubPr(forge.transport), model: createPrModel(forge.transport) },
    createGithubPublication(forge.transport),
    createGithubIntegration(forge.transport),
  );
  const manager = await session(browser, config.webOrigin, owner);
  const voter = await session(browser, config.webOrigin, reviewer);
  const limited = await session(browser, config.webOrigin, sdkReader);
  // D16: c holds project.manage_workflow only while it sets each plan's rule.
  const ruler = {
    page: await session(browser, config.webOrigin, fixture.identities.c),
    lend: (command) => asRuleManager(pool, project, fixture.identities.c.id, command),
  };
  const headers = { origin: config.webOrigin, "x-crewmunk-csrf": "1" };
  async function receive(response, expected) {
    const status = response.status();
    assert.equal(response.headers()["cache-control"], "no-store");
    const data = status === 204 ? null : await response.json();
    assert.ok(
      [expected].flat().includes(status),
      `${new URL(response.url()).pathname} → ${status} (${data?.error?.code ?? "succès"}), attendu ${expected}. ${forge.calls.violations.join(", ")}`,
    );
    if (status === 204) assert.equal(Number(response.headers()["content-length"] ?? 0), 0);
    return data;
  }
  async function call(page, method, url, data, expected = 200) {
    return receive(
      await page.request.fetch(url, { method, headers, ...(data && { data }) }),
      expected,
    );
  }
  async function clickPost(page, button, url, expected) {
    const [response] = await Promise.all([
      page.waitForResponse((r) => r.url() === url && r.request().method() === "POST"),
      button.click(),
    ]);
    return receive(response, expected);
  }
  const binding = `${config.webOrigin}/api/e1/projects/${project}/repositories`;
  const projectUrl = `${config.webOrigin}/api/e3/projects/${project}`;
  async function bind(repo, accessMode, expectedAccessMode) {
    return call(manager, "PUT", `${binding}/${repo.id}`, {
      fullName: repo.name,
      visibility: repo.visibility,
      branch: "main",
      usage: "",
      accessMode,
      ...(expectedAccessMode && { expectedAccessMode }),
    });
  }
  for (const repo of [sdk, api]) await bind(repo, "read_write");
  async function scenario(title, number) {
    const { id, tracking } = await approvedRequest(
      call,
      manager,
      voter,
      reviewer.id,
      projectUrl,
      title,
      ruler,
    );
    forge.permit(project, id);
    policies.push({
      projectId: project,
      requestId: id,
      repositoryId: sdk.id,
      fullName: sdk.name,
      visibility: sdk.visibility,
      number,
      baseRef: "main",
      revision: "1",
      integrators: [owner.id],
    });
    await writeJson(manifest, policies);
    const list = (page = manager) => call(page, "GET", tracking);
    const target = (repoId) => `${tracking}/repositories/${repoId}`;
    const link = (repoId, prNumber, page = manager, status = 204) =>
      call(page, "POST", target(repoId), { number: prNumber }, status);
    const action = (repoId, prNumber, command, digest, status, page = manager) =>
      call(page, "POST", `${target(repoId)}/${prNumber}/${command}`, { digest }, status);
    const row = async () =>
      (await list()).pulls.find((r) => r.repositoryId === sdk.id && r.number === number);
    async function authorize() {
      const proposed = await row();
      assert.equal(proposed.action, "authorize");
      await action(sdk.id, number, "authorize", proposed.digest, 204);
      const authorized = await row();
      assert.equal(authorized.action, "merge");
      assert.equal(authorized.digest, proposed.digest);
      return authorized.digest;
    }
    return { id, list, target, link, action, row, authorize };
  }
  const title = "Intégrer les changements de documentation";
  const main = await scenario(title, 7);
  const managerPanel = await panelFor(manager, title);
  async function associate(repo) {
    await manager.bringToFront();
    await managerPanel.getByLabel("Dépôt de la PR").selectOption(repo.id);
    await managerPanel.getByLabel("Numéro de la PR").fill("7");
    await clickPost(
      manager,
      managerPanel.getByRole("button", { name: "Associer la PR" }),
      main.target(repo.id),
      204,
    );
    await expect(managerPanel.getByRole("article", { name: `${repo.name} · PR #7` })).toBeVisible();
  }
  await associate(sdk);
  const beforePrivate = await main.list(limited);
  const limitedPanel = await panelFor(limited, title);
  await expect(
    limitedPanel.getByText("sdk en attente d’intégration", { exact: true }),
  ).toBeVisible();
  const sdkOnlyText = await limitedPanel.innerText();
  await associate(api);
  await main.link(api.id, 7);
  await main.link(sdk.id, 7);
  const both = await main.list();
  assert.equal(both.visibleRepositories, 2);
  assert.equal(both.integratedRepositories, 0);
  assert.equal(both.pulls.length, 2);
  const publicRow = both.pulls.find((r) => r.repositoryId === sdk.id);
  const privateRow = both.pulls.find((r) => r.repositoryId === api.id);
  for (const field of ["baseRef", "baseSha", "headRef", "headSha", "number"]) {
    assert.equal(publicRow[field], privateRow[field]);
  }
  assert.equal(privateRow.action, null);
  assert.equal(privateRow.status, "pending");
  forge.faults.hiddenPrivateNumber = 7;
  try {
    const hidden = await main.list();
    assert.ok(hidden.linkableRepositories.some((r) => r.repositoryId === api.id));
    assert.deepEqual(hidden.pulls, [publicRow]);
    assert.equal(hidden.visibleRepositories, 1);
    assert.equal(hidden.integratedRepositories, 0);
    assert.deepEqual(hidden.notifications, []);
    for (const command of ["authorize", "merge"]) {
      const unknown = await main.action(api.id, 123, command, publicRow.digest, 404);
      assert.deepEqual(await main.action(api.id, 7, command, publicRow.digest, 404), unknown);
    }
  } finally {
    forge.faults.hiddenPrivateNumber = null;
  }
  assert.deepEqual(await main.list(), both);
  assert.deepEqual(await main.list(limited), beforePrivate);
  await limited.bringToFront();
  await limitedPanel.getByRole("button", { name: "Actualiser le suivi des PR" }).click();
  await expect(
    limitedPanel.getByText("sdk en attente d’intégration", { exact: true }),
  ).toBeVisible();
  assert.equal(await limitedPanel.innerText(), sdkOnlyText);
  assert.ok(!(await limited.content()).includes(api.name));
  assert.equal(beforePrivate.visibleRepositories, 1);
  assert.equal(beforePrivate.pulls[0].action, null);
  assert.equal(beforePrivate.pulls[0].digest, null);
  await main.action(sdk.id, 7, "merge", publicRow.digest, 409);
  await main.action(sdk.id, 7, "authorize", publicRow.digest, 403, limited);
  for (const command of ["authorize", "merge"]) {
    const absent = await main.action("9999", 7, command, publicRow.digest, 404, limited);
    assert.deepEqual(await main.action(api.id, 7, command, publicRow.digest, 404, limited), absent);
    await main.action(api.id, 7, command, publicRow.digest, 403);
  }
  assert.deepEqual(
    await main.link(api.id, 7, limited, 404),
    await main.link("9999", 7, limited, 404),
  );
  assert.deepEqual(forge.calls.puts, []);
  process.env.CREWMUNK_GITHUB_MERGE_GUARD_URL = "";
  try {
    assert.equal((await main.row()).action, null);
    await main.action(sdk.id, 7, "authorize", publicRow.digest, 409);
  } finally {
    process.env.CREWMUNK_GITHUB_MERGE_GUARD_URL = guardOrigin;
  }
  for (const [field, value] of [
    ["protected", false],
    ["checksPassed", false],
    ["reviewsApproved", false],
    ["checkIssuer", "contributeur"],
    ["reviewer", "contributeur"],
  ]) {
    const old = sdk.state(7)[field];
    sdk.changePull(7, { [field]: value });
    assert.equal((await main.row()).action, null);
    await main.action(sdk.id, 7, "authorize", publicRow.digest, 409);
    sdk.changePull(7, { [field]: old });
  }
  assert.deepEqual(forge.calls.puts, []);
  // CLR-B4: two integrators of one PR. A digest read before the other's authorization cannot
  // replace it; a fresh read names that authorization and supersedes it by compare-and-set.
  const pull7 = async () =>
    (
      await pool.query(
        "SELECT status, operation_id, approval->>'actor' AS actor FROM github_request_pulls WHERE request_id=$1 AND repository_id=$2 AND pr_number=7",
        [main.id, sdk.id],
      )
    ).rows[0];
  const attempts7 = async () =>
    (
      await pool.query(
        `SELECT a.operation_id, a.actor_id, a.supersedes, count(r.operation_id)::int AS rejections
         FROM github_request_pull_attempts a LEFT JOIN github_request_pull_rejections r USING (operation_id)
         WHERE a.request_id=$1 AND a.repository_id=$2 AND a.pr_number=7
         GROUP BY a.operation_id, a.actor_id, a.supersedes, a.created_at ORDER BY a.created_at`,
        [main.id, sdk.id],
      )
    ).rows;
  const integrators = policies[0].integrators;
  policies[0].integrators = [owner.id, reviewer.id];
  await writeJson(manifest, policies);
  const rival = async () =>
    (await main.list(voter)).pulls.find((r) => r.repositoryId === sdk.id && r.number === 7);
  const staleRival = await rival();
  assert.equal(staleRival.action, "authorize");
  const ownerDigest = await main.authorize();
  const ownerAuthorization = await pull7();
  await main.action(sdk.id, 7, "authorize", staleRival.digest, 409, voter);
  assert.deepEqual(await pull7(), ownerAuthorization);
  const freshRival = await rival();
  assert.equal(freshRival.action, "authorize");
  assert.notEqual(freshRival.digest, staleRival.digest);
  await main.action(sdk.id, 7, "authorize", freshRival.digest, 204, voter);
  const rivalAuthorization = await pull7();
  assert.equal(rivalAuthorization.actor, reviewer.id);
  assert.equal((await rival()).action, "merge");
  await main.action(sdk.id, 7, "merge", ownerDigest, 409);
  assert.deepEqual(await attempts7(), [
    {
      operation_id: ownerAuthorization.operation_id,
      actor_id: owner.id,
      supersedes: null,
      rejections: 0,
    },
    {
      operation_id: rivalAuthorization.operation_id,
      actor_id: reviewer.id,
      supersedes: ownerAuthorization.operation_id,
      rejections: 0,
    },
  ]);
  policies[0].integrators = integrators;
  await writeJson(manifest, policies);
  assert.deepEqual(forge.calls.puts, []);
  const rejectedOperations = [];
  const originalHead = sdk.tip(publicRow.headRef);
  const races = [
    {
      name: "tête avancée",
      change: () => sdk.moveBranch(publicRow.headRef, sdk.advanced, originalHead),
      verify: () => assert.equal(sdk.tip(publicRow.headRef), sdk.advanced),
      restore: () => sdk.moveBranch(publicRow.headRef, originalHead, sdk.advanced),
    },
    {
      name: "PR redirigée vers une branche au même commit",
      change: () => sdk.changePull(7, { baseRef: "stable" }),
      verify: () => {
        assert.equal(sdk.state(7).baseRef, "stable");
        assert.equal(sdk.tip("stable"), sdk.base);
      },
      restore: () => sdk.changePull(7, { baseRef: "main" }),
    },
    {
      name: "base avancée",
      change: () => sdk.moveBranch("main", sdk.advanced, sdk.base),
      verify: () => assert.equal(sdk.tip("main"), sdk.advanced),
      restore: () => sdk.moveBranch("main", sdk.base, sdk.advanced),
    },
    {
      name: "protection retirée",
      lostRejection: true,
      change: () => sdk.changePull(7, { protected: false }),
      verify: () => assert.equal(sdk.state(7).protected, false),
      restore: () => sdk.changePull(7, { protected: true }),
    },
  ];
  for (const [index, race] of races.entries()) {
    const digest = await main.authorize();
    rejectedOperations.push((await pull7()).operation_id);
    forge.faults.beforeCommit = race.change;
    forge.faults.loseAfter = Boolean(race.lostRejection);
    await main.action(sdk.id, 7, "merge", digest, race.lostRejection ? 503 : 409);
    if (race.lostRejection) {
      assert.equal((await main.row()).action, "reconcile");
      const puts = forge.calls.puts.length;
      await main.action(sdk.id, 7, "merge", digest, 409);
      assert.equal(forge.calls.puts.length, puts);
      assert.ok(forge.calls.gets.includes(forge.calls.puts.at(-1)));
    }
    assert.equal(forge.calls.casRejected, index + 1);
    assert.equal(forge.calls.effects.length, 0);
    assert.equal(sdk.state(7).mergeSha, null);
    race.verify();
    race.restore();
    assert.equal(sdk.tip("main"), sdk.base);
    assert.equal((await main.row()).action, "authorize");
  }
  // Each send the forge rejected stays on record with its operation ID (CLR-B4).
  const history = await attempts7();
  assert.deepEqual(
    history.slice(2).map(({ operation_id, actor_id, rejections }) => ({
      operation_id,
      actor_id,
      rejections,
    })),
    rejectedOperations.map((operation_id) => ({
      operation_id,
      actor_id: owner.id,
      rejections: 1,
    })),
  );
  assert.equal(history[2].supersedes, rivalAuthorization.operation_id);
  await manager.bringToFront();
  await managerPanel.getByRole("button", { name: "Actualiser le suivi des PR" }).click();
  const sdkCard = managerPanel.getByRole("article", { name: `${sdk.name} · PR #7` });
  const privateCard = managerPanel.getByRole("article", { name: `${api.name} · PR #7` });
  await expect(privateCard.getByRole("button")).toHaveCount(0);
  const digest = (await main.row()).digest;
  await clickPost(
    manager,
    sdkCard.getByRole("button", { name: "Autoriser la fusion de cette PR" }),
    `${main.target(sdk.id)}/7/authorize`,
    204,
  );
  assert.equal((await main.row()).status, "authorized");
  await main.action(api.id, 7, "merge", digest, 403);
  forge.faults.loseAfter = true;
  const mergeUrl = `${main.target(sdk.id)}/7/merge`;
  await clickPost(
    manager,
    sdkCard.getByRole("button", { name: "Fusionner sur GitHub" }),
    mergeUrl,
    503,
  );
  assert.equal(forge.calls.effects.length, 1);
  const effect = forge.calls.effects[0];
  assert.equal(effect.repositoryId, sdk.id);
  assert.equal(effect.number, 7);
  const journal = await pool.query(
    "SELECT status, operation_id FROM github_request_pulls WHERE request_id=$1 AND repository_id=$2 AND pr_number=7",
    [main.id, sdk.id],
  );
  assert.deepEqual(journal.rows, [{ status: "sending", operation_id: effect.operation }]);
  assert.equal(sdk.tip("main"), effect.merged);
  assert.deepEqual(sdk.parents(effect.merged), [sdk.base, originalHead]);
  assert.deepEqual(sdk.files(effect.merged), ["README.txt", "note-7.txt"]);
  assert.equal(api.tip("main"), api.base);
  assert.equal(api.state(7).mergeSha, null);
  const uncertain = await main.row();
  assert.equal(uncertain.status, "merging");
  assert.equal(uncertain.action, "reconcile");
  const putsAfterLoss = forge.calls.puts.length;
  await clickPost(
    manager,
    sdkCard.getByRole("button", { name: "Vérifier la fusion sur GitHub" }),
    mergeUrl,
    204,
  );
  await Promise.all([
    main.action(sdk.id, 7, "merge", digest, 204),
    main.action(sdk.id, 7, "merge", digest, 204),
  ]);
  assert.equal(forge.calls.puts.length, putsAfterLoss);
  assert.equal(forge.calls.puts.filter((op) => op === effect.operation).length, 1);
  assert.ok(forge.calls.gets.includes(effect.operation));
  const ownerView = await main.list();
  const limitedView = await main.list(limited);
  const notice = { repositoryId: sdk.id, number: 7, kind: "merged" };
  for (const [view, count] of [
    [ownerView, 2],
    [limitedView, 1],
  ]) {
    assert.equal(view.visibleRepositories, count);
    assert.equal(view.integratedRepositories, 1);
    assert.equal(view.pulls.length, count);
    assert.equal(view.pulls.find((r) => r.repositoryId === sdk.id).status, "merged");
    assert.deepEqual(view.notifications, [notice]);
  }
  assert.equal(ownerView.pulls.find((r) => r.repositoryId === api.id).status, "pending");
  assert.equal(limitedView.linkableRepositories.length, 0);
  assert.ok(!JSON.stringify(limitedView).includes(api.name));
  await expect(managerPanel.getByText("1 dépôt sur 2 intégré", { exact: true })).toBeVisible();
  await expect(privateCard.getByText("En attente d’intégration")).toBeVisible();
  await limited.bringToFront();
  await limitedPanel.getByRole("button", { name: "Actualiser le suivi des PR" }).click();
  await expect(limitedPanel.getByText("sdk intégré", { exact: true })).toBeVisible();
  await expect(limitedPanel.getByRole("article")).toHaveCount(1);
  await expect(limitedPanel.getByText(`PR #7 fusionnée dans ${sdk.name}`)).toBeVisible();
  await expect(
    limitedPanel.getByRole("region", { name: "Notifications de fusion" }).getByRole("listitem"),
  ).toHaveCount(1);
  assert.ok(!(await limited.content()).includes(api.name));

  await manager.bringToFront();
  await checkTrackingOffline(manager, {
    revokePrivate: () => grants([]),
    restorePrivate: () => grants([owner.id]),
  });

  const other = await scenario("Vérifier les autres PR du SDK", 9);
  await other.link(sdk.id, 7);
  await other.link(sdk.id, 8);
  const partial = await other.list();
  assert.equal(partial.pulls.length, 2);
  assert.equal(partial.visibleRepositories, 1);
  assert.equal(partial.integratedRepositories, 0);
  const secondMerge = sdk.externalMerge(8);
  assert.deepEqual(sdk.parents(secondMerge), [effect.merged, sdk.tip("proposition-8")]);
  assert.deepEqual(sdk.files(secondMerge), ["README.txt", "note-7.txt", "note-8.txt"]);
  const complete = await other.list();
  assert.equal(complete.visibleRepositories, 1);
  assert.equal(complete.integratedRepositories, 1);
  assert.ok(complete.pulls.every((pull) => pull.status === "merged"));
  await other.link(sdk.id, 9);
  const beforeRevocation = await other.authorize();
  forge.faults.loseBefore = true;
  await other.action(sdk.id, 9, "merge", beforeRevocation, 503);
  const missingOperation = forge.calls.puts.at(-1);
  const attempted = forge.calls.puts.length;
  await bind(sdk, "read_only", "read_write");
  const reads = forge.calls.gets.filter((op) => op === missingOperation).length;
  await other.action(sdk.id, 9, "merge", beforeRevocation, 503);
  assert.ok(forge.calls.gets.filter((op) => op === missingOperation).length > reads);
  assert.equal(forge.calls.puts.length, attempted);
  assert.equal(sdk.receipt(missingOperation), null);
  assert.equal(sdk.tip("main"), secondMerge);
  assert.equal(sdk.state(9).mergeSha, null);
  assert.equal(forge.calls.effects.length, 1);
  assert.deepEqual(forge.calls.violations, []);
  const postgres = (await pool.query("SHOW server_version")).rows[0].server_version;
  assert.match(postgres, /^18\./);
  return {
    recette: "FORGE05",
    dateUTC: new Date().toISOString().slice(0, 10),
    postgres,
    chromium: browser.version(),
    portee:
      "Application, Chromium, PostgreSQL et deux dépôts Git bare locaux. GitHub et le gardien sont simulés.",
    demandePrincipale: {
      associationsApresRejeu: both.pulls.length,
      numerosEtCommitsInitiauxIdentiques: true,
      habilite: {
        depotsVisibles: ownerView.visibleRepositories,
        depotsIntegres: ownerView.integratedRepositories,
        notifications: ownerView.notifications.length,
      },
      lecteurSdk: {
        depotsVisibles: limitedView.visibleRepositories,
        depotsIntegres: limitedView.integratedRepositories,
        notifications: limitedView.notifications.length,
      },
      jsonEtFicheLecteurIdentiquesAvantEtApresAssociationPrivee: true,
      retraitDeLaLignePriveeApresRevocationHorsLigneEtReponseTardive: true,
      actionsPriveesCommeDepotInexistant: true,
      depotPriveLisibleAvecPrInaccessible: {
        lignesPrivees: 0,
        notificationsPrivees: 0,
        actionsCommePrInconnue: true,
      },
      mandatSdkRefuseSurApi: true,
      etatPrive: "en attente",
      fusionsPrivees: 0,
    },
    gardienLocal: {
      fusionIndisponibleSansGardien: true,
      controlesIndividuelsRefuses: [
        "protection",
        "checks",
        "revues",
        "origine du check",
        "auteur de la revue",
      ],
      refusJusteAvantTransactionGit: races.map((race) => race.name),
      rejetsConditionnels: forge.calls.casRejected,
      tentativesRejeteesConservees: rejectedOperations.length,
      autorisationConcurrente: { lectureAncienne: 409, remplacementExplicite: 204 },
      refusDontLaReponseEstPerdue: { envoi: 503, relectureDuRefus: 409, nouveauMandatRequis: true },
      perteDeReponseApresFusion: 503,
      envoisDeLOperationFusionnee: 1,
      relectureDuRecu: true,
      fusionsDeLApplication: forge.calls.effects.length,
      parentsDuCommitDeFusion: sdk.parents(effect.merged).length,
      envoiIncertainPuisLectureSeule: {
        tentative: 1,
        relectureDuRecuAbsent: 503,
        nouveauxEnvois: 0,
        fusions: 0,
      },
    },
    autreDemande: {
      prDuMemeDepot: complete.pulls.length,
      depotsIntegresAvecUnePrOuverte: partial.integratedRepositories,
      depotsIntegresApresFusionExterne: complete.integratedRepositories,
      fusionsExternesDansLaForgeLocale: 1,
    },
  };
}

console.log(JSON.stringify(await runForgeLab("forge05", exercise)));
