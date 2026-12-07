// Restyle lot 2a, red first: how Chat is reached (address, shell wiring) and the two breakpoint
// fixes of the lot (title size at 760 px, status tag at 840 to 860 px).
import { readFileSync } from "node:fs";
import type { ProjectDto } from "@crewmunk/contracts";
import { expect, test } from "vitest";
import { formatLocator, parseLocator, resolveLocator } from "../src/locator";

const id = "11111111-1111-4111-8111-111111111111";
const project = (capabilities: ProjectDto["capabilities"]): ProjectDto => ({
  id,
  name: "Projet",
  organization: { id, name: "Organisation" },
  capabilities,
});
const source = (name: string) => readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8");

test("the chat view needs no capability beyond reading the project", () => {
  const search = `?project=${id}&area=requests&view=chat`;
  expect(parseLocator(search)).toEqual({ project: id, area: "requests", view: ["chat"] });
  expect(formatLocator({ project: id, area: "requests", view: ["chat"] })).toBe(search);
  expect(resolveLocator(parseLocator(search), [project(["project.read"])]).state).toBe("project");
  // One view at most: Chat and the legacy private preparation never open together.
  expect(parseLocator(`${search}+workshop`)).toBeNull();
});

/** Declarations of one selector, with the at-rule chain that holds it (static CSS, no nesting). */
function rules(css: string) {
  const out: { at: string; selector: string; body: string }[] = [];
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const walk = (text: string, at: string) => {
    let i = 0;
    while (i < text.length) {
      const open = text.indexOf("{", i);
      if (open < 0) break;
      let depth = 1;
      let j = open + 1;
      while (depth > 0 && j < text.length) {
        if (text[j] === "{") depth++;
        else if (text[j] === "}") depth--;
        j++;
      }
      const head = text.slice(i, open).trim().replace(/\s+/g, " ");
      const inner = text.slice(open + 1, j - 1);
      if (head.startsWith("@media") || head.startsWith("@container")) walk(inner, head);
      else out.push({ at, selector: head, body: inner });
      i = j;
    }
  };
  walk(clean, "");
  return out;
}

test("the page title shrinks at 760 px, not between 761 and 800", () => {
  const sheet = rules(source("style.css"));
  const title = (at: string) =>
    sheet.filter((r) => r.at === at && /(^|,\s*)\.app h1(,|$)/.test(r.selector));
  const size = (list: typeof sheet) =>
    list.map((r) => /font-size:\s*(\d+)px/.exec(r.body)?.[1]).filter(Boolean);
  expect(size(title(""))).toEqual(["34"]);
  expect(size(title("@media (max-width: 760px)"))).toEqual(["27"]);
  expect(size(title("@media (max-width: 800px)"))).toEqual([]);
});

test("a request's status tag keeps its icon and word on one line when the list is two columns", () => {
  // At 840 to 860 px the list container crosses 35rem: the status moved into a 1fr column and its
  // label (then "Décision ou réponse attendue", « À approuver » since UI-FLOW) wrapped to three lines.
  const wide = rules(source("iris-workflow.css")).filter(
    (r) => r.at === "@container request-board (min-width: 35rem)",
  );
  const status = wide.find((r) => r.selector.endsWith(".workflow-request-status"));
  const link = wide.find((r) => r.selector.endsWith(".workflow-request-link"));
  expect(status?.body).toMatch(/white-space:\s*nowrap/);
  expect(link?.body).toMatch(/grid-template-columns:\s*minmax\(0, 1fr\) max-content/);
});
