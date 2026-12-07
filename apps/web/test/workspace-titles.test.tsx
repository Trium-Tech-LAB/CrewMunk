// Restyle lot 2b-2, red first (S6 follow-up, HANDOFF §7): the request workspace was titled
// "Requests and decisions" in every area, and the "Work board" heading showed in all three. Each
// area now names itself, and "Work board" belongs to Work alone.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { type Locale, type MessageKey, catalogue, t } from "../src/i18n";
import { WorkflowRequestIndex } from "../src/workflow-request-index";
import { WorkflowTaskBoard } from "../src/workflow-task-board";
import { detail, requestId } from "./workflow-fixtures";

const lang = (value: Locale) => vi.stubGlobal("document", { documentElement: { lang: value } });
afterEach(() => vi.unstubAllGlobals());
const areas = ["requests", "work", "review"] as const;

test("each area titles its workspace with its own name, in English and French", () => {
  const expected = {
    en: { requests: "Requests", work: "Work", review: "Review" },
    fr: { requests: "Demandes", work: "Travail", review: "Revue" },
  } as const;
  for (const locale of ["en", "fr"] as const)
    for (const area of areas)
      expect(catalogue(locale)[`workspace.title.${area}` as MessageKey], `${locale} ${area}`).toBe(
        expected[locale][area],
      );
  // The workspace title is the area's name in the rail: one word for one place.
  for (const area of areas) expect(t(`workspace.title.${area}`)).toBe(t(`nav.${area}`));
});

test("the one title « Requests and decisions » is gone from every language", () => {
  for (const locale of ["en", "fr"] as const) {
    const values = Object.values(catalogue(locale)).map(String);
    expect(values).not.toContain("Requests and decisions");
    expect(values).not.toContain("Demandes et décisions");
    expect(Object.keys(catalogue(locale))).not.toContain("workspace.title");
  }
  // The region keeps its long name for assistive technology.
  expect(catalogue("fr")["workspace.label"]).toBe("Demandes et décisions du projet");
});

// TASK-KANBAN K2: Work shows the task board, which keeps the hidden « Tableau de travail ».
const index = (area: (typeof areas)[number]) =>
  renderToStaticMarkup(
    area === "work" ? (
      <WorkflowTaskBoard
        tasks={[]}
        requests={[]}
        reviewHref="/"
        busy={false}
        onSelect={() => {}}
        onLaunch={() => {}}
        onConfirm={() => {}}
      />
    ) : (
      <WorkflowRequestIndex
        requests={[{ ...detail, state: "running" }]}
        selectedId={requestId}
        busy={false}
        view="list"
        area={area}
        review={area === "review"}
        onSelect={() => {}}
      />
    ),
  );
// UI-FLOW §5: the list's own title is a screen-reader name; the area's title is the one shown.
const heading = (html: string) => /<h2 class="sr-only"[^>]*>([^<]+)<\/h2>/.exec(html)?.[1];

test("« Work board » heads the list in Work only", () => {
  for (const locale of ["en", "fr"] as const) {
    lang(locale);
    const board = t("index.title.work");
    expect(board).toBe(locale === "en" ? "Work board" : "Tableau de travail");
    expect(heading(index("work"))).toBe(board);
    for (const area of ["requests", "review"] as const) {
      expect(heading(index(area)), `${locale} ${area}`).toBe(t(`index.title.${area}`));
      expect(heading(index(area)), `${locale} ${area}`).not.toBe(board);
    }
    expect(catalogue(locale)["index.title" as MessageKey]).toBeUndefined();
  }
});

test("the six headings of the three areas are all different", () => {
  for (const locale of ["en", "fr"] as const) {
    lang(locale);
    const all = areas.flatMap((area) => [
      t(`workspace.title.${area}`).toLowerCase(),
      t(`index.title.${area}`).toLowerCase(),
    ]);
    expect(new Set(all).size, locale).toBe(6);
  }
});
