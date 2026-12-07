import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { E3RequestResponseSchema, GitBuildResponseSchema } from "@crewmunk/contracts";
import { expect, test } from "@playwright/test";
import {
  WEB,
  base,
  fixture,
  mutationHeaders,
  privateFill,
  responseFor,
  selectProject,
  signIn,
  toArea,
  view,
} from "./helpers.js";

const repository = "octocat/Hello-World";
const branch = "test";
function remoteHead() {
  const ref = `refs/heads/${branch}`;
  const result = execFileSync(
    "git",
    ["ls-remote", "--exit-code", `https://github.com/${repository}.git`, ref],
    {
      encoding: "utf8",
      timeout: 15_000,
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_TERMINAL_PROMPT: "0",
      },
    },
  )
    .trim()
    .split("\t");
  expect(result[1]).toBe(ref);
  expect(result[0]).toMatch(/^[0-9a-f]{40}$/);
  return result[0] as string;
}

test("F62 : deux membres reprennent une branche GitHub et retrouvent la première demande", async ({
  page,
  browser,
}) => {
  const sha = remoteHead();
  const f = fixture();
  const second = await browser.newContext({ locale: "fr-FR" });
  const colleague = await second.newPage();
  const name = `Accueil des contributeurs ${randomUUID().slice(0, 8)}`;
  const success = "Le nouveau contributeur retrouve la procédure dans le README.";
  try {
    await Promise.all([signIn(page, f.identities.a), signIn(colleague, f.identities.b)]);
    const catalog = responseFor(page, "GET", "/api/e3/git/repositories");
    await page.getByRole("button", { name: "Nouveau projet", exact: true }).click();
    await page.getByRole("radio", { name: "Un dépôt Git", exact: true }).check();
    const catalogResponse = await catalog;
    expect(catalogResponse.status()).toBe(200);
    expect((await catalogResponse.json()).repositories).toContain(repository);
    await page.getByRole("combobox", { name: /^Dépôt GitHub/ }).selectOption(repository);
    await page.getByRole("combobox", { name: /^Branche/ }).selectOption(branch);
    await expect(page.getByText(sha, { exact: true })).toBeVisible();
    await page.getByLabel("Nom du projet", { exact: true }).fill(name);
    await page
      .getByLabel("Besoin", { exact: true })
      .fill("Documenter la première contribution sur cette branche.");
    await page.getByText("Détails (facultatif)", { exact: true }).click();
    await page.getByLabel("Public visé", { exact: true }).fill("Nouveaux contributeurs");
    await page
      .getByLabel("Premier résultat attendu", { exact: true })
      .fill("Le README explique la première contribution.");
    const creating = responseFor(page, "POST", "/api/e3/git/projects");
    await page.getByRole("button", { name: "Créer le projet depuis ce dépôt" }).click();
    const response = await creating;
    expect(response.status()).toBe(201);
    const projectId: string = (await response.json()).project.id;
    // A created project opens on its Chat (D45); this test goes on from its Requests.
    await expect(page.locator("#chat-title")).toHaveText(`Chat · ${name}`);
    await toArea(page, "requests");
    const briefPath = `/api/e3/projects/${projectId}/idea`;
    expect((await colleague.request.get(WEB + briefPath)).status()).toBe(404);
    const commit = (member: typeof page) =>
      member.getByRole("region", { name: "Dépôt de départ" }).getByRole("link", { name: sha });
    // The starting repository, team and invitations live in the Settings layer.
    await page.getByRole("link", { name: "Paramètres", exact: true }).click();
    await expect(commit(page)).toBeVisible();
    await privateFill(page.getByLabel("Identifiant de la personne invitée"), f.identities.b.email);
    await page.getByLabel("Autoriser la contribution au cadrage et aux demandes").check();
    await page.getByRole("button", { name: "Créer l’invitation locale" }).click();
    // The invitation form lives in the new-project page; the colleague cannot create projects.
    await colleague.getByRole("button", { name: "Rejoindre un projet", exact: true }).click();
    await privateFill(
      colleague.getByLabel("Jeton reçu"),
      await page.getByLabel("Jeton d’invitation locale").inputValue(),
    );
    await colleague.getByRole("button", { name: "Accepter l’invitation" }).click();
    await colleague.getByRole("link", { name: "Paramètres", exact: true }).click();
    await expect(commit(colleague)).toBeVisible();
    await colleague.getByRole("button", { name: "Retour", exact: true }).click();
    await colleague.getByRole("link", { name: "Demandes", exact: true }).click();
    await colleague.getByRole("button", { name: "Modifier le cadrage" }).click();
    await colleague.getByLabel(/Critères de réussite/).fill(success);
    await colleague.getByRole("button", { name: "Enregistrer le cadrage" }).click();
    await colleague.getByRole("button", { name: "Préparer la première demande" }).click();
    await colleague.getByRole("button", { name: "Confirmer cette soumission" }).click();
    const submitting = responseFor(colleague, "POST", `/api/e3/projects/${projectId}/requests`);
    await colleague.getByRole("button", { name: "Transmettre au projet" }).click();
    const submitted = await submitting;
    expect(submitted.status()).toBe(201);
    const { request } = E3RequestResponseSchema.parse(await submitted.json());
    const replay = await colleague.request.post(`${base(projectId)}/requests`, {
      headers: mutationHeaders,
      data: submitted.request().postDataJSON(),
    });
    expect(replay.status()).toBe(200);
    expect((await replay.json()).request.id).toBe(request.id);
    for (const [member, identity] of [
      [page, f.identities.a],
      [colleague, f.identities.b],
    ] as const) {
      // `page` is still in the Settings layer, which has no top bar: Back first.
      const back = member.getByRole("button", { name: "Retour", exact: true });
      if (await back.isVisible()) await back.click();
      await member.getByRole("button", { name: "Se déconnecter" }).click();
      await expect(member.getByRole("button", { name: "Se connecter", exact: true })).toBeVisible();
      await signIn(member, identity);
      await selectProject(member, projectId);
      await member.getByRole("link", { name: "Paramètres", exact: true }).click();
      const origin = member.getByRole("region", { name: "Dépôt de départ" });
      await expect(origin.getByText(repository, { exact: true })).toBeVisible();
      await expect(origin.getByText(branch, { exact: true })).toBeVisible();
      await expect(commit(member)).toHaveAttribute(
        "href",
        `https://github.com/${repository}/commit/${sha}`,
      );
      await member.getByRole("button", { name: "Retour", exact: true }).click();
      await member.getByRole("link", { name: "Demandes", exact: true }).click();
      await member.getByRole("button", { name: "Ouvrir la première demande" }).click();
      await expect(view(member).getByText(success, { exact: true }).first()).toBeVisible();
      expect(
        (await (await member.request.get(`${base(projectId)}/requests`)).json()).requests.map(
          (item: { id: string }) => item.id,
        ),
      ).toEqual([request.id]);
    }
    const buildsPath = `/api/e3/projects/${projectId}/git-builds`;
    // S6: the testable versions are on the work board.
    for (const member of [page, colleague]) await toArea(member, "work");
    const building = responseFor(page, "POST", buildsPath);
    await page.getByRole("button", { name: "Construire la première version" }).click();
    const built = await building;
    expect(built.status()).toBe(201);
    const { build } = GitBuildResponseSchema.parse(await built.json());
    expect(build).toMatchObject({
      sha,
      status: "failed",
      reason: "unsupported_profile",
      sha256: null,
    });
    await colleague.getByRole("button", { name: "Actualiser les versions" }).click();
    await colleague.getByRole("button", { name: "Créer une demande de correction" }).click();
    await colleague.getByRole("button", { name: "Préparer l’aperçu de soumission" }).click();
    await colleague.getByRole("button", { name: "Confirmer cette soumission" }).click();
    const correction = responseFor(colleague, "POST", `/api/e3/projects/${projectId}/requests`);
    await colleague.getByRole("button", { name: "Transmettre au projet" }).click();
    const corrected = await correction;
    expect(corrected.status()).toBe(201);
    const linked = E3RequestResponseSchema.parse(await corrected.json()).request.id;
    expect(linked).not.toBe(request.id);
    for (const member of [page, colleague]) {
      const records = await member.request.get(WEB + buildsPath);
      expect(records.status()).toBe(200);
      expect((await records.json()).builds[0].correctionRequestId).toBe(linked);
    }
    expect(remoteHead()).toBe(sha);
    console.log(`F62 vérifié sur ${repository}, refs/heads/${branch}, ${sha}`);
  } finally {
    await second.close();
  }
});
