import type { E3RequestDto, E3RolesResponse } from "@crewmunk/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { type Locale, type MessageKey, catalogue, fmt, t } from "../src/i18n";
import type { SubjectFacts } from "../src/next-action";
import { SubjectStatus, stepState } from "../src/subject-status";
import { detail, plan, preview, run, user } from "./workflow-fixtures";

const lang = (value: Locale) => vi.stubGlobal("document", { documentElement: { lang: value } });
afterEach(() => vi.unstubAllGlobals());

const capabilities = ["project.read", "project.manage_workflow", "project.review_plans"];
const request: E3RequestDto = {
  ...detail,
  version: 3,
  state: "awaiting_decision",
  plan: { revision: 1, sha256: "b".repeat(64), payload: plan, author: user },
  currentDecisionEligibility: { canDecide: true, reason: null },
};
// The reader holds the plan reviewer role, which never decides eligibility by itself.
const members: E3RolesResponse["assignments"] = [
  { user, roles: ["product"], capabilities: ["project.read", "project.review_plans"] },
];
const facts = (over: Partial<SubjectFacts> = {}): SubjectFacts => ({
  connection: "live",
  request,
  capabilities,
  decisionFenced: false,
  planActionsBlocked: false,
  handover: () => undefined,
  ...over,
});
const render = (input: SubjectFacts, props: Partial<Parameters<typeof SubjectStatus>[0]> = {}) =>
  renderToStaticMarkup(<SubjectStatus facts={input} members={members} {...props} />);
const buttons = (html: string) =>
  [...html.matchAll(/<button\b([^>]*)>([^<]*)<\/button>/g)].map(([, attributes = "", text]) => ({
    attributes,
    text,
  }));

// UI-FLOW U3: an approved plan whose first task costs at most 4.50 EUR, a second one ready too.
const [task] = plan.tasks;
if (!task) throw new Error("Précondition tâche absente");
const ready: E3RequestDto = {
  ...request,
  state: "ready",
  approvalBasisHash: preview.sha256,
  plan: {
    revision: 3,
    sha256: preview.sha256,
    author: user,
    payload: {
      ...plan,
      budgetEur: 20,
      tasks: [
        { ...task, key: "pilot", title: "pilot", maxCostEur: 4.5 },
        { ...task, key: "export", title: "Export" },
      ],
    },
  },
  eligibility: { canAmend: true, canManage: true, canAdmit: true, blockedReasons: [] },
  currentDecisionEligibility: { canDecide: false, reason: "ALREADY_DECIDED" },
  taskEligibility: ["pilot", "export"].map((taskKey) => ({
    taskKey,
    planRevision: 3,
    canAdmit: true,
    blockedReasons: [],
  })),
};
const launcher = [...capabilities, "project.admit_recipe"];

for (const locale of ["en", "fr"] as const) {
  test(`the step card names the request for assistive technology, the sentence leads (${locale})`, () => {
    lang(locale);
    const html = render(facts());
    // The heading is the region's accessible name; it is not shown (UI-FLOW §5).
    expect(html).toMatch(
      /<section[^>]* aria-labelledby="([^"]+)"[^>]*><h3 id="\1" class="sr-only" tabindex="-1">/,
    );
    expect(html).toContain(`>${t("subject.titleOf", { title: request.title })}</h3>`);
    expect(html).toContain(`<dt>${t("subject.version")}</dt><dd>3</dd>`);
    expect(html).toContain(`>${"b".repeat(12)}</code>`);
    expect(html).toContain(t("subject.shared"));
    expect(html).toContain(t("next.you.awaiting_decision", { version: 1 }));
  });

  test(`strip state lines sit in one status output, quiet or not (${locale})`, () => {
    lang(locale);
    const quiet = {
      ...request,
      currentDecisionEligibility: { canDecide: false, reason: "NOT_ASSIGNED" as const },
    };
    for (const html of [render(facts({ request: quiet })), render(facts({ connection: "gap" }))])
      expect(html.match(/<output>/g)).toHaveLength(1);
    expect(render(facts({ connection: "gap" }))).toContain(
      `<output><p class="status">${t("subject.stale")}</p></output>`,
    );
  });

  test(`a next actor missing from the members is unknown, never a raw id (${locale})`, () => {
    lang(locale);
    const html = render(
      facts({
        request: {
          ...request,
          taskEligibility: [
            {
              taskKey: "change",
              planRevision: 1,
              canAdmit: false,
              blockedReasons: ["HANDOVER_REQUIRED"],
            },
          ],
          eligibility: {
            canAmend: true,
            canManage: true,
            canAdmit: false,
            blockedReasons: ["HANDOVER_REQUIRED"],
          },
        },
        handover: () => ({
          status: "awaiting_assignment",
          requestVersion: request.version,
          planRevision: 1,
          basisHash: "c".repeat(64),
          predecessor: null,
          grant: null,
          resolutionOwnerId: "manager-public",
          canAssign: false,
          canAccept: false,
        }),
      }),
    );
    // The resolution owner is no member the reader can name: the sentence names the role instead.
    expect(html).toContain(t("next.other.handoverAssign"));
    expect(html).not.toContain("manager-public");
  });

  test(`a role shown but not eligible shows no action and no right (${locale})`, () => {
    lang(locale);
    const html = render(
      facts({
        request: {
          ...request,
          currentDecisionEligibility: { canDecide: false, reason: "NOT_ASSIGNED" },
        },
      }),
      { area: "requests" },
    );
    expect(html).toContain(t("next.other.awaiting_decision", { version: 1 }));
    expect(buttons(html)).toEqual([]);
    expect(html).not.toContain(t("right.decide"));
  });

  test(`stale, offline, conflicting and revoked states are named, never offered (${locale})`, () => {
    lang(locale);
    const cases: [Partial<SubjectFacts>, string][] = [
      [{ connection: "gap", request: ready, capabilities: launcher }, t("subject.stale")],
      [{ connection: "offline", request: ready, capabilities: launcher }, t("subject.offline")],
      [{ request: { ...request, plan: null } }, t("subject.conflict")],
      [{ lost: "revoked", request: null }, t("next.revoked")],
      [{ request: null }, t("next.unknown")],
    ];
    for (const [over, text] of cases) {
      const html = render(facts(over), { area: "requests" });
      expect(html).toContain(text);
      expect(buttons(html)).toEqual([]);
    }
  });

  // UI-FLOW U3 (§2.1, §2.3): one sentence, at most one accent action, its consequence, Details.
  test(`a ready request offers one Lancer for the first task, its cost and the others (${locale})`, () => {
    lang(locale);
    const html = render(facts({ request: ready, capabilities: launcher }), {
      area: "requests",
      workHref: "?project=p&area=work",
    });
    expect(html).toContain(t("next.you.ready", { task: "pilot" }));
    expect(buttons(html)).toEqual([
      {
        attributes: ' type="button" class="button primary"',
        text: t("presentation.admit", { title: "pilot" }),
      },
    ]);
    expect(html).toContain(t("step.cost", { cost: fmt.eur(4.5) }));
    expect(html).toContain(
      `<a href="?project=p&amp;area=work">${t("step.moreTasks", { count: 1 })}</a>`,
    );
    // The sentence is the step: no prefix and no separate "you can act" line.
    expect(html).not.toMatch(/Prochaine étape|Next step|Vous pouvez agir|You can act/);
  });

  test(`in Work the task cards carry the launch, so the step card offers none (${locale})`, () => {
    lang(locale);
    const html = render(facts({ request: ready, capabilities: launcher }), { area: "work" });
    expect(html).toContain(t("next.you.ready", { task: "pilot" }));
    expect(buttons(html)).toEqual([]);
  });

  test(`a failed task is offered again as a relaunch (${locale})`, () => {
    lang(locale);
    // As the server reads it: the request is ready again, every task admissible.
    const failed: E3RequestDto = {
      ...ready,
      runs: [{ ...run, taskKey: "pilot", planRevision: 3, state: "failed" }],
    };
    const html = render(facts({ request: failed, capabilities: launcher }), {
      area: "review",
      workHref: "?w",
    });
    expect(html).toContain(t("next.you.failed", { task: "pilot" }));
    expect(buttons(html).map((x) => x.text)).toEqual([
      t("presentation.relaunch", { title: "pilot" }),
    ]);
    // Export never ran, so it is the one other task ready.
    expect(html).toContain(t("step.moreTasks", { count: 1 }));
  });

  // UI-FLOW review probe: the server reads a request whose task ran as ready again, each task
  // admissible; the step card never invites a second run, which stays on Work's task cards.
  // UI-FLOW delta review: a run with an unknown outcome, even once an operator resolved it, may
  // have had its effect; its task comes after those that never ran, and is checked first.
  test(`a task whose last run is uncertain is a relaunch, checked first (${locale})`, () => {
    lang(locale);
    const uncertain = {
      ...run,
      taskKey: "pilot",
      planRevision: 3,
      state: "uncertain" as const,
      reason: "RECOVERY_REQUIRED" as const,
      startedAt: run.queuedAt,
      finishedAt: run.queuedAt,
    };
    const warning = t("step.checkFirst", { task: "pilot" });
    // As the server reads it once resolved: ready, every task admissible.
    const first = render(
      facts({ request: { ...ready, runs: [uncertain] }, capabilities: launcher }),
      { area: "requests" },
    );
    expect(buttons(first).map((x) => x.text)).toEqual([
      t("presentation.admit", { title: "Export" }),
    ]);
    expect(first).toContain(t("next.you.ready", { task: "Export" }));
    expect(first).not.toContain(warning);
    const simulated = {
      ...uncertain,
      taskKey: "export",
      state: "simulated" as const,
      reason: null,
      receipt: { planHash: "d".repeat(64), artifactHash: "e".repeat(64) },
    } as unknown as E3RequestDto["runs"][number];
    const only = render(
      facts({ request: { ...ready, runs: [uncertain, simulated] }, capabilities: launcher }),
      { area: "requests" },
    );
    expect(buttons(only).map((x) => x.text)).toEqual([
      t("presentation.relaunch", { title: "pilot" }),
    ]);
    expect(only).toContain(warning);
  });

  test(`a task that ran is never offered again from the step card (${locale})`, () => {
    lang(locale);
    const ran = (state: "simulated" | "completed" | "queued" | "running", taskKey = "pilot") => ({
      ...run,
      taskKey,
      planRevision: 3,
      state,
    });
    const next = render(
      facts({ request: { ...ready, runs: [ran("simulated")] }, capabilities: launcher }),
      {
        area: "requests",
        workHref: "?w",
      },
    );
    expect(next).toContain(t("next.you.ready", { task: "Export" }));
    expect(buttons(next).map((x) => x.text)).toEqual([
      t("presentation.admit", { title: "Export" }),
    ]);
    // pilot ran: no other task is ready to start.
    expect(next).not.toContain(t("step.moreTasks", { count: 1 }));
    // Three tasks, the first done: the step names the second and counts only the third.
    const third = { ...ready.plan?.payload.tasks[1], key: "third", title: "Third" } as typeof task;
    const three: E3RequestDto = {
      ...ready,
      plan: ready.plan && {
        ...ready.plan,
        payload: { ...ready.plan.payload, tasks: [...ready.plan.payload.tasks, third] },
      },
      taskEligibility: [
        ...ready.taskEligibility,
        { ...ready.taskEligibility[1], taskKey: "third" } as (typeof ready.taskEligibility)[number],
      ],
      runs: [ran("completed")],
    };
    const counted = render(facts({ request: three, capabilities: launcher }), {
      area: "requests",
      workHref: "?w",
    });
    expect(buttons(counted).map((x) => x.text)).toEqual([
      t("presentation.admit", { title: "Export" }),
    ]);
    expect(counted).toContain(`<a href="?w">${t("step.moreTasks", { count: 1 })}</a>`);
    // Every admissible task ran: the request reads as done, with its execution to view.
    const done = render(
      facts({
        request: { ...ready, runs: [ran("simulated"), ran("simulated", "export")] },
        capabilities: launcher,
      }),
      { area: "requests", workHref: "?w" },
    );
    expect(done).toContain(t("next.simulated", { task: "Export" }));
    expect(buttons(done)).toEqual([]);
    expect(done).toContain(`<a href="?w">${t("step.action.view")}</a>`);
    expect(done).not.toContain(t("step.moreTasks", { count: 1 }));
  });

  test(`a queued run names its task and offers a quiet, named cancel (${locale})`, () => {
    lang(locale);
    const queued: E3RequestDto = {
      ...ready,
      state: "queued",
      eligibility: { ...ready.eligibility, canAdmit: false },
      taskEligibility: ready.taskEligibility.map((x) => ({
        ...x,
        canAdmit: false,
        blockedReasons: ["RUN_ACTIVE" as const],
      })),
      runs: [{ ...run, taskKey: "pilot", planRevision: 3 }],
    };
    const html = render(facts({ request: queued, capabilities: launcher }), { area: "requests" });
    expect(html).toContain(t("next.queued", { task: "pilot" }));
    const [cancel, ...rest] = buttons(html);
    expect(rest).toEqual([]);
    expect(cancel?.text).toBe(t("presentation.cancelRun"));
    expect(cancel?.attributes).toContain(
      `aria-label="${t("presentation.cancelTask", { task: "pilot" })}"`,
    );
    expect(cancel?.attributes).not.toContain("primary");
    // Without the right to cancel, the sentence stands alone.
    expect(buttons(render(facts({ request: queued }), { area: "requests" }))).toEqual([]);
  });

  test(`a finished run links to its execution in Work (${locale})`, () => {
    lang(locale);
    const simulated: E3RequestDto = {
      ...ready,
      state: "simulated",
      eligibility: { ...ready.eligibility, canAdmit: false },
      taskEligibility: [],
      runs: [{ ...run, taskKey: "pilot", planRevision: 3, state: "simulated" }],
    };
    const html = render(facts({ request: simulated }), { area: "requests", workHref: "?w" });
    expect(html).toContain(t("next.simulated", { task: "pilot" }));
    expect(html).toContain(`<a href="?w">${t("step.action.view")}</a>`);
    expect(render(facts({ request: simulated }), { area: "work", workHref: "?w" })).not.toContain(
      t("step.action.view"),
    );
  });

  test(`the other tasks line waits while the plan editor is open (${locale})`, () => {
    lang(locale);
    const more = t("step.moreTasks", { count: 1 });
    const input = facts({ request: ready, capabilities: launcher });
    expect(render(input, { area: "requests", workHref: "?w" })).toContain(more);
    expect(render(input, { area: "requests", workHref: "?w", formOpen: true })).not.toContain(more);
  });

  // UI-FLOW review: a question's recipient answers in Revue; elsewhere the step points there.
  test(`a question for the reader links to Revue outside Revue (${locale})`, () => {
    lang(locale);
    const asked: E3RequestDto = {
      ...request,
      questions: [
        {
          id: "q1",
          revision: 1,
          text: "Quel format ?",
          recipient: user,
          blocking: true,
          taskKeys: [],
          contextHash: "d".repeat(64),
          answer: null,
          answerEligibility: { canAnswer: true, reason: null },
        },
      ],
    };
    const input = facts({ request: asked });
    for (const area of ["requests", "work"] as const) {
      const html = render(input, { area, reviewHref: "?r" });
      expect(html).toContain(t("next.you.question"));
      expect(html).toContain(`<a href="?r">${t("step.action.answerInReview")}</a>`);
      expect(buttons(html)).toEqual([]);
    }
    const review = render(input, { area: "review", reviewHref: "?r" });
    expect(buttons(review).map((x) => x.text)).toEqual([t("step.action.answer")]);
    expect(review).not.toContain(t("step.action.answerInReview"));
  });

  test(`a form step opens its form in place, once (${locale})`, () => {
    lang(locale);
    const planning: E3RequestDto = {
      ...detail,
      state: "planning",
      channel: "application",
      decision: { status: "none", waitingOn: "none", resolutionOwnerId: null },
    };
    const html = render(facts({ request: planning }), { area: "requests" });
    expect(html).toContain(t("next.you.planning"));
    expect(buttons(html).map((x) => x.text)).toEqual([t("step.action.plan")]);
    // While the editor is open its save button takes the accent: the step offers nothing.
    expect(
      buttons(render(facts({ request: planning }), { area: "requests", formOpen: true })),
    ).toEqual([]);
    // The plan editor lives in Requests only.
    expect(buttons(render(facts({ request: planning }), { area: "review" }))).toEqual([]);
    const triage = render(facts({ request: detail }), { area: "requests" });
    expect(triage).toContain(t("next.you.triage"));
    expect(buttons(triage).map((x) => x.text)).toEqual([t("step.action.triage")]);
  });

  test(`a plan decision is its own card in place of the sentence (${locale})`, () => {
    lang(locale);
    const card = <p id="card">plan card</p>;
    const html = render(facts(), { area: "requests", decision: card });
    expect(html).toContain('<p id="card">plan card</p>');
    expect(html).not.toContain(t("next.you.awaiting_decision", { version: 1 }));
    // The pane shows the card already (Review): no empty step card stands above it, only the
    // live line that names a stale or conflicting reading.
    const review = render(facts(), { area: "review", decision: null });
    expect(review).not.toContain(t("next.you.awaiting_decision", { version: 1 }));
    expect(review).not.toContain("subject-status");
    expect(review).toBe("<output></output>");
    expect(render(facts({ connection: "gap" }), { area: "review", decision: null })).toContain(
      t("subject.stale"),
    );
  });
}

test("the strip's counter is named apart from the request revision", () => {
  // request.version counts every recorded change; request.revision counts content edits only.
  lang("en");
  expect(t("subject.version")).toBe("Change number");
  lang("fr");
  expect(t("subject.version")).toBe("Numéro de modification");
});

test("a strip without a request names no request", () => {
  for (const locale of ["en", "fr"] as const) {
    lang(locale);
    const html = render(facts({ lost: "unavailable", request: null }));
    expect(html).toContain(`>${t("subject.title")}</h3>`);
    expect(html).not.toContain(request.title);
  }
});

test("no pseudo-locale text leaks into the French strip", () => {
  lang("fr");
  expect(render(facts())).not.toMatch(/[[~]/);
});

test("UI-FLOW: no step sentence keeps the « Prochaine étape » prefix; Lancer is the one verb", () => {
  for (const locale of ["en", "fr"] as const) {
    const all = catalogue(locale);
    const steps = (Object.keys(all) as MessageKey[]).filter((key) =>
      /^(?:next|plan\.next|pilot\.next)\./.test(key),
    );
    expect(steps.length).toBeGreaterThan(30);
    for (const key of steps)
      expect(String(all[key]), `${locale} ${key}`).not.toMatch(
        /Prochaine étape|Plus rien à|Next step|Nothing left/,
      );
  }
  lang("fr");
  expect(t("presentation.admit", { title: "pilot" })).toBe("Lancer « pilot »");
  expect(t("presentation.relaunch", { title: "pilot" })).toBe("Relancer « pilot »");
  expect(t("next.you.ready", { task: "pilot" })).toBe(
    "Le plan est approuvé. Vous pouvez lancer « pilot ».",
  );
  expect(t("step.moreTasks", { count: 2 })).toBe("2 autres tâches sont prêtes.");
  expect(t("subject.details")).toBe("Détails");
  lang("en");
  expect(t("presentation.admit", { title: "pilot" })).not.toMatch(/recipe|acceptance/i);
});

for (const locale of ["en", "fr"] as const)
  test(`the step card leads with one sentence; facts sit in a disclosure, states outside (${locale})`, () => {
    lang(locale);
    const html = render(facts({ connection: "gap" }));
    const next = t("next.you.awaiting_decision", { version: 1 });
    expect(html).toContain(`<p class="decision-lead" tabindex="-1">${next}</p>`);
    const details = html.slice(html.indexOf("<details"), html.indexOf("</details>"));
    expect(details).toContain(
      `<summary aria-label="${t("subject.detailsLabel")}">${t("subject.details")}</summary>`,
    );
    expect(details).toContain(t("subject.version"));
    expect(details).not.toContain("<output>");
    expect(html.indexOf("<output>")).toBeGreaterThan(html.indexOf("</details>"));
  });

for (const locale of ["en", "fr"] as const)
  test(`a named member is the subject of the sentence (${locale})`, () => {
    lang(locale);
    const html = render(
      facts({
        request: {
          ...request,
          questions: [
            {
              ...request.questions[0],
              id: "q1",
              blocking: true,
              answer: null,
              recipient: { id: "member-b", name: "Identité B" },
              answerEligibility: { canAnswer: false, reason: "NOT_ASSIGNED" },
            },
          ],
        },
      } as Partial<SubjectFacts>),
    );
    expect(html).toContain(t("next.member.question", { name: "Identité B" }));
  });

// An approved plan whose tasks only wait on the team (slot, shared budget) is not waiting for a
// decision: the step names the wait, whether or not the reader still holds a vote.
for (const locale of ["en", "fr"] as const)
  for (const reason of [
    "EXECUTION_SLOT_BUSY",
    "EXECUTION_SLOT_HELD",
    "SHARED_BUDGET_FROZEN",
    "SHARED_BUDGET_EXHAUSTED",
  ] as const)
    for (const canDecide of [false, true])
      test(`an approved plan waiting on ${reason} says so, not that it awaits a decision (${locale}, ${canDecide ? "reviewer" : "other"})`, () => {
        lang(locale);
        const waiting: E3RequestDto = {
          ...ready,
          state: "awaiting_decision",
          decided: "approved",
          eligibility: {
            canAmend: true,
            canManage: true,
            canAdmit: false,
            blockedReasons: [reason],
          },
          currentDecisionEligibility: canDecide
            ? { canDecide: true, reason: null }
            : { canDecide: false, reason: "ALREADY_DECIDED" },
          taskEligibility: ["pilot", "export"].map((taskKey) => ({
            taskKey,
            planRevision: 3,
            canAdmit: false,
            blockedReasons: [reason],
          })),
        };
        const html = render(facts({ request: waiting, capabilities: launcher }), {
          decision: <b>decision card</b>,
        });
        expect(html).not.toContain("decision card");
        // The busy sentence names the task that waits (the first one), the others do not.
        const wording =
          reason === "EXECUTION_SLOT_BUSY"
            ? t("step.waitBusy", { task: "pilot" })
            : t(`block.${reason}`);
        expect(html).toContain(wording.replaceAll("'", "&#x27;"));
        for (const key of ["next.you.awaiting_decision", "next.other.awaiting_decision"] as const)
          expect(html).not.toContain(t(key, { version: 3 }));
        expect(html).not.toContain(t("subject.conflict"));
        expect(buttons(html)).toEqual([]);
      });

// A request whose tasks all ran stays « done » while another request holds the slot: the wait
// does not replace its finished run (the header and the sentence), and a partly finished one
// keeps the wait.
for (const locale of ["en", "fr"] as const)
  test(`a finished request keeps its result while the slot is busy (${locale})`, () => {
    lang(locale);
    const ran = (taskKey: string) => ({
      ...run,
      taskKey,
      planRevision: 3,
      state: "simulated" as const,
    });
    const waiting = (runs: E3RequestDto["runs"]): E3RequestDto => ({
      ...ready,
      state: "awaiting_decision",
      decided: "approved",
      runs,
      eligibility: {
        canAmend: true,
        canManage: true,
        canAdmit: false,
        blockedReasons: ["EXECUTION_SLOT_BUSY"],
      },
      currentDecisionEligibility: { canDecide: false, reason: "ALREADY_DECIDED" },
      taskEligibility: ["pilot", "export"].map((taskKey) => ({
        taskKey,
        planRevision: 3,
        canAdmit: false,
        blockedReasons: ["EXECUTION_SLOT_BUSY" as const],
      })),
    });
    const busy = t("step.waitBusy", { task: "Export" }).replaceAll("'", "&#x27;");
    const all = facts({ request: waiting([ran("pilot"), ran("export")]) });
    const done = render(all, { decision: <b>decision card</b>, workHref: "?w" });
    expect(done).toContain(t("next.simulated", { task: "Export" }));
    expect(done).not.toContain(busy);
    expect(done).not.toContain("decision card");
    expect(stepState(all)).toBe("simulated");
    const partly = facts({ request: waiting([ran("pilot")]) });
    expect(render(partly)).toContain(busy);
    expect(render(partly)).not.toContain(t("next.simulated", { task: "pilot" }));
    expect(stepState(partly)).toBeUndefined();
  });

// The step reads the same on a free slot and a busy one: a task blocked by its own reason, or
// one whose last run is to check, is not hidden behind the team wait, and a reader without the
// admission right sees a finished request as finished either way.
type Wait = E3RequestDto["taskEligibility"][number]["blockedReasons"];
const scene = (
  reasons: Record<string, Wait>,
  runs: { taskKey: string; state: "simulated" | "failed" | "uncertain"; planRevision?: number }[],
): E3RequestDto => {
  const tasks = Object.entries(reasons).map(([taskKey, blockedReasons]) => ({
    taskKey,
    planRevision: 3,
    canAdmit: blockedReasons.length === 0,
    blockedReasons,
  }));
  const startable = tasks.some((task) => task.canAdmit);
  return {
    ...ready,
    state: startable ? "ready" : "awaiting_decision",
    ...(!startable && { decided: "approved" as const }),
    runs: runs.map((item) => ({ ...run, planRevision: 3, ...item })),
    eligibility: { canAmend: true, canManage: true, canAdmit: startable, blockedReasons: [] },
    currentDecisionEligibility: { canDecide: false, reason: "ALREADY_DECIDED" },
    taskEligibility: tasks,
  };
};
const busy = ["EXECUTION_SLOT_BUSY"] as Wait;
const both = [
  { taskKey: "pilot", state: "simulated" as const },
  { taskKey: "export", state: "simulated" as const },
];
const text = (html: string) => html.replaceAll("'", "&#x27;");

for (const locale of ["en", "fr"] as const) {
  for (const own of ["COST_UNKNOWN", "BUDGET_EXHAUSTED", "DEPENDENCY_BLOCKED"] as const)
    test(`a task blocked by ${own} does not hold a finished request back from the busy slot (${locale})`, () => {
      lang(locale);
      const free = facts({
        request: scene({ pilot: [], export: [own] }, [{ taskKey: "pilot", state: "simulated" }]),
      });
      const held = facts({
        request: scene({ pilot: busy, export: [own] }, [{ taskKey: "pilot", state: "simulated" }]),
      });
      for (const input of [free, held].map((x) => ({ ...x, capabilities: launcher }))) {
        expect(render(input)).toContain(t("next.simulated", { task: "pilot" }));
        expect(stepState(input)).toBe("simulated");
      }
    });

  test(`a failed task waits for the slot by name, an uncertain one is checked first (${locale})`, () => {
    lang(locale);
    const failed = facts({
      capabilities: launcher,
      request: scene({ pilot: busy, export: busy }, [
        { taskKey: "pilot", state: "simulated" },
        { taskKey: "export", state: "failed" },
      ]),
    });
    const html = render(failed, { decision: <b>decision card</b> });
    expect(html).toContain(text(t("step.waitBusy", { task: "Export" })));
    expect(html).not.toContain("decision card");
    expect(buttons(html)).toEqual([]);
    const uncertain = facts({
      capabilities: launcher,
      request: scene({ pilot: busy, export: busy }, [
        { taskKey: "pilot", state: "simulated" },
        { taskKey: "export", state: "uncertain" },
      ]),
    });
    expect(render(uncertain)).toContain(text(t("step.checkFirst", { task: "Export" })));
    expect(stepState(uncertain)).toBe("uncertain");
  });

  test(`a reader without the admission right reads a finished request as finished on any slot (${locale})`, () => {
    lang(locale);
    const reasons = (wait: Wait): Record<string, Wait> => ({
      pilot: ["MISSING_CAPABILITY", ...wait],
      export: ["MISSING_CAPABILITY", ...wait],
    });
    for (const wait of [[], busy] as Wait[]) {
      const input = facts({ request: scene(reasons(wait), both) });
      const html = render(input, { decision: <b>decision card</b> });
      expect(html, String(wait)).toContain(t("next.simulated", { task: "Export" }));
      expect(html).not.toContain("decision card");
      expect(stepState(input)).toBe("simulated");
    }
    // Nothing ran: the plan still awaits what it awaited.
    const idle = facts({ request: scene(reasons([]), []) });
    expect(render(idle)).toContain(t("next.other.awaiting_decision", { version: 3 }));
    expect(stepState(idle)).toBeUndefined();
  });
}

for (const locale of ["en", "fr"] as const) {
  test(`a run of an older plan revision finishes nothing (${locale})`, () => {
    lang(locale);
    for (const own of ["BUDGET_EXHAUSTED", "COST_UNKNOWN", "DEPENDENCY_BLOCKED"] as const)
      for (const wait of [[], ["MISSING_CAPABILITY"]] as Wait[]) {
        const input = facts({
          request: scene({ pilot: [...wait, own], export: [...wait, own] }, [
            { taskKey: "pilot", state: "simulated", planRevision: 2 },
          ]),
        });
        const html = render(input, { decision: <b>decision card</b> });
        expect(html, `${own} ${wait}`).not.toContain(t("next.simulated", { task: "pilot" }));
        expect(stepState(input)).toBeUndefined();
      }
  });

  test(`a reader without the right is told to check an uncertain run, on any slot (${locale})`, () => {
    lang(locale);
    for (const wait of [[], busy] as Wait[]) {
      const input = facts({
        request: scene(
          { pilot: ["MISSING_CAPABILITY", ...wait], export: ["MISSING_CAPABILITY", ...wait] },
          [
            { taskKey: "pilot", state: "simulated" },
            { taskKey: "export", state: "uncertain" },
          ],
        ),
      });
      const html = render(input, { decision: <b>decision card</b> });
      expect(html, String(wait)).toContain(text(t("step.checkFirst", { task: "Export" })));
      expect(html).not.toContain("decision card");
      expect(stepState(input)).toBe("uncertain");
    }
  });

  test(`a task still to start keeps the decision card for a reader without the right (${locale})`, () => {
    lang(locale);
    const input = facts({
      request: scene({ pilot: ["MISSING_CAPABILITY"], export: ["MISSING_CAPABILITY"] }, [
        { taskKey: "pilot", state: "simulated" },
      ]),
    });
    const html = render(input, { decision: <b>decision card</b> });
    expect(html).toContain("decision card");
    expect(stepState(input)).toBeUndefined();
  });

  test(`the busy sentence follows the named task's own wait (${locale})`, () => {
    lang(locale);
    const input = facts({
      capabilities: launcher,
      request: scene({ pilot: busy, export: ["SHARED_BUDGET_EXHAUSTED"] }, [
        { taskKey: "pilot", state: "simulated" },
      ]),
    });
    const html = render(input);
    expect(html).toContain(text(t("block.SHARED_BUDGET_EXHAUSTED")));
    expect(html).not.toContain(text(t("step.waitBusy", { task: "Export" })));
  });
}
