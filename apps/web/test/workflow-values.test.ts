import { expect, test } from "vitest";
import {
  bindSubmissionConfirmation,
  commandKey,
  editorReducer,
  initialEditor,
  mergeWorkflowRequest,
  mergeWorkflowRun,
  templatePlan,
} from "../src/workflow-values";
import { detail, fields, preview, run, time } from "./workflow-fixtures";
const values = { title: detail.title, ...fields };
test("409/refresh ne remplace pas la saisie locale ni sa base optimiste", () => {
  let state = initialEditor(1, values);
  state = editorReducer(state, {
    type: "change",
    values: { ...values, objective: "Saisie locale" },
  });
  state = editorReducer(state, {
    type: "server",
    version: 2,
    values: { ...values, objective: "Autre auteur" },
  });
  expect(state.values.objective).toBe("Saisie locale");
  expect(state.basisVersion).toBe(1);
  expect(state.latestVersion).toBe(2);
  expect(state.conflict).toBe(true);
  const rebased = editorReducer(state, { type: "rebase" });
  expect(rebased.basisVersion).toBe(2);
  expect(rebased.values.objective).toBe("Saisie locale");
});
test("fiche non modifiée adopte explicitement la dernière révision serveur", () => {
  const state = editorReducer(initialEditor(1, values), {
    type: "server",
    version: 2,
    values: { ...values, title: "Nouvelle version" },
  });
  expect(state.basisVersion).toBe(2);
  expect(state.values.title).toBe("Nouvelle version");
  expect(state.dirty).toBe(false);
});
test("un ancien détail ne rétrograde ni version ni valeurs", () => {
  const current = initialEditor(3, { ...values, title: "Courant" });
  expect(editorReducer(current, { type: "server", version: 2, values })).toBe(current);
});
test("save200 d’une saisie précédente ne perd pas une nouvelle frappe", () => {
  const submitted = { ...values, objective: "Envoyé" };
  let state = editorReducer(initialEditor(1, values), { type: "change", values: submitted });
  state = editorReducer(state, {
    type: "change",
    values: { ...submitted, objective: "Frappé pendant attente" },
  });
  state = editorReducer(state, { type: "accepted", version: 2, values: submitted, submitted });
  expect(state.values.objective).toBe("Frappé pendant attente");
  expect(state.dirty).toBe(true);
  expect(state.basisVersion).toBe(2);
});
test("save200 de la saisie courante établit sa nouvelle base", () => {
  const state = editorReducer(editorReducer(initialEditor(1, values), { type: "change", values }), {
    type: "accepted",
    version: 2,
    values,
    submitted: values,
  });
  expect(state.dirty).toBe(false);
  expect(state.basisVersion).toBe(2);
});
for (const field of ["id", "sha256", "canonicalJson", "sourceKind", "audienceLabel"] as const)
  test(`confirmation ne substitue pas ${field}`, () => {
    const changed = {
      ...preview,
      confirmed: true,
      [field]: field === "sourceKind" ? "workshop" : "different",
    };
    expect(() => bindSubmissionConfirmation(preview, changed as typeof preview)).toThrow();
  });
test("confirmation exige une vraie confirmation et l’audience annoncée", () => {
  expect(() => bindSubmissionConfirmation(preview, preview)).toThrow();
  expect(() =>
    bindSubmissionConfirmation(preview, {
      ...preview,
      confirmed: true,
      audience: {
        ...preview.audience,
        includesFutureAuthorizedMembers: false,
      } as unknown as typeof preview.audience,
    }),
  ).toThrow();
  expect(bindSubmissionConfirmation(preview, { ...preview, confirmed: true }).confirmed).toBe(true);
});
test("commande manuelle conserve sa clé sur même contenu, distingue changement et geste", () => {
  const keys = new Map();
  const a = commandKey(keys, "submit", { previewId: preview.id, sha256: preview.sha256 });
  expect(commandKey(keys, "submit", { sha256: preview.sha256, previewId: preview.id })).toBe(a);
  expect(commandKey(keys, "submit", { previewId: preview.id, sha256: "b".repeat(64) })).not.toBe(a);
  expect(commandKey(keys, "cancel", { previewId: preview.id, sha256: preview.sha256 })).not.toBe(a);
});
test("reçu terminal ne retourne pas en running après réponse retardée", () => {
  const terminal = {
    ...run,
    state: "cancelled" as const,
    reason: "CANCELLED_BY_USER" as const,
    finishedAt: time,
  };
  expect(mergeWorkflowRun(terminal, { ...run, state: "running", startedAt: time })).toBe(terminal);
});
for (const field of ["id", "taskKey", "planRevision"] as const)
  test(`retour run lié à ${field} attendu`, () => {
    const bad = { ...run, [field]: field === "planRevision" ? 2 : "different" };
    expect(() => mergeWorkflowRun(run, bad)).toThrow();
  });
test("nouvel état run est adopté sans déduire un terminal", () => {
  const pending = { ...run, state: "running" as const, startedAt: time };
  expect(mergeWorkflowRun(run, pending)).toBe(pending);
});
test("requête retardée ne rétrograde pas fiche, autre ID refusé", () => {
  const current = { ...detail, version: 3 };
  expect(mergeWorkflowRequest(current, detail)).toBe(current);
  expect(() => mergeWorkflowRequest(current, { ...detail, id: preview.id })).toThrow();
});
test("gabarit plan reste une recette locale déclarée, sans jalon métier inventé", () => {
  const plan = templatePlan(detail);
  expect(plan.format).toBe("e3-plan-v1");
  expect(plan.tasks).toHaveLength(1);
  expect(plan.tasks[0]?.criteria).toEqual(["Champ présent"]);
  expect(plan.tasks[0]?.dependencies).toEqual([]);
  expect(plan.tasks[0]?.deliverable).toContain("simulation");
});

test("sauver un nouveau plan relie les arêtes locales à sa version, sans déplacer les externes", async () => {
  const { planForSave } = await import("../src/workflow-values");
  const input = {
    format: "e3-plan-v1" as const,
    tasks: [
      {
        key: "change",
        title: "Titre édité",
        deliverable: "Reçu",
        criteria: ["Critère"],
        dependencies: [
          {
            requestId: detail.id,
            planRevision: 1,
            taskKey: "check",
            milestone: "simulation_completed" as const,
          },
          {
            requestId: preview.id,
            planRevision: 9,
            taskKey: "external",
            milestone: "business_accepted" as const,
          },
        ],
      },
    ],
  };
  const saved = planForSave(input, detail.id, 2);
  expect(saved.tasks[0]?.dependencies.map((x) => x.planRevision)).toEqual([2, 9]);
  expect(input.tasks[0]?.dependencies.map((x) => x.planRevision)).toEqual([1, 9]);
  expect(saved.tasks[0]?.title).toBe("Titre édité");
});
