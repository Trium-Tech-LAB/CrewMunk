import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { buildApp } from "../../apps/api/dist/app.js";
import { createFixtureE3 } from "../../apps/api/dist/fixture-e3.js";
import { createGitHubReader } from "../../apps/api/dist/workflow/git-reader.js";
import { createGithubProvisioner } from "../../apps/api/dist/workflow/github-creation.js";
import { createGithubIntegration } from "../../apps/api/dist/workflow/github-integration.js";
import { createGithubPr } from "../../apps/api/dist/workflow/github-pr.js";
import { createGithubPublication } from "../../apps/api/dist/workflow/github-publication.js";
import { createGitlabProvisioner } from "../../apps/api/dist/workflow/gitlab-creation.js";
import { createGitlabDirectory } from "../../apps/api/dist/workflow/gitlab-directory.js";
import { createGitlabIntegration } from "../../apps/api/dist/workflow/gitlab-integration.js";
import { createGitlabPr } from "../../apps/api/dist/workflow/gitlab-pr.js";
import { createGitlabPublication } from "../../apps/api/dist/workflow/gitlab-publication.js";
import { createPrModel } from "../../apps/api/dist/workflow/pr-model.js";
import { hashCanonical } from "../../packages/domain/dist/index.js";
import { fillSharedCap, holdExecutionSlot, settleAutonomousRun } from "../e3/held-slot.mjs";
import { asRuleManager } from "../e6/rule-manager.mjs";
import { openForgeApp, runForgeLab, session } from "./forge-lab.mjs";
import { approve, trackingPanel } from "./forge06-workflows.mjs";
import { combinedCandidates, mergeAndRecover, refusals, reviewAlone } from "./forge07-cases.mjs";
import { providerFixture } from "./forge07-fixture.mjs";

async function exercise(config, pool, clean) {
  const fixture = await createFixtureE3(config);
  const project = fixture.projects.a;
  const { a: owner, b: reviewer, e: reader, accessOnly: administrator } = fixture.identities;
  // CLR-B1: role labels and access administration with role management never merge.
  for (const [who, extra] of [
    [administrator, ["project.manage_roles"]],
    [reader, []],
  ]) {
    for (const capability of extra)
      await pool.query(
        "INSERT INTO project_capabilities(project_id,user_id,capability) VALUES($1,$2,$3)",
        [project, who.id, capability],
      );
    for (const role of ["product", "business", "design", "engineering", "quality"])
      await pool.query(
        "INSERT INTO workflow_role_assignments(project_id,user_id,role,granted_by) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING",
        [project, who.id, role, owner.id],
      );
  }
  const github = providerFixture(config.stateRoot, "github", fixture);
  const gitlab = providerFixture(config.stateRoot, "gitlab", fixture);
  const providers = [github, gitlab];
  const directory = createGitHubReader(undefined, github.transport);
  // The second API instance of R0-DUP-01 shares these forge services and the database.
  const forges = [
    directory,
    createGithubProvisioner(directory.creationGrants, github.transport),
    { github: createGithubPr(github.transport), model: createPrModel(github.transport) },
    createGithubPublication(github.transport),
    createGithubIntegration(github.transport),
    {
      directory: createGitlabDirectory(gitlab.transport),
      provisioner: createGitlabProvisioner(gitlab.transport),
      pr: createGitlabPr(gitlab.transport),
      publication: createGitlabPublication(gitlab.transport),
      integration: createGitlabIntegration(gitlab.transport),
    },
  ];
  let app;
  const browser = await openForgeApp(config, clean, ...forges, (started) => {
    app = started;
  });
  const [manager, voter, limited, admin] = await Promise.all(
    [owner, reviewer, reader, administrator].map((actor) =>
      session(browser, config.webOrigin, actor),
    ),
  );
  // D16: c holds project.manage_workflow only while it sets each plan's rule.
  const ruler = {
    page: await session(browser, config.webOrigin, fixture.identities.c),
    lend: (command) => asRuleManager(pool, project, fixture.identities.c.id, command),
  };
  const errors = () => [
    ...github.guard.calls.violations,
    ...gitlab.guard.calls.violations,
    ...gitlab.native.calls.violations,
  ];
  async function call(page, method, url, data, expected = 200) {
    const response = await page.request.fetch(url, {
      method,
      headers: { origin: config.webOrigin, "x-crewmunk-csrf": "1" },
      ...(data !== undefined && { data }),
    });
    assert.equal(response.headers()["cache-control"], "no-store");
    const body = response.status() === 204 ? null : await response.json();
    assert.equal(
      response.status(),
      expected,
      `${method} ${new URL(url).pathname} ${body?.error?.code ?? ""} ${errors().join(", ")}`,
    );
    return body;
  }
  const base = `${config.webOrigin}/api/e3/projects/${project}`;
  const bind = ({ repo }, accessMode, expectedAccessMode) =>
    call(
      manager,
      "PUT",
      `${config.webOrigin}/api/e1/projects/${project}/repositories/${repo.key}`,
      {
        fullName: repo.name,
        visibility: repo.visibility,
        branch: "main",
        usage: "",
        accessMode,
        ...(expectedAccessMode && { expectedAccessMode }),
      },
    );
  const requests = new Map();
  for (const [number, title] of [
    [7, "Intégrer la documentation"],
    [8, "Corriger le guide documentaire"],
    [9, "Ajouter le guide d'installation"],
  ]) {
    // Request 7's task is priced so a shared cap can reach its R0 merge (R0-SLOT-02).
    const priced = number === 7 ? 1 : 0;
    const request = await approve(
      call,
      manager,
      voter,
      reviewer.id,
      base,
      title,
      "low",
      priced,
      ruler,
    );
    if (priced) await settleAutonomousRun(pool, request.id);
    assert.equal(request.risk, "low");
    assert.equal(request.decisions.length, 1);
    assert.equal(request.decisions[0].choice, "approve");
    assert.equal(request.decisions[0].invalidated, false);
    requests.set(number, request);
  }
  const tracking = (number) => `${base}/requests/${requests.get(number).id}/forge-pulls`;
  const list = (page, number) => call(page, "GET", tracking(number));
  const row = async ({ repo }, number) => {
    const result = (await list(manager, number)).pulls.find((p) => p.repositoryId === repo.key);
    assert.ok(result);
    return result;
  };
  for (const ctx of providers) {
    await bind(ctx, "read_write");
    for (const [number, request] of requests) {
      ctx.guard.permit(project, request.id);
      const before = await list(limited, number);
      await call(
        manager,
        "POST",
        `${tracking(number)}/repositories/${ctx.repo.key}`,
        { number },
        204,
      );
      if (ctx === gitlab) assert.deepEqual(await list(limited, number), before);
    }
  }
  async function mandate({ repo, policy }, number) {
    const request = requests.get(number);
    const {
      rows: [grant],
    } = await pool.query(
      `SELECT b.review_scope, v.generation::text, p.pull_id
       FROM project_github_repositories b
       JOIN workflow_authority_versions v ON b.project_id=v.project_id AND v.user_id=$4
       JOIN github_request_pulls p ON p.project_id=b.project_id AND p.repository_id=b.repository_id
       WHERE b.project_id=$1 AND b.repository_id=$2 AND p.request_id=$3 AND p.pr_number=$5`,
      [project, repo.key, request.id, owner.id, number],
    );
    assert.equal(grant.pull_id, repo.state(number).id);
    return {
      projectId: project,
      requestId: request.id,
      repositoryId: repo.key,
      fullName: repo.name,
      visibility: repo.visibility,
      number,
      baseRef: "main",
      revision: "1",
      integrators: [owner.id],
      autoMerge: {
        actorId: owner.id,
        policyRevision: policy.revision,
        policyDigest: hashCanonical(policy),
        approvalBasisHash: request.approvalBasisHash,
        associationScope: grant.review_scope,
        authorityGeneration: grant.generation,
        pullId: grant.pull_id,
        headRef: (await row({ repo }, number)).headRef,
      },
    };
  }
  const journal = async ({ repo }, number = 7) =>
    (
      await pool.query(
        "SELECT status,operation_id,merge_sha FROM github_request_pulls WHERE request_id=$1 AND repository_id=$2 AND pr_number=$3",
        [requests.get(number).id, repo.key, number],
      )
    ).rows[0];
  const manualMerge = ({ repo }, digest) =>
    call(manager, "POST", `${tracking(7)}/repositories/${repo.key}/7/merge`, { digest }, 409);
  const ops = {
    run: () => app.runR0MergePass(),
    bind,
    mandate,
    row,
    manualMerge,
    forbidCommand: ({ repo }, number, command, digest) =>
      call(
        manager,
        "POST",
        `${tracking(number)}/repositories/${repo.key}/${number}/${command}`,
        { digest },
        403,
      ),
    async seeSupervision({ repo, provider }) {
      const panel = await trackingPanel(manager, requests.get(7).title);
      const card = panel.getByRole("article").filter({ hasText: repo.name });
      await expect(
        card.getByText(
          `Fusion supervisée · décision humaine attendue sur ${provider === "github" ? "GitHub" : "GitLab"}`,
        ),
      ).toBeVisible();
      await expect(card.getByRole("button")).toHaveCount(0);
    },
    journal,
    managerView: () => list(manager, 7),
    // One merge command whose status and error code the case asserts itself.
    async act({ repo }, number, command, digest) {
      const response = await manager.request.fetch(
        `${tracking(number)}/repositories/${repo.key}/${number}/${command}`,
        {
          method: "POST",
          headers: { origin: config.webOrigin, "x-crewmunk-csrf": "1" },
          data: { digest },
        },
      );
      const body = response.status() === 204 ? null : await response.json();
      return { status: response.status(), code: body?.error?.code ?? null };
    },
    pool,
  };
  const result = {};
  for (const ctx of providers) result[ctx.provider] = await refusals(ctx, ops);
  // COLLAB16: request 8's candidate is authorized and request 9's passes alone, before PR 7 merges.
  const reviewed = {};
  for (const ctx of providers) reviewed[ctx.provider] = await reviewAlone(ctx, ops);
  // CLR-B1: under a supervised mandate naming the owner, administration or role labels alone meet
  // the merge authority check on a repository they can see; the owner meets the stale digest instead.
  {
    const saved = [github.policies.read(), github.mandates.read()];
    const { autoMerge, ...supervised } = await mandate(github, 7);
    github.policies.write([]);
    github.mandates.write([supervised]);
    const before = await journal(github);
    const statuses = {};
    for (const [name, page, expected] of [
      ["administration", admin, 403],
      ["roles", limited, 403],
      ["integrateur", manager, 409],
    ])
      for (const command of ["authorize", "merge"]) {
        const response = await page.request.fetch(
          `${tracking(7)}/repositories/${github.repo.key}/7/${command}`,
          {
            method: "POST",
            headers: { origin: config.webOrigin, "x-crewmunk-csrf": "1" },
            data: { digest: "0".repeat(64) },
          },
        );
        const code = (await response.json()).error?.code;
        assert.deepEqual(
          [response.status(), code],
          [expected, expected === 403 ? "FORBIDDEN" : "REVISION_CONFLICT"],
          `${name} ${command}`,
        );
        statuses[`${name}:${command}`] = code;
      }
    assert.deepEqual(await journal(github), before);
    github.policies.write(saved[0]);
    github.mandates.write(saved[1]);
    result.github.administrationOrRolesOnly = statuses;
  }
  // R0-SLOT-01 (contract 2.9, CI-11): an unresolved run of another request keeping the only
  // execution slot never holds back an R0 merge, which reserves no slot.
  const holder = requests.get(8);
  const releaseSlot = await holdExecutionSlot(pool, {
    requestId: holder.id,
    planRevision: holder.plan.revision,
    taskKey: "integrer",
    actorId: owner.id,
  });
  try {
    result.github.succes = await mergeAndRecover(
      github,
      ops,
      true,
      "R0-SLOT-01 a held execution slot held back the R0 merge",
    );
  } finally {
    await releaseSlot();
  }
  const readerBefore = await list(limited, 7);
  assert.equal(readerBefore.visibleRepositories, 1);
  assert.equal(readerBefore.integratedRepositories, 1);
  assert.equal(readerBefore.notifications.length, 1);
  const readerPanel = await trackingPanel(limited, requests.get(7).title);
  await expect(readerPanel.getByRole("article")).toHaveCount(1);
  await expect(
    readerPanel.getByText("Fusion effectuée sous mandat R0", { exact: true }),
  ).toBeVisible();
  const beforeText = await readerPanel.innerText();
  // R0-SLOT-02: a full shared cap never holds back the R0 merge either; the task is priced.
  const releaseCap = await fillSharedCap(pool, {
    organizationId: fixture.organizationId,
    projectId: project,
  });
  try {
    assert.ok(
      (
        await call(manager, "GET", `${base}/requests/${requests.get(7).id}`)
      ).request.taskEligibility[0].blockedReasons.includes("SHARED_BUDGET_EXHAUSTED"),
      "R0-SLOT-00 control: the full shared cap is not shown",
    );
    result.gitlab.succes = await mergeAndRecover(
      gitlab,
      ops,
      false,
      "R0-SLOT-02 a full shared cap held back the R0 merge",
    );
  } finally {
    await releaseCap();
  }
  const readerAfter = await list(limited, 7);
  assert.deepEqual(readerAfter, readerBefore);
  const managerAfter = await list(manager, 7);
  assert.equal(managerAfter.integratedRepositories, 2);
  assert.equal(managerAfter.notifications.length, 2);
  gitlab.observed.revokeMrDuringList = true;
  let retraitMr;
  try {
    const hidden = await list(manager, 7);
    assert.deepEqual(gitlab.observed.mrReadStatuses, [200, 404]);
    assert.deepEqual(
      hidden.pulls,
      managerAfter.pulls.filter((p) => p.repositoryId === github.repo.key),
    );
    assert.deepEqual(
      hidden.notifications,
      managerAfter.notifications.filter((n) => n.repositoryId === github.repo.key),
    );
    assert.equal(hidden.visibleRepositories, 1);
    assert.equal(hidden.integratedRepositories, 1);
    assert.ok(hidden.linkableRepositories.some((p) => p.repositoryId === gitlab.repo.key));
    const available = await call(
      manager,
      "GET",
      `${config.webOrigin}/api/e1/projects/${project}/repositories/${gitlab.repo.key}`,
    );
    assert.equal(available.id, gitlab.repo.key);
    retraitMr = {
      lecturesDeLaMr: gitlab.observed.mrReadStatuses,
      depotsVisibles: hidden.visibleRepositories,
      depotsIntegres: hidden.integratedRepositories,
      notifications: hidden.notifications.length,
      depotPriveToujoursLisible: true,
    };
  } finally {
    gitlab.observed.revokeMrDuringList = false;
    gitlab.native.faults.hiddenMr = null;
  }
  assert.deepEqual(await list(manager, 7), managerAfter);
  const [refreshed] = await Promise.all([
    limited.waitForResponse(
      (response) => response.request().method() === "GET" && response.url() === tracking(7),
    ),
    readerPanel.getByRole("button", { name: /Actualiser le suivi/ }).click(),
  ]);
  assert.deepEqual(await refreshed.json(), readerBefore);
  await expect(readerPanel.getByRole("article")).toHaveCount(1);
  assert.equal(await readerPanel.innerText(), beforeText);
  assert.ok(!(await limited.content()).includes(gitlab.repo.name));
  assert.deepEqual(
    await call(
      limited,
      "POST",
      `${tracking(7)}/repositories/${gitlab.repo.key}`,
      { number: 7 },
      404,
    ),
    await call(limited, "POST", `${tracking(7)}/repositories/gitlab:9999`, { number: 7 }, 404),
  );
  const managerPanel = await trackingPanel(manager, requests.get(7).title);
  await expect(
    managerPanel.getByText("Fusion effectuée sous mandat R0", { exact: true }),
  ).toHaveCount(2);
  // COLLAB16 and R0-DUP-01: a second API instance, with its own pools and its own R0 pass, on
  // the same database. It is not started: its E3 worker would only wait on the exclusive lease.
  const peer = buildApp(
    config,
    undefined,
    { ...config, gitReader: directory },
    undefined,
    undefined,
    directory.directory,
    ...forges.slice(1),
  );
  try {
    for (const ctx of providers)
      result[ctx.provider].candidatCombine = await combinedCandidates(
        ctx,
        { ...ops, runPeer: () => peer.runR0MergePass() },
        reviewed[ctx.provider],
      );
  } finally {
    await peer.close();
  }
  assert.deepEqual(errors(), []);
  const postgres = (await pool.query("SHOW server_version")).rows[0].server_version;
  assert.match(postgres, /^18\./);
  return {
    recette: "FORGE07",
    dateUTC: new Date().toISOString().slice(0, 10),
    postgres,
    chromium: browser.version(),
    portee:
      "Application, Chromium, PostgreSQL et transactions Git réels en local. GitHub.com, GitLab.com et les deux gardiens sont simulés.",
    ...result,
    lecture: {
      depotsIntegresHabilite: managerAfter.integratedRepositories,
      depotsIntegresLecteur: readerAfter.integratedRepositories,
      notificationsLecteur: readerAfter.notifications.length,
      reponseEtPanneauIdentiquesAvantEtApresFusionPrivee: true,
      retraitDeLectureDeLaMrEnCoursDeListe: retraitMr,
    },
  };
}

console.log(JSON.stringify(await runForgeLab("forge07", exercise)));
