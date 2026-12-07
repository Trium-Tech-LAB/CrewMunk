import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { type Locale, fmt, t } from "../src/i18n";
import { WorkflowPlanEditor } from "../src/workflow-plan-editor";
import {
  WorkflowRolePanel,
  WorkflowRunPanel,
  WorkflowSubmissionPreview,
} from "../src/workflow-presentation";
import { detail, plan, preview, run, time, user } from "./workflow-fixtures";
const task = plan.tasks[0];
if (!task) throw new Error("Précondition tâche publique absente");
const done = async () => {};
const lang = (value: Locale) => vi.stubGlobal("document", { documentElement: { lang: value } });
afterEach(() => vi.unstubAllGlobals());
const locales = ["en", "fr"] as const;
test.each(locales)(
  "shows the cap, the plan amounts and Iris's costed wait reason (%s)",
  (locale) => {
    lang(locale);
    const budgeted = {
      ...detail,
      plan: {
        revision: 1,
        sha256: preview.sha256,
        author: user,
        payload: { ...plan, budgetEur: 20, tasks: [{ ...task, maxCostEur: 3 }] },
      },
      budget: { limitEur: 20, spentEur: 12, reservedEur: 6, availableEur: 2 },
      taskEligibility: [
        {
          taskKey: "change",
          planRevision: 1,
          canAdmit: false,
          blockedReasons: ["BUDGET_EXHAUSTED" as const],
        },
      ],
    };
    const html = renderToStaticMarkup(
      <>
        <WorkflowPlanEditor
          detail={budgeted}
          requests={[]}
          busy={false}
          canDelegate
          onAction={async () => undefined}
          readRequest={async () => undefined}
          editing
        />
        <WorkflowRunPanel detail={budgeted} busy={false} onAdmit={done} onCancel={done} />
      </>,
    );
    expect(html).toContain(`<dt>${t("planEditor.spent")}</dt><dd>${fmt.eur(12)}</dd>`);
    expect(html).toContain(`<dt>${t("planEditor.reserved")}</dt><dd>${fmt.eur(6)}</dd>`);
    expect(html).toContain(`<dt>${t("planEditor.available")}</dt><dd>${fmt.eur(2)}</dd>`);
    expect(html).toContain(
      t("presentation.budgetWait", { cost: fmt.eur(3), available: fmt.eur(2) }),
    );
    expect(html).toContain(t("planEditor.example1", { amount: fmt.eur(5) }));
    expect(html).toContain(t("planEditor.option.business_accepted"));
    if (locale === "fr") {
      const text = html.replaceAll("\u00a0", " ");
      expect(text).toContain("<dt>Dépensé confirmé</dt><dd>12 €</dd>");
      expect(text).toContain("Cette tâche peut coûter 3 € et il reste 2 €");
      expect(text).toContain("Exemples de plafonds fictifs");
      expect(text).toContain("Acceptation métier de la version essayée");
    } else expect(html).toContain("<dd>€12</dd>");
  },
);
test.each(locales)("without a confirmed submission, sending stays forbidden (%s)", (locale) => {
  lang(locale);
  const html = renderToStaticMarkup(
    <WorkflowSubmissionPreview preview={preview} busy={false} onConfirm={done} onTransmit={done} />,
  );
  expect(html).toContain(`<strong>${t("presentation.audienceTeam")}</strong>`);
  // UI-FLOW §5: one plain sentence says who will see the request.
  expect(html).toContain(`<p>${t("presentation.future")}</p>`);
  if (locale === "fr")
    expect(t("presentation.future")).toBe("Toute l’équipe du projet verra cette demande.");
  expect(html).toContain("Modifier le formulaire");
  expect(html).toMatch(
    new RegExp(`<button[^>]*disabled[^>]*>${t("presentation.transmit")}</button>`),
  );
  expect(html).toContain(
    `<time dateTime="${preview.expiresAt}">${fmt.dateTime(Date.parse(preview.expiresAt))}</time>`,
  );
});
test.each(locales)(
  "a confirmed submission shows the exact content and a separate send (%s)",
  (locale) => {
    lang(locale);
    const html = renderToStaticMarkup(
      <WorkflowSubmissionPreview
        preview={{ ...preview, confirmed: true }}
        busy={false}
        onConfirm={done}
        onTransmit={done}
      />,
    );
    const button = html.match(
      new RegExp(`<button[^>]*>${t("presentation.transmit")}</button>`),
    )?.[0];
    expect(button).toBeDefined();
    expect(button).not.toContain("disabled");
    expect(html).toContain(preview.sha256);
  },
);
test.each(locales)(
  "a T1 question does not disable a T2 admission the server allows (%s)",
  (locale) => {
    lang(locale);
    const html = renderToStaticMarkup(
      <WorkflowRunPanel
        detail={{
          ...detail,
          state: "awaiting_decision",
          approvalBasisHash: preview.sha256,
          plan: {
            revision: 1,
            sha256: preview.sha256,
            payload: {
              ...plan,
              tasks: [
                { ...task, key: "first", title: "Première" },
                { ...task, key: "second", title: "Indépendante" },
              ],
            },
            author: user,
          },
          taskEligibility: [
            {
              taskKey: "first",
              planRevision: 1,
              canAdmit: false,
              blockedReasons: ["QUESTION_BLOCKED"],
            },
            { taskKey: "second", planRevision: 1, canAdmit: true, blockedReasons: [] },
          ],
        }}
        busy={false}
        onAdmit={done}
        onCancel={done}
      />,
    );
    const admit = t("presentation.admit", { title: "Indépendante" });
    const button = html.match(new RegExp(`<button[^>]*>${admit}</button>`))?.[0];
    expect(button).toBeDefined();
    expect(button).not.toContain("disabled");
    expect(html).toContain(t("block.QUESTION_BLOCKED"));
    if (locale === "fr") expect(admit).toBe("Lancer « Indépendante »");
  },
);
test.each(locales)(
  "a simulated receipt shows its provenance without business acceptance (%s)",
  (locale) => {
    lang(locale);
    const html = renderToStaticMarkup(
      <WorkflowRunPanel
        detail={{
          ...detail,
          runs: [
            {
              ...run,
              state: "simulated",
              startedAt: time,
              finishedAt: time,
              receipt: {
                kind: "simulated",
                taskKey: "change",
                planHash: preview.sha256,
                artifactHash: "b".repeat(64),
                externalCalls: 0,
                modelTokens: null,
                modelLatencyMs: null,
                modelCostEur: null,
              },
            },
          ],
        }}
        busy={false}
        onAdmit={done}
        onCancel={done}
      />,
    );
    expect(html).toContain(t("presentation.receipt"));
    expect(html).toContain(t("presentation.externalCalls"));
    expect(html).toContain(`<time dateTime="${time}">${fmt.dateTime(Date.parse(time))}</time>`);
    if (locale === "fr") expect(html).toContain("Appels externes : 0");
  },
);
// UI-FLOW U3: the run panel is its cards only; the step card and the request head say the rest.
test.each(locales)(
  "the run panel has no heading, paragraph or refresh of its own (%s)",
  (locale) => {
    lang(locale);
    const html = renderToStaticMarkup(
      <WorkflowRunPanel
        detail={{ ...detail, runs: [run] }}
        busy={false}
        onAdmit={done}
        onCancel={done}
      />,
    );
    expect(html).not.toMatch(
      /<h3|<p class="hint">|Recette locale|SIMULÉ|SIMULATED|Actualiser|Refresh/,
    );
    // Without a plan the run names its task by key.
    expect(html).toContain(t("runs.lead.queued", { task: task.key }));
    lang("fr");
    expect(t("presentation.noRun")).toBe("Aucune tâche lancée.");
    expect(t("runs.lead.queued", { task: "pilot" })).toBe(
      "« pilot » est lancée et attend son tour.",
    );
  },
);
test.each(locales)(
  "a member without a role stays visible; access admin is not role management (%s)",
  (locale) => {
    lang(locale);
    const html = renderToStaticMarkup(
      <WorkflowRolePanel
        roles={[{ id: "product", label: "Pilotage produit" }]}
        members={[{ user, roles: [], capabilities: ["project.read", "project.manage_access"] }]}
        canManage={false}
        busy={false}
        onChange={done}
      />,
    );
    expect(html).toContain(user.name);
    expect(html).toContain(t("presentation.noRole"));
    expect(html).toContain(
      t("presentation.roleMembers", {
        role: "Pilotage produit",
        members: t("presentation.unfilled"),
      }),
    );
    expect(html.match(/<input[^>]*type="checkbox"[^>]*disabled/)).not.toBeNull();
  },
);
// Contract 2.10 (L7-5b-EN, L4-RES-EXEC-VIEW): unresolved effects and waits read in EN and FR.
test("an uncertain run, its stop witness and the held slot read in English and French", () => {
  const uncertain = {
    ...detail,
    plan: { revision: 1, sha256: preview.sha256, author: user, payload: plan },
    taskEligibility: [
      {
        taskKey: "change",
        planRevision: 1,
        canAdmit: false,
        blockedReasons: ["EXECUTION_SLOT_HELD" as const],
      },
    ],
    runs: [
      {
        ...run,
        state: "uncertain" as const,
        reason: "RECOVERY_REQUIRED" as const,
        startedAt: time,
        finishedAt: time,
        executorCalled: true,
      },
    ],
  };
  const render = (lang: string) => {
    Reflect.set(globalThis, "document", { documentElement: { lang } });
    try {
      return renderToStaticMarkup(
        <WorkflowRunPanel detail={uncertain} busy={false} onAdmit={done} onCancel={done} />,
      );
    } finally {
      Reflect.deleteProperty(globalThis, "document");
    }
  };
  const en = render("en");
  for (const text of [
    "Outcome unknown",
    "Reconciliation required",
    "The local executor was called before the stop: effects may have been sent.",
    "The local execution slot is kept by a run whose outcome is unknown.",
  ])
    expect(en).toContain(text);
  // L1-O2 / L7-5b-EN: the run reason prefix follows the language too.
  expect(en).toContain("Reason received: Reconciliation required");
  expect(en).not.toContain("Motif reçu");
  const fr = render("fr");
  expect(fr).toContain("Motif reçu : Réconciliation nécessaire");
  for (const text of [
    "Issue inconnue",
    "Réconciliation nécessaire",
    "L’exécuteur local a été appelé avant l’arrêt",
    "L’emplacement d’exécution locale reste retenu",
  ])
    expect(fr).toContain(text);
});

// A live run holds the only slot: the task says why it waits, in both languages, and cannot be started.
test("a task waiting for the slot of a running task reads in English and French", () => {
  const waiting = {
    ...detail,
    plan: { revision: 1, sha256: preview.sha256, author: user, payload: plan },
    taskEligibility: [
      {
        taskKey: "change",
        planRevision: 1,
        canAdmit: false,
        blockedReasons: ["EXECUTION_SLOT_BUSY" as const],
      },
    ],
    runs: [],
  };
  const render = (lang: string) => {
    Reflect.set(globalThis, "document", { documentElement: { lang } });
    try {
      return renderToStaticMarkup(
        <WorkflowRunPanel detail={waiting} busy={false} onAdmit={done} onCancel={done} />,
      );
    } finally {
      Reflect.deleteProperty(globalThis, "document");
    }
  };
  expect(render("en")).toContain(
    "Another task is running. This one can start as soon as that one finishes.",
  );
  expect(render("fr")).toContain(
    "Une autre tâche est en cours. Celle-ci pourra démarrer dès que l’autre sera terminée.",
  );
  expect(render("en")).toMatch(/<button[^>]*disabled/);
});
