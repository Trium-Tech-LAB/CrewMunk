import { type E3RequestDto, E3RequestStateSchema } from "@crewmunk/contracts";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { type Locale, catalogue, fmt, t } from "../src/i18n";
import { requestStateLabel } from "../src/workflow-labels";
import { WorkflowPlanEditor } from "../src/workflow-plan-editor";
import {
  WorkflowRolePanel,
  WorkflowRunPanel,
  WorkflowSubmissionPreview,
} from "../src/workflow-presentation";
import { WorkflowRequestIndex } from "../src/workflow-request-index";
import { WorkflowRequestView } from "../src/workflow-request-view";
import { config, detail, plan, preview, run, time, user } from "./workflow-fixtures";

const lang = (value: Locale) => vi.stubGlobal("document", { documentElement: { lang: value } });
afterEach(() => vi.unstubAllGlobals());
const done = async () => {};
const texts = (element: ReactElement) =>
  [...renderToStaticMarkup(element).matchAll(/>([^<]+)</g)]
    .map(([, text]) =>
      text.replaceAll("&#x27;", "'").replaceAll("&quot;", '"').replaceAll("&amp;", "&").trim(),
    )
    .filter((text) => /\p{L}/u.test(text));

const request: E3RequestDto = {
  ...detail,
  state: "running",
  plan: { revision: 1, sha256: preview.sha256, author: user, payload: { ...plan, budgetEur: 20 } },
  budget: { limitEur: 20, spentEur: 12, reservedEur: 6, availableEur: 2 },
  taskEligibility: [
    { taskKey: "change", planRevision: 1, canAdmit: false, blockedReasons: ["QUESTION_BLOCKED"] },
  ],
  runs: [
    { ...run, state: "failed", reason: "EXECUTION_FAILED", startedAt: time, finishedAt: time },
  ],
  planHistory: [{ revision: 1, createdAt: time }],
};
const members = [{ user, roles: [], capabilities: config.capabilities.vocabulary }];
const view = (
  <WorkflowRequestView
    area="requests"
    detail={request}
    facts={{
      connection: "http",
      request,
      capabilities: ["project.admit_recipe"],
      decisionFenced: false,
      planActionsBlocked: false,
      handover: () => undefined,
    }}
    requests={[request]}
    members={members}
    config={{
      ...config,
      capabilities: { ...config.capabilities, current: ["project.admit_recipe"] },
    }}
    busy={false}
    planActionsBlocked={false}
    onAction={async () => undefined}
    readRequest={async () => undefined}
    onRun={done}
    onRefresh={done}
    onHistory={done}
    history={{ revision: 1, author: user, createdAt: time, sha256: preview.sha256, payload: plan }}
    codeChanges={null}
  />
);
const requestsViews = [
  view,
  <WorkflowRequestIndex
    key="index"
    requests={[request]}
    selectedId={request.id}
    busy={false}
    view="list"
    onViewChange={() => {}}
    onSelect={() => {}}
  />,
  // The request view shows the plan read first; this one is the open editor.
  <WorkflowPlanEditor
    key="plan"
    editing
    detail={request}
    requests={[]}
    busy={false}
    canDelegate={false}
    onAction={async () => undefined}
    readRequest={async () => undefined}
  />,
  <WorkflowSubmissionPreview
    key="preview"
    preview={preview}
    busy={false}
    onConfirm={done}
    onTransmit={done}
  />,
  <WorkflowRunPanel key="run" detail={request} busy={false} onAdmit={done} onCancel={done} />,
  <WorkflowRolePanel
    key="roles"
    roles={config.roles}
    members={members}
    canManage
    busy={false}
    onChange={done}
  />,
];

test("the Requests components leak no untranslated text in the pseudo-locale", () => {
  lang("en-XA");
  // User content and server role labels stay as they are.
  const verbatim = new Set<string>([
    ...[request.title, user.name, config.roles[0]?.label ?? ""],
    ...Object.values(request.content).flat(),
    ...plan.tasks.flatMap((task) => [task.title, task.deliverable, ...task.criteria]),
    // Dates come from Intl, so the pseudo-locale formats them as English.
    fmt.dateTime(Date.parse(time)),
    fmt.dateTime(Date.parse(preview.expiresAt)),
  ]);
  const states = E3RequestStateSchema.options.map((state) =>
    requestStateLabel(state).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
  );
  const statePrefix = new RegExp(`^(?:${states.join("|")}) · `);
  // Digests (the step card's Details shows the plan's in 12 characters), ids, JSON and the
  // decorative choice letters are technical values.
  const technical = /^[0-9a-f-]{12,}$|^\{".*\}$|^[A-Z]$/;
  const leaks = requestsViews
    .flatMap((element) => texts(element))
    .filter((text) => !verbatim.has(text) && !technical.test(text))
    .filter((text) => !/^(?:· )?\[.*\](?: ·)?$/.test(text.replace(statePrefix, "")));
  expect(leaks).toEqual([]);
});

test("dates in the request view are machine-readable and localized", () => {
  for (const locale of ["en", "fr"] as const) {
    lang(locale);
    const html = renderToStaticMarkup(view);
    expect(html).toContain(`<time dateTime="${time}">${fmt.dateTime(Date.parse(time))}</time>`);
    expect(html).toContain(t("request.examineRevision", { revision: 1 }));
  }
  lang("fr");
  const html = renderToStaticMarkup(view);
  // UI-FLOW §5: the head names the author; the revision waits in the step card's Details.
  expect(html).toContain(`<span>${user.name}</span></p>`);
  expect(html).not.toContain("Demande · révision");
  expect(html).toContain(`<dt>${t("subject.revision")}</dt><dd>1</dd>`);
  // The run and its reason are the request's Work part (S6).
  expect(html).not.toContain("Motif reçu");
  expect(renderToStaticMarkup(<WorkflowRequestView {...view.props} area="work" />)).toContain(
    "Motif reçu : Échec de l’exécution locale",
  );
});

test("the workspace has no subtitle: the rail's Details says what is simulated (UI-FLOW §5)", () => {
  for (const locale of ["en", "fr"] as const)
    for (const key of ["workspace.simulated", "workspace.e5Recipe", "workspace.e6Recipe"])
      expect(Object.keys(catalogue(locale))).not.toContain(key);
});

// UI-FLOW U4 (§2.2): the need, the plan, then one « Détails » holding the forms, cancel last.
test("the Requests pane folds its forms and the cancellation into one Details", () => {
  for (const locale of ["en", "fr"] as const) {
    lang(locale);
    const html = renderToStaticMarkup(
      <WorkflowRequestView
        {...view.props}
        detail={{ ...request, content: { ...request.content, impacts: "" } }}
      />,
    );
    const more = html.slice(html.indexOf('<details class="workflow-request-more">'));
    expect(more).toMatch(
      new RegExp(
        `^<details class="workflow-request-more"><summary aria-label="${t("request.detailsLabel")}">${t("request.details")}</summary>`,
      ),
    );
    const order = [
      t("request.triage"),
      t("request.amend"),
      t("request.history"),
      t("request.cancel"),
    ].map((text) => more.indexOf(text));
    expect(order.every((at) => at > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // The plan reads before it; the need shows no empty Impacts block.
    expect(html.indexOf(`aria-label="${t("planEditor.title")}"`)).toBeLessThan(
      html.indexOf('<details class="workflow-request-more">'),
    );
    expect(html).toContain(`<h3>${t("request.need")}</h3>`);
    expect(html).not.toContain(`<h3>${t("request.impactsTitle")}</h3>`);
    expect(html).not.toContain(t("request.noImpacts"));
  }
});

// UI-FLOW review: each « Détails » keeps its visible word but names what it opens.
test("each Details disclosure of a request has its own accessible name", () => {
  for (const locale of ["en", "fr"] as const) {
    lang(locale);
    const html = [
      renderToStaticMarkup(view),
      renderToStaticMarkup(<WorkflowRequestView {...view.props} area="work" />),
    ].join("");
    const summaries = [...html.matchAll(/<summary([^>]*)>([^<]*)<\/summary>/g)].filter(
      ([, , text]) => text === t("request.details"),
    );
    expect(summaries.length).toBeGreaterThanOrEqual(4);
    const names = summaries.map(
      ([, attributes]) => /aria-label="([^"]+)"/.exec(attributes ?? "")?.[1],
    );
    // The visible word is part of the name (WCAG 2.5.3), whatever its case.
    const word = t("request.details").toLowerCase();
    expect(names.every((name) => name?.toLowerCase().includes(word))).toBe(true);
    // Within one area, no two disclosures share a name.
    for (const area of ["requests", "work"] as const) {
      const one = renderToStaticMarkup(<WorkflowRequestView {...view.props} area={area} />);
      const named = [...one.matchAll(/<summary[^>]*aria-label="([^"]+)"[^>]*>/g)].map((m) => m[1]);
      expect(new Set(named).size).toBe(named.length);
    }
  }
});

// UI-FLOW review (known limit): the detail reads a request whose task ran as ready again; the head
// pill says what the step card says, whatever the list row (stale, or copied from the detail).
test("the head pill reads what the step card reads, never the list row", () => {
  lang("fr");
  const capabilities = [
    "project.read",
    "project.submit_requests",
    "project.manage_workflow",
    "project.admit_recipe",
  ];
  const simulated = {
    ...run,
    state: "simulated" as const,
    startedAt: time,
    finishedAt: time,
    receipt: { planHash: "d".repeat(64), artifactHash: "e".repeat(64) },
  } as unknown as E3RequestDto["runs"][number];
  const admissible = (taskKey: string) => ({
    taskKey,
    planRevision: 1,
    canAdmit: true,
    blockedReasons: [],
  });
  // As the server reads a request whose only task ran: ready again, the task admissible.
  const done: E3RequestDto = {
    ...request,
    state: "ready",
    runs: [simulated],
    taskEligibility: [admissible("change")],
    eligibility: { ...request.eligibility, canAdmit: true, blockedReasons: [] },
  };
  const [task] = plan.tasks;
  if (!task) throw new Error("Précondition tâche absente");
  // The first of two tasks ran; the second is ready to start.
  const partial: E3RequestDto = {
    ...done,
    plan: done.plan && {
      ...done.plan,
      payload: { ...plan, tasks: [task, { ...task, key: "export", title: "Export" }] },
    },
    taskEligibility: [admissible("change"), admissible("export")],
  };
  const pill = (detail: E3RequestDto, summary: Partial<E3RequestDto>) =>
    /<span class="workflow-request-status" data-state="([^"]+)">([^<]+)</
      .exec(
        renderToStaticMarkup(
          <WorkflowRequestView
            {...view.props}
            detail={detail}
            facts={{
              ...view.props.facts,
              capabilities,
              request: detail,
              summary: { ...detail, ...summary },
            }}
          />,
        ),
      )
      ?.slice(1);
  const finished = ["simulated", requestStateLabel("simulated")];
  expect(pill(done, { state: "simulated" })).toEqual(finished);
  // A stale row, and a row adopt() copied from the detail (E6 off), say nothing about it.
  expect(pill(done, { state: "simulated", version: done.version - 1 })).toEqual(finished);
  expect(pill(done, { state: "ready" })).toEqual(finished);
  // The step card offers the next task: the head does not read « Terminée ».
  expect(pill(partial, { state: "simulated" })).toEqual(["ready", requestStateLabel("ready")]);
  // A relaunch after a failure, or after a run of unknown outcome, names that outcome.
  const last = (state: "failed" | "uncertain") =>
    ({
      ...run,
      state,
      reason: state === "failed" ? "EXECUTION_FAILED" : "RECOVERY_REQUIRED",
      startedAt: time,
      finishedAt: time,
    }) as E3RequestDto["runs"][number];
  expect(pill({ ...done, runs: [last("failed")] }, { state: "ready" })).toEqual([
    "failed",
    requestStateLabel("failed"),
  ]);
  expect(pill({ ...done, runs: [last("uncertain")] }, { state: "ready" })).toEqual([
    "uncertain",
    requestStateLabel("uncertain"),
  ]);
});

test("D17: the plan history labels a solo decision, and only that one", () => {
  for (const locale of ["en", "fr"] as const) {
    lang(locale);
    const html = renderToStaticMarkup(
      <WorkflowRequestView
        {...view.props}
        detail={{
          ...request,
          planHistory: [
            { revision: 1, sha256: preview.sha256, createdAt: time, solo: true },
            { revision: 2, sha256: preview.sha256, createdAt: time },
          ],
        }}
      />,
    );
    expect(html.split(t("solo.decision")).length - 1, locale).toBe(1);
  }
});

// D57: the head pill says an approved plan the reader cannot start is waiting, and a refused plan
// is refused; the reason stays in the step card.
test.each([
  ["en", "approved", "Approved, waiting"],
  ["fr", "approved", "Approuvée, en attente"],
  ["en", "rejected", "Plan refused"],
  ["fr", "rejected", "Plan refusé"],
] as const)(
  "the head pill labels a decided plan that cannot start (%s, %s)",
  (locale, status, label) => {
    lang(locale);
    const decided: E3RequestDto = {
      ...request,
      state: "awaiting_decision",
      decision: { status, waitingOn: "none", resolutionOwnerId: null },
      decided: status,
      taskEligibility: [
        {
          taskKey: "change",
          planRevision: 1,
          canAdmit: false,
          blockedReasons: ["MISSING_CAPABILITY"],
        },
      ],
      runs: [],
    };
    const pill = (detail: E3RequestDto) =>
      /<span class="workflow-request-status" data-state="[^"]+">([^<]+)</.exec(
        renderToStaticMarkup(
          <WorkflowRequestView
            {...view.props}
            detail={detail}
            facts={{ ...view.props.facts, request: detail }}
          />,
        ),
      )?.[1];
    expect(pill(decided)).toBe(label);
    // No regression: a plan still to approve, and an approved plan the reader can start.
    const { decided: _, ...pending } = decided;
    expect(pill(pending)).toBe(requestStateLabel("awaiting_decision"));
    const startable: E3RequestDto = {
      ...pending,
      state: "ready",
      taskEligibility: [{ taskKey: "change", planRevision: 1, canAdmit: true, blockedReasons: [] }],
    };
    expect(pill(startable)).toBe(requestStateLabel("ready"));
  },
);
