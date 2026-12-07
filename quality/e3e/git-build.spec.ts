import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { E3RequestResponseSchema, GitBuildResponseSchema } from "@crewmunk/contracts";
import { expect, test } from "@playwright/test";
import { verifyCorrectionRecipe } from "./git-correction-recipe.js";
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
import { verifyIdeaDevelopment } from "./idea-development-recipe.js";

if (process.env.CREWMUNK_E10_PILOT_RECIPE !== "1") {
  test("PAR02 · autoriser le développement d’une idée, essayer la version et relire son Git à deux", async ({
    page,
    browser,
  }) => {
    test.setTimeout(150_000);
    await verifyIdeaDevelopment({ page, browser });
  });
}

for (const branch of ["stable", "echec"] as const) {
  const title =
    process.env.CREWMUNK_E10_PILOT_RECIPE === "1" && branch === "echec"
      ? "PAR05 · publier la version validée, vérifier son commit et revenir en arrière à deux"
      : `PAR03 · construction isolée à deux sur la branche ${branch}`;
  test(title, async ({ page, browser }) => {
    test.setTimeout(230_000);
    const contextPath = process.env.CREWMUNK_E3_CONTEXT_PATH;
    if (!contextPath) throw new Error("Contexte de recette requis.");
    const f = fixture();
    const second = await browser.newContext({ locale: "fr-FR" });
    const other = await second.newPage();
    const fixtureGit = (...args: string[]) =>
      execFileSync("/usr/bin/git", ["-c", "core.hooksPath=/dev/null", ...args], {
        cwd: path.join(path.dirname(contextPath), "git-build-fixture"),
        env: {
          PATH: "/usr/bin:/bin",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_AUTHOR_NAME: "Recette",
          GIT_COMMITTER_NAME: "Recette",
          GIT_AUTHOR_EMAIL: "recette@example.invalid",
          GIT_COMMITTER_EMAIL: "recette@example.invalid",
          GIT_AUTHOR_DATE: "2026-11-19T12:00:00Z",
          GIT_COMMITTER_DATE: "2026-11-19T12:00:00Z",
        },
        encoding: "utf8",
      }).trim();
    const sha = fixtureGit("rev-parse", branch);
    try {
      await Promise.all([signIn(page, f.identities.a), signIn(other, f.identities.b)]);
      await page.getByRole("button", { name: "Nouveau projet", exact: true }).click();
      await page.getByRole("radio", { name: "Un dépôt Git", exact: true }).check();
      await page
        .getByRole("combobox", { name: /^Dépôt GitHub/ })
        .selectOption("recette/site-exemple");
      await page.getByRole("combobox", { name: /^Branche/ }).selectOption(branch);
      await expect(page.getByText(sha, { exact: true })).toBeVisible();
      await page.getByLabel("Nom du projet", { exact: true }).fill(`Catalogue ${branch}`);
      await page.getByLabel("Besoin", { exact: true }).fill("Tester l’ouverture d’une fiche.");
      await page.getByText("Détails (facultatif)", { exact: true }).click();
      await page.getByLabel("Public visé", { exact: true }).fill("Équipe de recette");
      await page
        .getByLabel("Premier résultat attendu", { exact: true })
        .fill("Consulter une fiche.");
      const creating = responseFor(page, "POST", "/api/e3/git/projects");
      await page.getByRole("button", { name: "Créer le projet depuis ce dépôt" }).click();
      const created = await creating;
      expect(created.status()).toBe(201);
      const projectId = (await created.json()).project.id as string;
      // A created project opens on its Chat (D45); this test goes on from its Requests.
      await expect(page.locator("#chat-title")).toHaveText(`Chat · Catalogue ${branch}`);
      await toArea(page, "requests");
      const project = base(projectId);
      const builds = `${project}/git-builds`;
      expect((await other.request.get(builds)).status()).toBe(404);
      await page.getByRole("link", { name: "Paramètres", exact: true }).click();
      await privateFill(
        page.getByLabel("Identifiant de la personne invitée"),
        f.identities.b.email,
      );
      await page.getByLabel("Autoriser la contribution au cadrage et aux demandes").check();
      await page.getByRole("button", { name: "Créer l’invitation locale" }).click();
      // The invitation form lives in the new-project page; the guest cannot create projects.
      await other.getByRole("button", { name: "Rejoindre un projet", exact: true }).click();
      await privateFill(
        other.getByLabel("Jeton reçu"),
        await page.getByLabel("Jeton d’invitation locale").inputValue(),
      );
      await other.getByRole("button", { name: "Accepter l’invitation" }).click();
      // S6: the testable versions are on the work board.
      await page.getByRole("button", { name: "Retour", exact: true }).click();
      await page.getByRole("link", { name: "Travail", exact: true }).click();
      await toArea(other, "work");
      await expect(other.getByRole("heading", { name: "Versions testables" })).toBeVisible();
      expect(
        (
          await other.request.post(builds, {
            headers: mutationHeaders,
            data: { requestKey: randomUUID() },
          })
        ).status(),
      ).toBe(403);
      if (branch === "stable")
        fixtureGit("update-ref", "refs/heads/stable", fixtureGit("rev-parse", "avancee"), sha);
      const tip = fixtureGit("rev-parse", branch);
      expect(
        (
          await page.request.post(builds, {
            headers: mutationHeaders,
            data: { requestKey: randomUUID(), sha: tip },
          })
        ).status(),
      ).toBe(400);
      const built = responseFor(page, "POST", `/api/e3/projects/${projectId}/git-builds`);
      await page.getByRole("button", { name: "Construire la première version" }).click();
      const res = await built;
      expect(res.status()).toBe(201);
      const { build } = GitBuildResponseSchema.parse(await res.json());
      expect(build.sha).toBe(sha);
      expect(fixtureGit("rev-parse", branch)).toBe(tip);
      const replay = await page.request.post(builds, {
        headers: mutationHeaders,
        data: res.request().postDataJSON(),
      });
      expect(replay.status()).toBe(200);
      expect((await replay.json()).build).toEqual(build);
      await other.getByRole("button", { name: "Actualiser les versions" }).click();
      const url = `${builds}/${build.id}/preview`;
      if (branch === "stable") {
        expect(tip).not.toBe(sha);
        expect(build.reason).toBeNull();
        expect(build.status).toBe("ready");
        const html = await other.request.get(url);
        expect(html.status()).toBe(200);
        expect(html.headers()["content-security-policy"]).toContain("sandbox; default-src 'none'");
        expect(
          createHash("sha256")
            .update(await html.body())
            .digest("hex"),
        ).toBe(build.sha256);
        for (const member of [page, other]) {
          await member.getByRole("button", { name: "Essayer la candidate" }).click();
          const frame = member.frameLocator('iframe[title="Candidate du projet"]');
          await expect(frame.getByRole("heading", { name: "Catalogue" })).toBeVisible();
          await expect(frame.getByText("Détail affiché")).toBeHidden();
          await frame.getByText("Voir le détail").click();
          await expect(frame.getByText("Détail affiché")).toBeVisible();
          await expect(frame.getByText("Version postérieure au départ")).toHaveCount(0);
        }
        const invalid = await other.request.post(`${project}/submission-previews`, {
          headers: mutationHeaders,
          data: {
            requestKey: randomUUID(),
            failedBuildId: build.id,
            source: {
              kind: "direct",
              title: "Correction",
              objective: "Corriger",
              result: "Résultat",
              criteria: ["Prêt"],
              impacts: "",
              target: { kind: "unqualified" },
            },
          },
        });
        expect(invalid.status()).toBe(404);
        const grantsFile = path.join(path.dirname(contextPath), "git-build-grants.json");
        const original = readFileSync(grantsFile, "utf8");
        const updateGrants = (data: string) => {
          writeFileSync(`${grantsFile}.new`, data, { mode: 0o600 });
          renameSync(`${grantsFile}.new`, grantsFile);
        };
        const permissions = JSON.parse(original) as Record<string, { readers: string[] }[]>;
        for (const grants of Object.values(permissions))
          for (const grant of grants) grant.readers = [f.identities.a.id];
        try {
          updateGrants(JSON.stringify(permissions));
          expect((await other.request.get(`${WEB}/api/e1/projects/${projectId}`)).status()).toBe(
            200,
          );
          expect((await other.request.get(url)).status()).toBe(404);
          expect((await other.request.get(builds)).status()).toBe(404);
          expect((await page.request.get(url)).status()).toBe(200);
          await other.getByRole("button", { name: "Actualiser les versions" }).click();
          await expect(other.locator('iframe[title="Candidate du projet"]')).toHaveCount(0);
        } finally {
          updateGrants(original);
        }
        const removal = await page.request.delete(
          `${WEB}/api/e1/projects/${projectId}/members/${encodeURIComponent(f.identities.b.id)}`,
          { headers: mutationHeaders },
        );
        expect(removal.status()).toBe(200);
        expect((await other.request.get(url)).status()).toBe(404);
        expect((await other.request.get(builds)).status()).toBe(404);
        console.log(`PAR03 OK commit=${sha} branche_apres=${tip} sha256=${build.sha256}`);
      } else {
        expect(build.status).toBe("failed");
        expect(build.reason).toBe("command_failed");
        expect(build.exitCode).toBe(23);
        expect(build.sha256).toBeNull();
        expect((await other.request.get(url)).status()).toBe(404);
        await expect(other.getByText(/Code de sortie 23/)).toBeVisible();
        const title = "Réparer la génération de la fiche";
        for (const member of [page, other]) {
          await member.getByRole("button", { name: "Créer une demande de correction" }).click();
          await member.getByLabel("Titre de la nouvelle demande").fill(title);
          await expect(member.getByLabel("Modification souhaitée")).toHaveValue(
            /Code de sortie 23/,
          );
          const preparing = responseFor(
            member,
            "POST",
            `/api/e3/projects/${projectId}/submission-previews`,
          );
          await member.getByRole("button", { name: "Préparer l’aperçu de soumission" }).click();
          const { preview } = await (await preparing).json();
          await member.getByRole("button", { name: "Confirmer cette soumission" }).click();
          await expect(member.getByRole("button", { name: "Transmettre au projet" })).toBeEnabled();
          const detached = await member.request.post(`${project}/requests`, {
            headers: mutationHeaders,
            data: { requestKey: randomUUID(), previewId: preview.id, sha256: preview.sha256 },
          });
          expect(detached.status()).toBe(409);
        }
        const submitted = responseFor(other, "POST", `/api/e3/projects/${projectId}/requests`);
        await other.getByRole("button", { name: "Transmettre au projet" }).click();
        const response = await submitted;
        expect(response.status()).toBe(201);
        const { request } = E3RequestResponseSchema.parse(await response.json());
        const again = await other.request.post(`${project}/requests`, {
          headers: mutationHeaders,
          data: response.request().postDataJSON(),
        });
        expect(again.status()).toBe(200);
        const secondSubmit = responseFor(page, "POST", `/api/e3/projects/${projectId}/requests`);
        await page.getByRole("button", { name: "Transmettre au projet" }).click();
        const duplicate = await secondSubmit;
        expect(duplicate.status()).toBe(200);
        expect((await duplicate.json()).request.id).toBe(request.id);
        expect((await again.json()).request.id).toBe(request.id);
        for (const [member, identity] of [
          [page, f.identities.a],
          [other, f.identities.b],
        ] as const) {
          await member.getByRole("button", { name: "Se déconnecter" }).click();
          await expect(
            member.getByRole("button", { name: "Se connecter", exact: true }),
          ).toBeVisible();
          await signIn(member, identity);
          await selectProject(member, projectId);
          await toArea(member, "work");
          await member.getByRole("button", { name: "Ouvrir la demande de correction" }).click();
          await expect(view(member).getByText(title, { exact: true }).first()).toBeVisible();
          expect(
            (await (await member.request.get(builds)).json()).builds[0].correctionRequestId,
          ).toBe(request.id);
          expect(
            (await (await member.request.get(`${project}/requests`)).json()).requests,
          ).toHaveLength(1);
        }
        console.log(`PAR03 échec commit=${sha} code=23 correction unique relue à deux`);
        await verifyCorrectionRecipe({
          page,
          other,
          projectId,
          request,
          failed: build,
          contextPath,
          git: fixtureGit,
        });
      }
    } finally {
      await second.close();
    }
  });
}
