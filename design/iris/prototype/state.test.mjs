import assert from "node:assert/strict";
import test from "node:test";
import {
  createInitialState,
  decideReview,
  moveTask,
  previewShare,
  saveDraft,
  startNewRequest,
  submitDraft,
} from "./state.js";

test("le partage contient uniquement les champs examinés et reste indépendant du brouillon", () => {
  const state = createInitialState();
  state.messages.push({ role: "user", text: "NOTE PRIVÉE" });
  const shared = previewShare(state);
  assert.deepEqual(Object.keys(shared), ["title", "objective", "expected", "criteria", "sources"]);
  assert.equal(JSON.stringify(shared).includes("NOTE PRIVÉE"), false);
  state.draft.title = "Une autre demande";
  assert.notEqual(shared.title, state.draft.title);
});
test("une soumission répétée ne crée pas de doublon et une modification crée une révision", () => {
  const state = createInitialState();
  const first = submitDraft(state);
  assert.equal(submitDraft(state).id, first.id);
  assert.equal(state.requests.length, 1);
  assert.equal(state.tasks.filter((t) => t.request === first.id).length, 1);
  saveDraft(state, { title: "Suivi avec notifications" });
  assert.equal(state.draft.status, "private");
  const revised = submitDraft(state);
  assert.equal(revised.id, first.id);
  assert.equal(revised.revision, 2);
  assert.equal(state.requests.length, 1);
  assert.equal(state.tasks.filter((t) => t.request === first.id).length, 1);
});
test("une tâche bloquée ne peut pas être déplacée et les statuts inconnus sont refusés", () => {
  const state = createInitialState();
  assert.throws(() => moveTask(state, "T-021", "done"), /bloquée/);
  assert.throws(() => moveTask(state, "T-018", "inconnu"), /statut/);
  moveTask(state, "T-018", "review");
  assert.equal(state.tasks.find((t) => t.id === "T-018").status, "review");
});
test("l’approbation exige les trois critères et la version examinée", () => {
  const state = createInitialState();
  assert.throws(
    () => decideReview(state, { kind: "approve", version: 2, checks: [true, true, true] }),
    /version/,
  );
  assert.throws(
    () => decideReview(state, { kind: "approve", version: 3, checks: [true, false, true] }),
    /critères/,
  );
  decideReview(state, {
    kind: "approve",
    version: 3,
    checks: [true, true, true],
    comment: "Recette examinée",
  });
  assert.equal(state.review.status, "approved");
  assert.equal(state.tasks.find((t) => t.id === "T-022").category, "Livrable approuvé");
  assert.equal(state.tasks.find((t) => t.id === "T-022").status, "done");
});
test("une demande de correction exige un commentaire et ne change pas la version du livrable", () => {
  const state = createInitialState();
  assert.throws(
    () => decideReview(state, { kind: "changes", version: 3, comment: "  " }),
    /commentaire/,
  );
  decideReview(state, { kind: "changes", version: 3, comment: "Préciser les messages d’attente" });
  assert.equal(state.review.status, "changes");
  assert.equal(state.tasks.find((t) => t.id === "T-022").category, "Corrections à traiter");
  assert.equal(state.review.version, 3);
  assert.equal(state.tasks.find((t) => t.id === "T-022").status, "doing");
});
test("les champs vides ne peuvent pas être partagés", () => {
  const state = createInitialState();
  saveDraft(state, { title: "   " });
  assert.throws(() => submitDraft(state), /titre/);
  assert.equal(state.requests.length, 0);
});

test("une tâche de recette ne contourne pas l’approbation du livrable", () => {
  const state = createInitialState();
  assert.throws(() => moveTask(state, "T-022", "done"), /revue/);
});

test("une nouvelle demande conserve la précédente et reçoit un nouvel identifiant", () => {
  const state = createInitialState();
  const previous = submitDraft(state);
  state.composerDraft = "Une saisie privée non envoyée";
  startNewRequest(state);
  assert.equal(state.composerDraft, "");
  assert.equal(state.draft.requestId, null);
  assert.equal(state.draft.status, "private");
  assert.equal(state.aiStatus, "idle");
  saveDraft(state, {
    title: "Une autre demande",
    objective: "Préparer un autre besoin",
    expected: "Un deuxième livrable",
  });
  const next = submitDraft(state);
  assert.notEqual(next.id, previous.id);
  assert.equal(state.requests.length, 2);
  assert.equal(state.requests[0].shared.title, previous.shared.title);
  assert.equal(state.tasks.filter((t) => t.request === previous.id).length, 1);
  assert.equal(state.tasks.filter((t) => t.request === next.id).length, 1);
});
