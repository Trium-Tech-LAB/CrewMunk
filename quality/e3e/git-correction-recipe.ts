import { createHash, randomUUID } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  type E3RequestDto,
  type GitBuild,
  GitBuildResponseSchema,
  GitCorrectionResponseSchema,
} from "@crewmunk/contracts";
import { type Page, expect } from "@playwright/test";
import { createDatabase } from "../../packages/db/dist/index.js";
import { readE3Context } from "../e3/context.mjs";
import {
  base,
  fixture,
  mutationHeaders,
  responseFor,
  selectProject,
  signIn,
  toArea,
} from "./helpers.js";
import { verifyPilot } from "./pilot-recipe.js";

export async function verifyCorrectionRecipe({
  page,
  other,
  projectId,
  request,
  failed,
  contextPath,
  git,
}: {
  page: Page;
  other: Page;
  projectId: string;
  request: E3RequestDto;
  failed: GitBuild;
  contextPath: string;
  git: (...args: string[]) => string;
}) {
  const directory = path.join(path.dirname(contextPath), "git-build-fixture");
  const { a, b } = fixture().identities;
  const api = base(projectId);
  const endpoint = `${api}/requests/${request.id}/git-correction`;
  const requestPath = new URL(endpoint).pathname;
  const recipe = (member: Page) =>
    member.getByRole("region", { name: "Recette de la correction", exact: true });
  const post = (member: Page, suffix: string, data: unknown) =>
    member.request.post(endpoint + suffix, { headers: mutationHeaders, data });
  for (const member of [page, other]) {
    const origin = recipe(member).getByRole("region", { name: "Build en échec à l’origine" });
    await expect(origin.getByText(failed.id, { exact: true })).toBeVisible();
    await expect(origin.getByText(failed.sha, { exact: true })).toBeVisible();
    await expect(origin.getByText(/Code de sortie 23/)).toBeVisible();
  }
  const branch = "correctifs/fiche";
  git("checkout", "-qb", branch, failed.sha);
  writeFileSync(path.join(directory, "build.sh"), `${git("show", `${failed.sha}^:build.sh`)}\n`);
  writeFileSync(
    path.join(directory, "source.html"),
    '<!doctype html><html lang="fr"><head><title>Fiche corrigée</title><link rel="stylesheet" href="page.css"></head><body><h1>Fiche corrigée</h1><details><summary>Ouvrir la fiche</summary><p>Fiche consultée</p></details></body></html>',
  );
  git("add", "--", "build.sh", "source.html");
  git("commit", "-qm", "Corrige la génération de la fiche");
  const sha = git("rev-parse", "HEAD");
  expect(git("rev-parse", "HEAD^")).toBe(failed.sha);
  const command = {
    requestKey: randomUUID(),
    parentBuildId: failed.id,
    requestRevision: request.revision,
    expectedSha: sha,
    branch,
    validatorId: b.id,
  };
  // Contribution alone is not a business validation mandate (CLR-B1).
  expect((await post(page, "/builds", command)).status()).toBe(403);
  // The operator grants the manager capability and the grant-bound acceptance; access
  // administration grants neither. a, the builder, manages the workflow since D41 (creator at Can
  // manage) but never designates.
  const { pool } = createDatabase(readE3Context(contextPath).databaseUrl);
  try {
    await pool.query(
      `INSERT INTO project_capabilities(project_id,user_id,capability) VALUES
       ($1,$2,'project.manage_workflow'),($1,$2,'project.accept_candidate'),($1,$2,'project.propose_pilot')`,
      [projectId, b.id],
    );
  } finally {
    await pool.end();
  }
  await expect(
    recipe(page).getByRole("button", { name: "Désigner pour la validation" }),
  ).toHaveCount(0);
  await recipe(other).getByRole("button", { name: "Actualiser la recette" }).click();
  const designation = recipe(other).getByRole("region", {
    name: "Membre désigné pour la validation",
  });
  await designation.getByLabel("Membre habilité à valider la correction").selectOption(b.id);
  const designated = responseFor(other, "POST", `${requestPath}/designations`);
  await designation.getByRole("button", { name: "Désigner pour la validation" }).click();
  expect((await designated).status()).toBe(201);
  await recipe(page).getByRole("button", { name: "Actualiser la recette" }).click();
  await expect(
    recipe(page)
      .getByRole("region", { name: "Membre désigné pour la validation" })
      .getByText(/désigné par/),
  ).toBeVisible();
  expect((await post(other, "/builds", command)).status()).toBe(403);
  expect((await post(page, "/builds", { ...command, validatorId: a.id })).status()).toBe(403);
  expect(
    (
      await post(page, "/builds", { ...command, branch: "echec", expectedSha: failed.sha })
    ).status(),
  ).toBe(409);
  expect(
    (
      await post(page, "/builds", {
        ...command,
        branch: "avancee",
        expectedSha: git("rev-parse", "avancee"),
      })
    ).status(),
  ).toBe(409);
  const makeBuild = async () => {
    const panel = recipe(page);
    await panel.getByRole("button", { name: "Préparer une version corrigée" }).click();
    await panel.getByLabel("Branche du correctif").selectOption(branch);
    await expect(panel.getByText(git("rev-parse", branch), { exact: true }).first()).toBeVisible();
    await panel.getByLabel("Membre chargé de valider cette version").selectOption(b.id);
    const response = responseFor(page, "POST", `${requestPath}/builds`);
    await panel.getByRole("button", { name: "Construire la version corrigée" }).click();
    const built = await response;
    expect(built.status()).toBe(201);
    const { build } = GitBuildResponseSchema.parse(await built.json());
    expect(build.status).toBe("ready");
    return { build, command: built.request().postDataJSON() };
  };
  await expect(
    recipe(other).getByRole("button", { name: "Préparer une version corrigée" }),
  ).toHaveCount(0);
  const { build, command: submitted } = await makeBuild();
  expect(build.sha).toBe(sha);
  expect((await post(page, "/builds", submitted)).status()).toBe(200);
  expect((await post(page, "/builds", { ...submitted, expectedSha: failed.sha })).status()).toBe(
    409,
  );
  const trial = {
    kind: "technical",
    buildId: build.id,
    sha,
    sha256: build.sha256,
    requestRevision: request.revision,
    note: "La page se construit et la fiche s’ouvre.",
  };
  const accept = {
    ...trial,
    kind: "accept",
    note: "Le détail attendu apparaît dans la fiche.",
  };
  expect((await post(page, "/assessments", trial)).status()).toBe(409);
  expect((await post(page, "/assessments", accept)).status()).toBe(403);
  const article = (member: Page) =>
    recipe(member).getByRole("article", {
      name: `Version corrigée ${sha.slice(0, 12)}, build ${build.id}`,
      exact: true,
    });
  await recipe(other).getByRole("button", { name: "Actualiser la recette" }).click();
  for (const member of [page, other]) {
    const version = article(member);
    await expect(
      version.getByText(build.sha256 ?? "empreinte absente", { exact: true }),
    ).toBeVisible();
    await expect(
      version.getByText(request.content.criteria[0] ?? "critère absent", { exact: true }),
    ).toBeVisible();
    await version.getByRole("button", { name: "Essayer la version corrigée" }).click();
    const frame = version.frameLocator('iframe[title="Version corrigée du projet"]');
    await expect(frame.getByRole("heading", { name: "Fiche corrigée" })).toBeVisible();
    await expect(frame.getByText("Fiche consultée")).toBeHidden();
    await frame.getByText("Ouvrir la fiche").click();
    await expect(frame.getByText("Fiche consultée")).toBeVisible();
  }
  expect((await post(other, "/assessments", accept)).status()).toBe(409);
  expect((await post(page, "/assessments", { ...trial, sha256: "0".repeat(64) })).status()).toBe(
    409,
  );
  await article(page).getByLabel("Observation technique").fill(trial.note);
  const technical = responseFor(page, "POST", `${requestPath}/assessments`);
  await article(page).getByRole("button", { name: "Enregistrer l’essai technique" }).click();
  expect((await technical).status()).toBe(201);
  const grantsFile = path.join(path.dirname(contextPath), "git-build-grants.json");
  const initial = readFileSync(grantsFile, "utf8");
  const updateGrants = (value: string) => {
    writeFileSync(`${grantsFile}.new`, value, { mode: 0o600 });
    renameSync(`${grantsFile}.new`, grantsFile);
  };
  const permissions = JSON.parse(initial) as Record<string, { readers: string[] }[]>;
  try {
    for (const grants of Object.values(permissions))
      for (const grant of grants) grant.readers = grant.readers.filter((actor) => actor !== b.id);
    updateGrants(JSON.stringify(permissions));
    expect((await (await other.request.get(endpoint)).json()).correction).toBeNull();
    expect((await other.request.get(`${api}/git-builds/${build.id}/preview`)).status()).toBe(404);
    expect((await post(other, "/assessments", accept)).status()).toBe(404);
    const state = GitCorrectionResponseSchema.parse(
      await (await page.request.get(endpoint)).json(),
    );
    expect(state.correction?.candidates[0]).toMatchObject({
      mandatesCurrent: false,
      acceptance: null,
    });
  } finally {
    updateGrants(initial);
  }
  await other.getByRole("button", { name: "Se déconnecter" }).click();
  await expect(other.getByRole("button", { name: "Se connecter", exact: true })).toBeVisible();
  await signIn(other, b);
  await selectProject(other, projectId);
  await toArea(other, "work");
  await other.getByRole("button", { name: "Ouvrir la demande de correction" }).click();
  expect((await post(other, "/assessments", accept)).status()).toBe(409);
  await article(other).getByRole("button", { name: "Essayer la version corrigée" }).click();
  const reopened = article(other).frameLocator('iframe[title="Version corrigée du projet"]');
  await reopened.getByText("Ouvrir la fiche").click();
  await expect(reopened.getByText("Fiche consultée")).toBeVisible();
  await expect(article(other).getByText(trial.note, { exact: false })).toBeVisible();
  await article(other).getByLabel("Observation de recette").fill(accept.note);
  const functional = responseFor(other, "POST", `${requestPath}/assessments`);
  await article(other).getByRole("button", { name: "Valider en recette", exact: true }).click();
  expect((await functional).status()).toBe(201);
  expect((await post(other, "/assessments", accept)).status()).toBe(200);
  expect(
    (await post(other, "/assessments", { ...accept, note: "Une autre décision." })).status(),
  ).toBe(409);
  const bytes = await other.request.get(`${api}/git-builds/${build.id}/preview`);
  expect(
    createHash("sha256")
      .update(await bytes.body())
      .digest("hex"),
  ).toBe(build.sha256);
  for (const [member, identity] of [
    [page, a],
    [other, b],
  ] as const) {
    await member.getByRole("button", { name: "Se déconnecter" }).click();
    await expect(member.getByRole("button", { name: "Se connecter", exact: true })).toBeVisible();
    await signIn(member, identity);
    await selectProject(member, projectId);
    await toArea(member, "work");
    await member.getByRole("button", { name: "Ouvrir la demande de correction" }).click();
    await expect(
      article(member).getByRole("heading", { name: "Validée en recette", exact: true }),
    ).toBeVisible();
    await expect(article(member).getByText(accept.note, { exact: false })).toBeVisible();
    await expect(recipe(member).getByText(failed.id, { exact: true })).toBeVisible();
    await expect(recipe(member).getByText(/Code de sortie 23/)).toBeVisible();
  }
  if (process.env.CREWMUNK_E10_PILOT_RECIPE === "1") {
    await verifyPilot({
      page,
      other,
      projectId,
      requestId: request.id,
      build,
      branch,
      directory,
      git,
      makeBuild,
    });
    return;
  }
  // A rebuild of the same commit must not inherit either human decision.
  const { build: next } = await makeBuild();
  expect(next.id).not.toBe(build.id);
  expect(next.sha256).toBe(build.sha256);
  for (const member of [page, other]) {
    await recipe(member).getByRole("button", { name: "Actualiser la recette" }).click();
    await expect(
      article(member).getByRole("heading", { name: "Validée en recette · Version précédente" }),
    ).toBeVisible();
    const pending = recipe(member).getByRole("article", {
      name: `Version corrigée ${sha.slice(0, 12)}, build ${next.id}`,
      exact: true,
    });
    await expect(pending.getByRole("heading", { name: "À essayer en recette" })).toBeVisible();
    await expect(recipe(member).getByText(failed.id, { exact: true })).toBeVisible();
  }
  expect((await post(other, "/assessments", accept)).status()).toBe(409);
  const state = GitCorrectionResponseSchema.parse(
    await (await other.request.get(endpoint)).json(),
  ).correction;
  expect(state?.candidates).toHaveLength(2);
  expect(state?.candidates[0]).toMatchObject({
    id: next.id,
    technical: null,
    acceptance: null,
    current: true,
    opened: false,
  });
  expect(state?.candidates[1]).toMatchObject({
    id: build.id,
    current: false,
    technical: { note: trial.note },
    acceptance: { note: accept.note },
  });
  expect(state?.parent).toMatchObject({
    id: failed.id,
    sha: failed.sha,
    status: "failed",
    exitCode: 23,
  });
  expect((await other.request.get(`${api}/git-builds/${failed.id}/preview`)).status()).toBe(404);
  const revised = await other.request.put(`${api}/requests/${request.id}/revision`, {
    headers: mutationHeaders,
    data: {
      ...request.content,
      title: request.title,
      criteria: ["Vérifier aussi le titre de la fiche."],
      expectedVersion: request.version,
      requestKey: randomUUID(),
    },
  });
  expect(revised.status()).toBe(200);
  expect((await post(page, "/assessments", { ...trial, buildId: next.id })).status()).toBe(409);
  expect((await post(page, "/builds", { ...submitted, requestKey: randomUUID() })).status()).toBe(
    409,
  );
  const amended = GitCorrectionResponseSchema.parse(
    await (await other.request.get(endpoint)).json(),
  ).correction;
  expect(amended?.requestRevision).toBe(request.revision + 1);
  expect(
    amended?.candidates.every((c) => !c.current && c.criteria[0] === request.content.criteria[0]),
  ).toBe(true);
  expect(git("rev-parse", "echec")).toBe(failed.sha);
  console.log(
    `PAR04 deux sessions · échec=${failed.sha} code=23 · correctif=${sha} page=${build.sha256} · demande=${request.id} buildÉchoué=${failed.id} buildValidé=${build.id} reconstruction=${next.id} · essai technique et validation métier relus · reconstruction sans accord hérité`,
  );
}
