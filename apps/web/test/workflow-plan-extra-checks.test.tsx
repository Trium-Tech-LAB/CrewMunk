// E10 lot 3 box 2: a plan may let the agent add checks to a task on its own once the project runs
// « Ajouter et exécuter les tests »; it records the project's test setting it was written under.
// The writer sets the limits per task, and the approver reads them with the retained checks.
import type { E3ExtraCheckDto } from "@crewmunk/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import type { Locale } from "../src/i18n";
import { WorkflowDecisionPanel } from "../src/workflow-decision-panel";
import { WorkflowPlanEditor } from "../src/workflow-plan-editor";
import {
  SuggestedChecks,
  defaultExtraChecks,
  extraChecksText,
} from "../src/workflow-plan-extra-checks";
import { RecetteChecks } from "../src/workflow-plan-references";
import { WorkflowRunPanel } from "../src/workflow-presentation";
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

// E10 lot 4: the run panel lists what the agent suggested, each check decided once: an admitted
// one with its run's state, one left to the team with the reason in plain words.
test("E10-UI-14 the run panel shows each suggested check, its decision and why it was left to the team", () => {
  lang("fr");
  const check = (over: Partial<E3ExtraCheckDto>): E3ExtraCheckDto => ({
    id: "88888888-8888-4888-8888-888888888881",
    taskKey: plan.tasks[0].key,
    planRevision: 2,
    parentRunId: "88888888-8888-4888-8888-888888888880",
    ordinal: 1,
    family: "unit",
    title: "Le bouton répond au clavier",
    source: null,
    testSha256: null,
    proposedAt: "2026-12-09T20:00:00.000Z",
    decision: "pending",
    reason: null,
    settingsRevision: null,
    run: null,
    ...over,
  });
  const checks = [
    check({
      decision: "admitted",
      settingsRevision: 2,
      run: {
        id: "88888888-8888-4888-8888-888888888882",
        state: "simulated",
        reason: null,
        queuedAt: "2026-12-09T20:00:01.000Z",
        startedAt: "2026-12-09T20:00:02.000Z",
        finishedAt: "2026-12-09T20:00:03.000Z",
        artifactHash: "b".repeat(64),
        test: null,
      },
    }),
    check({
      id: "88888888-8888-4888-8888-888888888883",
      ordinal: 2,
      family: "browser",
      title: "Le parcours complet passe",
      decision: "proposed",
      reason: "SCOPE_EXCEEDED",
      settingsRevision: 2,
    }),
    check({ id: "88888888-8888-4888-8888-888888888884", ordinal: 3, title: "En attente" }),
  ];
  const html = renderToStaticMarkup(<SuggestedChecks checks={checks} plan={authorized.plan} />);
  expect(html).toContain("Vérifications proposées par l’agent");
  expect(html).toContain(`<strong>${plan.tasks[0].title}</strong> · Le bouton répond au clavier`);
  expect(html).toContain("(tests unitaires)");
  expect(html).toContain("Admise dans l’enveloppe du plan approuvé : terminée (simulation)");
  expect(html).toContain(
    "Laissée à l’équipe : le plan n’autorise pas ce type de vérification, ou leur nombre maximal est atteint",
  );
  expect(html).toContain("En attente de décision");
  expect(html).toContain("repasse par l’approbation habituelle");
  // An older plan revision names the task by its key; nothing suggested, nothing shown.
  expect(
    renderToStaticMarkup(
      <SuggestedChecks checks={[check({ planRevision: 1 })]} plan={authorized.plan} />,
    ),
  ).toContain(`<strong>${plan.tasks[0].key}</strong>`);
  expect(renderToStaticMarkup(<SuggestedChecks checks={[]} plan={authorized.plan} />)).toBe("");
  expect(renderToStaticMarkup(<SuggestedChecks checks={undefined} plan={null} />)).toBe("");
  // A cancelled request takes no new plan version: no hint to amend it.
  const cancelled = renderToStaticMarkup(
    <SuggestedChecks
      checks={[check({ decision: "proposed", reason: "REQUEST_CANCELLED", settingsRevision: 2 })]}
      plan={authorized.plan}
    />,
  );
  expect(cancelled).toContain("Laissée à l’équipe : la demande a été annulée");
  expect(cancelled).not.toContain("repasse par l’approbation");
  // The run panel shows them under the request's runs.
  expect(
    renderToStaticMarkup(
      <WorkflowRunPanel
        detail={{ ...authorized, extraChecks: checks }}
        busy={false}
        onAdmit={async () => {}}
        onCancel={async () => {}}
      />,
    ),
  ).toContain("Vérifications proposées par l’agent");
  lang("en");
  expect(
    renderToStaticMarkup(<SuggestedChecks checks={checks} plan={authorized.plan} />),
  ).toContain("Left to the team: the plan does not allow this kind of check");
});

test("E10-UI-15 a pilot check says whether its test passes; an unknown reason reads plainly", () => {
  lang("fr");
  const base: E3ExtraCheckDto = {
    id: "88888888-8888-4888-8888-888888888891",
    taskKey: plan.tasks[0].key,
    planRevision: 2,
    parentRunId: "88888888-8888-4888-8888-888888888890",
    ordinal: 1,
    family: "unit",
    title: "Le total reste juste",
    source: null,
    testSha256: null,
    proposedAt: "2026-12-10T08:00:00.000Z",
    decision: "admitted",
    reason: null,
    settingsRevision: 2,
    run: {
      id: "88888888-8888-4888-8888-888888888892",
      state: "completed",
      reason: null,
      queuedAt: "2026-12-10T08:00:01.000Z",
      startedAt: "2026-12-10T08:00:02.000Z",
      finishedAt: "2026-12-10T08:03:00.000Z",
      artifactHash: "c".repeat(64),
      test: { exitCode: 0, durationMs: 4200 },
    },
  };
  const run = base.run as NonNullable<E3ExtraCheckDto["run"]>;
  const html = (checks: E3ExtraCheckDto[]) =>
    renderToStaticMarkup(<SuggestedChecks checks={checks} plan={authorized.plan} />);
  expect(html([base])).toContain(
    "Admise dans l’enveloppe du plan approuvé : terminée · le test passe",
  );
  expect(html([{ ...base, run: { ...run, test: { exitCode: 1, durationMs: 900 } } }])).toContain(
    "terminée · le test échoue",
  );
  // A reason from a newer server reads as the generic words.
  expect(
    html([{ ...base, decision: "proposed", reason: "NEW_REASON" as never, run: null }]),
  ).toContain("Laissée à l’équipe : elle n’a pas pu être lancée");
  // At the run limit, a new plan version would not help: no hint to amend.
  const limit = html([{ ...base, decision: "proposed", reason: "LIMIT_EXCEEDED", run: null }]);
  expect(limit).toContain("la demande a atteint son nombre maximal d’exécutions");
  expect(limit).not.toContain("repasse par l’approbation");
});
