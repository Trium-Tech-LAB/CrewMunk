import assert from "node:assert/strict";
import test from "node:test";
import { createInitialState } from "./state.js";
import { renderView } from "./views.js";

for (const level of ["essential", "steering", "complete"]) {
  test(`${level} conserve les contrôles métier et échappe les données privées`, () => {
    const state = createInitialState();
    state.interfaceLevel = level;
    const payload = '<img src=x onerror="alert(1)">';
    state.project.name = payload;
    state.draft.title = payload;
    state.composerDraft = payload;
    state.messages.push({ role: "assistant", summary: payload, text: payload });
    state.review.comment = payload;
    const before = structuredClone(state);
    for (const route of ["projet", "atelier", "tableau", "revue", "identite"]) {
      const html = renderView(route, state);
      assert.equal(html.includes(payload), false, route);
      const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
      assert.equal(new Set(ids).size, ids.length, `${route}: identifiants uniques`);
      if (route === "atelier") {
        for (const id of [
          "composer",
          "draft-title",
          "draft-objective",
          "draft-expected",
          "assistant-sphere",
          "draft-status",
        ])
          assert.ok(ids.includes(id), id);
        assert.ok(html.includes('data-action="show-share"'));
        assert.ok(html.includes("&lt;img"));
      }
      if (route === "revue") {
        for (let n = 1; n <= 3; n++) assert.ok(html.includes(`name="criterion${n}"`));
        assert.ok(ids.includes("review-comment"));
        assert.ok(html.includes('data-decision="approve"'));
        assert.ok(html.includes('data-decision="changes"'));
      }
    }
    assert.deepEqual(state, before, "le rendu ne modifie pas le travail en cours");
  });
}
