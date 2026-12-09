import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import {
  E3ErrorMessages,
  type E3RequestDto,
  E3RequestResponseSchema,
  E3SubmissionPreviewResponseSchema,
  E5ResultResponseSchema,
  E5ScreenCatalogResponseSchema,
  E6ReferenceSearchResponseSchema,
  E6RegistryResponseSchema,
  ProjectTestSettingsSchema,
} from "@crewmunk/contracts";
import { type BrowserContext, type Page, expect, test } from "@playwright/test";
import {
  WEB,
  base,
  chooseRequest,
  confirmAndTransmit,
  mutationHeaders,
  openAs,
  privateFill,
  responseFor,
  ruleByAnotherManager,
  toArea,
  view,
  withAcceptedDecision,
} from "./helpers.js";

const modern = { "x-crewmunk-project-representation": "3" };
const legacy = { "x-crewmunk-project-representation": "2" };
const previewOrigin = "http://localhost:4176";
const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

const basis = (state: { expectedVersion: number; fingerprint: string }) => ({
  expectedVersion: state.expectedVersion,
  fingerprint: state.fingerprint,
});

async function submitScreen(page: Page, projectId: string, title: string) {
  await page
    .getByRole("button", { name: "Demander une modification sur cet écran" })
    .press("Enter");
  const form = page.getByRole("region", { name: "Nouvelle demande", exact: true });
  const titleField = form.getByRole("textbox", {
    name: "Titre de la nouvelle demande",
    exact: true,
  });
  await expect(titleField).toBeFocused();
  await privateFill(titleField, title);
  await privateFill(
    form.getByRole("textbox", { name: "Modification souhaitée" }),
    "Clarifier la consigne",
  );
  await privateFill(form.getByRole("textbox", { name: "Résultat attendu" }), "Un guide accessible");
  await privateFill(
    form.getByRole("textbox", { name: "Critères — un par ligne" }),
    "Guide visible",
  );
  const pending = responseFor(page, "POST", `/api/e3/projects/${projectId}/submission-previews`);
  await form.getByRole("button", { name: "Préparer l’aperçu de soumission" }).press("Enter");
  const response = await pending;
  expect(response.status()).toBe(201);
  const { preview } = E3SubmissionPreviewResponseSchema.parse(await response.json());
  expect(hash(preview.canonicalJson)).toBe(preview.sha256);
  const request = await confirmAndTransmit(page, projectId, preview);
  expect(request.target).toEqual(JSON.parse(preview.canonicalJson).target);
  return request;
}

async function result(page: Page, requestPath: string) {
  const response = await page.request.get(requestPath, { headers: modern });
  expect(response.status()).toBe(200);
  return E5ResultResponseSchema.parse(await response.json());
}

async function registry(page: Page, requestPath: string) {
  const response = await page.request.get(requestPath, { headers: modern });
  expect(response.status()).toBe(200);
  return E6RegistryResponseSchema.parse(await response.json());
}

async function mutate(page: Page, url: string, body: object, method = "POST", status = 200) {
  const response = await page.request.fetch(url, {
    method,
    headers: { ...modern, ...mutationHeaders },
    data: { requestKey: randomUUID(), ...body },
  });
  expect(response.status()).toBe(status);
  return response;
}

async function expectScreenshot(page: Page, url: string) {
  const response = await page.request.get(url, { headers: modern });
  expect(response.status()).toBe(200);
  expect(response.headers()["content-type"]).toContain("image/png");
  return hash(await response.body());
}

async function assertLegacyChrome(
  context: BrowserContext,
  dir: string,
  rootTitle: string,
  otherTitle: string,
) {
  const html = readFileSync(join(dir, "index.html"));
  const assets = new Map(
    readdirSync(join(dir, "assets"))
      .filter((name) => /^[a-z0-9_.-]+\.(js|css)$/i.test(name))
      .map((name) => [`/assets/${name}`, readFileSync(join(dir, "assets", name))]),
  );
  const scripts = new Set<string>();
  await context.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== WEB) return route.abort();
    if (request.isNavigationRequest() && url.pathname === "/")
      return route.fulfill({ status: 200, contentType: "text/html", body: html });
    const asset = assets.get(url.pathname);
    if (!asset) return route.continue();
    const css = url.pathname.endsWith(".css");
    if (!css) scripts.add(url.pathname);
    return route.fulfill({
      status: 200,
      contentType: css ? "text/css" : "text/javascript",
      body: asset,
    });
  });
  const page = await context.newPage();
  await openAs(page, "b");
  // S6: requests are chosen in the Requests list; the screen register is part of Review.
  await chooseRequest(page, rootTitle);
  await toArea(page, "review");
  await expect(page.getByRole("region", { name: "Registre de l’écran" })).toBeVisible();
  await toArea(page, "requests");
  await page
    .getByRole("navigation", { name: "Demandes du projet" })
    .getByRole("button")
    .filter({ has: page.getByText(otherTitle, { exact: true }) })
    .click();
  await expect(page.getByRole("alert")).toContainText(E3ErrorMessages.SCREEN_TARGET_MISMATCH);
  await expect(view(page).getByRole("heading", { name: otherTitle, exact: true })).toHaveCount(0);
  await chooseRequest(page, rootTitle);
  await toArea(page, "review");
  await expect(page.getByRole("region", { name: "Registre de l’écran" })).toBeVisible();
  expect(scripts.size).toBeGreaterThan(0);
}

test("F30 · deux routes, correction séparée et relecture cohérente dans trois sessions", async ({
  browser,
}) => {
  const newContext = () => browser.newContext({ locale: "fr-FR", serviceWorkers: "block" });
  const contexts = await Promise.all([newContext(), newContext(), newContext()]);
  const [a, b, c] = await Promise.all([
    contexts[0].newPage(),
    contexts[1].newPage(),
    contexts[2].newPage(),
  ]);
  try {
    for (const context of contexts) {
      await context.route("**/*", (route) => {
        const origin = new URL(route.request().url()).origin;
        return origin === WEB || origin === previewOrigin ? route.continue() : route.abort();
      });
    }
    const [fixture] = await Promise.all([openAs(a, "a"), openAs(b, "b"), openAs(c, "c")]);
    const project = fixture.projects.a;
    const e5 = `${WEB}/api/e5/projects/${project}`;
    const e6 = `${WEB}/api/e6/projects/${project}`;
    const select = a.getByLabel("Écran de référence", { exact: true });
    const catalogue = await a.request.get(`${e5}/config`, { headers: modern });
    expect(catalogue.status()).toBe(200);
    const config = E5ScreenCatalogResponseSchema.parse(await catalogue.json());
    expect(config.screens?.map(({ route }) => route)).toEqual(["/", "/aide"]);
    await expect(select).toHaveValue("/");
    const rootBuild = config.screens?.[0]?.base;
    const helpBuild = config.screens?.[1]?.base;
    if (!rootBuild || !helpBuild) throw new Error("Deux références de build sont requises.");
    const root = await submitScreen(a, project, "F30 Racine");
    await select.focus();
    await select.press("a");
    await expect(select).toHaveValue("/aide");
    await a.getByRole("button", { name: "Préparer l’accès à la galerie de départ" }).click();
    const popup = a.waitForEvent("popup");
    await a.getByRole("link", { name: "Ouvrir la galerie de départ" }).click();
    const live = await popup;
    await expect(live.getByRole("heading", { name: "Aide de la galerie" })).toBeVisible();
    await expect(live.getByText("Consulter l’aide")).toBeVisible();
    expect(new URL(live.url()).origin).toBe(previewOrigin);
    await live.close();
    const help = await submitScreen(a, project, "F30 Aide");
    expect(root.target).toEqual({
      kind: "verified_screen",
      route: "/",
      ...rootBuild,
    });
    expect(help.target).toEqual({
      kind: "verified_screen",
      route: "/aide",
      ...helpBuild,
    });
    expect(help.target).not.toEqual(root.target);
    const rootResult = `${e5}/requests/${root.id}`;
    const helpResult = `${e5}/requests/${help.id}`;
    const helpRegistry = `${e6}/requests/${help.id}`;
    const initial = await result(a, helpResult);
    const savedRoot = await result(a, rootResult);
    // S6: new screen requests are written in Requests; their register is read in Review.
    await toArea(a, "review");
    await expect(a.getByRole("region", { name: "Registre de l’écran" })).toBeVisible();
    for (const member of [b, c]) {
      await chooseRequest(member, help.title);
      await toArea(member, "review");
    }
    expect(await expectScreenshot(a, `${rootResult}/captures/base`)).not.toBe(
      await expectScreenshot(a, `${helpResult}/captures/base`),
    );
    const originalCapture = await expectScreenshot(a, `${helpRegistry}/captures/first`);
    const oldWrite = await a.request.post(`${helpResult}/annotation`, {
      headers: { ...legacy, ...mutationHeaders },
      data: {
        requestKey: randomUUID(),
        expectedVersion: initial.expectedVersion,
        comment: "La représentation précédente ne doit pas écrire cette annotation.",
      },
    });
    expect(oldWrite.status()).toBe(409);
    expect((await oldWrite.json()).error.code).toBe("SCREEN_TARGET_MISMATCH");
    expect(await result(a, helpResult)).toMatchObject({
      annotation: null,
      fingerprint: initial.fingerprint,
    });
    const oldPreview = await a.request.post(`${helpResult}/preview`, {
      headers: { ...legacy, ...mutationHeaders },
      data: { build: "base" },
    });
    expect(oldPreview.status()).toBe(409);
    expect((await oldPreview.json()).error.code).toBe("SCREEN_TARGET_MISMATCH");

    const candidate = b.getByRole("region", { name: "Version après", exact: true });
    await candidate.getByRole("button", { name: "Préparer l’accès à la version après" }).click();
    const link = candidate.getByRole("link", { name: "Ouvrir la version après" });
    const href = await link.getAttribute("href");
    if (!href?.startsWith("/api/e5/preview/open/")) throw new Error("Lien de candidate absent.");
    const received = new URL(href, WEB).href;
    const opening = b.waitForEvent("popup");
    await link.click();
    const firstView = await opening;
    await expect(firstView.getByText("Consigne à revoir")).toBeVisible();
    const viewUrl = firstView.url();

    await mutate(
      a,
      `${helpRegistry}/mandates`,
      {
        ...basis(await registry(a, helpRegistry)),
        reviewerId: fixture.identities.b.id,
        deciderId: fixture.identities.c.id,
      },
      "PUT",
    );
    await mutate(a, `${helpResult}/annotation`, {
      expectedVersion: initial.expectedVersion,
      comment: "Conserver la remarque initiale précisément.",
      target: "instructions",
    });
    await mutate(b, `${helpResult}/review`, {
      ...basis(await registry(b, helpRegistry)),
      status: "failed",
      notes: "La consigne initiale doit changer.",
    });
    await mutate(c, `${helpResult}/decision`, {
      ...basis(await registry(c, helpRegistry)),
      outcome: "correction_requested",
      note: "Réviser le guide.",
    });
    await contexts[2].setOffline(true);
    await mutate(a, `${helpRegistry}/candidate`, basis(await registry(a, helpRegistry)));
    const corrected = await result(b, helpResult);
    expect(corrected.candidate).not.toEqual(initial.candidate);
    const reloaded = await firstView.reload();
    expect(reloaded?.status()).toBe(200);
    expect(hash((await reloaded?.body()) ?? "")).toBe(initial.candidate.sha256);
    const secondTab = await contexts[1].newPage();
    const reopened = await secondTab.goto(received);
    expect(reopened?.status()).toBe(200);
    expect(secondTab.url() === viewUrl).toBe(true);
    expect(hash((await reopened?.body()) ?? "")).toBe(initial.candidate.sha256);
    await secondTab.close();
    expect((await a.request.get(received, { maxRedirects: 0 })).status()).toBe(404);
    expect((await a.request.get(viewUrl)).status()).toBe(404);
    const cross = await a.request.get(
      `${helpResult}/captures/candidate?candidateSha256=${savedRoot.candidate.sha256}`,
      { headers: modern },
    );
    expect(cross.status()).toBe(409);
    expect((await cross.json()).error.code).toBe("REVISION_CONFLICT");
    await mutate(b, `${helpResult}/review`, {
      ...basis(await registry(b, helpRegistry)),
      status: "passed",
      notes: "Le guide révisé est visible.",
    });
    await contexts[2].setOffline(false);
    const agreement = {
      ...basis(await registry(c, helpRegistry)),
      outcome: "accepted",
      note: "Guide corrigé accepté.",
    };
    const driftRoot = process.env.CREWMUNK_E6_DRIFT_FIXTURE;
    if (driftRoot) {
      await test.step("PD04 · le changement du seul SHA refuse l’accord et l’aperçu périmés", async () => {
        const manifestPath = join(driftRoot, "corrected", "manifest.json");
        const file = lstatSync(manifestPath);
        if (
          !basename(driftRoot).startsWith("crewmunk-e6-aide-") ||
          realpathSync(manifestPath) !== manifestPath ||
          !file.isFile() ||
          file.uid !== process.getuid?.() ||
          (file.mode & 0o777) !== 0o600 ||
          file.size > 8192
        )
          throw new Error("Seule la galerie temporaire du banc peut être modifiée.");
        const original = readFileSync(manifestPath);
        const manifest = JSON.parse(original.toString("utf8"));
        expect(manifest.route).toBe("/aide");
        expect(manifest.candidate.sourceSha).toBe(corrected.candidate.sourceSha);
        const grant = await a.request.post(`${helpResult}/preview`, {
          headers: { ...modern, ...mutationHeaders },
          data: { build: "candidate", candidateSha256: corrected.candidate.sha256 },
        });
        expect(grant.status()).toBe(200);
        const launch = await grant.json();
        manifest.candidate.sourceSha = "d".repeat(40);
        try {
          writeFileSync(manifestPath, JSON.stringify(manifest));
          const refused = await mutate(c, `${helpResult}/decision`, agreement, "POST", 409);
          expect((await refused.json()).error.code).toBe("CONTENT_UNAVAILABLE");
          for (const page of [a, b, c]) {
            const detail = await page.request.get(`${base(project)}/requests/${help.id}`, {
              headers: modern,
            });
            expect(detail.status()).toBe(200);
            expect(await result(page, helpResult)).toMatchObject({
              candidate: corrected.candidate,
              available: false,
              canAccept: false,
              proof: { status: "passed" },
              decision: null,
            });
          }
          expect((await a.request.get(`${WEB}${launch.url}`, { maxRedirects: 0 })).status()).toBe(
            409,
          );
        } finally {
          writeFileSync(manifestPath, original);
        }
      });
    }
    await mutate(c, `${helpResult}/decision`, agreement);
    for (const page of [a, b, c]) {
      await expect(page.getByRole("region", { name: "Registre de l’écran" })).toContainText(
        "Version corrigée",
      );
      const now = await result(page, helpResult);
      const history = await registry(page, helpRegistry);
      expect(now.route).toBe("/aide");
      expect(now.decision).toMatchObject({ outcome: "accepted", valid: true });
      expect(history.annotationBuild).toEqual(initial.candidate);
      expect(history.firstAnnotation?.comment).toBe("Conserver la remarque initiale précisément.");
      expect(history.annotationTargetMissing).toBe(true);
      expect(await expectScreenshot(page, `${helpRegistry}/captures/first`)).toBe(originalCapture);
      expect(await result(page, rootResult)).toMatchObject({
        route: "/",
        candidate: savedRoot.candidate,
        decision: null,
      });
      const revisions = `${base(project)}/requests/${help.id}/revisions/1`;
      const current = await page.request.get(revisions, { headers: modern });
      const older = await page.request.get(revisions, { headers: legacy });
      expect(current.status()).toBe(200);
      expect(older.status()).toBe(200);
      expect((await current.json()).revision.target).toEqual(help.target);
      expect((await older.json()).revision.target).toEqual({ kind: "unqualified" });
    }
    await a.getByRole("button", { name: "Préparer l’accès à la première candidate" }).click();
    const historyLink = a.getByRole("link", { name: "Ouvrir la première candidate" });
    const originalPopup = a.waitForEvent("popup");
    await historyLink.click();
    const original = await originalPopup;
    await expect(original.getByRole("heading", { name: "Aide de la galerie" })).toBeVisible();
    await expect(original.getByText("Consigne à revoir")).toBeVisible();
    const historyHref = await historyLink.getAttribute("href");
    if (!historyHref) throw new Error("Lien historique absent.");
    const reopenedHistory = await a.request.get(new URL(historyHref, WEB).href);
    expect(reopenedHistory.status()).toBe(200);
    expect(hash(await reopenedHistory.body())).toBe(initial.candidate.sha256);
    await original.close();

    const legacyList = await b.request.get(`${base(project)}/requests`, { headers: legacy });
    expect(legacyList.status()).toBe(200);
    const entries = (await legacyList.json()).requests as E3RequestDto[];
    expect(entries.find((item) => item.id === help.id)?.target).toEqual({ kind: "unqualified" });
    expect(entries.find((item) => item.id === root.id)?.target).toEqual({
      kind: "verified_screen",
      route: "/",
      sourceSha: rootBuild.sourceSha,
      sha256: rootBuild.sha256,
    });
    expect((await b.request.get(helpResult, { headers: legacy })).status()).toBe(409);
    const legacyDir = process.env.CREWMUNK_E6_OLD_WEB;
    if (legacyDir) {
      const context = await browser.newContext({ locale: "fr-FR", serviceWorkers: "block" });
      try {
        await assertLegacyChrome(context, legacyDir, root.title, help.title);
      } finally {
        await context.close();
      }
    }
    const logout = responseFor(b, "POST", "/api/e1/logout");
    await b.getByRole("button", { name: "Se déconnecter", exact: true }).click();
    expect((await logout).status()).toBe(200);
    expect((await b.request.get(viewUrl)).status()).toBe(404);
    expect((await b.request.get(received, { maxRedirects: 0 })).status()).toBe(401);
  } finally {
    await Promise.all(contexts.map((context) => context.close()));
  }
});

// E10 lot 3: in propose mode, the suggested keyboard fix is only a suggestion until a task
// retains it; the approved plan then fixes its text for the whole recette, and a proof made on
// the first candidate is worth no acceptance for the corrected one.
test("E10 · contrôle retenu sur la galerie, inchangé d’une candidate à l’autre", async ({
  page,
  browser,
}) => {
  const fixture = await openAs(page, "a");
  const project = fixture.projects.a;
  const e3 = base(project);
  const settings = await page.request.get(`${WEB}/api/e1/projects/${project}/test-settings`);
  expect(settings.status()).toBe(200);
  // Read only: settings revisions are immutable and other recipes assume revision 1.
  expect(ProjectTestSettingsSchema.parse(await settings.json()).mode).toBe("propose");
  await withAcceptedDecision(
    page,
    browser,
    project,
    {
      title: "Guide utilisable au clavier",
      text: "Le guide de l’écran s’ouvre et se ferme au clavier, sans souris.",
    },
    async ({ pool, ...accepted }) => {
      const screen = await submitScreen(page, project, "E10 Guide clavier");
      const resultPath = `${WEB}/api/e5/projects/${project}/requests/${screen.id}`;
      const registryPath = `${WEB}/api/e6/projects/${project}/requests/${screen.id}`;
      const initial = await result(page, resultPath);
      const write = async (path: string, body: object) =>
        E3RequestResponseSchema.parse(
          await (await mutate(page, `${e3}/requests/${screen.id}/${path}`, body, "PUT")).json(),
        ).request;
      let r = await write("triage", {
        expectedVersion: screen.version,
        channel: "application",
        risk: "low",
        priority: 0,
      });
      const task = {
        key: "guide",
        title: "Corriger le guide",
        deliverable: "Guide accessible",
        criteria: ["Guide visible"],
        dependencies: [],
      };
      r = await write("plan", {
        expectedVersion: r.version,
        plan: { format: "e3-plan-v1", tasks: [task] },
      });
      // The register suggests the decision for this title; nothing is retained yet.
      const found = await page.request.get(
        `${WEB}/api/e6/projects/${project}/references?q=${encodeURIComponent("guide or clavier")}`,
        { headers: modern },
      );
      expect(found.status()).toBe(200);
      expect(
        E6ReferenceSearchResponseSchema.parse(await found.json()).items.map((x) => x.requestId),
      ).toContain(accepted.requestId);
      await chooseRequest(page, screen.title);
      await toArea(page, "review");
      const recette = page.getByRole("region", { name: "Vérification indépendante", exact: true });
      await expect(recette).toBeVisible();
      const card = recette.getByRole("region", {
        name: "Contrôles retenus dans le plan",
        exact: true,
      });
      await expect(card).toHaveCount(0);
      // The team retains it: the check becomes part of the plan the usual circuit approves.
      const check = "Le guide s’ouvre et se ferme au clavier";
      r = await write("plan", {
        expectedVersion: r.version,
        plan: {
          format: "e3-plan-v1",
          tasks: [{ ...task, references: [{ ...accepted, check }] }],
        },
      });
      expect(r.plan?.revision).toBe(2);
      // Retained but not approved yet: the card says the check applies only after approval.
      await page.reload();
      await chooseRequest(page, screen.title);
      await toArea(page, "review");
      await expect(card).toContainText(`Corriger le guide · ${check}`);
      await expect(card).toContainText("Ce plan n’est pas encore approuvé");
      r = await ruleByAnotherManager(page, browser, project, r, fixture.identities.b.id);
      const reviewer = await browser.newContext({ locale: "fr-FR", serviceWorkers: "block" });
      const decider = await browser.newContext({ locale: "fr-FR", serviceWorkers: "block" });
      try {
        const [b, c] = await Promise.all([reviewer.newPage(), decider.newPage()]);
        await Promise.all([openAs(b, "b"), openAs(c, "c")]);
        await chooseRequest(b, screen.title);
        await toArea(b, "review");
        const approving = responseFor(
          b,
          "POST",
          `/api/e3/projects/${project}/requests/${r.id}/decisions`,
        );
        await view(b).getByRole("button", { name: "Approuver le plan", exact: true }).click();
        expect((await approving).status()).toBe(201);
        await page.reload();
        await chooseRequest(page, screen.title);
        await toArea(page, "review");
        await expect(
          card.getByRole("heading", { name: "Contrôles retenus dans le plan 2", exact: true }),
        ).toBeVisible();
        await expect(card).toContainText(`Corriger le guide · ${check}`);
        await expect(card).toContainText("Le plan approuvé fixe ces contrôles");
        await expect(card).toContainText(
          `version ${accepted.draftVersion} examinée (empreinte ${accepted.sha256.slice(0, 12)})`,
        );
        await expect(
          card.getByRole("link", { name: "Guide utilisable au clavier", exact: true }),
        ).toBeVisible();
        const approvedText = await card.innerText();

        // A proof on the first candidate, then a correction: the proof stays with its candidate.
        await mutate(
          page,
          `${registryPath}/mandates`,
          {
            ...basis(await registry(page, registryPath)),
            reviewerId: fixture.identities.b.id,
            deciderId: fixture.identities.c.id,
          },
          "PUT",
        );
        // Triage, plans and the vote moved the request on since the first capture.
        await mutate(page, `${resultPath}/annotation`, {
          expectedVersion: (await result(page, resultPath)).expectedVersion,
          comment: "Le guide doit répondre au clavier.",
          target: "instructions",
        });
        await mutate(b, `${resultPath}/review`, {
          ...basis(await registry(b, registryPath)),
          status: "passed",
          notes: "Le guide s’ouvre au clavier sur cette candidate.",
        });
        expect(await result(c, resultPath)).toMatchObject({
          candidate: initial.candidate,
          proof: { status: "passed" },
        });
        await mutate(c, `${resultPath}/decision`, {
          ...basis(await registry(c, registryPath)),
          outcome: "correction_requested",
          note: "Corriger aussi la fermeture.",
        });
        await mutate(page, `${registryPath}/candidate`, basis(await registry(page, registryPath)));
        const corrected = await result(c, resultPath);
        expect(corrected.candidate).not.toEqual(initial.candidate);
        expect(corrected).toMatchObject({ proof: null, decision: null, canAccept: false });
        expect(await registry(c, registryPath)).toMatchObject({
          current: "corrected",
          staleProof: { status: "passed" },
        });
        // The plan, its approval and the retained check are the same for the new candidate.
        const read = await page.request.get(`${e3}/requests/${r.id}`, { headers: modern });
        expect(read.status()).toBe(200);
        const now = E3RequestResponseSchema.parse(await read.json()).request;
        expect(now.plan?.revision).toBe(2);
        expect(now.plan?.payload.tasks[0]?.references).toEqual([{ ...accepted, check }]);
        expect(now.decision?.status).toBe("approved");
        await page.reload();
        await chooseRequest(page, screen.title);
        await toArea(page, "review");
        await expect(card).toBeVisible();
        expect(await card.innerText()).toBe(approvedText);
        // Retaining and approving a check starts no run in propose mode.
        const runs = await pool.query("SELECT 1 FROM workflow_runs WHERE request_id=$1", [r.id]);
        expect(runs.rowCount).toBe(0);
      } finally {
        await Promise.all([reviewer.close(), decider.close()]);
      }
    },
  );
});
