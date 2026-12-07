import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "@playwright/test";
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
import { openProject } from "../e2e/project-rail.mjs";
import { openForgeApp, runForgeLab, session } from "./forge-lab.mjs";
import { bareRepository, localForge } from "./forge05-fixture.mjs";
import { gitlabFixture, namespace } from "./forge06-fixture.mjs";
import { track } from "./forge06-tracking.mjs";
import {
  approve,
  detachedNote,
  publications,
  requestPreview,
  reviews,
  streamRevision,
  submit,
} from "./forge06-workflows.mjs";

async function exercise(config, pool, clean) {
  const seeded = await createFixtureE3(config);
  const { a: project, b: control } = seeded.projects;
  const { a: owner, b: reviewer, c: delegate, e: reader } = seeded.identities;
  for (const [id, actor, capabilities] of [
    [project, reviewer, ["project.manage_workflow"]],
    [project, delegate, ["project.manage_workflow"]],
    [project, reader, ["project.manage_workflow", "project.submit_requests"]],
    [control, reader, ["project.read", "project.manage_workflow", "project.submit_requests"]],
    [control, owner, ["project.read", "project.manage_workflow", "project.submit_requests"]],
  ]) {
    await pool.query(
      "INSERT INTO project_memberships(project_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING",
      [id, actor.id],
    );
    for (const capability of capabilities)
      await pool.query("INSERT INTO project_capabilities VALUES($1,$2,$3) ON CONFLICT DO NOTHING", [
        id,
        actor.id,
        capability,
      ]);
  }
  const local = join(config.stateRoot, "gitlab");
  const hub = join(config.stateRoot, "github");
  await Promise.all([mkdir(local), mkdir(hub)]);
  const repo = (provider, id, name, visibility, numbers) => {
    const value = bareRepository(
      provider === "gitlab" ? local : hub,
      String(id),
      name,
      visibility,
      numbers,
    );
    value.key = provider === "gitlab" ? `gitlab:${id}` : String(id);
    value.identity.id = value.key;
    return value;
  };
  const publicSdk = repo("gitlab", 202, `${namespace.full_path}/sdk`, "public", [7, 8]);
  const api = repo("gitlab", 101, `${namespace.full_path}/api-privee`, "private", [7, 9]);
  const client = repo("gitlab", 303, `${namespace.full_path}/client-prive`, "private", [10]);
  const fork = repo("gitlab", 902, `${namespace.full_path}/fork-public`, "public", [8]);
  fork.fork = true;
  const created = repo("gitlab", 404, `${namespace.full_path}/nouveau`, "private", []);
  const githubSdk = repo("github", 101, "recette/sdk", "public", [7]);
  const tokens = Object.fromEntries(
    ["read", "create", "comment", "publish", "guard", "githubGuard"].map((k) => [
      k,
      `fixture-${k}-${randomUUID()}`,
    ]),
  );
  const tokenVars = Object.fromEntries(
    ["read", "create", "comment", "publish"].map((k) => [
      k,
      `CREWMUNK_GITLAB_TOKEN_FORGE06_${k.toUpperCase()}`,
    ]),
  );
  for (const [key, name] of Object.entries(tokenVars)) process.env[name] = tokens[key];
  const lab = gitlabFixture([publicSdk, api, client, fork], created, tokens);
  const gitlabOrigin = "https://garant-gitlab.example.invalid";
  const githubOrigin = "https://garant-github.example.invalid";
  const gg = localForge([publicSdk, api], tokens.read, tokens.guard, {
    instance: "gitlab.com",
    origin: gitlabOrigin,
  });
  const gh = localForge([githubSdk], null, tokens.githubGuard, { origin: githubOrigin });
  const gitlabTransport = (url, init) =>
    new URL(url).origin === gitlabOrigin ? gg.transport(url, init) : lab.transport(url, init);
  Object.assign(process.env, {
    CREWMUNK_GITLAB_MERGE_GUARD_URL: gitlabOrigin,
    CREWMUNK_GITLAB_MERGE_GUARD_TOKEN: tokens.guard,
    CREWMUNK_GITHUB_MERGE_GUARD_URL: githubOrigin,
    CREWMUNK_GITHUB_MERGE_GUARD_TOKEN: tokens.githubGuard,
    CREWMUNK_PR_OLLAMA_URL: "http://127.0.0.1:11436",
    CREWMUNK_PR_OLLAMA_MODEL: "forge06:fixture",
  });
  const modelCalls = [];
  const model = createPrModel(async (url, init) => {
    assert.equal(url, "http://127.0.0.1:11436/api/chat");
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "error");
    const headers = new Headers(init.headers);
    assert.deepEqual([...headers.keys()].sort(), ["accept", "cache-control", "content-type"]);
    const body = JSON.parse(init.body);
    assert.equal(body.model, "forge06:fixture");
    modelCalls.push(body);
    const input = JSON.parse(body.messages[1].content);
    return Response.json({
      model: body.model,
      done: true,
      done_reason: "stop",
      message: { role: "assistant", content: `Analyse du fichier ${input.files[0].filename}` },
    });
  });
  function manifest(key, name) {
    const path = join(config.stateRoot, `${name}.json`);
    process.env[key] = path;
    return async (value) => {
      await writeFile(`${path}.next`, JSON.stringify(value), { mode: 0o600 });
      await rename(`${path}.next`, path);
    };
  }
  const saveGitlab = manifest("CREWMUNK_GITLAB_REPOSITORIES_FILE", "annuaire-gitlab");
  const saveGithub = manifest("CREWMUNK_GITHUB_REPOSITORIES_FILE", "annuaire-github");
  const savePr = manifest("CREWMUNK_GITLAB_PR_POLICIES_FILE", "avis");
  const savePublication = manifest("CREWMUNK_GITLAB_PUBLICATIONS_FILE", "publications");
  const saveGitlabMerges = manifest("CREWMUNK_GITLAB_MERGE_POLICIES_FILE", "mandats-gitlab");
  const saveGithubMerges = manifest("CREWMUNK_GITHUB_MERGE_POLICIES_FILE", "mandats-github");
  await saveGithub({
    [seeded.organizationId]: [
      { repository: githubSdk.name, repositoryId: githubSdk.id, associators: [owner.id] },
    ],
  });
  const saveGrants = (readers) =>
    saveGitlab({
      [seeded.organizationId]: [
        {
          repository: publicSdk.name,
          repositoryId: publicSdk.id,
          associators: [owner.id, reviewer.id, reader.id],
        },
        {
          repository: api.name,
          repositoryId: api.id,
          associators: readers,
          readers,
          tokenEnv: tokenVars.read,
        },
        {
          repository: client.name,
          repositoryId: client.id,
          associators: [owner.id],
          readers: [owner.id, reviewer.id],
          tokenEnv: tokenVars.read,
        },
        {
          owner: namespace.full_path,
          ownerId: String(namespace.id),
          creators: [owner.id],
          tokenEnv: tokenVars.create,
          readTokenEnv: tokenVars.read,
        },
      ],
    });
  await saveGrants([owner.id, delegate.id]);
  const policies = [api, publicSdk, client].map((r) => ({
    projectId: project,
    repositoryId: r.key,
    visibility: r.visibility,
    revision: "1",
    profile: model.profile(),
    analysts: r === publicSdk ? [owner.id, reader.id] : [owner.id],
    ...(r.visibility === "private" && { readTokenEnv: tokenVars.read }),
    comment: { actors: [owner.id], tokenEnv: tokenVars.comment, authorId: "77" },
  }));
  const savePolicies = () => savePr(policies);
  await Promise.all([
    savePolicies(),
    savePublication({ grants: [], candidates: [] }),
    saveGitlabMerges([]),
    saveGithubMerges([]),
  ]);
  const git = createGitHubReader(undefined, gh.transport);
  const gitlab = {
    directory: createGitlabDirectory(gitlabTransport),
    provisioner: createGitlabProvisioner(gitlabTransport),
    pr: createGitlabPr(gitlabTransport),
    publication: createGitlabPublication(gitlabTransport),
    integration: createGitlabIntegration(gitlabTransport),
  };
  let running = new AsyncDisposableStack();
  clean.defer(() => running.disposeAsync());
  const start = () =>
    openForgeApp(
      config,
      running,
      git,
      createGithubProvisioner(git.creationGrants, gh.transport),
      { github: createGithubPr(gh.transport), model },
      createGithubPublication(gh.transport),
      createGithubIntegration(gh.transport),
      gitlab,
    );
  let browser = await start();
  const login = async (actor) => session(browser, config.webOrigin, actor);
  let manager = await login(owner);
  let voter = await login(reviewer);
  let limited = await login(reader);
  const delegated = await login(delegate);
  const errors = () => [...lab.calls.violations, ...gg.calls.violations, ...gh.calls.violations];
  const headers = { origin: config.webOrigin, "x-crewmunk-csrf": "1" };
  async function call(page, method, url, data, expected = 200) {
    const res = await page.request.fetch(url, {
      method,
      headers,
      ...(data !== undefined && { data }),
    });
    const status = res.status();
    const result = status === 204 ? null : await res.json();
    assert.equal(res.headers()["cache-control"], "no-store");
    assert.ok(
      [expected].flat().includes(status),
      `${method} ${new URL(url).pathname} → ${status} (${result?.error?.code ?? "succès"}), attendu ${expected}. ${errors().join(", ")}`,
    );
    if (status === 204) assert.equal(Number(res.headers()["content-length"] ?? 0), 0);
    return result;
  }
  const binding = (id) => `${config.webOrigin}/api/e1/projects/${id}/repositories`;
  const base = (id) => `${config.webOrigin}/api/e3/projects/${id}`;
  const scope = (r) => ({ fullName: r.name, visibility: r.visibility });
  const usage = (r) => (r === api ? "Usage réservé de l’API" : "Documentation");
  const link = (r, accessMode, expectedAccessMode, id = project, page = manager) =>
    call(page, "PUT", `${binding(id)}/${r.key}`, {
      ...scope(r),
      branch: "main",
      usage: usage(r),
      accessMode,
      ...(expectedAccessMode && { expectedAccessMode }),
    });
  const unlink = (r, id = project) =>
    call(manager, "DELETE", `${binding(id)}/${r.key}`, scope(r), 204);
  const settings = async (page) => {
    await page.bringToFront();
    await openProject(page, "Projet A");
    await page.getByRole("link", { name: "Paramètres", exact: true }).click();
    await page.getByRole("button", { name: "Paramètres du projet" }).click();
    return page.getByRole("region", { name: /^Dépôts (Git|associés)/ });
  };
  const form = await settings(voter);
  await form.getByLabel("Dépôt à associer").selectOption(publicSdk.key);
  await form.getByLabel("Usage", { exact: true }).fill(usage(publicSdk));
  await form.getByRole("button", { name: "Associer le dépôt" }).click();
  await expect(
    form
      .getByRole("list", { name: "Dépôts associés visibles" })
      .getByText(publicSdk.name, { exact: true }),
  ).toBeVisible();
  await link(publicSdk, "read_only", undefined, control);
  const title = "Examiner les propositions GitLab";
  const reference = await submit(call, limited, base(control), title);
  const ticket = await submit(call, limited, base(project), title);
  const detail = `${base(project)}/requests/${ticket.request.id}`;
  const snapshots = async () =>
    Promise.all(
      [`${base(project)}/requests`, detail, `${detail}/revisions/1`].map((url) =>
        call(limited, "GET", url),
      ),
    );
  const before = await snapshots();
  const revision = await streamRevision(limited, project);
  const direct = (page, method, key, data, expected) =>
    call(page, method, `${binding(project)}/${key}`, data, expected);
  const visibleBefore = await call(limited, "GET", `${binding(project)}?accessMode=1&creation=1`);
  const panelBefore = await settings(limited);
  const choice = await panelBefore
    .getByRole("list", { name: "Dépôts associés visibles" })
    .innerText();
  await link(api, "read_write");
  assert.deepEqual(await snapshots(), before);
  assert.equal(
    (await requestPreview(call, limited, base(project), title)).canonicalJson,
    ticket.preview.canonicalJson,
  );
  assert.deepEqual(
    (await call(limited, "GET", `${base(control)}/requests/${reference.request.id}/revisions/1`))
      .revision.content,
    before[2].revision.content,
  );
  assert.equal(await streamRevision(limited, project), revision);
  const hiddenList = await call(limited, "GET", `${binding(project)}?accessMode=1&creation=1`);
  assert.deepEqual(hiddenList, visibleBefore);
  assert.deepEqual(
    hiddenList,
    await call(limited, "GET", `${binding(control)}?accessMode=1&creation=1`),
  );
  assert.deepEqual(
    hiddenList.repositories.map((r) => r.id),
    [publicSdk.key],
  );
  await panelBefore.getByRole("button", { name: "Actualiser les dépôts" }).click();
  await expect(panelBefore.getByText(publicSdk.name, { exact: true })).toBeVisible();
  assert.equal(
    await panelBefore.getByRole("list", { name: "Dépôts associés visibles" }).innerText(),
    choice,
  );
  assert.ok(!(await limited.content()).includes(api.name));
  for (const method of ["GET", "PUT", "DELETE"]) {
    const data =
      method === "GET"
        ? undefined
        : method === "PUT"
          ? { ...scope(api), branch: "main", usage: "Tentative" }
          : scope(api);
    assert.deepEqual(
      await direct(limited, method, api.key, data, 404),
      await direct(limited, method, "gitlab:9999", data, 404),
    );
  }
  assert.deepEqual(
    await direct(limited, "GET", `${api.key}/write-target`, undefined, 404),
    await direct(limited, "GET", "gitlab:9999/write-target", undefined, 404),
  );
  const delegatePanel = await settings(delegated);
  await delegatePanel
    .getByRole("button", { name: `Modifier l’association de ${api.name}` })
    .click();
  await delegatePanel.getByLabel("Usage", { exact: true }).fill("Édition privée locale");
  const lock = await pool.connect();
  try {
    await lock.query("BEGIN");
    await lock.query("SELECT id FROM projects WHERE id=$1 FOR UPDATE", [project]);
    const {
      rows: [{ pid }],
    } = await lock.query("SELECT pg_backend_pid() AS pid");
    const waiting = direct(
      delegated,
      "PUT",
      api.key,
      { ...scope(api), branch: "main", usage: "Écriture révoquée" },
      404,
    );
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
    await saveGrants([owner.id]);
    await lock.query("COMMIT");
    assert.deepEqual(await waiting, await direct(delegated, "GET", "gitlab:9999", undefined, 404));
  } finally {
    await lock.query("ROLLBACK");
    lock.release();
  }
  await delegated.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(delegatePanel.getByText(api.name, { exact: true })).toHaveCount(0);
  await expect(
    delegatePanel.getByRole("list").getByText(publicSdk.name, { exact: true }),
  ).toBeVisible();
  assert.equal((await direct(manager, "GET", api.key)).usage, usage(api));
  lab.faults.deniedContents = api.key;
  await direct(manager, "GET", api.key, undefined, 404);
  lab.faults.deniedContents = null;
  assert.equal((await direct(manager, "GET", api.key)).id, api.key);
  const create = {
    owner: namespace.full_path,
    ownerId: `gitlab:${namespace.id}`,
    name: "nouveau",
    visibility: "private",
  };
  const createRepo = (page, data, expected) => call(page, "POST", binding(project), data, expected);
  await createRepo(voter, create, 403);
  await createRepo(manager, { ...create, ownerId: String(namespace.id) }, 400);
  await createRepo(manager, { ...create, ownerId: "gitlab:43" }, 403);
  await createRepo(manager, { ...create, visibility: "public" }, 400);
  await createRepo(manager, { ...create, template: "interne" }, 400);
  assert.equal(lab.writes(), 0);
  await createRepo(manager, create, 503);
  assert.equal(lab.calls.creations, 1);
  await running.disposeAsync();
  running = new AsyncDisposableStack();
  browser = await start();
  manager = await login(owner);
  voter = await login(reviewer);
  limited = await login(reader);
  const original = created.description;
  created.description = "autre opération";
  await createRepo(manager, create, 409);
  created.description = original;
  const recovered = await createRepo(manager, create, 201);
  assert.equal(recovered.id, created.key);
  assert.equal(recovered.visibility, "private");
  assert.equal((await createRepo(manager, create, 200)).id, created.key);
  const bindingCount = Number(
    (
      await pool.query(
        "SELECT count(*) FROM project_github_repositories WHERE project_id=$1 AND repository_id=$2",
        [project, created.key],
      )
    ).rows[0].count,
  );
  assert.equal(bindingCount, 1);
  assert.equal(lab.calls.creations, 1);
  await unlink(created);
  await link(client, "read_only");
  await link(publicSdk, "read_write", "read_only");
  const markers = {
    request: `DEMANDE-${randomUUID()}`,
    workshop: `ATELIER-${randomUUID()}`,
    tokens: Object.values(tokens),
  };
  // D16: c, a manager who does not write the plans, sets their rules.
  const ruler = { page: await login(delegate) };
  const request = await approve(
    call,
    manager,
    voter,
    reviewer.id,
    base(project),
    markers.request,
    undefined,
    undefined,
    ruler,
  );
  const req = `${base(project)}/requests/${request.id}`;
  const advice = await reviews({
    call,
    manager,
    limited,
    root: `${config.webOrigin}/api/e2/projects/${project}`,
    req,
    dataRoot: config.stateRoot,
    lab,
    sdk: publicSdk,
    api,
    client,
    model,
    modelCalls,
    policies,
    savePolicies,
    markers,
  });
  const drafts = await publications({
    call,
    manager,
    limited,
    root: config.stateRoot,
    req,
    plan: { ...request, projectId: project },
    owner,
    lab,
    sdk: publicSdk,
    api,
    link,
    savePublication,
    writeTokenEnv: tokenVars.publish,
    readTokenEnv: tokenVars.read,
    title: markers.request,
  });
  await unlink(client);
  api.changePull(7, { protected: false });
  const common = { call, manager, limited, project, control, base, api, owner, link, forge: lab };
  const gitlabTitle = "Intégrer le SDK GitLab";
  const gitlabRequest = await approve(
    call,
    manager,
    voter,
    reviewer.id,
    base(project),
    gitlabTitle,
    undefined,
    undefined,
    ruler,
  );
  const gitlabOnly = await track({
    ...common,
    request: gitlabRequest,
    reference: reference.request,
    sdk: publicSdk,
    guard: gg,
    savePolicy: saveGitlabMerges,
    title: gitlabTitle,
    mixed: false,
  });
  await unlink(publicSdk);
  await unlink(publicSdk, control);
  await link(githubSdk, "read_write");
  await link(githubSdk, "read_write", undefined, control);
  const mixedTitle = "Suivre les changements GitHub et GitLab";
  const mixed = await approve(
    call,
    manager,
    voter,
    reviewer.id,
    base(project),
    mixedTitle,
    undefined,
    undefined,
    ruler,
  );
  const mixedReference = await submit(call, limited, base(control), mixedTitle);
  const both = await track({
    ...common,
    request: mixed,
    reference: mixedReference.request,
    sdk: githubSdk,
    guard: gh,
    savePolicy: saveGithubMerges,
    title: mixedTitle,
    mixed: true,
  });
  const rapprochement = await detachedNote({
    call,
    manager,
    pool,
    req,
    repo: client,
    lab,
    link,
    unlink,
    model,
    readToken: tokens.read,
  });
  assert.deepEqual(errors(), []);
  const postgres = (await pool.query("SHOW server_version")).rows[0].server_version;
  assert.match(postgres, /^18\./);
  return {
    recette: "FORGE06",
    dateUTC: new Date().toISOString().slice(0, 10),
    postgres,
    chromium: browser.version(),
    portee:
      "Application, PostgreSQL, Chromium et objets Git locaux. GitHub.com, GitLab.com, gardiens et modèle simulés par transports injectés.",
    gitlab: {
      associations: {
        depotPublic: publicSdk.key,
        depotPrive: api.key,
        lecteurIdentiqueAuTemoin: true,
        listeChoixFluxApercuHistoriqueEtAccesDirect: true,
        revocationPendantUneEcriture: true,
      },
      creationPrivee: {
        posts: lab.calls.creations,
        associations: bindingCount,
        membreLimiteALassociationRefuse: true,
        repriseApresRedemarrage: true,
      },
      avis: advice,
      publications: drafts,
      suivi: gitlabOnly,
    },
    demandeMixte: both,
    avisPriveDetache: rapprochement,
    limites:
      "Création publique et modèles de dépôt non qualifiés. Aucune forge, instance de modèle ou intégrateur distant qualifié.",
  };
}
console.log(JSON.stringify(await runForgeLab("forge06", exercise)));
