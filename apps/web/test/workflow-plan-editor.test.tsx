import type { E3RequestDto } from "@crewmunk/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { type Locale, t } from "../src/i18n";
import { PlanSave, WorkflowPlanEditor } from "../src/workflow-plan-editor";
import { templatePlan } from "../src/workflow-values";
import { detail, plan, preview, user } from "./workflow-fixtures";

const lang = (value: Locale) => vi.stubGlobal("document", { documentElement: { lang: value } });
afterEach(() => vi.unstubAllGlobals());
const [first] = plan.tasks;
if (!first) throw new Error("Précondition tâche absente");
// Version 3, approved; its second task depends on the first through this revision.
const saved = {
  ...plan,
  tasks: [
    first,
    {
      ...first,
      key: "follow",
      title: "Suivre",
      dependencies: [
        {
          requestId: detail.id,
          planRevision: 3,
          taskKey: first.key,
          milestone: "simulation_completed" as const,
        },
      ],
    },
  ],
};
const approved: E3RequestDto = {
  ...detail,
  state: "ready",
  plan: { revision: 3, sha256: preview.sha256, author: user, payload: saved },
  currentDecisionEligibility: { canDecide: false, reason: "OWN_PLAN" },
  decision: { status: "approved", waitingOn: "none", resolutionOwnerId: null },
  taskEligibility: saved.tasks.map((task) => ({
    taskKey: task.key,
    planRevision: 3,
    canAdmit: task.key === first.key,
    blockedReasons: task.key === first.key ? [] : ["DEPENDENCY_BLOCKED" as const],
  })),
};
const renamed = { ...saved, tasks: saved.tasks.map((task) => ({ ...task, title: "Autre" })) };
/** The attributes of the button named `name`, or undefined when absent. */
const button = (html: string, name: string) =>
  [...html.matchAll(/<button\b([^>]*)>([^<]*)<\/button>/g)].find((x) => x[2] === name)?.[1];
const editor = (value: E3RequestDto) =>
  renderToStaticMarkup(
    <WorkflowPlanEditor
      detail={value}
      requests={[]}
      busy={false}
      canDelegate
      onAction={async () => undefined}
      readRequest={async () => undefined}
    />,
  );

test("the save button is locked until the plan changes", () => {
  for (const locale of ["fr", "en"] as const) {
    lang(locale);
    // The plan reads first: one line per task, and the editor opens on « Modifier le plan ».
    const reading = editor(approved);
    expect(reading).toContain("Suivre");
    expect(button(reading, t("planEditor.modify")), locale).toBeDefined();
    expect(button(reading, t("planEditor.save")), locale).toBeUndefined();
    const reader = editor({
      ...approved,
      eligibility: { ...approved.eligibility, canManage: false },
    });
    expect(button(reader, t("planEditor.modify")), locale).toBeUndefined();
    expect(button(editor(detail), t("planEditor.write")), locale).toBeDefined();
    const stale = {
      ...approved,
      taskEligibility: approved.taskEligibility.map((task) => ({
        ...task,
        canAdmit: false,
        blockedReasons: ["CONTEXT_STALE" as const],
      })),
    };
    // The same plan, its local dependency still on version 3, has nothing to save. Nor has a
    // plan that is out of date only because the request content is unavailable: the server
    // would write nothing.
    for (const [why, value] of [
      ["same plan", approved],
      ["content unavailable", { ...stale, packetAvailable: false }],
    ] as const) {
      const html = renderToStaticMarkup(<PlanSave detail={value} plan={saved} />);
      expect(button(html, t("planEditor.save")), `${locale} ${why}`).toContain("disabled");
      expect(html, `${locale} ${why}`).toContain(t("planEditor.unchanged"));
    }
    for (const [why, value, draft] of [
      ["changed", approved, renamed],
      ["first plan", detail, templatePlan(detail)],
      ["out of date", stale, saved],
      // Tech Lead: after a refusal there is no approval to keep; saving asks for a decision.
      [
        "refused",
        { ...approved, decision: { ...approved.decision, status: "rejected" } } as const,
        saved,
      ],
    ] as const) {
      const html = renderToStaticMarkup(<PlanSave detail={value} plan={draft} />);
      expect(button(html, t("planEditor.save")), `${locale} ${why}`).not.toContain("disabled");
      expect(html, `${locale} ${why}`).not.toContain(t("planEditor.unchanged"));
    }
  }
  lang("fr");
  expect(t("planEditor.save")).toBe("Enregistrer le plan");
  expect(t("planEditor.modify")).toBe("Modifier le plan");
  expect(t("planEditor.write")).toBe("Écrire le plan");
  expect(t("planEditor.unchanged")).toBe("Aucun changement à enregistrer.");
});

test("the sentence under the cap promises Iris only to a member who can delegate", () => {
  for (const locale of ["fr", "en"] as const) {
    lang(locale);
    const open = (canDelegate: boolean) =>
      renderToStaticMarkup(
        <WorkflowPlanEditor
          detail={approved}
          requests={[]}
          busy={false}
          canDelegate={canDelegate}
          onAction={async () => undefined}
          readRequest={async () => undefined}
          editing
        />,
      );
    expect(open(true), locale).toContain(t("planEditor.capHint"));
    expect(open(true), locale).not.toContain(t("planEditor.noDelegate"));
    expect(open(false), locale).not.toContain(t("planEditor.capHint"));
    expect(open(false), locale).toContain(t("planEditor.noDelegate"));
  }
});

test("an approved plan warns before a new version", () => {
  const expected = {
    fr: "Enregistrer crée la version 4 : le plan devra être approuvé à nouveau.",
    en: "Saving creates version 4: the plan will need approval again.",
  };
  for (const locale of ["fr", "en"] as const) {
    lang(locale);
    expect(renderToStaticMarkup(<PlanSave detail={approved} plan={renamed} />)).toContain(
      expected[locale],
    );
    // Nothing to lose: an unchanged plan, or a plan still waiting for its decision.
    expect(renderToStaticMarkup(<PlanSave detail={approved} plan={saved} />)).not.toContain(
      expected[locale],
    );
    const pending = { ...approved, decision: { ...approved.decision, status: "pending" } } as const;
    expect(renderToStaticMarkup(<PlanSave detail={pending} plan={renamed} />)).not.toContain(
      expected[locale],
    );
  }
});

test("COLLAB23: a plan manager may ask Iris for a first plan, and a plan Iris drafted says so", () => {
  for (const locale of ["fr", "en"] as const) {
    lang(locale);
    const reading = (value: E3RequestDto, canAskIris: boolean) =>
      renderToStaticMarkup(
        <WorkflowPlanEditor
          detail={value}
          requests={[]}
          busy={false}
          canDelegate
          canAskIris={canAskIris}
          onAction={async () => undefined}
          readRequest={async () => undefined}
        />,
      );
    // One plain sentence and one action; what the call costs and grants waits behind Details.
    const offered = reading(detail, true);
    expect(button(offered, t("planEditor.askIris")), locale).toBeDefined();
    expect(offered, locale).toContain(t("planEditor.irisOffer"));
    const details = offered.slice(offered.lastIndexOf("<details"));
    expect(details, locale).toContain(t("planEditor.irisDetails"));
    // Its own name for screen readers, not the plan's details (review nit).
    expect(details, locale).toContain(`aria-label="${t("planEditor.irisDetailsLabel")}"`);
    // Not where the server keeps Iris off or the reader cannot write the plan, nor over a plan.
    expect(button(reading(detail, false), t("planEditor.askIris")), locale).toBeUndefined();
    const reader = { ...detail, eligibility: { ...detail.eligibility, canManage: false } };
    expect(button(reading(reader, true), t("planEditor.askIris")), locale).toBeUndefined();
    expect(button(reading(approved, true), t("planEditor.askIris")), locale).toBeUndefined();
    // A drafted plan reads as any plan, its author first, with Iris named as its drafter.
    const drafted = { ...approved, plan: { ...approved.plan, draftedBy: "iris" } } as E3RequestDto;
    expect(reading(drafted, false), locale).toContain(t("planEditor.draftedByIris"));
    expect(reading(drafted, false), locale).toContain("Suivre");
    expect(reading(approved, false), locale).not.toContain(t("planEditor.draftedByIris"));
  }
});
