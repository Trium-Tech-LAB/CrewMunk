import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { trackingPanel } from "./forge06-workflows.mjs";

export async function track({
  call,
  manager,
  limited,
  request,
  reference,
  project,
  control,
  base,
  sdk,
  api,
  guard,
  savePolicy,
  owner,
  link,
  forge,
  title,
  mixed,
}) {
  const url = `${base(project)}/requests/${request.id}/forge-pulls`;
  const witness = `${base(control)}/requests/${reference.id}/forge-pulls`;
  const target = (where, key) => `${where}/repositories/${key}`;
  const attach = (page, where, key, status = 204, number = 7) =>
    call(page, "POST", target(where, key), { number }, status);
  const read = (page, where = url) => call(page, "GET", where);
  const act = (repoKey, command, digest, status, page = manager) =>
    call(page, "POST", `${target(url, repoKey)}/7/${command}`, { digest }, status);
  const scopedRow = (response, repo) => response.pulls.find((p) => p.repositoryId === repo.key);
  const row = async (repo) => scopedRow(await read(manager), repo);
  const effects = guard.calls.effects.length;
  guard.permit(project, request.id);
  await savePolicy([
    {
      projectId: project,
      requestId: request.id,
      repositoryId: sdk.key,
      fullName: sdk.name,
      visibility: sdk.visibility,
      number: 7,
      baseRef: "main",
      revision: "1",
      integrators: [owner.id],
    },
  ]);
  await attach(manager, url, sdk.key);
  await attach(manager, witness, sdk.key);
  const baseline = await read(limited);
  assert.deepEqual(baseline, await read(limited, witness));
  const limitedPanel = await trackingPanel(limited, title);
  await expect(limitedPanel.getByRole("article")).toHaveCount(1);
  const initialText = await limitedPanel.innerText();
  const managerPanel = await trackingPanel(manager, title);
  if (mixed) {
    await managerPanel.getByLabel(/Dépôt de la (PR|revue)/).selectOption(api.key);
    await managerPanel.getByLabel(/Numéro de la (PR|revue)/).fill("7");
    await managerPanel.getByRole("button", { name: /Associer la (PR|revue|MR)/ }).click();
    await expect(managerPanel.getByRole("article", { name: `${api.name} · MR !7` })).toBeVisible();
  } else await attach(manager, url, api.key);
  await attach(manager, url, sdk.key);
  await attach(manager, url, api.key);
  const both = await read(manager);
  assert.equal(both.visibleRepositories, 2);
  assert.equal(both.integratedRepositories, 0);
  assert.deepEqual(both.notifications, []);
  assert.equal(both.pulls.length, 2);
  const publicRow = scopedRow(both, sdk);
  const privateRow = scopedRow(both, api);
  if (mixed) {
    const legacy = url.replace("/forge-pulls", "/github-pulls");
    const githubOnly = await read(manager, legacy);
    assert.deepEqual(
      githubOnly.pulls.map((p) => p.repositoryId),
      [sdk.key],
    );
    await attach(manager, legacy, api.key, 404);
    const reviews = url.slice(0, url.lastIndexOf("/"));
    for (const part of ["reviews", "publications"]) {
      await call(
        manager,
        "GET",
        `${reviews}/github-${part}/repositories/${api.key}`,
        undefined,
        404,
      );
      await call(
        manager,
        "GET",
        `${reviews}/gitlab-${part}/repositories/${sdk.key}`,
        undefined,
        404,
      );
    }
  }
  for (const field of ["baseRef", "baseSha", "headRef", "headSha", "number"])
    assert.equal(publicRow[field], privateRow[field]);
  assert.equal(publicRow.protection, "protected");
  assert.equal(privateRow.protection, "unprotected");
  assert.equal(publicRow.action, "authorize");
  assert.equal(privateRow.action, null);
  if (mixed) {
    assert.notEqual(sdk.key, api.key);
    assert.equal(sdk.id, api.id);
    const publicCard = managerPanel.getByRole("article", { name: `${sdk.name} · PR #7` });
    const privateCard = managerPanel.getByRole("article", { name: `${api.name} · MR !7` });
    await expect(publicCard.getByRole("link")).toHaveAttribute(
      "href",
      `https://github.com/${sdk.name}/pull/7`,
    );
    await expect(privateCard.getByRole("link")).toHaveAttribute(
      "href",
      `https://gitlab.com/${api.name}/-/merge_requests/7`,
    );
    await expect(publicCard).toContainText("Branche protégée");
    await expect(privateCard).toContainText("Branche non protégée");
    await expect(privateCard.getByRole("button")).toHaveCount(0);
    forge.faults.unknownProtection = api.key;
    const unknown = await read(manager);
    assert.deepEqual(scopedRow(unknown, sdk), publicRow);
    assert.deepEqual(scopedRow(unknown, api), { ...privateRow, protection: "unknown" });
    assert.deepEqual(await read(limited), baseline);
    await managerPanel.getByRole("button", { name: /Actualiser le suivi/ }).click();
    await expect(privateCard).toContainText("Protection non vérifiable");
    await expect(publicCard).toContainText("Branche protégée");
    forge.faults.unknownProtection = null;
    assert.deepEqual(await read(manager), both);
    await managerPanel.getByRole("button", { name: /Actualiser le suivi/ }).click();
    await expect(privateCard).toContainText("Branche non protégée");
    await expect(publicCard).toContainText("Branche protégée");
  }
  assert.deepEqual(await read(limited), baseline);
  await limited.bringToFront();
  await limitedPanel.getByRole("button", { name: /Actualiser le suivi/ }).click();
  await expect(limitedPanel.getByRole("article")).toHaveCount(1);
  assert.equal(await limitedPanel.innerText(), initialText);
  assert.ok(!(await limited.content()).includes(api.name));
  for (const command of ["authorize", "merge"]) {
    const hidden = await act(api.key, command, publicRow.digest, 404, limited);
    assert.deepEqual(hidden, await act("gitlab:9999", command, publicRow.digest, 404, limited));
    await act(api.key, command, publicRow.digest, 403);
  }
  assert.deepEqual(
    await attach(limited, url, api.key, 404),
    await attach(limited, url, "gitlab:9999", 404),
  );
  await act(sdk.key, "merge", publicRow.digest, 409);
  await act(sdk.key, "authorize", publicRow.digest, 403, limited);
  forge.faults.hiddenMr = `${api.key}:7`;
  const withoutMr = await read(manager);
  assert.deepEqual(withoutMr.pulls, [publicRow]);
  assert.deepEqual(withoutMr.notifications, []);
  assert.equal(withoutMr.visibleRepositories, 1);
  forge.faults.hiddenMr = null;
  assert.deepEqual(await read(manager), both);
  if (!mixed) {
    forge.faults.unknownProtection = sdk.key;
    const unverified = await row(sdk);
    assert.equal(unverified.protection, "unknown");
    assert.equal(unverified.action, null);
    await act(sdk.key, "authorize", publicRow.digest, 409);
    assert.equal(guard.calls.effects.length, effects);
    forge.faults.unknownProtection = null;
    await link(sdk, "read_only", "read_write");
    await act(sdk.key, "authorize", publicRow.digest, 403);
    await link(sdk, "read_write", "read_only");
    for (const [field, value] of [
      ["protected", false],
      ["checksPassed", false],
      ["reviewsApproved", false],
      ["checkIssuer", "contributeur"],
    ]) {
      const valid = sdk.state(7)[field];
      sdk.changePull(7, { [field]: value });
      assert.equal((await row(sdk)).action, null);
      await act(sdk.key, "authorize", publicRow.digest, 409);
      sdk.changePull(7, { [field]: valid });
    }
    const head = sdk.tip("proposition-7");
    for (const [change, restore] of [
      [
        () => sdk.moveBranch("proposition-7", sdk.advanced, head),
        () => sdk.moveBranch("proposition-7", head, sdk.advanced),
      ],
      [
        () => sdk.changePull(7, { baseRef: "stable" }),
        () => sdk.changePull(7, { baseRef: "main" }),
      ],
      [
        () => sdk.moveBranch("main", sdk.advanced, sdk.base),
        () => sdk.moveBranch("main", sdk.base, sdk.advanced),
      ],
    ]) {
      const { digest } = await row(sdk);
      await act(sdk.key, "authorize", digest, 204);
      guard.faults.beforeCommit = change;
      await act(sdk.key, "merge", digest, 409);
      restore();
      assert.equal(guard.calls.effects.length, effects);
      assert.equal(sdk.tip("main"), sdk.base);
    }
  }
  const { digest } = await row(sdk);
  await act(sdk.key, "authorize", digest, 204);
  assert.equal((await row(sdk)).action, "merge");
  await act(api.key, "merge", digest, 403);
  guard.faults.loseAfter = true;
  await act(sdk.key, "merge", digest, 503);
  assert.equal((await row(sdk)).action, "reconcile");
  const afterWrite = guard.calls.puts.length;
  await act(sdk.key, "merge", digest, 204);
  await act(sdk.key, "merge", digest, 204);
  assert.equal(guard.calls.puts.length, afterWrite);
  assert.equal(guard.calls.effects.length, effects + 1);
  const last = guard.calls.effects.at(-1);
  assert.deepEqual(sdk.parents(sdk.tip("main")), [sdk.base, publicRow.headSha]);
  assert.equal(sdk.tip("main"), last.merged);
  assert.equal(api.tip("main"), api.base);
  const merged = await read(manager);
  const readerView = await read(limited);
  assert.equal(merged.visibleRepositories, 2);
  assert.equal(merged.integratedRepositories, 1);
  assert.equal(scopedRow(merged, api).status, "pending");
  const notice = { repositoryId: sdk.key, number: 7, kind: "merged" };
  assert.deepEqual(merged.notifications, [notice]);
  assert.deepEqual(readerView, await read(limited, witness));
  assert.equal(readerView.visibleRepositories, 1);
  assert.equal(readerView.integratedRepositories, 1);
  assert.equal(readerView.pulls.length, 1);
  assert.deepEqual(readerView.notifications, [notice]);
  if (mixed) {
    const initialHead = api.tip("proposition-7");
    api.moveBranch("proposition-7", api.advanced, initialHead);
    const advanced = await read(manager);
    assert.deepEqual(scopedRow(advanced, sdk), scopedRow(merged, sdk));
    assert.equal(scopedRow(advanced, api).headSha, api.advanced);
    assert.equal(scopedRow(advanced, api).status, "pending");
    assert.deepEqual(await read(limited), readerView);
    api.changePull(7, { protected: true });
    const external = api.externalMerge(7);
    assert.ok(external);
    assert.deepEqual(api.parents(external), [api.base, api.advanced]);
    const final = await read(manager);
    assert.deepEqual(scopedRow(final, sdk), scopedRow(merged, sdk));
    assert.equal(scopedRow(final, api).status, "merged");
    assert.equal(scopedRow(final, api).protection, "protected");
    assert.equal(final.integratedRepositories, 2);
    assert.deepEqual(
      final.notifications.map((n) => n.repositoryId).sort(),
      [sdk.key, api.key].sort(),
    );
    assert.deepEqual(await read(limited), readerView);
    assert.deepEqual(await read(limited, witness), readerView);
    await manager.bringToFront();
    await managerPanel.getByRole("button", { name: /Actualiser le suivi/ }).click();
    await expect(managerPanel.getByRole("article", { name: `${api.name} · MR !7` })).toContainText(
      "Fusionnée",
    );
    await expect(
      managerPanel.getByRole("region", { name: "Notifications de fusion" }).getByRole("listitem"),
    ).toHaveCount(2);
  }
  await limited.bringToFront();
  await limitedPanel.getByRole("button", { name: /Actualiser le suivi/ }).click();
  await expect(limitedPanel.getByRole("article")).toHaveCount(1);
  await expect(
    limitedPanel.getByRole("region", { name: "Notifications de fusion" }).getByRole("listitem"),
  ).toHaveCount(1);
  assert.ok(!(await limited.content()).includes(api.name));
  return {
    pulls: both.pulls.length,
    baseEtCandidatIdentiques: true,
    numero: 7,
    apresFusionDuSdk: {
      habilite: { visibles: merged.visibleRepositories, integres: merged.integratedRepositories },
      lecteur: {
        visibles: readerView.visibleRepositories,
        integres: readerView.integratedRepositories,
        notifications: readerView.notifications.length,
      },
    },
    temoinsJsonEtDomIdentiques: true,
    ...(!mixed && { autorisationRefuseeSiProtectionInconnue: true }),
    ecrituresConditionnellesRefusees: guard.calls.casRejected,
    fusionSousMandat: guard.calls.effects.length - effects,
    repriseApresReponsePerdue: true,
    ...(mixed && {
      idNatifCommun: sdk.id,
      cles: [sdk.key, api.key],
      protectionsAvantFusion: [publicRow.protection, privateRow.protection],
      protectionGitlabOmise: "Protection non vérifiable",
      miseAJourExterneGitlab: "nouvelle tête, protection puis fusion",
      notificationsFinalesHabilite: 2,
      notificationsFinalesLecteur: 1,
    }),
  };
}
