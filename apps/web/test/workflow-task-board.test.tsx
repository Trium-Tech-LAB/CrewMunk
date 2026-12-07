// TASK-KANBAN K2 (D60, D61), red first: Travail's « Tableau » is the board of plan tasks. The
// focus moves (open, Fermer, a card changing column) run in a browser: see
// quality/e7/workflow-background.test.mjs, "TASK-KANBAN K2".
import type { E3RequestDto, E3RequestSummaryDto, E3TaskBoardResponse } from "@crewmunk/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { type Locale, type MessageKey, catalogue, fmt, t } from "../src/i18n";
import { WorkflowRequestView } from "../src/workflow-request-view";
import { type BoardLaunch, WorkflowTaskBoard, cardId } from "../src/workflow-task-board";
import { admitBody } from "../src/workflow-values";
import { config, detail, plan, requestId, time, user } from "./workflow-fixtures";

const lang = (value: Locale) => vi.stubGlobal("document", { documentElement: { lang: value } });
afterEach(() => vi.unstubAllGlobals());
const locales = ["en", "fr"] as const;

type Task = E3TaskBoardResponse["tasks"][number];
const other = "1d506be0-6f38-42d6-becc-08c450af0808";
const card = (over: Partial<Task> = {}): Task => ({
  requestId,
  requestTitle: "Galerie mobile",
  taskKey: "maquette",
  title: "Maquette",
  column: "to_start",
  runState: null,
  finishedAt: null,
  canAdmit: true,
  blockedReasons: [],
  dependsOn: [],
  ...over,
});
const summary = (queue: E3RequestSummaryDto["reviewQueue"], id = other) => ({
  ...detail,
  id,
  reviewQueue: queue,
});

function board(
  tasks: Task[] | undefined,
  {
    requests = [] as E3RequestSummaryDto[],
    current,
    launch,
    openRequestId,
  }: {
    requests?: E3RequestSummaryDto[];
    current?: string;
    launch?: BoardLaunch;
    openRequestId?: string;
  } = {},
) {
  return renderToStaticMarkup(
    <WorkflowTaskBoard
      tasks={tasks}
      requests={requests}
      reviewHref="/?project=p&area=review"
      busy={false}
      current={current}
      launch={launch}
      openRequestId={openRequestId}
      onSelect={() => {}}
      onLaunch={() => {}}
      onConfirm={() => {}}
    />,
  );
}
// The card buttons, with their text in reading order (task, request, status line).
const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
const cards = (html: string) =>
  [...html.matchAll(/<button [^>]*class="workflow-request-link"[^>]*>(.*?)<\/button>/g)].map(
    (match) => text(match[1] ?? ""),
  );
const columns = (html: string) =>
  [
    ...html.matchAll(
      /<section [^>]*data-group="([^"]+)"[^>]*><h3>([^<]+)<\/h3><span class="workflow-column-count big-number"><span aria-hidden="true">(\d+)<\/span><span class="sr-only">([^<]+)<\/span><\/span>(.*?)<\/section>/g,
    ),
  ].map((match) => ({
    column: match[1],
    name: match[2],
    count: Number(match[3]),
    read: match[4],
    cards: cards(match[5] ?? ""),
  }));

test.each(locales)(
  "four columns in the owner's order with their counts, empty ones included (%s)",
  (locale) => {
    lang(locale);
    const html = board([
      card(),
      card({ taskKey: "recette", title: "Recette", column: "blocked", canAdmit: false }),
      card({ taskKey: "tests", title: "Tests", requestTitle: "Rapports" }),
    ]);
    expect(html).toMatch(/^<nav class="workflow-board workflow-task-board" aria-label="[^"]+">/);
    expect(html).toContain(`aria-label="${t("board.label")}"`);
    // The hidden heading keeps its name (e3.spec.ts, workspace-titles.test.tsx).
    expect(html).toMatch(new RegExp(`<h2 [^>]*class="sr-only"[^>]*>${t("index.title.work")}</h2>`));
    expect(html).toContain(`<span>${t("board.count", { count: 3 })}</span>`);
    expect(columns(html)).toEqual([
      {
        column: "to_start",
        name: t("index.group.ready"),
        count: 2,
        read: t("board.count", { count: 2 }),
        cards: ["Maquette Galerie mobile", "Tests Rapports"],
      },
      {
        column: "in_progress",
        name: t("index.group.active"),
        count: 0,
        read: t("board.count", { count: 0 }),
        cards: [],
      },
      {
        column: "blocked",
        name: t("index.group.blocked"),
        count: 1,
        read: t("board.count", { count: 1 }),
        cards: ["Recette Galerie mobile"],
      },
      {
        column: "done",
        name: t("index.group.done"),
        count: 0,
        read: t("board.count", { count: 0 }),
        cards: [],
      },
    ]);
    if (locale === "fr") {
      expect(columns(html).map((x) => x.name)).toEqual([
        "À lancer",
        "En cours",
        "Bloquées",
        "Terminées",
      ]);
      expect(t("board.count", { count: 1 })).toBe("1 tâche");
      expect(t("board.count", { count: 7 })).toBe("7 tâches");
    }
    // No task at all: one plain sentence, no empty grid; before the first read, nothing yet.
    expect(board([])).toContain(`<p class="workflow-board-empty">${t("index.group.empty")}</p>`);
    expect(columns(board([]))).toEqual([]);
    expect(board(undefined)).not.toContain(t("index.group.empty"));
  },
);

test.each(locales)("a card is one button named by task, request and status line (%s)", (locale) => {
  lang(locale);
  const html = board([
    card({ runState: "failed", finishedAt: time }),
    card({ taskKey: "b", title: "B", runState: "cancelled", finishedAt: time }),
    card({ taskKey: "c", title: "C", column: "in_progress", runState: "queued", canAdmit: false }),
    card({ taskKey: "d", title: "D", column: "in_progress", runState: "running", canAdmit: false }),
    card({ taskKey: "e", title: "E", column: "done", runState: "simulated", finishedAt: time }),
    card({ taskKey: "f", title: "F", column: "done", runState: "completed", finishedAt: time }),
  ]);
  expect(columns(html).map((x) => x.cards)).toEqual([
    [`Maquette Galerie mobile ${t("state.failed")}`, `B Galerie mobile ${t("state.cancelled")}`],
    [`C Galerie mobile ${t("state.queued")}`, "D Galerie mobile"],
    [],
    [`E Galerie mobile ${t("state.simulated")}`, "F Galerie mobile"],
  ]);
  // A status is icon + word + colour, through the existing pill.
  expect(html).toMatch(
    /<span class="workflow-request-status" data-state="failed"><svg [^>]*aria-hidden="true"[^>]*>.*?<\/svg>[^<]+<\/span>/,
  );
  // One control per card: nothing nested in the card's button, and each button has its own id.
  for (const match of html.matchAll(
    /<button [^>]*class="workflow-request-link"[^>]*>(.*?)<\/button>/g,
  ))
    expect(match[1]).not.toContain("<button");
  expect(html).toContain(`id="${cardId(card())}"`);
  // No person, cost, version or digest on a card.
  expect(text(html)).not.toContain(user.name);
});

test.each(locales)(
  "a blocked card shows one line, the first reason in order, never the reader's missing right (%s)",
  (locale) => {
    lang(locale);
    const blocked = (blockedReasons: Task["blockedReasons"], over: Partial<Task> = {}) =>
      card({ column: "blocked", canAdmit: false, blockedReasons, ...over });
    const line = (task: Task, tasks: Task[] = []) =>
      columns(board([task, ...tasks])).find((x) => x.column === task.column)?.cards[0];
    const first = (task: Task) => line(task)?.replace("Maquette Galerie mobile", "").trim();
    expect(first(blocked(["MISSING_CAPABILITY", "DEPENDENCY_BLOCKED", "QUESTION_BLOCKED"]))).toBe(
      t("board.reason.QUESTION_BLOCKED"),
    );
    // The order of §2.4, one reason each (the first of each pair wins over the second).
    const order: [Task["blockedReasons"][number], string][] = [
      ["DECISION_REJECTED", t("state.refused")],
      ["DECISION_REQUIRED", t("state.awaiting_decision")],
      ["NO_ELIGIBLE_REVIEWER", t("state.awaiting_decision")],
      ["PLAN_UNAPPROVED", t("state.awaiting_decision")],
      ["CONTEXT_STALE", t("block.CONTEXT_STALE")],
      ["CHANNEL_UNAVAILABLE", t("block.CHANNEL_UNAVAILABLE")],
      ["RISK_BLOCKED", t("board.reason.RISK_BLOCKED")],
      ["HANDOVER_REQUIRED", t("board.reason.HANDOVER_REQUIRED")],
      ["QUESTION_BLOCKED", t("board.reason.QUESTION_BLOCKED")],
      ["DEPENDENCY_BLOCKED", t("board.reason.DEPENDENCY_BLOCKED")],
      ["COST_UNKNOWN", t("board.reason.COST_UNKNOWN")],
      ["BUDGET_EXHAUSTED", t("board.reason.BUDGET_EXHAUSTED")],
      ["SHARED_BUDGET_EXHAUSTED", t("board.reason.BUDGET_EXHAUSTED")],
      ["SHARED_BUDGET_FROZEN", t("board.reason.SHARED_BUDGET_FROZEN")],
      ["EXECUTION_SLOT_HELD", t("board.reason.EXECUTION_SLOT_HELD")],
      ["EXECUTION_SLOT_BUSY", t("board.reason.EXECUTION_SLOT_BUSY")],
    ];
    for (const [index, [reason, label]] of order.entries()) {
      const later = order.slice(index + 1).map(([x]) => x);
      expect(first(blocked([...later, reason])), reason).toBe(label);
    }
    // One dependency whose target is on the board names it; otherwise « another task ».
    const target = card({ requestId: other, taskKey: "guide", title: "Guide", column: "done" });
    const waiting = blocked(["DEPENDENCY_BLOCKED"], {
      dependsOn: [{ requestId: other, taskKey: "guide" }],
    });
    expect(line(waiting, [target])).toBe(
      `Maquette Galerie mobile ${t("board.reason.dependency", { task: "Guide" })}`,
    );
    expect(first(waiting)).toBe(t("board.reason.DEPENDENCY_BLOCKED"));
    const two = blocked(["DEPENDENCY_BLOCKED"], {
      dependsOn: [
        { requestId: other, taskKey: "guide" },
        { requestId: other, taskKey: "autre" },
      ],
    });
    expect(line(two, [target])).toBe(
      `Maquette Galerie mobile ${t("board.reason.DEPENDENCY_BLOCKED")}`,
    );
    // The reader's missing right never shows nor moves a card: it stays to start, with no line.
    const reader = card({ canAdmit: false, blockedReasons: ["MISSING_CAPABILITY"] });
    expect(columns(board([reader]))[0]?.cards).toEqual(["Maquette Galerie mobile"]);
    expect(text(board([reader]))).not.toContain(t("block.MISSING_CAPABILITY"));
    // A line is a short phrase without a final period.
    for (const [, label] of order) expect(label.endsWith("."), label).toBe(false);
  },
);

test.each(locales)("D61: a last run of unknown outcome reads « À vérifier » (%s)", (locale) => {
  lang(locale);
  const html = board([card({ column: "blocked", runState: "uncertain", canAdmit: false })]);
  expect(columns(html)[2]?.cards).toEqual([`Maquette Galerie mobile ${t("board.uncertain")}`]);
  expect(html).toMatch(/data-state="uncertain"><svg [^>]*aria-hidden="true"/);
  if (locale === "fr") expect(t("board.uncertain")).toBe("À vérifier");
  expect(text(html)).not.toContain(t("state.uncertain"));
});

test("choosing a card opens its request and Fermer returns focus to it", () => {
  lang("fr");
  // The chosen card of the open request is current; the others are not.
  const html = board([card(), card({ taskKey: "tests", title: "Tests" })], {
    current: `${requestId}/maquette`,
  });
  expect(html.match(/aria-current="true"/g)).toHaveLength(1);
  expect(html).toMatch(new RegExp(`<button [^>]*id="${cardId(card())}"[^>]*aria-current="true"`));
  // « Fermer » closes the request in Travail only; its name says which request.
  const request = { ...detail, title: "Galerie mobile" };
  const view = (onClose?: () => void) =>
    renderToStaticMarkup(
      <WorkflowRequestView
        area="work"
        detail={request}
        facts={{
          request,
          capabilities: [],
          connection: "http",
          decisionFenced: false,
          planActionsBlocked: false,
          handover: () => undefined,
        }}
        requests={[]}
        members={[]}
        config={config}
        busy={false}
        planActionsBlocked={false}
        onAction={async () => undefined}
        readRequest={async () => undefined}
        onRun={async () => {}}
        onRefresh={async () => {}}
        onHistory={async () => {}}
        history={null}
        codeChanges={null}
        onClose={onClose}
      />,
    );
  expect(view(() => {})).toMatch(
    /<button class="button text-button" type="button" aria-label="Fermer « Galerie mobile »">Fermer<\/button>/,
  );
  expect(view()).not.toContain(t("board.close"));
});

test("a focused card that changes column keeps focus", () => {
  lang("fr");
  // The focus follows the card by its id, which names the request and the task, not the column.
  const before = board([card()]);
  const after = board([card({ column: "in_progress", runState: "queued", canAdmit: false })]);
  const id = `id="${cardId(card())}"`;
  expect(before).toContain(id);
  expect(after).toContain(id);
  expect(cardId(card())).toMatch(/^[\w-]+$/);
  expect(cardId(card())).not.toBe(cardId(card({ taskKey: "tests" })));
  expect(cardId(card())).not.toBe(cardId(card({ requestId: other })));
});

test("no card is draggable", () => {
  lang("fr");
  const html = board([
    card(),
    card({ taskKey: "b", column: "in_progress", runState: "running", canAdmit: false }),
    card({ taskKey: "c", column: "blocked", canAdmit: false, blockedReasons: ["RISK_BLOCKED"] }),
    card({ taskKey: "d", column: "done", runState: "simulated", finishedAt: time }),
  ]);
  expect(html).not.toMatch(/draggable/i);
});

test.each(locales)(
  "the pending-plans line shows only above zero and links to Review (%s)",
  (locale) => {
    lang(locale);
    const tasks = [card()];
    expect(board(tasks, { requests: [summary("decided"), summary(null, requestId)] })).not.toMatch(
      /area=review/,
    );
    const one = board(tasks, { requests: [summary("needs_you")] });
    expect(one).toContain(
      `<a href="/?project=p&amp;area=review">${t("board.pending", { count: 1 })}</a>`,
    );
    const two = board(tasks, {
      requests: [summary("needs_you"), summary("waiting_on_others", requestId)],
    });
    expect(two).toContain(t("board.pending", { count: 2 }));
    // The line also shows on a board with no card yet: the plans are what it waits on.
    expect(board([], { requests: [summary("needs_you")] })).toContain(
      t("board.pending", { count: 1 }),
    );
    if (locale === "fr") {
      expect(t("board.pending", { count: 1 })).toBe("1 plan attend une approbation.");
      expect(t("board.pending", { count: 2 })).toBe("2 plans attendent une approbation.");
    }
  },
);

test.each(locales)(
  "« Terminées » shows its ten most recent cards, the others behind « n autres » (%s)",
  (locale) => {
    lang(locale);
    const done = Array.from({ length: 12 }, (_, i) =>
      card({
        taskKey: `t${i}`,
        title: `T${i}`,
        column: "done",
        runState: "completed",
        canAdmit: false,
        // Finished one minute apart, the earliest first in the server's order.
        finishedAt: `2026-12-02T10:${String(i).padStart(2, "0")}:00.000Z`,
      }),
    );
    const html = board(done);
    const section = /<section [^>]*data-group="done"[^>]*>(.*?)<\/section>/.exec(html)?.[1] ?? "";
    const [shown, rest] = section.split("<details");
    expect(cards(shown ?? "")).toEqual(
      ["T11", "T10", "T9", "T8", "T7", "T6", "T5", "T4", "T3", "T2"].map(
        (x) => `${x} Galerie mobile`,
      ),
    );
    expect(rest).toContain(`<summary>${t("board.more", { count: 2 })}</summary>`);
    expect(cards(rest ?? "")).toEqual(["T1 Galerie mobile", "T0 Galerie mobile"]);
    expect(board(done.slice(0, 10))).not.toContain("<details");
  },
);

// D61 point 3: « Lancer » sits on a ready card the reader may launch.
test.each(locales)("« Lancer » shows on a ready card only with canAdmit (%s)", (locale) => {
  lang(locale);
  const launch = `>${t("board.launch")}</button>`;
  const ready = board([card()]);
  expect(ready).toContain(launch);
  // K2 review: its name says which task, in the pane's words; its visible word starts that name.
  const button = new RegExp(`<button ([^>]*id="${cardId(card())}-launch"[^>]*)>([^<]*)</button>`)
    .exec(ready)
    ?.slice(1);
  expect(button?.[1]).toBe(t("board.launch"));
  expect(button?.[0]).toContain(`aria-label="${t("presentation.admit", { title: "Maquette" })}"`);
  expect(button?.[0]).toContain('aria-expanded="false"');
  expect(button?.[0]).toContain('class="button text-button"');
  expect(t("presentation.admit", { title: "Maquette" }).startsWith(t("board.launch"))).toBe(true);
  // K2 review: the request open in the pane launches from its own task cards, so its board cards
  // offer no « Lancer »: one accent button at a time (UI-FLOW rule 2).
  expect(board([card()], { openRequestId: requestId })).not.toContain(launch);
  expect(board([card({ requestId: other })], { openRequestId: requestId })).toContain(launch);
  // A reader without the right sees no button, and never their missing right.
  const reader = board([card({ canAdmit: false, blockedReasons: ["MISSING_CAPABILITY"] })]);
  expect(reader).not.toContain(launch);
  expect(text(reader)).not.toContain(t("block.MISSING_CAPABILITY"));
  for (const column of ["in_progress", "blocked", "done"] as const)
    expect(board([card({ column, canAdmit: true })]), column).not.toContain(launch);
});

const approved = (over: Partial<E3RequestDto> = {}): E3RequestDto => ({
  ...detail,
  title: "Galerie mobile",
  version: 7,
  state: "ready",
  approvalBasisHash: "b".repeat(64),
  plan: {
    revision: 2,
    sha256: "b".repeat(64),
    author: user,
    payload: {
      ...plan,
      budgetEur: 20,
      tasks: [{ ...plan.tasks[0], key: "maquette", title: "Maquette", maxCostEur: 4.5 }],
    },
  },
  taskEligibility: [{ taskKey: "maquette", planRevision: 2, canAdmit: true, blockedReasons: [] }],
  ...over,
});

test.each(locales)(
  "« Lancer » opens the same confirmation as the request pane: its cost line and button (%s)",
  (locale) => {
    lang(locale);
    const request = approved();
    const html = board([card()], { launch: { request, taskKey: "maquette" } });
    expect(html).toContain('aria-expanded="true"');
    // The step card's own words: « Coût maximal : … » and « Lancer « task » », the cost line
    // describing the button.
    const cost = t("step.cost", { cost: fmt.eur(4.5) });
    const line = /<p id="([^"]+)">([^<]+)<\/p>/.exec(html);
    expect(line?.[2]).toBe(cost);
    const confirm =
      /<button id="[^"]+-confirm" class="button primary" type="button" aria-describedby="([^"]+)">([^<]+)<\/button>/.exec(
        html,
      );
    expect(confirm?.[1]).toBe(line?.[1]);
    expect(confirm?.[2]).toBe(t("presentation.admit", { title: "Maquette" }));
    // After a failure it relaunches, as the pane says.
    const failed = board([card({ runState: "failed", finishedAt: time })], {
      launch: { request, taskKey: "maquette" },
    });
    expect(failed).toContain(t("presentation.relaunch", { title: "Maquette" }));
    // The detail read for the launch decides: a task it no longer admits shows why, no button.
    const refused = board([card()], {
      launch: {
        request: approved({
          taskEligibility: [
            {
              taskKey: "maquette",
              planRevision: 2,
              canAdmit: false,
              blockedReasons: ["RUN_ACTIVE"],
            },
          ],
        }),
        taskKey: "maquette",
      },
    });
    expect(refused).toContain(t("runs.task.blocked", { task: "Maquette" }));
    expect(refused).not.toContain('class="button primary"');
    // No cost line when the task has no maximum cost (a plan without budget).
    const free = approved();
    const freePlan = free.plan as NonNullable<E3RequestDto["plan"]>;
    const noCost = board([card()], {
      launch: {
        request: {
          ...free,
          plan: {
            ...freePlan,
            payload: { ...freePlan.payload, tasks: [{ ...plan.tasks[0], key: "maquette" }] },
          },
        },
        taskKey: "maquette",
      },
    });
    expect(noCost).toContain(
      `class="button primary" type="button">${t("presentation.admit", { title: "Maquette" })}</button>`,
    );
    expect(text(noCost)).not.toContain(
      String(catalogue(locale)["step.cost"]).split("{")[0]?.trim(),
    );
  },
);

test("« Lancer » sends the same admit body as the request pane", () => {
  const request = approved();
  // The board's launch and the pane's both send what the detail holds, nothing else.
  expect(admitBody(request, "maquette")).toEqual({
    expectedVersion: 7,
    basisHash: "b".repeat(64),
    planRevision: 2,
  });
  const business = approved({
    taskEligibility: [
      {
        taskKey: "maquette",
        planRevision: 2,
        canAdmit: true,
        blockedReasons: [],
        businessDependencyHash: "c".repeat(64),
      },
    ],
  });
  expect(admitBody(business, "maquette")).toEqual({
    expectedVersion: 7,
    basisHash: "b".repeat(64),
    planRevision: 2,
    businessDependencyHash: "c".repeat(64),
  });
  // No approved plan: no body, so no command.
  expect(admitBody({ ...request, approvalBasisHash: null }, "maquette")).toBeUndefined();
  expect(admitBody({ ...request, plan: null }, "maquette")).toBeUndefined();
});

test("the board's words, in French and English", () => {
  const expected: Record<string, [string, string]> = {
    "board.label": ["Tâches du projet", "Project tasks"],
    "index.group.blocked": ["Bloquées", "Blocked"],
    "board.close": ["Fermer", "Close"],
    "board.launch": ["Lancer", "Start"],
    "board.uncertain": ["À vérifier", "To check"],
    "board.reason.RISK_BLOCKED": ["Risque trop élevé", "Risk too high"],
    "board.reason.HANDOVER_REQUIRED": [
      "À reprendre par quelqu’un d’autre",
      "Someone else must take over",
    ],
    "board.reason.QUESTION_BLOCKED": ["Attend une réponse", "Waiting for an answer"],
    "board.reason.DEPENDENCY_BLOCKED": ["Attend une autre tâche", "Waiting for another task"],
    "board.reason.COST_UNKNOWN": ["Coût maximal à chiffrer", "Maximum cost to set"],
    "board.reason.BUDGET_EXHAUSTED": ["Budget insuffisant", "Not enough budget"],
    "board.reason.SHARED_BUDGET_FROZEN": ["Budget gelé", "Budget frozen"],
    "board.reason.EXECUTION_SLOT_HELD": [
      "Attend la vérification d’une autre exécution",
      "Waiting for another run to be checked",
    ],
    "board.reason.EXECUTION_SLOT_BUSY": ["Une autre tâche est en cours", "Another task is running"],
  };
  for (const [key, [fr, en]] of Object.entries(expected)) {
    expect(catalogue("fr")[key as MessageKey], key).toBe(fr);
    expect(catalogue("en")[key as MessageKey], key).toBe(en);
  }
  expect(catalogue("fr")["board.reason.dependency" as MessageKey]).toBe("Attend « {task} »");
  expect(catalogue("en")["board.reason.dependency" as MessageKey]).toBe("Waiting for “{task}”");
  expect(catalogue("fr")["board.closeOf" as MessageKey]).toBe("Fermer « {title} »");
  expect(catalogue("en")["board.closeOf" as MessageKey]).toBe("Close “{title}”");
  lang("en");
  expect([1, 2].map((count) => t("board.more", { count }))).toEqual(["1 more", "2 more"]);
  expect(t("board.pending", { count: 1 })).toBe("1 plan is waiting for approval.");
  expect(t("board.pending", { count: 3 })).toBe("3 plans are waiting for approval.");
  lang("fr");
  expect([1, 2].map((count) => t("board.more", { count }))).toEqual(["1 autre", "2 autres"]);
});
