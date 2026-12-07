import assert from "node:assert/strict";
import test from "node:test";
import { createInitialState } from "./state.js";
import { renderView } from "./views.js";

test("la variante présente le livrable et sa version courante dans les trois densités", () => {
  const state = createInitialState();
  state.review.version = 7;
  state.review.document.title = "Un document <privé>";
  for (const level of ["essential", "steering", "complete"]) {
    state.interfaceLevel = level;
    for (const route of ["projet", "revue"]) {
      const html = renderView(route, state, "impeccable");
      assert.match(html, /class="portal-sheet"/);
      assert.match(html, /Livrable · version 7/);
      assert.match(html, /Un document &lt;privé&gt;/);
      assert.doesNotMatch(renderView(route, state), /class="portal-sheet"/);
    }
  }
});

test("le raccourci de revue conduit au même panneau avant et après la décision", () => {
  const state = createInitialState();
  for (const level of ["essential", "steering", "complete"]) {
    state.interfaceLevel = level;
    for (const [status, action] of [
      ["pending", "Donner mon avis"],
      ["approved", "Voir la décision"],
      ["changes", "Voir la décision"],
    ]) {
      state.review.status = status;
      const html = renderView("revue", state, "impeccable");
      assert.ok(html.includes(`aria-controls="review-decision-title">${action}`));
      assert.match(html, /<h2 id="review-decision-title" tabindex="-1">/);
    }
  }
});
