import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { ideaSubmissionSource } from "@crewmunk/contracts";
import { createFixtureE3 } from "../../apps/api/dist/fixture-e3.js";
import { createGitHubReader } from "../../apps/api/dist/workflow/git-reader.js";
import { createGithubIntegration } from "../../apps/api/dist/workflow/github-integration.js";
import { hashCanonical } from "../../packages/domain/dist/index.js";
import { openForgeApp, session } from "../e5/forge-lab.mjs";
import { createAdditionalScreenFixture } from "../e6/screen-routes-fixture.mjs";

export const projectName = "Galerie du studio Lumière";
export const emptyProject = "Carnet de repérage";
export const brief = {
  audience: "Photographes et iconographes du studio",
  objective: "Préparer une sélection de photos pour un reportage.",
  result: "Retrouver les photos retenues dans une même galerie.",
  criteria: ["La sélection reste lisible sur téléphone.", "Chaque photo conserve sa légende."],
};
export const screenRequest = "Consulter la sélection sur téléphone";
export const screenObjective = "Lire les légendes sur un écran de téléphone.";
export const helpRequest = "Retrouver l’aide à la sélection";
export const documentTitle = "Préserver l’ordre des photos";
export const codePath = "src/galerie/selection.ts";
export const contract = {
  title: "Partager la sélection",
  key: "partage-de-la-galerie",
  path: "src/galerie/partage.ts",
};
export const gallery = { id: "101", fullName: "studio-lumiere/galerie", visibility: "public" };
export const archive = {
  id: "202",
  fullName: "studio-lumiere/tirages-prives",
  visibility: "private",
};
export const feature = "feat/selection-mobile";
export const privateRef = "series-confidentielles";
const secondary = "fix/legendes";
export const tip = (name) => createHash("sha1").update(`Iris · ${name}`).digest("hex");

function forgeTransport() {
  const fixture = { privateContents: true, featureSha: tip(feature) };
  const sha = (name) => (name === feature ? fixture.featureSha : tip(name));
  const transport = async (url, options) => {
    const { origin, pathname, searchParams } = new URL(url);
    assert.equal(origin, "https://api.github.com");
    assert.equal(options.method, "GET");
    const repo = [gallery, archive].find((entry) =>
      `${pathname}/`.startsWith(`/repos/${entry.fullName}/`),
    );
    assert.ok(repo, "Dépôt de recette inconnu");
    const path = pathname.slice(`/repos/${repo.fullName}`.length);
    const meta = {
      id: repo.id,
      full_name: repo.fullName,
      private: repo === archive,
      visibility: repo.visibility,
      default_branch: "main",
    };
    assert.equal(new Headers(options.headers).has("authorization"), meta.private);
    if (!path) return Response.json(meta);
    if (path === "/branches") {
      if (meta.private && !fixture.privateContents) return new Response(null, { status: 403 });
      const refs = meta.private
        ? ["main", privateRef]
        : ["main", feature, secondary, "docs/guide-photo"];
      return Response.json(
        refs
          .slice(0, Number(searchParams.get("per_page")))
          .map((name) => ({ name, commit: { sha: sha(name) } })),
      );
    }
    const number = Number(path.match(/^\/pulls\/(12|18)$/)?.[1]);
    assert.ok(repo === gallery && number, "Route de forge de recette inconnue");
    const head = number === 12 ? feature : secondary;
    return Response.json({
      id: 1000 + number,
      number,
      state: "open",
      draft: number === 18,
      merged: false,
      base: { ref: "main", sha: tip("main"), repo: meta },
      head: { ref: head, sha: sha(head), repo: meta },
    });
  };
  return { fixture, transport };
}

export function http(page, origin) {
  return async (method, path, data, status = 200) => {
    const response = await page.request.fetch(origin + path, {
      method,
      headers: { origin, "x-crewmunk-csrf": "1", "x-crewmunk-project-representation": "3" },
      data,
    });
    assert.equal(response.status(), status, `${method} ${path} : HTTP ${response.status()}`);
    return status === 204 ? null : response.json();
  };
}

async function seedWorkflow(call, project) {
  const workflow = `/api/e3/projects/${project}`;
  async function submit(source, extra = {}) {
    const { preview } = await call(
      "POST",
      `${workflow}/submission-previews`,
      { requestKey: randomUUID(), source },
      201,
    );
    await call("POST", `${workflow}/submission-previews/${preview.id}/confirm`, {
      sha256: preview.sha256,
    });
    const { request } = await call(
      "POST",
      `${workflow}/requests`,
      { requestKey: randomUUID(), previewId: preview.id, sha256: preview.sha256, ...extra },
      201,
    );
    return request;
  }
  const first = await submit(ideaSubmissionSource(projectName, brief), { ideaRevision: 1 });
  const shared = await call("GET", `${workflow}/idea`);
  assert.equal(shared.brief.firstRequestId, first.id);
  const catalogue = await call("GET", `/api/e5/projects/${project}/config`);
  assert.deepEqual(
    catalogue.screens.map((entry) => entry.route),
    ["/", "/aide"],
  );
  const [screen, help] = catalogue.screens;
  const direct = (title) => ({ ...ideaSubmissionSource(title, brief), impacts: "" });
  const request = await submit({
    ...direct(screenRequest),
    objective: screenObjective,
    target: { kind: "verified_screen", route: screen.route, ...screen.base },
  });
  await submit({
    ...direct(helpRequest),
    target: { kind: "verified_screen", route: help.route, ...help.base },
  });
  const records = [
    {
      title: documentTitle,
      key: "ordre-des-photos",
      taskTitle: "Définir l’ordre de lecture",
      path: codePath,
      kind: "adr",
      text: "La galerie restitue les photos dans l’ordre choisi par le photographe.",
    },
    {
      ...contract,
      taskTitle: "Décrire le partage",
      kind: "contract",
      text: "La sélection partagée conserve l’ordre et les légendes.",
    },
  ];
  for (const record of records) {
    const architecture = await submit(direct(record.title));
    const item = `${workflow}/requests/${architecture.id}`;
    const { request: triaged } = await call("PUT", `${item}/triage`, {
      requestKey: randomUUID(),
      expectedVersion: architecture.version,
      channel: "architecture",
      risk: "low",
      priority: 1,
    });
    const task = {
      key: record.key,
      title: record.taskTitle,
      deliverable: "Contrat de sélection",
      criteria: ["L’ordre est stable"],
      dependencies: [],
    };
    const { request: planned } = await call("PUT", `${item}/plan`, {
      requestKey: randomUUID(),
      expectedVersion: triaged.version,
      plan: { format: "e3-plan-v1", tasks: [task] },
    });
    const document = `/api/e6/projects/${project}/requests/${architecture.id}/document`;
    const state = await call("GET", document);
    await call("POST", document, {
      kind: "draft",
      text: record.text,
      requestKey: randomUUID(),
      expectedVersion: state.version,
      expectedRequestVersion: state.requestVersion,
      architecture: {
        kind: record.kind,
        task: {
          requestId: architecture.id,
          planRevision: planned.plan.revision,
          taskKey: task.key,
        },
        code: { path: record.path, commitSha: tip(feature) },
      },
    });
  }
  for (const repo of [gallery, archive]) {
    await call("PUT", `/api/e1/projects/${project}/repositories/${repo.id}`, {
      fullName: repo.fullName,
      visibility: repo.visibility,
      branch: "main",
      usage: "",
    });
  }
  for (const number of [12, 18]) {
    await call(
      "POST",
      `${workflow}/requests/${request.id}/forge-pulls/repositories/${gallery.id}`,
      { number },
      204,
    );
  }
  return { screen, help, screenRequestId: request.id, decision: records[0] };
}

export async function setupMaps(config, pool, clean) {
  const { projects, identities, organizationId } = await createFixtureE3(config);
  const { a: owner } = identities;
  // The E5 gallery belongs to project A. Store its shared brief in the database.
  await pool.query("UPDATE projects SET name=$2 WHERE id=$1", [projects.a, projectName]);
  await pool.query("UPDATE projects SET name=$2 WHERE id=$1", [projects.b, emptyProject]);
  await pool.query("INSERT INTO project_memberships(project_id,user_id) VALUES ($1,$2)", [
    projects.b,
    owner.id,
  ]);
  await pool.query("INSERT INTO project_capabilities VALUES ($1,$2,'project.read')", [
    projects.b,
    owner.id,
  ]);
  const creation = { organizationId, name: projectName, content: brief, requestKey: randomUUID() };
  await pool.query(
    "INSERT INTO project_idea_briefs(project_id,created_by,creation_key,creation_fingerprint,revision,content) VALUES($1,$2,$3,$4,1,$5)",
    [projects.a, owner.id, creation.requestKey, hashCanonical(creation), brief],
  );
  await pool.query(
    "INSERT INTO project_idea_brief_revisions(project_id,revision,content,actor_id) VALUES ($1,1,$2,$3)",
    [projects.a, brief, owner.id],
  );
  const tokenEnv = `CREWMUNK_GITHUB_TOKEN_IRIS_${randomUUID().replaceAll("-", "").toUpperCase()}`;
  process.env[tokenEnv] = randomUUID();
  clean.defer(() => {
    delete process.env[tokenEnv];
  });
  const grants = JSON.stringify({
    [organizationId]: [
      { repository: gallery.fullName, repositoryId: gallery.id, associators: [owner.id] },
      {
        repository: archive.fullName,
        repositoryId: archive.id,
        readers: [owner.id],
        associators: [owner.id],
        tokenEnv,
      },
    ],
  });
  const { fixture, transport } = forgeTransport();
  const extra = await createAdditionalScreenFixture();
  clean.defer(() => rm(extra.root, { force: true, recursive: true }));
  const browser = await openForgeApp(
    { ...config, additionalScreens: extra.additionalScreens },
    clean,
    createGitHubReader(grants, transport),
    undefined,
    undefined,
    undefined,
    createGithubIntegration(transport),
  );
  const context = await browser.newContext({ locale: "fr-FR", reducedMotion: "reduce" });
  const page = await session(context, config.webOrigin, owner);
  const seeded = await seedWorkflow(http(page, config.webOrigin), projects.a);
  return { projects, identities, browser, page, fixture, ...seeded };
}
