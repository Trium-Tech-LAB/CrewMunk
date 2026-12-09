// E10 lot 2c: the plan editor shows the accepted decisions found by the search, with their status
// and highlighted excerpt, and the conventions in force with their same-scope conflicts. Every
// source opens in a new tab, so the plan being written is kept.
import { E6ReferenceHighlight } from "@crewmunk/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import type { Locale } from "../src/i18n";
import { WorkflowPlanEditor } from "../src/workflow-plan-editor";
import {
  type ConventionItem,
  ConventionList,
  type ReferenceItem,
  ReferenceList,
  excerptParts,
  refusedQuery,
} from "../src/workflow-plan-references";
import { detail, projectId, time } from "./workflow-fixtures";

const lang = (value: Locale) => vi.stubGlobal("document", { documentElement: { lang: value } });
afterEach(() => vi.unstubAllGlobals());
const { start, end } = E6ReferenceHighlight;
const ids = {
  toolbar: "11111111-1111-4111-8111-111111111111",
  rival: "22222222-2222-4222-8222-222222222222",
  mobile: "33333333-3333-4333-8333-333333333333",
  old: "44444444-4444-4444-8444-444444444444",
};
const reference = (requestId: string, title: string, over: Partial<ReferenceItem> = {}) =>
  ({
    requestId,
    title,
    status: "accepted",
    draftVersion: 2,
    requestRevision: 1,
    sha256: "a".repeat(64),
    architecture: { kind: "decision" },
    acceptedAt: time,
    acceptedBy: "55555555-5555-4555-8555-555555555555",
    excerpt: `La ${start}barre d’outils${end} reste en haut.`,
    ...over,
  }) as ReferenceItem;
const convention = (requestId: string, title: string, scope: string, over = {}) =>
  ({
    ...reference(requestId, title),
    excerpt: undefined,
    convention: { scope },
    conflictsWith: [],
    ...over,
  }) as unknown as ConventionItem;

test("E10-UI-01 splits an excerpt at the server's marks, an open mark ending with the text", () => {
  expect(excerptParts(`a ${start}b${end} c ${start}d`)).toEqual([
    { text: "a ", match: false },
    { text: "b", match: true },
    { text: " c ", match: false },
    { text: "d", match: true },
  ]);
  expect(excerptParts("sans marque")).toEqual([{ text: "sans marque", match: false }]);
  // The search bound is 200 UTF-8 bytes: 200 plain letters pass, 101 accented ones do not.
  expect(refusedQuery("a".repeat(200))).toBe(false);
  expect(refusedQuery("é".repeat(100))).toBe(false);
  expect(refusedQuery("é".repeat(101))).toBe(true);
  expect(refusedQuery("")).toBe(false);
});

test("E10-UI-02 lists found decisions with their status, the matched words and their source", () => {
  lang("fr");
  const html = renderToStaticMarkup(
    <ReferenceList
      projectId={projectId}
      query="barre"
      items={[
        reference(ids.toolbar, "Barres d’outils", { convention: { scope: "Barres d’outils" } }),
        reference(ids.old, "Ancienne barre", {
          status: "invalidated",
          withoutIndependentReview: true,
        }),
        reference(ids.rival, "Barre en révision", { status: "revision_pending" }),
        reference(ids.mobile, "Barre déplacée", { status: "archived" }),
      ]}
    />,
  );
  expect(html).toContain("4 décisions acceptées parlent de « barre »");
  expect(html).toContain("<mark>barre d’outils</mark>");
  expect(html).not.toContain(start);
  expect(html).toContain("En vigueur");
  expect(html).toContain("Plus en vigueur");
  expect(html).toContain("Nouvelle version en préparation");
  expect(html).toContain("Archivée");
  expect(html).toContain("Convention : Barres d’outils");
  expect(html).toContain("acceptée sans relecture indépendante");
  expect(html).toContain(
    `href="?project=${projectId}&amp;area=requests&amp;request=${ids.toolbar}" target="_blank" rel="noreferrer noopener"`,
  );
  const none = renderToStaticMarkup(
    <ReferenceList projectId={projectId} query="zorg" items={[]} />,
  );
  expect(none).toContain("Aucune décision acceptée ne parle de « zorg ».");
  expect(none).not.toContain("<ol");
});

test("E10-UI-03 shows the conventions in force only, and names each same-scope rival", () => {
  lang("fr");
  const html = renderToStaticMarkup(
    <ConventionList
      projectId={projectId}
      items={[
        convention(ids.toolbar, "Barres en haut", "Barres d’outils", {
          conflictsWith: [ids.rival],
        }),
        convention(ids.rival, "Barres en bas", "barres d’outils", {
          conflictsWith: [ids.toolbar],
        }),
        convention(ids.mobile, "Écrans mobiles", "Mobile"),
        convention(ids.old, "Ancienne règle", "Couleurs", { status: "invalidated" }),
      ]}
    />,
  );
  expect(html).toContain("Barres en haut");
  expect(html).toContain("Écrans mobiles");
  expect(html).not.toContain("Ancienne règle");
  expect(html).toContain("Conflit : « Barres en bas » fixe la même portée.");
  expect(html).toContain("Conflit : « Barres en haut » fixe la même portée.");
  expect(html.match(/workflow-warning/g)).toHaveLength(2);
  lang("en");
  expect(renderToStaticMarkup(<ConventionList projectId={projectId} items={[]} />)).toContain(
    "No convention is in force in this project.",
  );
});

test("E10-UI-04 the editor offers the references beside the plan, outside the plan's form", () => {
  lang("fr");
  const source = { projectId, search: vi.fn(), conventions: vi.fn() };
  const html = renderToStaticMarkup(
    <WorkflowPlanEditor
      detail={detail}
      requests={[]}
      busy={false}
      canDelegate={false}
      onAction={vi.fn()}
      readRequest={vi.fn()}
      references={source}
      editing
    />,
  );
  const panel = html.indexOf("Décisions et conventions du projet");
  expect(panel).toBeGreaterThan(-1);
  // The search has its own form: Enter there searches and never saves the plan.
  expect(html.indexOf("<form", panel)).toBeLessThan(html.indexOf("Mots à chercher", panel));
  expect(html.slice(0, panel)).not.toContain("<form");
  // Nothing is read before the section opens.
  expect(source.conventions).not.toHaveBeenCalled();
  expect(source.search).not.toHaveBeenCalled();
});
