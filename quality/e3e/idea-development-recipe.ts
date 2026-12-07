import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  E3RequestResponseSchema,
  GitBuildResponseSchema,
  IdeaDevelopmentSchema,
} from "@crewmunk/contracts";
import { type Browser, type Page, expect } from "@playwright/test";
import {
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

export async function verifyIdeaDevelopment({ page, browser }: { page: Page; browser: Browser }) {
  const f = fixture();
  const second = await browser.newContext({ locale: "fr-FR" });
  const developer = await second.newPage();
  const temp = mkdtempSync(join(tmpdir(), "crewmunk-par02-"));
  const name = `Guide ${randomUUID().slice(0, 8)}`;
  const criterion = "Ouvrir la fiche du jeudi et lire son horaire.";
  const content = "Accueil jeudi à 14 h";
  const panel = (p: Page) =>
    p.getByRole("region", { name: "Première version testable", exact: true });
  const git = (...args: string[]) =>
    execFileSync("/usr/bin/git", ["-c", "core.hooksPath=/dev/null", ...args], {
      cwd: temp,
      env: {
        PATH: "/usr/bin:/bin",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_TERMINAL_PROMPT: "0",
      },
      encoding: "utf8",
    }).trim();
  try {
    await Promise.all([signIn(page, f.identities.a), signIn(developer, f.identities.b)]);
    await page.getByRole("button", { name: "Nouveau projet", exact: true }).click();
    await page.getByLabel("Nom du projet", { exact: true }).fill(name);
    await page.getByText("Détails (facultatif)", { exact: true }).click();
    await page.getByLabel("Public visé", { exact: true }).fill("Visiteurs");
    await page.getByLabel("Besoin", { exact: true }).fill("Consulter les horaires d’accueil.");
    await page
      .getByLabel("Premier résultat attendu", { exact: true })
      .fill("Lire un horaire depuis la liste des permanences.");
    await page.getByLabel(/Critères de réussite/).fill(criterion);
    const creating = responseFor(page, "POST", "/api/e3/idea/projects");
    await page.getByRole("button", { name: "Créer le projet et partager le cadrage" }).click();
    const projectId = (await (await creating).json()).project.id as string;
    // A created project opens on its Chat (D45); this recipe goes on from its Requests.
    await expect(page.locator("#chat-title")).toHaveText(`Chat · ${name}`);
    await toArea(page, "requests");
    await page.getByRole("button", { name: "Préparer la première demande" }).click();
    await page.getByRole("button", { name: "Confirmer cette soumission" }).click();
    const submitting = responseFor(page, "POST", `/api/e3/projects/${projectId}/requests`);
    await page.getByRole("button", { name: "Transmettre au projet" }).click();
    const { request } = E3RequestResponseSchema.parse(await (await submitting).json());
    expect(request.content.criteria).toEqual([criterion]);
    const path = `${base(projectId)}/requests/${request.id}/idea-development`;
    const relative = new URL(path).pathname;
    const post = (p: Page, segment: string, data: unknown) =>
      p.request.post(`${path}/${segment}`, { headers: mutationHeaders, data });
    const draft = {
      expectedVersion: request.version,
      html: "<main>Essai</main>",
      requestKey: randomUUID(),
    };
    expect((await developer.request.get(path)).status()).toBe(404);
    expect((await page.request.get(`${path}/base.bundle`)).status()).toBe(404);
    expect(IdeaDevelopmentSchema.parse(await (await page.request.get(path)).json())).toMatchObject({
      approval: null,
      builds: [],
      canBuild: false,
    });
    expect((await (await post(page, "builds", draft)).json()).error.code).toBe("DECISION_REQUIRED");

    await page.getByRole("link", { name: "Paramètres", exact: true }).click();
    await privateFill(page.getByLabel("Identifiant de la personne invitée"), f.identities.b.email);
    await page.getByLabel("Autoriser la contribution au cadrage et aux demandes").check();
    await page.getByRole("button", { name: "Créer l’invitation locale" }).click();
    // The invitation form lives in the new-project page; the developer cannot create projects.
    await developer.getByRole("button", { name: "Rejoindre un projet", exact: true }).click();
    await privateFill(
      developer.getByLabel("Jeton reçu"),
      await page.getByLabel("Jeton d’invitation locale").inputValue(),
    );
    await developer.getByRole("button", { name: "Accepter l’invitation" }).click();
    // An accepted invitation opens the Chat; the first request is in Requests.
    await developer.getByRole("link", { name: "Demandes", exact: true }).click();
    await page.getByRole("button", { name: "Retour", exact: true }).click();
    for (const member of [page, developer]) {
      await member.getByRole("button", { name: "Ouvrir la première demande", exact: true }).click();
      await expect(panel(member)).toBeVisible();
    }
    const grant = { expectedVersion: request.version, builderId: f.identities.b.id };
    expect((await post(developer, "authorize", grant)).status()).toBe(403);
    await expect(
      panel(developer).getByRole("button", { name: "Autoriser le développement" }),
    ).toHaveCount(0);
    await panel(page)
      .getByLabel("Personne chargée du développement")
      .selectOption(f.identities.b.id);
    const authorizing = responseFor(page, "POST", `${relative}/authorize`);
    await panel(page).getByRole("button", { name: "Autoriser le développement" }).click();
    const approved = IdeaDevelopmentSchema.parse(await (await authorizing).json());
    expect(approved.approval).toMatchObject({
      current: true,
      template: "web-statique/1",
      revision: 1,
    });
    const baseSha = approved.approval?.baseSha;
    const repeated = IdeaDevelopmentSchema.parse(
      await (await post(page, "authorize", grant)).json(),
    );
    expect(repeated.approval?.baseSha).toBe(baseSha);
    const initialDownload = page.waitForEvent("download");
    await panel(page).getByRole("link", { name: "Télécharger le dépôt de départ" }).click();
    await (await initialDownload).saveAs(join(temp, "base.bundle"));
    expect(git("bundle", "list-heads", "base.bundle")).toContain(`${baseSha} refs/heads/main`);
    git("clone", "--quiet", "base.bundle", "modele");
    const unchanged = await post(developer, "builds", {
      ...draft,
      html: `${git("-C", "modele", "show", "HEAD:index.html")}\n`,
    });
    expect((await unchanged.json()).error.code).toBe("IDEA_CHANGE_REQUIRED");
    expect((await post(page, "builds", draft)).status()).toBe(403);

    await developer.reload();
    await selectProject(developer, projectId);
    await developer
      .getByRole("button", { name: "Ouvrir la première demande", exact: true })
      .click();
    const editor = panel(developer);
    await expect(editor.getByText(baseSha ?? "absent", { exact: true })).toBeVisible();
    await editor.getByLabel("Source de la page").selectOption("file");
    await editor.getByLabel("Page HTML développée", { exact: true }).setInputFiles({
      name: "index.html",
      mimeType: "text/html",
      buffer: Buffer.from("<main><video></video></main>"),
    });
    const failing = responseFor(developer, "POST", `${relative}/builds`);
    await editor.getByRole("button", { name: "Construire la version testable" }).click();
    const failed = GitBuildResponseSchema.parse(await (await failing).json()).build;
    expect(failed).toMatchObject({ status: "failed", reason: "unsupported_profile" });
    expect((await page.request.get(`${path}/builds/${failed.id}/preview`)).status()).toBe(404);
    await editor.getByLabel("Source de la page").selectOption("editor");
    await editor.getByLabel("Titre de la page").fill("Permanences de la semaine");
    await editor.getByLabel("Titre de la fiche 1").fill("Jeudi");
    await editor.getByLabel("Contenu de la fiche 1").fill(content);
    const building = responseFor(developer, "POST", `${relative}/builds`);
    await editor.getByRole("button", { name: "Construire la version testable" }).click();
    const built = await building;
    expect(built.status()).toBe(201);
    const { build } = GitBuildResponseSchema.parse(await built.json());
    expect(build.status).toBe("ready");
    expect(build.sha).not.toBe(baseSha);
    const command = built.request().postDataJSON();
    const replay = await post(developer, "builds", command);
    expect(replay.status()).toBe(200);
    expect(GitBuildResponseSchema.parse(await replay.json()).build.id).toBe(build.id);
    expect(
      (await post(developer, "builds", { ...command, html: "<main>Autre</main>" })).status(),
    ).toBe(409);

    for (const [member, identity] of [
      [page, f.identities.a],
      [developer, f.identities.b],
    ] as const) {
      await member.getByRole("button", { name: "Se déconnecter" }).click();
      await expect(member.getByRole("button", { name: "Se connecter", exact: true })).toBeVisible();
      await signIn(member, identity);
      await selectProject(member, projectId);
      await member.getByRole("button", { name: "Ouvrir la première demande", exact: true }).click();
      await expect(
        view(member).getByRole("heading", { name: request.title, exact: true }),
      ).toBeVisible();
      await expect(view(member).getByText(criterion, { exact: true }).first()).toBeVisible();
      const ready = panel(member)
        .getByRole("article")
        .filter({ has: member.getByRole("heading", { name: "Version prête à essayer" }) });
      await expect(ready.getByText(build.sha, { exact: true })).toBeVisible();
      await expect(ready.getByRole("link", { name: request.title })).toHaveAttribute(
        "href",
        `#demande-${request.id}`,
      );
      await ready.getByRole("button", { name: "Essayer cette version" }).click();
      const trial = member.frameLocator('iframe[title="Première version du projet"]');
      await expect(trial.getByText(content)).toBeHidden();
      await trial.getByText("Jeudi", { exact: true }).click();
      await expect(trial.getByText(content, { exact: true })).toBeVisible();
      const html = await member.request.get(`${path}/builds/${build.id}/preview`);
      expect(html.headers()["content-security-policy"]).toContain("sandbox; default-src 'none'");
      expect(
        createHash("sha256")
          .update(await html.body())
          .digest("hex"),
      ).toBe(build.sha256);
      const downloading = member.waitForEvent("download");
      await ready.getByRole("link", { name: "Télécharger le dépôt de cette version" }).click();
      await (await downloading).saveAs(join(temp, "source.bundle"));
      expect(git("bundle", "list-heads", "source.bundle")).toContain(
        `${build.sha} refs/heads/main`,
      );
    }
    git("clone", "--quiet", "source.bundle", "lecture");
    expect(git("-C", "lecture", "rev-parse", "HEAD^")).toBe(baseSha);
    expect(git("-C", "lecture", "rev-list", "--count", "HEAD")).toBe("2");
    expect(git("-C", "lecture", "diff", "--name-only", "HEAD^", "HEAD")).toBe("index.html");
    expect(git("-C", "lecture", "show", "HEAD:index.html")).toBe(command.html.trim());
    expect(git("-C", "lecture", "show", "HEAD^:index.html")).not.toContain(content);
    expect(git("-C", "lecture", "log", "-1", "--format=%s")).toContain(request.id);
    expect((await page.request.get(`${base(projectId)}/git-builds`)).status()).toBe(404);
    expect((await page.request.get(path.replace(request.id, randomUUID()))).status()).toBe(404);
    const revised = await page.request.put(`${base(projectId)}/requests/${request.id}/revision`, {
      headers: mutationHeaders,
      data: {
        requestKey: randomUUID(),
        expectedVersion: request.version,
        title: request.title,
        ...request.content,
        criteria: [criterion, "Lire également l’horaire du vendredi."],
      },
    });
    expect(revised.status()).toBe(200);
    const changed = E3RequestResponseSchema.parse(await revised.json()).request;
    expect(
      IdeaDevelopmentSchema.parse(await (await developer.request.get(path)).json()).approval
        ?.current,
    ).toBe(false);
    expect(
      (
        await (
          await post(developer, "builds", { ...draft, expectedVersion: changed.version })
        ).json()
      ).error.code,
    ).toBe("DECISION_REQUIRED");
    const renewed = IdeaDevelopmentSchema.parse(
      await (await post(page, "authorize", { ...grant, expectedVersion: changed.version })).json(),
    );
    expect(renewed.approval).toMatchObject({ baseSha, revision: 2, current: true });
    expect(renewed.builds.find((b) => b.id === build.id)?.revision).toBe(1);
    const removed = await page.request.delete(
      `${new URL(path).origin}/api/e1/projects/${projectId}/members/${f.identities.b.id}`,
      { headers: mutationHeaders },
    );
    expect(removed.status()).toBe(200);
    for (const suffix of [
      "/base.bundle",
      `/builds/${build.id}/preview`,
      `/builds/${build.id}/source.bundle`,
    ])
      expect((await developer.request.get(path + suffix)).status()).toBe(404);
    console.info(
      "PAR02_OBSERVATIONS",
      JSON.stringify({
        request: request.id,
        revision: request.revision,
        baseSha,
        sha: build.sha,
        sha256: build.sha256,
        rejectedProfile: failed.reason,
        independentSessions: 2,
      }),
    );
  } finally {
    await second.close();
    rmSync(temp, { recursive: true, force: true });
  }
}
