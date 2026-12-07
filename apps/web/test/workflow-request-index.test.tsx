import type { E3RequestSummaryDto } from "@crewmunk/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { type Locale, t } from "../src/i18n";
import {
  type RequestView,
  WorkflowRequestIndex,
  needsYouCount,
} from "../src/workflow-request-index";
import { detail, requestId } from "./workflow-fixtures";

const lang = (value: Locale) => vi.stubGlobal("document", { documentElement: { lang: value } });
afterEach(() => vi.unstubAllGlobals());
const locales = ["en", "fr"] as const;

const first = { ...detail, title: "Remplacer la galerie", state: "running" } as const;
const second = {
  ...detail,
  id: "1d506be0-6f38-42d6-becc-08c450af0808",
  title: "Agrandir la miniature",
  state: "triage",
} as const;
const third = {
  ...detail,
  id: "c724c9dd-24b9-42c0-b1fd-d788ba80552e",
  title: "Ajuster la fiche projet",
  state: "running",
} as const;

function render(view: RequestView, requests: E3RequestSummaryDto[]) {
  return renderToStaticMarkup(
    <WorkflowRequestIndex
      requests={requests}
      view={view}
      busy={false}
      selectedId={requestId}
      onViewChange={() => {}}
      onSelect={() => {}}
    />,
  );
}

const cardTitles = (html: string) =>
  [...html.matchAll(/<strong>([^<]+)<\/strong>/g)].map((match) => match[1]);
const columns = (html: string) =>
  [...html.matchAll(/<section[^>]*><h3>([^<]+)<\/h3>(.*?)<\/section>/g)].map((match) => [
    match[1],
    cardTitles(match[2] ?? ""),
  ]);

test.each(locales)(
  "list and kanban show the same requests and the current selection (%s)",
  (locale) => {
    lang(locale);
    const requests = [first, second, third];
    const list = render("list", requests);
    const board = render("kanban", requests);
    expect(list).toContain(`aria-pressed="true">${t("index.list")}</button>`);
    expect(board).toContain(`aria-pressed="true">${t("index.kanban")}</button>`);
    expect(cardTitles(list)).toEqual([first.title, second.title, third.title]);
    expect(cardTitles(board).sort()).toEqual(cardTitles(list).sort());
    expect(columns(board)).toEqual([
      [t("state.triage"), [second.title]],
      [t("state.running"), [first.title, third.title]],
    ]);
    for (const html of [list, board]) {
      expect(html).toMatch(/<button[^>]*aria-current="page"[^>]*><strong>Remplacer la galerie/);
    }
  },
);

test.each(locales)(
  "kanban moves the selected request on the next server summary (%s)",
  (locale) => {
    lang(locale);
    const before = render("kanban", [first, second]);
    const revised = [{ ...first, state: "simulated" as const, revision: 2 }, second];
    const list = render("list", revised);
    const board = render("kanban", revised);
    expect(columns(before)).toContainEqual([t("state.running"), [first.title]]);
    // Every row, in both views, carries a status pill, then its author's name (UI-FLOW §5).
    const pill = `${t("state.simulated")}</span></span><small>${first.author.name}</small>`;
    expect(list).toContain(pill);
    expect(board).toContain(pill);
    // Lucide (D29): the state's own icon, hidden from assistive technology.
    expect(board).toMatch(
      /data-state="simulated"><svg [^>]*class="lucide lucide-circle-check[^"]* iris-icon"[^>]*aria-hidden="true"/,
    );
    expect(columns(board)).toEqual([
      [t("state.triage"), [second.title]],
      [t("state.simulated"), [first.title]],
    ]);
    expect(board).toMatch(/<button[^>]*aria-current="page"[^>]*><strong>Remplacer la galerie/);
  },
);

const queued = (base: typeof first, reviewQueue: E3RequestSummaryDto["reviewQueue"]) => ({
  ...base,
  reviewQueue,
});
const sections = (html: string) =>
  [
    ...html.matchAll(/<section[^>]*data-queue="([^"]+)"[^>]*><h3>([^<]+)<\/h3>(.*?)<\/section>/g),
  ].map((match) => [match[1], match[2], cardTitles(match[3] ?? "")]);

test.each(locales)(
  "Review orders the server's queues: needs you, waiting on others, decided (%s)",
  (locale) => {
    lang(locale);
    const fourth = { ...detail, id: "6b0d7e43-2a6b-4c5e-9f3a-0d3c6c9a1e55", title: "Sans plan" };
    const requests = [
      queued(first, "decided"),
      queued(second, "waiting_on_others"),
      queued(third, "needs_you"),
      queued(fourth as typeof first, null),
    ];
    const review = (items: E3RequestSummaryDto[]) =>
      renderToStaticMarkup(
        <WorkflowRequestIndex
          requests={items}
          view="list"
          review
          busy={false}
          selectedId={requestId}
          onSelect={() => {}}
        />,
      );
    const html = review(requests);
    // A request with no plan to decide is not a Review subject.
    expect(sections(html)).toEqual([
      ["needs_you", t("index.queue.needs_you"), [third.title]],
      ["waiting_on_others", t("index.queue.waiting_on_others"), [second.title]],
      ["decided", t("index.queue.decided"), [first.title]],
    ]);
    expect(html).toMatch(/<button[^>]*aria-current="page"[^>]*><strong>Remplacer la galerie/);
    expect(html).toContain(`<span>${t("index.count", { count: 3 })}</span>`);
    expect(review([queued(fourth as typeof first, null)])).toContain(t("index.queue.empty"));
    expect(needsYouCount(requests)).toBe(1);
    // Without the server's queue nothing is guessed: the plain list and no count.
    const legacy = [first, queued(third, "needs_you")];
    expect(sections(review(legacy))).toEqual([]);
    expect(cardTitles(review(legacy))).toEqual([first.title, third.title]);
    expect(needsYouCount(legacy)).toBeUndefined();
    expect(needsYouCount([])).toBe(0);
  },
);

test("the queue names stay natural in English and correct in French", () => {
  const expected = {
    en: ["Needs you", "Waiting on others", "Decided", "Needs you: 2"],
    fr: ["Vous attend", "En attente des autres", "Décidées", "Vous attend : 2"],
  };
  for (const locale of locales) {
    lang(locale);
    expect([
      t("index.queue.needs_you"),
      t("index.queue.waiting_on_others"),
      t("index.queue.decided"),
      t("nav.needsYou", { count: 2 }),
    ]).toEqual(expected[locale]);
  }
});

test("the request count is pluralized per locale for 0, 1 and n requests", () => {
  const expected = {
    en: ["0 requests", "1 request", "3 requests"],
    fr: ["0 demande", "1 demande", "3 demandes"],
  };
  for (const locale of locales) {
    lang(locale);
    expect([0, 1, 3].map((count) => t("index.count", { count }))).toEqual(expected[locale]);
    // With no request the board shows its empty state instead of a count.
    const empty = render("list", []);
    expect(empty).toContain(t("index.empty"));
    expect(empty).not.toContain(expected[locale][0]);
    expect(render("list", [first])).toContain(`<span>${expected[locale][1]}</span>`);
    expect(render("list", [first, second, third])).toContain(`<span>${expected[locale][2]}</span>`);
  }
  lang("fr");
  expect(render("list", [first])).toContain("<small>Auteur public</small>");
  expect(render("list", [first])).not.toContain("révision");
  expect(render("list", [])).toContain("Aucune demande pour l’instant.");
});

// TASK-KANBAN K2 (D61 point 1): the task board replaced Work's three request groups, so the index
// lists requests for Requests and Review only (workflow-task-board.test.tsx has Work).
test("the index no longer groups requests for Work", () => {
  lang("fr");
  const html = render("kanban", [{ ...first, state: "ready" }]);
  expect(html).not.toContain("data-group");
  expect(html).not.toContain(t("index.group.ready"));
});

test("the list names itself for screen readers only; ready looks like a step, not a result", () => {
  lang("fr");
  const html = render("list", [{ ...first, state: "ready" }]);
  expect(html).toContain(`<h2 class="sr-only">${t("index.title.requests")}</h2>`);
  expect(html).toMatch(/data-state="ready"><svg [^>]*class="lucide lucide-chevron-right/);
});

// D57: a decided plan that still reads awaiting_decision says which decision it was.
test.each([
  ["en", "approved", "Approved, waiting"],
  ["fr", "approved", "Approuvée, en attente"],
  ["en", "rejected", "Plan refused"],
  ["fr", "rejected", "Plan refusé"],
] as const)(
  "the list labels a decided plan the reader cannot start (%s, %s)",
  (locale, decided, label) => {
    lang(locale);
    const row = { ...detail, title: "Plan décidé", state: "awaiting_decision", decided } as const;
    for (const view of ["list", "kanban"] as const) {
      const html = render(view, [row]);
      expect(html, view).toContain(`${label}</span></span><small>`);
      // The kanban column keeps its state's name: only the row's pill says the decision.
      if (view === "list") expect(html).not.toContain(t("state.awaiting_decision"));
    }
  },
);

test.each(locales)(
  "the list keeps the label of a plan still to approve or ready (%s)",
  (locale) => {
    lang(locale);
    const html = render("list", [
      { ...first, title: "A approuver", state: "awaiting_decision" },
      { ...second, title: "Prête", state: "ready" },
    ]);
    expect(html).toContain(`${t("state.awaiting_decision")}</span></span>`);
    expect(html).toContain(`${t("state.ready")}</span></span>`);
  },
);
