import assert from "node:assert/strict";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { createFixtureE3 } from "../../apps/api/dist/fixture-e3.js";
import { createGitHubReader } from "../../apps/api/dist/workflow/git-reader.js";
import { createGithubProvisioner } from "../../apps/api/dist/workflow/github-creation.js";
import { openForgeApp, runForgeLab, session, settings } from "./forge-lab.mjs";

async function exercise(config, pool, clean) {
  const fixture = await createFixtureE3(config);
  const { a: creator, b: associator } = fixture.identities;
  const project = fixture.projects.a;
  await pool.query(
    "INSERT INTO project_capabilities VALUES ($1,$2,'project.manage_workflow') ON CONFLICT DO NOTHING",
    [project, associator.id],
  );
  const org = { login: "forge02", id: 42, type: "Organization" };
  const owner = { owner: org.login, ownerId: String(org.id) };
  const readTokenEnv = "CREWMUNK_GITHUB_TOKEN_FORGE02_READ";
  const tokenEnv = "CREWMUNK_GITHUB_TOKEN_FORGE02_CREATE";
  const file = join(config.stateRoot, "forge02-grants.json");
  process.env.CREWMUNK_GITHUB_REPOSITORIES_FILE = file;
  process.env[readTokenEnv] = "synthetic-read";
  process.env[tokenEnv] = "synthetic-create";
  async function grants(creators) {
    await writeFile(
      `${file}.next`,
      JSON.stringify({
        [fixture.organizationId]: [
          {
            repository: "forge02/sdk",
            repositoryId: "101",
            associators: [creator.id, associator.id],
          },
          { ...owner, creators, tokenEnv, readTokenEnv },
        ],
      }),
      { mode: 0o600 },
    );
    await rename(`${file}.next`, file);
  }
  await grants([creator.id]);
  const metadata = (name, id, privateRepo, description) => ({
    full_name: `forge02/${name}`,
    id,
    owner: { ...org },
    private: privateRepo,
    visibility: privateRepo ? "private" : "public",
    default_branch: "main",
    description,
  });
  const repos = new Map([
    ["sdk", metadata("sdk", 101, false, "SDK")],
    ["existant", metadata("existant", 102, true, "Dépôt déjà présent")],
  ]);
  const posts = [];
  const violations = [];
  let creationCalls = 0;
  let refuseNextCreation = false;
  async function github(url, init) {
    const { origin, pathname } = new URL(url);
    const token = new Headers(init.headers).get("authorization");
    const method = init.method;
    if (method === "POST" || token === "Bearer synthetic-create") creationCalls++;
    // Save fixture assertion errors separately: the connector legitimately redacts transport errors.
    function check(condition, label) {
      if (!condition) {
        violations.push(label);
        throw Error(label);
      }
    }
    check(origin === "https://api.github.com" && init.redirect === "error", "destination");
    if (pathname === "/orgs/forge02" && method === "GET") {
      check(token === "Bearer synthetic-create", "lecture propriétaire");
      return Response.json(org);
    }
    if (pathname === "/orgs/forge02/repos" && method === "POST") {
      const body = JSON.parse(init.body);
      check(
        token === "Bearer synthetic-create" &&
          body.private === true &&
          body.auto_init === true &&
          /^Crewmunk [0-9a-f-]{36}$/.test(body.description),
        "création privée",
      );
      check(
        Object.keys(body).sort().join(",") === "auto_init,description,name,private",
        "aucun modèle transmis",
      );
      const key = body.name.toLowerCase();
      posts.push(key);
      if (refuseNextCreation) {
        refuseNextCreation = false;
        return new Response(null, { status: 403 });
      }
      if (repos.has(key)) return new Response(null, { status: 422 });
      const repo = metadata(body.name, 200 + posts.length, true, body.description);
      repos.set(key, repo);
      if (key === "suspendu") await grants([]);
      if (key === "moteur") throw Error("Réponse perdue après création chez la forge de recette");
      return Response.json(repo, { status: 201 });
    }
    const route = pathname.toLowerCase().match(/^\/repos\/forge02\/([a-z-]+)(\/branches)?$/);
    check(method === "GET" && route, "route GitHub inattendue");
    const [, name, branches] = route;
    check(
      name === "sdk"
        ? token === null
        : ["Bearer synthetic-create", "Bearer synthetic-read"].includes(token),
      "jeton limité à son usage",
    );
    const repo = repos.get(name);
    if (!repo) return new Response(null, { status: 404 });
    if (branches) {
      check(token === "Bearer synthetic-read", "lecture du contenu");
      return Response.json([{ name: "main", commit: { sha: "a".repeat(40) } }]);
    }
    return Response.json(repo);
  }

  let services = new AsyncDisposableStack();
  clean.defer(() => services.disposeAsync());
  async function start() {
    const reader = createGitHubReader(undefined, github);
    return openForgeApp(
      config,
      services,
      reader,
      createGithubProvisioner(reader.creationGrants, github),
    );
  }
  let browser = await start();
  let manager = await session(browser, config.webOrigin, creator);
  const limited = await session(browser, config.webOrigin, associator);
  const panelB = await settings(limited, "Projet A");
  const endpoint = `${config.webOrigin}/api/e1/projects/${project}/repositories`;
  const headers = { origin: config.webOrigin, "x-crewmunk-csrf": "1" };
  const data = (name) => ({ ...owner, name, visibility: "private" });
  const post = (page, body) => page.request.post(endpoint, { headers, data: body });
  const countBindings = async (name) =>
    Number(
      (
        await pool.query(
          "SELECT count(*) FROM project_github_repositories WHERE project_id=$1 AND lower(full_name)=lower($2)",
          [project, `forge02/${name}`],
        )
      ).rows[0].count,
    );
  await expect(panelB.getByLabel("Dépôt à associer")).toBeVisible();
  await expect(
    panelB.getByRole("button", { name: "Créer et associer le dépôt privé" }),
  ).toHaveCount(0);
  await panelB.getByLabel("Dépôt à associer").selectOption("101");
  await panelB.getByRole("button", { name: "Associer le dépôt" }).click();
  await expect(panelB.getByRole("list").getByText("forge02/sdk")).toBeVisible();
  const before = creationCalls;
  const denied = await post(limited, data("interdit"));
  assert.equal(denied.status(), 403);
  const callsForAssociator = creationCalls - before;
  assert.equal((await post(manager, { ...data("ailleurs"), owner: "autre" })).status(), 403);
  assert.equal((await post(manager, { ...data("ailleurs"), ownerId: "43" })).status(), 403);
  assert.equal((await post(manager, { ...data("public"), visibility: "public" })).status(), 400);
  assert.equal(creationCalls, before);
  assert.equal((await post(manager, data("existant"))).status(), 409);
  assert.equal(await countBindings("existant"), 0);
  assert.equal(posts.length, 0);
  let panel = await settings(manager, "Projet A");
  const submit = async (page, area, name) => {
    const form = area.getByRole("form", { name: "Créer un dépôt GitHub privé" });
    await expect(form.getByLabel("Accès du projet au dépôt")).toHaveValue("read_only");
    await form.getByLabel("Accès du projet au dépôt").selectOption("read_write");
    await area.getByLabel("Nom du nouveau dépôt").fill(name);
    const response = page.waitForResponse(
      (r) => r.url() === endpoint && r.request().method() === "POST",
    );
    await area.getByRole("button", { name: "Créer et associer le dépôt privé" }).click();
    return response;
  };
  assert.equal((await submit(manager, panel, "Moteur")).status(), 503);
  assert.deepEqual(posts, ["moteur"]);
  assert.equal(await countBindings("moteur"), 0);
  const original = repos.get("moteur");
  assert.ok(original);
  assert.equal(original.full_name, "forge02/Moteur");
  await expect(panel.getByText(/Création non confirmée/)).toBeVisible();

  // Only the simulated remote and PostgreSQL survive a full restart of Crewmunk.
  await services.disposeAsync();
  services = new AsyncDisposableStack();
  browser = await start();
  manager = await session(browser, config.webOrigin, creator);
  panel = await settings(manager, "Projet A");
  repos.delete("moteur");
  assert.equal((await post(manager, data("moteur"))).status(), 503);
  repos.set("moteur", { ...original, description: "autre opération" });
  assert.equal((await post(manager, data("moteur"))).status(), 409);
  repos.set("moteur", { ...original, private: false, visibility: "public" });
  assert.equal((await post(manager, data("moteur"))).status(), 409);
  repos.set("moteur", { ...original, owner: { ...org, id: 999 } });
  assert.equal((await post(manager, data("moteur"))).status(), 409);
  repos.set("moteur", original);
  assert.equal((await post(manager, { ...data("moteur"), accessMode: "read_only" })).status(), 409);
  await grants([]);
  assert.equal((await post(manager, data("moteur"))).status(), 403);
  assert.equal(await countBindings("moteur"), 0);
  await grants([creator.id]);
  const recovered = await submit(manager, panel, "moteur");
  assert.equal(recovered.status(), 201);
  await expect(panel.getByRole("list").getByText(original.full_name)).toBeVisible();
  await expect(panel.getByRole("listitem").filter({ hasText: original.full_name })).toContainText(
    "Lecture et écriture",
  );
  const detail = `${endpoint}/${original.id}`;
  assert.equal((await manager.request.get(`${detail}/write-target`)).status(), 200);
  const again = await post(manager, data("MOTEUR"));
  assert.equal(again.status(), 200);
  assert.equal((await again.json()).id, String(original.id));
  assert.deepEqual(posts, ["moteur"]);
  const associationsApresRejeu = await countBindings("moteur");
  assert.equal(associationsApresRejeu, 1);
  const secondMember = await session(browser, config.webOrigin, associator);
  const list = await secondMember.request.get(`${endpoint}?creation=1`);
  assert.equal(list.status(), 200);
  assert.ok(!(await list.text()).toLowerCase().includes("moteur"));
  assert.equal((await secondMember.request.get(`${endpoint}/${original.id}`)).status(), 404);
  assert.equal((await post(secondMember, data("moteur"))).status(), 403);
  await grants([creator.id, associator.id]);
  const otherCreator = await secondMember.request.get(`${endpoint}?creation=1`);
  assert.deepEqual((await otherCreator.json()).creationOwners, [owner]);
  assert.equal((await secondMember.request.get(`${endpoint}/${original.id}`)).status(), 404);
  assert.equal((await post(secondMember, data("moteur"))).status(), 409);
  await grants([creator.id]);

  const concurrent = await Promise.all([
    post(manager, data("parallele")),
    post(manager, data("PARALLELE")),
  ]);
  const statuses = concurrent.map((r) => r.status());
  assert.ok(statuses.includes(201) && statuses.every((s) => [200, 201, 503].includes(s)));
  assert.equal((await post(manager, data("parallele"))).status(), 200);
  const defaultLink = await manager.request.get(
    `${endpoint}/${repos.get("parallele").id}?accessMode=1`,
  );
  assert.equal((await defaultLink.json()).accessMode, "read_only");
  assert.equal(await countBindings("parallele"), 1);
  assert.deepEqual(posts, ["moteur", "parallele"]);
  refuseNextCreation = true;
  assert.equal((await post(manager, data("reessai"))).status(), 403);
  assert.equal(repos.has("reessai"), false);
  assert.equal((await post(manager, data("reessai"))).status(), 201);
  assert.equal(await countBindings("reessai"), 1);
  assert.equal((await post(manager, data("suspendu"))).status(), 403);
  assert.equal(await countBindings("suspendu"), 0);
  await grants([creator.id]);
  assert.equal((await post(manager, data("suspendu"))).status(), 201);
  assert.equal(posts.filter((name) => name === "suspendu").length, 1);
  const scope = { fullName: original.full_name, visibility: "private" };
  assert.equal(
    (
      await manager.request.put(detail, {
        headers,
        data: {
          ...scope,
          branch: "release",
          usage: "Version pilote",
          accessMode: "read_only",
          expectedAccessMode: "read_write",
        },
      })
    ).status(),
    200,
  );
  const replay = await post(manager, { ...data("moteur"), accessMode: "read_write" });
  assert.equal(replay.status(), 200);
  const replayed = await replay.json();
  assert.equal(replayed.usage, "Version pilote");
  assert.equal(replayed.accessMode, "read_only");
  assert.equal((await manager.request.get(`${detail}/write-target`)).status(), 404);
  assert.equal((await manager.request.delete(detail, { headers, data: scope })).status(), 204);
  assert.equal((await post(manager, data("moteur"))).status(), 409);
  assert.equal(await countBindings("moteur"), 0);
  assert.deepEqual(violations, []);
  // Exercise the actual upgrade SQL against populated copies of the two pre-mode tables.
  const upgrade = await pool.connect();
  try {
    await upgrade.query("BEGIN");
    await upgrade.query(`CREATE TEMP TABLE project_github_repositories ON COMMIT DROP AS
      SELECT project_id,repository_id,full_name,visibility,branch,usage FROM public.project_github_repositories`);
    await upgrade.query(`CREATE TEMP TABLE github_repository_creations ON COMMIT DROP AS
      SELECT owner_id,name,owner,project_id,actor_id,operation_id,repository_id FROM public.github_repository_creations`);
    await upgrade.query("SET LOCAL search_path TO pg_temp");
    const migration = new URL(
      "../../packages/db/migrations/0023_project_repository_access_modes.sql",
      import.meta.url,
    );
    await upgrade.query(await readFile(migration, "utf8"));
    for (const sql of [
      "SELECT access_mode AS mode FROM project_github_repositories",
      "SELECT requested_access_mode AS mode FROM github_repository_creations",
    ]) {
      const { rows } = await upgrade.query(sql);
      assert.ok(rows.length > 0 && rows.every((row) => row.mode === "read_only"));
    }
  } finally {
    await upgrade.query("ROLLBACK");
    upgrade.release();
  }
  return {
    recette: "FORGE02",
    dateUTC: new Date().toISOString().slice(0, 10),
    portee: "Dépôt privé d’organisation, HTTP GitHub simulé",
    postgres: (await pool.query("SHOW server_version")).rows[0].server_version,
    chromium: browser.version(),
    reponsePerdue: 503,
    repriseApresRedemarrage: recovered.status(),
    rejeuConfirme: again.status(),
    depotGitHubId: String(original.id),
    creationsDistantesPourLeMemeNom: posts.filter((n) => n === "moteur").length,
    associationsApresRejeu,
    associationSeuleRefusee: denied.status(),
    appelsDeCreationForgeDuMembreLimite: callsForAssociator,
    essaisConcurrents: statuses,
    depotHomonymeOuAudienceModifiee: 409,
    retraitRespecte: true,
    migrationAssociationsEtIntentionsExistantes: "read_only",
    creationParDefaut: "read_only",
    modeChoisiEnCreationPuisRepris: "read_write",
    changementDeModePendantCreationEnAttente: 409,
    modeApresRejeuDuneCreationDepuisRestreinte: replayed.accessMode,
  };
}
console.log(JSON.stringify(await runForgeLab("forge02", exercise)));
