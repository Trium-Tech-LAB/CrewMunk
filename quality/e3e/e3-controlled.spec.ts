import { E3AdmitResponseSchema, MembersResponseSchema } from "@crewmunk/contracts";
import { expect } from "@playwright/test";
import { test } from "./controlled-fixture.js";
import {
  WEB,
  chooseRequest,
  createDirect,
  detail,
  fixture,
  openAs,
  planThroughUi,
  responseFor,
  ruleByAnotherManager,
  selectProject,
  signIn,
  toArea,
  view,
} from "./helpers.js";
import { terminalObserver } from "./terminal-observer.js";

test("vrai running : annulation explicite, reçu serveur et aucun faux succès métier", async ({
  page,
  browser,
  control,
}) => {
  const f = await openAs(page, "a");
  let r = await createDirect(page, f.projects.a, "Annulation réelle contrôlée");
  // D16: c, a manager who does not write the plan, sets its rule.
  r = await ruleByAnotherManager(page, browser, f.projects.a, r, f.identities.b.id);
  r = await planThroughUi(page, f.projects.a, r);
  const reviewer = await browser.newContext({ locale: "fr-FR" });
  try {
    const p = await reviewer.newPage();
    await openAs(p, "b");
    await chooseRequest(p, r.title);
    // S6: the plan vote is Review; the admission and the run are Work.
    await toArea(p, "review");
    let pending = responseFor(
      p,
      "POST",
      `/api/e3/projects/${f.projects.a}/requests/${r.id}/decisions`,
    );
    await view(p).getByRole("button", { name: "Approuver le plan", exact: true }).click();
    expect((await pending).status()).toBe(201);
    await view(page).getByRole("button", { name: "Actualiser cette demande", exact: true }).click();
    await toArea(page, "work");
    const entered = control.event("executor-entered", "verification-locale");
    pending = responseFor(
      page,
      "POST",
      `/api/e3/projects/${f.projects.a}/requests/${r.id}/tasks/verification-locale/runs`,
    );
    await view(page)
      .getByRole("button", { name: "Lancer « Vérifier la recette locale »", exact: true })
      .click();
    expect((await pending).status()).toBe(202);
    const admitted = E3AdmitResponseSchema.parse(await (await pending).json());
    await entered;
    expect(
      (await detail(page, f.projects.a, r.id)).runs.find((x) => x.id === admitted.run.id)?.state,
    ).toBe("running");
    await view(page).getByRole("button", { name: "Actualiser cette demande", exact: true }).click();
    await expect(
      view(page).getByRole("button", {
        name: "Annuler « Vérifier la recette locale »",
        exact: true,
      }),
    ).toBeEnabled();
    pending = responseFor(
      page,
      "POST",
      `/api/e3/projects/${f.projects.a}/requests/${r.id}/runs/${admitted.run.id}/cancel`,
    );
    await view(page)
      .getByRole("button", { name: "Annuler « Vérifier la recette locale »", exact: true })
      .click();
    expect((await pending).status()).toBe(200);
    await expect(
      view(page).getByRole("button", {
        name: "Annuler « Vérifier la recette locale »",
        exact: true,
      }),
    ).toHaveCount(0);
    // The receipt would sit behind the run card's closed Details: look in the DOM, not the tree.
    await expect(view(page).locator('section[aria-label="Reçu de simulation"]')).toHaveCount(0);
    await control.release("verification-locale");
    expect(
      (await detail(page, f.projects.a, r.id)).runs.find((x) => x.id === admitted.run.id)?.state,
    ).toBe("cancelled");
    // Release ACK only acknowledges delivery to the double; not proof that late result processing ended.
  } finally {
    await reviewer.close();
  }
});

test("retrait réel du participant pendant running : purge puis restitution tardive refusée", async ({
  page,
  browser,
  control,
}) => {
  const f = await openAs(page, "a");
  let r = await createDirect(page, f.projects.a, "Retrait pendant recette contrôlée");
  // D16: c, a manager who does not write the plan, sets its rule.
  r = await ruleByAnotherManager(page, browser, f.projects.a, r, f.identities.b.id);
  r = await planThroughUi(page, f.projects.a, r);
  const actor = await browser.newContext({ locale: "fr-FR" });
  const admin = await browser.newContext({ locale: "fr-FR" });
  try {
    const b = await actor.newPage();
    await openAs(b, "b");
    await chooseRequest(b, r.title);
    await toArea(b, "review");
    let pending = responseFor(
      b,
      "POST",
      `/api/e3/projects/${f.projects.a}/requests/${r.id}/decisions`,
    );
    await view(b).getByRole("button", { name: "Approuver le plan", exact: true }).click();
    expect((await pending).status()).toBe(201);
    await toArea(b, "work");
    const entered = control.event("executor-entered", "verification-locale");
    const observer = await terminalObserver();
    try {
      pending = responseFor(
        b,
        "POST",
        `/api/e3/projects/${f.projects.a}/requests/${r.id}/tasks/verification-locale/runs`,
      );
      await view(b)
        .getByRole("button", {
          name: "Lancer « Vérifier la recette locale »",
          exact: true,
        })
        .click();
      const response = await pending;
      expect(response.status()).toBe(202);
      const run = E3AdmitResponseSchema.parse(await response.json()).run;
      await entered;
      const ap = await admin.newPage();
      await signIn(ap, f.identities.accessOnly);
      await selectProject(ap, f.projects.a);
      const members = await ap.request.get(`${WEB}/api/e1/projects/${f.projects.a}/members`);
      expect(members.status()).toBe(200);
      const data = MembersResponseSchema.parse(await members.json());
      const member = data.members.find((m) => m.user.id === f.identities.b.id);
      if (!member) throw new Error("Membre B réel absent.");
      pending = responseFor(
        ap,
        "DELETE",
        `/api/e1/projects/${f.projects.a}/members/${f.identities.b.id}`,
      );
      await ap.getByRole("link", { name: "Paramètres", exact: true }).click();
      await ap
        .getByRole("button", { name: `Retirer l’accès de ${member.user.name}`, exact: true })
        .click();
      // Lot 2b-3: Remove access asks first (it also cancels pending invitations).
      await ap.getByRole("button", { name: "Confirmer le retrait", exact: true }).click();
      expect((await pending).status()).toBe(200);
      pending = responseFor(b, "GET", `/api/e3/projects/${f.projects.a}/requests/${r.id}`);
      await view(b).getByRole("button", { name: "Actualiser cette demande", exact: true }).click();
      expect((await pending).status()).toBe(404);
      await expect(view(b)).toHaveCount(0);
      await control.release("verification-locale");
      expect(await observer.committed(run.id)).toBe("failed");
      const refused = (await detail(page, f.projects.a, r.id)).runs.find((x) => x.id === run.id);
      expect(refused?.state).toBe("failed");
      expect(refused?.reason).toBe("AUTHORIZATION_CHANGED");
      expect(refused?.receipt).toBeNull();
      await expect(view(b)).toHaveCount(0);
      await selectProject(b, f.projects.b);
    } finally {
      await observer.close();
    }
  } finally {
    await actor.close();
    await admin.close();
  }
});
