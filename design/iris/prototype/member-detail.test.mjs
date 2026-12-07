import assert from "node:assert/strict";
import test from "node:test";
import { TEAM, createInitialState, getMemberActivity } from "./state.js";
import * as views from "./views.js";

test("une approbation ou un engagement ouvre son propre événement depuis le filtre choisi", () => {
  const state = createInitialState();
  const member = TEAM[1];
  for (const kind of ["approved", "commitment"]) {
    const html = views.renderMemberProfile(member, getMemberActivity(state, member.id), kind);
    const id = kind === "approved" ? "sample-6" : "sample-8";
    assert.match(
      html,
      new RegExp(
        `data-action="open-person-event"[^>]*data-person="benjamin"[^>]*data-event="${id}"[^>]*data-filter="${kind}"`,
      ),
    );
    assert.ok(
      !html.includes('data-action="open-review"'),
      "l’historique ne renvoie pas à la dernière version",
    );
  }
});

test("le détail présente la version historique, son contenu, sa portée et le commentaire", () => {
  assert.equal(typeof views.renderMemberEventDetail, "function");
  const state = createInitialState();
  const member = TEAM[1];
  const approval = getMemberActivity(state, member.id).find((e) => e.id === "sample-6");
  const commitment = getMemberActivity(state, member.id).find((e) => e.id === "sample-8");
  for (const event of [approval, commitment]) {
    assert.ok(event.document?.content, "un document est joint à l’événement");
    const html = views.renderMemberEventDetail(member, event, "commitment");
    for (const value of [
      event.title,
      event.version,
      event.document.title,
      event.document.content,
      event.scope,
    ])
      assert.ok(html.includes(views.escapeHtml(value)), value);
    assert.ok(html.includes('data-action="back-person"'));
    assert.ok(html.includes('data-filter="commitment"'));
  }
  assert.match(views.renderMemberEventDetail(member, approval), /Aucun commentaire renseigné/);
  assert.ok(views.renderMemberEventDetail(member, commitment).includes(commitment.comment));
});

test("le détail échappe les contenus et annonce clairement un document ou une version absent", () => {
  assert.equal(typeof views.renderMemberEventDetail, "function");
  const member = TEAM[0];
  const payload = '<img src=x onerror="alert(1)">';
  const event = {
    id: "unsafe",
    personId: "camille",
    kind: "approved",
    title: payload,
    targetId: payload,
    version: payload,
    scope: payload,
    comment: payload,
    document: { title: payload, content: payload },
    at: "date-invalide",
    origin: "example",
  };
  const before = structuredClone(event);
  const html = views.renderMemberEventDetail(member, event);
  assert.ok(!html.includes(payload));
  assert.ok(html.includes("&lt;img"));
  assert.ok(html.includes("Date non disponible"));
  assert.deepEqual(event, before);
  const absent = views.renderMemberEventDetail(member, {
    ...event,
    document: null,
    version: null,
    comment: "",
  });
  assert.match(absent, /Contenu de cette version non disponible/);
  assert.match(absent, /Version non renseignée/);
  assert.match(absent, /Aucun commentaire renseigné/);
  assert.throws(() => views.renderMemberEventDetail(TEAM[1], event), /n’appartient pas/);
});
