import assert from "node:assert/strict";
import test from "node:test";
import { createBranchState, handleBranchAction, renderBranches } from "./branches.js";

test("le classement manuel protège la base, les chantiers et les contrôles ouverts", () => {
  const state = createBranchState("portail-client");
  assert.equal(state.auto, false);
  assert.match(handleBranchAction(state, "branch-run"), /1 branche classée/);
  assert.deepEqual(
    state.branches.filter((b) => b.filed).map((b) => b.id),
    ["profil"],
  );
  assert.match(handleBranchAction(state, "branch-run"), /0 branche classée/);
  handleBranchAction(state, "branch-close", "invitations");
  assert.equal(state.journal.length, 2);
  assert.equal(state.branches[3].filed, false);
  handleBranchAction(state, "branch-run");
  assert.equal(state.branches[3].filed, true);
});
test("un changement local déclenche un second classement seulement lorsque l’automatisme est activé", () => {
  const state = createBranchState("site-vitrine");
  const other = createBranchState("portail-client");
  handleBranchAction(state, "branch-auto");
  assert.equal(state.journal.length, 1);
  handleBranchAction(state, "branch-close", "mentions");
  assert.equal(state.journal.length, 2);
  assert.match(state.journal[0].result, /1 branche classée · Mentions légales/);
  handleBranchAction(state, "branch-close", "mentions");
  assert.equal(state.journal.length, 2);
  assert.equal(other.journal.length, 0);
  assert.equal(other.branches[3].work, true);
  const fresh = createBranchState("site-vitrine");
  handleBranchAction(fresh, "branch-auto");
  handleBranchAction(fresh, "branch-auto");
  handleBranchAction(fresh, "branch-close", "mentions");
  assert.equal(fresh.journal.length, 1);
  assert.equal(fresh.branches[3].filed, false);
});
test("la sélection et le texte métier suivent le projet", () => {
  const state = createBranchState("site-vitrine");
  assert.match(renderBranches(state), /Nouvelle page d’accueil/);
  handleBranchAction(state, "branch-select", "mentions");
  assert.equal(state.selected, "mentions");
  assert.match(renderBranches(state, "complete"), /feat\/mentions/);
  handleBranchAction(state, "branch-select", "inconnu");
  assert.equal(state.selected, "mentions");
});

test("une preuve inconnue ou une référence protégée empêche le classement", () => {
  assert.throws(() => createBranchState("absent"), /inconnu/);
  const state = createBranchState("portail-client");
  state.branches[2].work = null;
  state.branches[1].kind = "merged";
  state.branches[1].integrated = true;
  assert.match(
    handleBranchAction(state, "branch-run"),
    /0 branche classée.*À vérifier · Profil client/,
  );
  assert.ok(state.branches.every((branch) => !branch.filed));
  assert.match(renderBranches(state), /À vérifier/);
});

test("les quatre tracés offrent une sélection et la densité change les détails", () => {
  const state = createBranchState("portail-client");
  handleBranchAction(state, "branch-run");
  handleBranchAction(state, "branch-run");
  const compact = renderBranches(state);
  assert.equal((compact.match(/class="br-hit"/g) ?? []).length, 4);
  assert.match(compact, /class="br-line br-active br-selected"/);
  assert.match(compact, /Intégrée · contrôle ouvert/);
  assert.doesNotMatch(compact, /Passage 1 · Passage manuel/);
  const steering = renderBranches(state, "steering");
  assert.match(steering, /Passage 1 · Passage manuel/);
  assert.doesNotMatch(steering, /<details open>/);
  assert.match(renderBranches(state, "complete"), /<details open>/);
});

test("la lecture verticale garde l’ordre des bifurcations et des libellés", () => {
  const html = renderBranches(createBranchState("portail-client"));
  const paths = Object.fromEntries(
    [...html.matchAll(/id="br-route-(\w+)"[^>]+ d="([^"]+)"/g)].map(([, kind, d]) => [
      kind,
      [...d.matchAll(/-?\d+/g)].map(Number),
    ]),
  );
  const [mainX, firstY, lastX, lastY] = paths.base;
  assert.equal(mainX, lastX);
  assert.ok(
    firstY < paths.merged[1] &&
      paths.merged[1] < paths.active[1] &&
      paths.active[1] < paths.merged.at(-1),
  );
  assert.ok(paths.merged.at(-1) < paths.followup[1] && paths.followup.at(-1) < lastY);
  for (const route of [paths.merged, paths.followup, paths.active]) assert.equal(route[0], mainX);
  const tracks = html.split('class="br-tracks"')[1].split('class="br-labels"')[0];
  assert.doesNotMatch(tracks, /br-mark br-followup/);
  const diamonds = [
    ...tracks.matchAll(
      /left:([.\d]+)%;top:([.\d]+)%"><i aria-hidden="true" class="br-mark br-merged"/g,
    ),
  ].map(([, x, y]) => [Math.round((Number(x) * 180) / 100), Math.round((Number(y) * 280) / 100)]);
  assert.deepEqual(diamonds, [paths.merged.slice(-2), paths.followup.slice(-2)]);
  assert.deepEqual(diamonds, [
    [mainX, 105],
    [mainX, 175],
  ]);
  assert.match(html, /État actuel/);
  assert.equal(paths.merged.at(-2), mainX);
  assert.equal(paths.followup.at(-2), mainX);
  assert.notEqual(paths.active.at(-2), mainX);
  assert.deepEqual(
    [...html.matchAll(/id="branch-select-([^"]+)"/g)].map((m) => m[1]),
    ["main", "profil", "invitations", "facturation"],
  );
});

test("les deux orientations conservent chaque trajet, ses points et les commandes", () => {
  const state = createBranchState("site-vitrine");
  const vertical = renderBranches(state);
  const horizontal = renderBranches(state, "steering", "horizontal");
  const readPaths = (html) =>
    [...html.matchAll(/class="(?:br-line [^"]+|br-hit)"[^>]* d="([^"]+)"/g)].map((m) => m[1]);
  const paths = readPaths(vertical);
  assert.equal(paths.length, 8);
  assert.deepEqual(
    readPaths(horizontal),
    paths.map((d) => d.replace(/(\d+) (\d+)/g, "$2 $1")),
  );
  for (const [html, direction] of [
    [vertical, "vertical"],
    [horizontal, "horizontal"],
  ]) {
    assert.match(html, /aria-label="Orientation de la carte"/);
    assert.ok(html.includes(`value="${direction}" checked`));
    assert.equal((html.match(/name="branch-orientation"/g) ?? []).length, 2);
    assert.equal((html.match(/class="br-point-hit"/g) ?? []).length, 4);
  }
  assert.equal(renderBranches(state, "essential", "inconnu"), vertical);
});
