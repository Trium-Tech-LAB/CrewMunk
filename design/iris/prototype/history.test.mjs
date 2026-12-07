import assert from "node:assert/strict";
import test from "node:test";
import {
  TEAM,
  createInitialState,
  decideReview,
  getMemberActivity,
  moveTask,
  resolveTaskBlock,
  submitDraft,
} from "./state.js";

test("chaque personne a son historique, les attentes ne sont pas des refus", () => {
  const state = createInitialState();
  assert.equal(TEAM.length, 3);
  const benjamin = getMemberActivity(state, "benjamin");
  assert.ok(benjamin.every((e) => e.personId === "benjamin"));
  assert.ok(benjamin.some((e) => e.kind === "pending"));
  assert.ok(benjamin.some((e) => e.kind === "rejected"));
  assert.throws(() => getMemberActivity(state, "inconnu"), /personne/);
});
test("une approbation garde acteur, objet, version, empreinte et portée", () => {
  const state = createInitialState();
  decideReview(state, {
    kind: "approve",
    version: 3,
    checks: [true, true, true],
    comment: "Version examinée",
  });
  const events = getMemberActivity(state, "camille").filter((e) => e.targetId === "DEM-024");
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, "approved");
  assert.equal(events[0].version, "v3");
  assert.equal(events[0].hash, state.review.hash);
  assert.equal(events[0].origin, "simulation");
  assert.match(events[0].scope, /publication/);
  assert.equal(events[0].comment, "Version examinée");
  assert.equal(
    getMemberActivity(state, "benjamin").filter(
      (e) => e.targetId === "DEM-024" && e.kind === "approved",
    ).length,
    0,
  );
});
test("une correction est enregistrée séparément d’un refus", () => {
  const state = createInitialState();
  decideReview(state, { kind: "changes", version: 3, comment: "Préciser le retour client" });
  const event = getMemberActivity(state, "camille").find((e) => e.targetId === "DEM-024");
  assert.equal(event.kind, "changes");
  assert.equal(event.comment, "Préciser le retour client");
});
test("déplacer une tâche de Léo ne signe pas à sa place", () => {
  const state = createInitialState();
  const leo = structuredClone(getMemberActivity(state, "leo"));
  moveTask(state, "T-018", "review");
  assert.deepEqual(getMemberActivity(state, "leo"), leo);
  const event = getMemberActivity(state, "camille").find((e) => e.targetId === "T-018");
  assert.equal(event.kind, "activity");
  assert.match(event.scope, /Léo/);
});
test("le rôle de Benjamin n’est simulé que par une action explicite et sans doublon", () => {
  const state = createInitialState();
  resolveTaskBlock(state, "T-021");
  resolveTaskBlock(state, "T-021");
  const events = getMemberActivity(state, "benjamin").filter((e) => e.targetId === "T-021");
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, "approved");
  assert.equal(events[0].actorSimulation, true);
  assert.equal(state.tasks.find((t) => t.id === "T-021").blocked, false);
});
test("historique public sans conversation privée, un partage est une activité et pas une signature", () => {
  const state = createInitialState();
  state.messages.push({ role: "user", text: "MARQUEUR-CONFIDENTIEL" });
  state.composerDraft = "SAISIE-PRIVÉE";
  submitDraft(state);
  submitDraft(state);
  const all = TEAM.flatMap((p) => getMemberActivity(state, p.id));
  assert.equal(JSON.stringify(all).includes("MARQUEUR-CONFIDENTIEL"), false);
  assert.equal(JSON.stringify(all).includes("SAISIE-PRIVÉE"), false);
  const shared = all.filter((e) => e.targetId === "DEM-027");
  assert.equal(shared.length, 1);
  assert.equal(shared[0].kind, "activity");
});

test("le contenu approuvé reste celui de la version examinée quand le document évolue", () => {
  const state = createInitialState();
  state.review.document = {
    title: "Parcours examiné",
    content: "Afficher l’état et le responsable.\nNe pas publier automatiquement.",
  };
  decideReview(state, {
    kind: "approve",
    version: 3,
    checks: [true, true, true],
    comment: "Accord limité au pilote.",
  });
  state.review.document.content = "Version suivante : publier automatiquement.";
  state.review.version = 4;
  state.review.comment = "Nouveau commentaire";
  const event = getMemberActivity(state, "camille").find((e) => e.targetId === "DEM-024");
  assert.equal(event.version, "v3");
  assert.deepEqual(event.document, {
    title: "Parcours examiné",
    content: "Afficher l’état et le responsable.\nNe pas publier automatiquement.",
  });
  assert.equal(event.comment, "Accord limité au pilote.");
});

test("la décision de notification conserve le document du plan examiné", () => {
  const state = createInitialState();
  const pending = getMemberActivity(state, "benjamin").find((e) => e.targetId === "T-021");
  pending.document = { title: "Notifications", content: "Notifier les décisions uniquement." };
  resolveTaskBlock(state, "T-021");
  pending.document.content = "Autre version : notifier chaque changement.";
  const event = getMemberActivity(state, "benjamin").find((e) => e.targetId === "T-021");
  assert.equal(event.version, "plan v2");
  assert.equal(event.document?.content, "Notifier les décisions uniquement.");
});
