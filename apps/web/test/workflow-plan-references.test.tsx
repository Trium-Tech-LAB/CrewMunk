// E10 lot 2c: the plan editor shows the accepted decisions found by the search, with their status
// and highlighted excerpt, and the conventions in force with their same-scope conflicts. Every
// source opens in a new tab, so the plan being written is kept. Lot 3: a decision in force
// becomes a check a task retains, reworded or dropped while writing, shown with the saved plan.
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
  RetainedChecks,
  RetainedSummary,
  checkTooLong,
  excerptParts,
  refusedQuery,
  suggestedCheck,
  suggestionQuery,
} from "../src/workflow-plan-references";
import { detail, plan, projectId, time, user } from "./workflow-fixtures";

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
  const source = { projectId, search: vi.fn(), conventions: vi.fn(), testSettings: vi.fn() };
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

test("E10-UI-05 the request's title suggests decisions, by its words of four letters or more", () => {
  lang("fr");
  expect(suggestionQuery("Déplacer la barre d’outils en haut, la BARRE")).toBe(
    "déplacer or barre or outils or haut",
  );
  expect(suggestionQuery("Un pas de ça")).toBe("");
  // The query stays within the search bound, whatever the title.
  const long = suggestionQuery(Array.from({ length: 40 }, (_, i) => `mot${i}x`).join(" "));
  expect(refusedQuery(long)).toBe(false);
  expect(long.length).toBeGreaterThan(150);
  expect(suggestedCheck("Barres en haut")).toBe(
    "La livraison respecte la décision « Barres en haut ».",
  );
  lang("en");
  expect(suggestedCheck("Toolbars on top")).toBe(
    "The delivery follows the decision “Toolbars on top”.",
  );
});

test("E10-UI-06 a decision in force is retained for a chosen task, once, up to five", () => {
  lang("fr");
  const items = [
    reference(ids.toolbar, "Barres en haut"),
    reference(ids.rival, "Barres en bas"),
    reference(ids.mobile, "Écrans mobiles"),
    reference(ids.old, "Ancienne règle", { status: "invalidated" }),
  ];
  const state = (requestId: string) =>
    requestId === ids.toolbar ? "free" : requestId === ids.rival ? "retained" : "full";
  const one = renderToStaticMarkup(
    <ReferenceList
      projectId={projectId}
      query="barre"
      items={items}
      retain={{ tasks: ["Modifier"], state, onRetain: vi.fn() }}
    />,
  );
  expect(one).toContain(
    'aria-label="Retenir « Barres en haut » comme contrôle de la tâche choisie">Retenir comme contrôle',
  );
  expect(one).toMatch(/disabled="" aria-label="Retenir « Barres en bas »[^>]*>Déjà retenue/);
  expect(one).toContain("Cette tâche retient déjà 5 décisions, le maximum.");
  // A decision no longer in force stays readable but is not retained.
  expect(one).not.toContain("Retenir « Ancienne règle »");
  // One task: nothing to choose.
  expect(one).not.toContain("<select");
  const two = renderToStaticMarkup(
    <ConventionList
      projectId={projectId}
      items={[convention(ids.toolbar, "Barres en haut", "Barres d’outils")]}
      retain={{ tasks: ["Modifier", "Tester"], state, onRetain: vi.fn() }}
    />,
  );
  expect(two).toContain("Pour la tâche");
  expect(two).toContain("Tâche 2 : Tester");
  expect(two).toContain("Retenir « Barres en haut »");
  // Without a task to retain into, the lists stay as in lot 2.
  expect(
    renderToStaticMarkup(
      <ReferenceList
        projectId={projectId}
        query="barre"
        items={items}
        retain={{ tasks: [], state, onRetain: vi.fn() }}
      />,
    ),
  ).not.toContain("Retenir");
});

const retained = [
  { requestId: ids.toolbar, draftVersion: 2, sha256: "a".repeat(64), check: "Barres en haut" },
  { requestId: ids.rival, draftVersion: 3, sha256: "b".repeat(64), check: "Pas de barre en bas" },
];
const titleOf = (id: string) => (id === ids.toolbar ? "Barres d’outils" : "Décision acceptée");

test("E10-UI-07 a task's retained checks are reworded or dropped, each with its source", () => {
  lang("fr");
  const html = renderToStaticMarkup(
    <RetainedChecks
      projectId={projectId}
      number={2}
      references={retained}
      titleOf={titleOf}
      onChange={vi.fn()}
    />,
  );
  expect(html).toContain("<legend>Décisions retenues par la tâche 2</legend>");
  expect(html).toContain("Contrôle 1");
  expect(html).toContain(">Barres en haut</textarea>");
  expect(html).toContain("Retirer le contrôle 2");
  expect(html).toContain(
    `href="?project=${projectId}&amp;area=requests&amp;request=${ids.toolbar}" target="_blank"`,
  );
  expect(
    renderToStaticMarkup(
      <RetainedChecks
        projectId={projectId}
        number={1}
        references={undefined}
        titleOf={titleOf}
        onChange={vi.fn()}
      />,
    ),
  ).toBe("");
  // The bound is 1024 UTF-8 bytes: 1024 plain letters pass, 513 accented ones do not, and the
  // field says so before the save is refused.
  expect(checkTooLong("a".repeat(1024))).toBe(false);
  expect(checkTooLong("é".repeat(512))).toBe(false);
  expect(checkTooLong("é".repeat(513))).toBe(true);
  const long = renderToStaticMarkup(
    <RetainedChecks
      projectId={projectId}
      number={1}
      references={[{ ...retained[0], check: "é".repeat(513) }]}
      titleOf={titleOf}
      onChange={vi.fn()}
    />,
  );
  expect(long).toContain('aria-invalid="true"');
  expect(long).toContain("Raccourcissez ce contrôle");
  expect(html).not.toContain("aria-invalid");
  const summary = renderToStaticMarkup(
    <RetainedSummary projectId={projectId} references={retained} titleOf={titleOf} />,
  );
  expect(summary).toContain("Contrôle : Pas de barre en bas");
  expect(summary).toContain("d’après");
  // Without the project, the source is named, not linked.
  const unlinked = renderToStaticMarkup(
    <RetainedSummary references={retained} titleOf={titleOf} />,
  );
  expect(unlinked).not.toContain("<a ");
  expect(unlinked).toContain("Barres d’outils");
});

test("E10-UI-08 the plan shows its retained checks, read and while editing", () => {
  lang("fr");
  const architecture = {
    ...detail,
    id: ids.toolbar,
    title: "Barres d’outils",
    channel: "architecture" as const,
  };
  const saved = {
    ...detail,
    plan: {
      revision: 1,
      sha256: "c".repeat(64),
      author: user,
      payload: { ...plan, tasks: [{ ...plan.tasks[0], references: retained }] },
    },
  };
  const source = { projectId, search: vi.fn(), conventions: vi.fn(), testSettings: vi.fn() };
  const props = {
    detail: saved,
    requests: [architecture],
    busy: false,
    canDelegate: false,
    onAction: vi.fn(),
    readRequest: vi.fn(),
    references: source,
  };
  const read = renderToStaticMarkup(<WorkflowPlanEditor {...props} />);
  expect(read).toContain("Contrôle : Barres en haut");
  expect(read).toContain(
    `request=${ids.toolbar}" target="_blank" rel="noreferrer noopener">Barres d’outils`,
  );
  // A request the reader's list does not hold is still named.
  expect(read).toContain(">Décision acceptée</a>");
  const editing = renderToStaticMarkup(<WorkflowPlanEditor {...props} editing />);
  expect(editing).toContain("Décisions retenues par la tâche 1");
  expect(editing).toContain(">Pas de barre en bas</textarea>");
  // The checks are part of the plan's form: saving sends them.
  expect(editing.indexOf("Décisions retenues")).toBeGreaterThan(editing.indexOf("<form"));
});
