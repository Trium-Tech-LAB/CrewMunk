import { expect, test, vi } from "vitest";
import { suggestRequestChannel } from "../src/workflow-triage";
import { detail } from "./workflow-fixtures";

// The French texts below are the French catalogue, shown when the document language is French.
vi.stubGlobal("document", { documentElement: { lang: "fr" } });

const context = {
  title: "Préparer la demande",
  content: { objective: "Clarifier le besoin", result: "Une réponse exploitable" },
  target: detail.target,
};
const screen = {
  kind: "verified_screen",
  route: "/",
  sourceSha: "a".repeat(40),
  sha256: "b".repeat(64),
} as const;

test.each([
  ["application", "Corriger un bug lors de la validation"],
  ["design", "Préparer une maquette d’interface"],
  ["marketing", "Rédiger le brief marketing"],
  ["architecture", "Documenter le contrat d'interface"],
  ["documentation", "Créer un guide utilisateur"],
  ["research", "Présenter une ÉTUDE COMPARATIVE"],
  ["operations", "Vérifier la procédure de restauration"],
])("propose le canal %s pour un signal précis", (channel, title) => {
  expect(suggestRequestChannel({ ...context, title })).toMatchObject({
    kind: "suggestion",
    channel,
    evidence: expect.stringContaining("Indice"),
  });
});

test("un livrable explicite prime sur le rattachement d’un écran", () => {
  expect(
    suggestRequestChannel({
      ...context,
      target: screen,
      content: { ...context.content, result: "Un mode d'emploi consultable" },
    }),
  ).toMatchObject({ kind: "suggestion", channel: "documentation" });
  expect(suggestRequestChannel({ ...context, target: screen })).toEqual({
    kind: "suggestion",
    channel: "application",
    evidence: "Un écran est rattaché.",
  });
});

test("des indices de canaux différents maintiennent le triage", () => {
  expect(
    suggestRequestChannel({
      ...context,
      title: "Préparer le brief marketing",
      target: screen,
      content: { ...context.content, result: "Une maquette d’interface approuvable" },
    }),
  ).toEqual({ kind: "ambiguous" });
});

test("les fragments séparés et les sous-mots ne donnent aucune suggestion", () => {
  expect(
    suggestRequestChannel({
      ...context,
      title: "Préparer un guide",
      content: { objective: "Utilisateur habilité", result: "Une campagne marketingienne" },
    }),
  ).toEqual({ kind: "no-signal" });
  expect(suggestRequestChannel(context)).toEqual({ kind: "no-signal" });
});
