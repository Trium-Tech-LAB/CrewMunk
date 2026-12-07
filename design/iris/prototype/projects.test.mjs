import assert from "node:assert/strict";
import test from "node:test";
import { createProjectState, projectFromUrl, projects } from "./projects.js";
import { getMemberActivity, startNewRequest, submitDraft } from "./state.js";
import { renderProjectChoices, renderView } from "./views.js";

test("le lien de projet distingue le défaut, le choix explicite et un projet inconnu", () => {
  const base = "http://localhost/impeccable.html";
  assert.equal(projectFromUrl(base), projects[0]);
  assert.equal(projectFromUrl(`${base}?projet=site-vitrine#branches`), projects[1]);
  assert.equal(projectFromUrl(`${base}?projet=absent#branches`), undefined);
  const choices = renderProjectChoices(projects, projects[1].id);
  assert.equal(choices.match(/aria-current/g).length, 1);
  assert.match(choices, /data-value="site-vitrine" aria-current="true"/);
});

test("chaque projet conserve ses demandes, son brouillon et ses engagements", () => {
  const portal = createProjectState(projects[0]);
  const site = createProjectState(projects[1]);
  assert.ok(getMemberActivity(portal, "camille").length > 0);
  assert.deepEqual(getMemberActivity(site, "camille"), []);
  submitDraft(site);
  assert.equal(site.requests.length, 1);
  assert.equal(portal.requests.length, 0);
  assert.equal(getMemberActivity(site, "camille").length, 1);
  const criteria = structuredClone(site.draft.criteria);
  startNewRequest(site);
  assert.deepEqual(site.draft.criteria, criteria);
  assert.deepEqual(site.draft.sources, []);
  assert.notDeepEqual(portal.draft.criteria, site.draft.criteria);
});

test("les trois affichages du second projet utilisent uniquement ses travaux", () => {
  const site = createProjectState(projects[1]);
  for (const level of ["essential", "steering", "complete"]) {
    site.interfaceLevel = level;
    for (const route of ["projet", "atelier", "tableau", "revue", "identite"]) {
      const html = renderView(route, site, "impeccable");
      assert.doesNotMatch(
        html,
        /Portail client|DEM-024|Parcours de suivi client|Règles de notification/i,
        `${route} · ${level}`,
      );
    }
    assert.match(renderView("revue", site, "impeccable"), /Aucun livrable à examiner/);
    assert.match(renderView("tableau", site, "impeccable"), /Composer la page d’accueil/);
  }
});
