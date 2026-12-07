import assert from "node:assert/strict";
import test from "node:test";
import { architectureViews, renderArchitecture } from "./architecture.js";

test("les trois lectures conservent l’étape choisie avec une fiche spécifique", () => {
  for (const projectId of ["portail-client", "site-vitrine"]) {
    for (let step = 0; step < 3; step++) {
      for (const view of Object.keys(architectureViews)) {
        const html = renderArchitecture(projectId, view, step);
        assert.match(html, new RegExp(`data-perspective="${view}" data-step="${step}"`));
        assert.equal(html.match(/aria-pressed="true"/g).length, 2);
        assert.match(html, new RegExp(`id="architecture-step-${step}"[^>]+aria-pressed="true"`));
        const facts = {
          marketing: "Indicateur à suivre",
          front: "Dépendance d’interface",
          back: "Contrat",
        };
        assert.ok(html.includes(`<dt>${facts[view]}`));
        if (projectId === "site-vitrine") {
          assert.match(html, /Parcours proposé/);
          assert.doesNotMatch(html, /DEM-0|Pilote interne|review\.version|Version 3/);
        }
      }
    }
  }
});

test("la lecture par défaut et les références respectent les limites du projet", () => {
  assert.throws(() => renderArchitecture("toString"), /inconnu/);
  assert.match(
    renderArchitecture("portail-client", "toString", 5),
    /data-perspective="marketing" data-step="0"/,
  );
  assert.match(renderArchitecture("portail-client"), /data-event="sample-6"/);
  assert.match(renderArchitecture("portail-client", "back"), /que ses propres demandes/);
  assert.match(renderArchitecture("site-vitrine", "back", 2), /Contrat à documenter/);
});

test("une variante d’écran ne modifie que la miniature choisie et son aperçu", () => {
  for (const state of ["loading", "error", "empty"]) {
    const html = renderArchitecture("portail-client", "front", 1, "essential", state);
    assert.equal(html.split(`data-screen-state="${state}"`).length - 1, 2);
    assert.equal(html.split('data-screen-state="display"').length - 1, 2);
    assert.ok(html.includes(`value="${state}" selected`));
  }
  const contact = renderArchitecture("site-vitrine", "front", 2, "essential", "empty");
  assert.ok(contact.includes('value="display" selected'));
  assert.ok(!contact.includes('value="empty"'));
});
