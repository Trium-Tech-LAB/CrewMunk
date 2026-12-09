// E10 lot 3 box 2: a plan may let the agent add checks to a task on its own once the project runs
// « Ajouter et exécuter les tests »; it records the project's test setting it was written under.
// The writer sets the limits per task, and the approver reads them with the retained checks.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import type { Locale } from "../src/i18n";
import { WorkflowDecisionPanel } from "../src/workflow-decision-panel";
import { WorkflowPlanEditor } from "../src/workflow-plan-editor";
import { defaultExtraChecks, extraChecksText } from "../src/workflow-plan-extra-checks";
import { RecetteChecks } from "../src/workflow-plan-references";
import { detail, plan, preview, projectId, rule, user } from "./workflow-fixtures";

const lang = (value: Locale) => vi.stubGlobal("document", { documentElement: { lang: value } });
afterEach(() => vi.unstubAllGlobals());
const decisionId = "77777777-7777-4777-8777-777777777777";
const extraChecks = {
  families: ["unit" as const, "browser" as const],
  maxChecks: 3,
  maxMinutes: 15,
  maxCostEur: 2,
};
const authorized = {
  ...detail,
  plan: {
    revision: 2,
    sha256: preview.sha256,
    author: user,
    payload: {
      ...plan,
      testSettings: { mode: "propose" as const, revision: 1 },
      tasks: [
        {
          ...plan.tasks[0],
          harness: "opencode" as const,
          extraChecks,
          references: [
            {
              requestId: decisionId,
              draftVersion: 1,
              sha256: "a".repeat(64),
              check: "Échap réinitialise la sélection",
            },
          ],
        },
      ],
    },
  },
};
const source = (testSettings = vi.fn()) => ({
  projectId,
  search: vi.fn(),
  conventions: vi.fn(),
  testSettings,
});
const editor = (value = authorized, editing = false, references = source()) =>
  renderToStaticMarkup(
    <WorkflowPlanEditor
      detail={value}
      requests={[]}
      busy={false}
      canDelegate={false}
      onAction={vi.fn()}
      readRequest={vi.fn()}
      references={references}
      editing={editing}
    />,
  );

test("E10-UI-09 one line says what may be added, how much, on what and with which profile", () => {
  lang("fr");
  // Intl puts a no-break space before the euro sign.
  expect(extraChecksText(extraChecks, "opencode").replace(/\s/g, " ")).toBe(
    "Vérifications supplémentaires autorisées : tests unitaires et tests dans le navigateur · 3 au plus · 15 min au total · 2 € au plus · sur la candidate de cette tâche, avec OpenCode",
  );
  expect(extraChecksText(defaultExtraChecks, undefined)).toContain(
    "coût inconnu, chacune reste une proposition · sur la candidate de cette tâche, avec le profil par défaut du projet",
  );
  lang("en");
  expect(extraChecksText(extraChecks, "pi")).toBe(
    "Extra checks allowed: unit tests and browser tests · 3 at most · 15 min in all · €2 at most · on this task's candidate, with Pi",
  );
});

test("E10-UI-10 the saved plan shows the authorization and the setting it was written under", () => {
  lang("fr");
  const read = editor();
  expect(read).toContain("Vérifications supplémentaires autorisées : tests unitaires");
  expect(read).toContain("Réglage des tests lors du plan : Proposer les tests (révision 1)");
  // A plan without them keeps its initial scope and says nothing more.
  const plain = editor({ ...detail, plan: { ...authorized.plan, payload: plan } });
  expect(plain).not.toContain("Vérifications supplémentaires");
  expect(plain).not.toContain("Réglage des tests");
});

test("E10-UI-11 the writer sets the limits per task, once the project's setting is read", () => {
  lang("fr");
  const settings = vi.fn();
  const editing = editor(authorized, true, source(settings));
  expect(editing).toContain("Vérifications supplémentaires de la tâche 1 : autorisées");
  expect(editing).toContain("Familles de contrôles de la tâche 1");
  expect(editing).toMatch(/type="checkbox" checked=""[^>]*\/>tests unitaires/);
  expect(editing).toMatch(/type="checkbox"[^>]*\/>accessibilité/);
  expect(editing).toContain('value="3"');
  expect(editing).toContain('value="15"');
  expect(editing).toContain("Changer le livrable ou les critères demande une nouvelle version");
  // The setting is read when the section opens, not with the editor.
  expect(settings).not.toHaveBeenCalled();
  expect(editing).toContain("Lecture du réglage des tests du projet…");
  // Without an authorization, nothing to fill until the setting is read.
  const fresh = editor({ ...detail, plan: null }, true);
  expect(fresh).toContain("Vérifications supplémentaires de la tâche 1</summary>");
  expect(fresh).toMatch(/type="checkbox" disabled=""[^>]*\/>Autoriser l’agent/);
});

test("E10-UI-12 the plan card shows what the approval binds beyond the criteria", () => {
  lang("fr");
  const html = renderToStaticMarkup(
    <WorkflowDecisionPanel
      detail={{ ...authorized, decisionRule: { revision: 1, rule } }}
      members={[]}
      busy={false}
      onAction={async () => undefined}
      projectId={projectId}
      requests={[{ ...detail, id: decisionId, title: "Barre d’outils" }]}
    />,
  );
  expect(html).toContain("Contrôle : Échap réinitialise la sélection");
  expect(html).toContain(
    `request=${decisionId}" target="_blank" rel="noreferrer noopener">Barre d’outils`,
  );
  expect(html).toContain("Vérifications supplémentaires autorisées");
  expect(html).toContain("Réglage des tests lors du plan");
  expect(html).toContain("Proposer les tests (révision 1)");
});

test("E10-UI-13 the recette card names each retained check, its decision and the version examined", () => {
  lang("fr");
  const titleOf = (id: string) => (id === decisionId ? "Barre d’outils" : "Décision acceptée");
  const approved = renderToStaticMarkup(
    <RecetteChecks projectId={projectId} plan={authorized.plan} approved titleOf={titleOf} />,
  );
  expect(approved).toContain("Contrôles retenus dans le plan 2");
  expect(approved).toContain("Modifier</strong> · Échap réinitialise la sélection");
  expect(approved).toContain(
    `D’après <a href="?project=${projectId}&amp;area=requests&amp;request=${decisionId}" target="_blank" rel="noreferrer noopener">Barre d’outils</a>`,
  );
  expect(approved).toContain(`version 1 examinée (empreinte ${"a".repeat(12)})`);
  expect(approved).toContain("leur texte ne change pas pendant la recette");
  expect(approved).toContain(
    "Une preuve ne vaut que pour la candidate sur laquelle elle a été produite.",
  );
  const pending = renderToStaticMarkup(
    <RecetteChecks
      projectId={projectId}
      plan={authorized.plan}
      approved={false}
      titleOf={titleOf}
    />,
  );
  expect(pending).toContain("Ce plan n’est pas encore approuvé");
  // Nothing retained, nothing shown.
  expect(
    renderToStaticMarkup(
      <RecetteChecks
        projectId={projectId}
        plan={{ ...authorized.plan, payload: plan }}
        approved
        titleOf={titleOf}
      />,
    ),
  ).toBe("");
  lang("en");
  expect(
    renderToStaticMarkup(
      <RecetteChecks projectId={projectId} plan={authorized.plan} approved titleOf={titleOf} />,
    ),
  ).toContain("A proof counts only for the candidate it was made on.");
});
