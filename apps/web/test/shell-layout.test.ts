// Restyle lot 2b-2, red first: what the stylesheet must do for the rail and the Settings layer
// (static CSS, as chat-wiring.test.ts does for the title size). DIRECTION §10: under 760 px the
// rail becomes a row of tabs in the same order, the lower group after a small gap; Settings is a
// layer whose menu becomes a row of tabs under the title.
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { find, rules, value } from "./css-rules";

const read = (name: string) => readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8");
const sheet = rules(read("style.css"));
const layers = rules(read("settings-layer.css"));
const narrow = "@media (max-width: 760px)";

test("the rail turns into a row of tabs at 760 px, as DIRECTION says, not at 800", () => {
  // The old menu button and modal dialog are gone: the row of tabs is plain CSS.
  expect(find(sheet, "@media (max-width: 800px)", ".sidebar")).toEqual([]);
  expect(find(sheet, "@media (max-width: 800px)", ".rail-content")).toEqual([]);
  expect(find(sheet, "@media (max-width: 800px)", ".iris-nav")).toEqual([]);
  expect(read("style.css")).not.toContain(".nav-dialog");
  expect(read("style.css")).not.toContain(".nav-menu");
  // D46 L9: the row is the nav itself, under a thin header (the brand and the project button).
  const row = find(sheet, narrow, ".rail-content:not(.is-open) .iris-nav");
  expect(value(row, "flex-direction")).toBe("row");
  expect(value(row, "overflow-x")).toBe("auto");
  // relative, not static: an out-of-flow child (the phase tag's hidden text) must not escape the
  // rail and widen the page.
  expect(value(find(sheet, narrow, ".rail-content"), "position")).toBe("relative");
  expect(find(sheet, narrow, ".sidebar").length).toBeGreaterThan(0);
  expect(find(sheet, narrow, ".workspace").length).toBeGreaterThan(0);
});

test("under 760 px the rail is a thin header with a project button, and the list opens full screen", () => {
  // The button exists at every width and is shown under 760 px only.
  expect(value(find(sheet, "", ".rail-toggle"), "display")).toBe("none");
  expect(value(find(sheet, narrow, ".rail-toggle"), "display")).toBe("flex");
  expect(value(find(sheet, narrow, ".rail-head"), "height")).toBe("56px");
  // The brand is its mark alone in the header, so the button has room for a project's name.
  expect(value(find(sheet, narrow, ".rail-head .brand-word"), "display")).toBe("none");
  // Closed: only the areas stay (the row of tabs); the list, its refresh and the foot wait in the sheet.
  for (const hidden of [".rail-foot", ".rail-projects-head", ".iris-nav > .hint"])
    expect(value(find(sheet, narrow, `.rail-content:not(.is-open) ${hidden}`), "display")).toBe(
      "none",
    );
  expect(value(find(sheet, narrow, ".rail-content:not(.is-open) .rail-open > a"), "display")).toBe(
    "none",
  );
  // Open: the rail's own box covers the window, header included, so the button stays where it was.
  const sheetBox = find(sheet, narrow, ".rail-content.is-open");
  expect(value(sheetBox, "position")).toBe("fixed");
  expect(value(sheetBox, "inset")).toBe("0");
  expect(value(sheetBox, "overflow-y")).toBe("auto");
  expect(value(sheetBox, "height")).toBe("auto");
  // A tall sheet scrolls under its header, so the button that closes it never leaves the window.
  expect(value(find(sheet, narrow, ".rail-content.is-open .rail-head"), "position")).toBe("sticky");
  // The list is a column again in the sheet, with entries as tall as a finger.
  expect(value(find(sheet, narrow, ".rail-content.is-open .iris-nav"), "flex-direction")).toBe(
    "column",
  );
  expect(value(find(sheet, narrow, ".rail-content.is-open .iris-nav a"), "min-height")).toBe(
    "44px",
  );
});

test("the phase tag sits in the header beside the button, out of the row of tabs", () => {
  const tag = find(sheet, narrow, ".rail-content:not(.is-open) .rail-open > .phase-tag");
  expect(value(tag, "position")).toBe("absolute");
  expect(value(tag, "top")).toMatch(/px|rem/);
});

test("the foot's Details and the factor reset wrap inside the sheet, never clipped", () => {
  // The foot is a column of lines in the sheet: nothing keeps it on one line any more.
  for (const rule of find(sheet, narrow, ".rail-foot")) expect(rule.body).not.toContain("nowrap");
});

test("the lower group is pushed down by space alone, and only above 760 px", () => {
  const low = find(sheet, "", ".iris-nav .rail-low");
  expect(value(low, "margin-top")).toBe("auto");
  for (const rule of low) expect(rule.body).not.toMatch(/border|outline|background/);
  // In the row the same entries follow after a small gap instead.
  const row = find(sheet, narrow, ".rail-content:not(.is-open) .iris-nav .rail-low");
  expect(value(row, "margin-top")).toBe("0");
  expect(value(row, "margin-inline-start")).toMatch(/^\d+px$/);
  // The rail is as tall as the window so that the push has room to act.
  const rail = find(sheet, "", ".rail-content");
  expect(value(rail, "display")).toBe("flex");
  expect(value(rail, "flex-direction")).toBe("column");
  expect(value(rail, "height")).toMatch(/dvh/);
});

test("a long list of projects scrolls inside the rail, above 760 px, and leaves Settings and the foot in place", () => {
  const list = find(sheet, "@media not all and (max-width: 760px)", ".iris-nav .rail-projects");
  expect(value(list, "overflow-y")).toBe("auto");
  expect(value(list, "min-height")).toBe("0");
  expect(
    value(find(sheet, "@media not all and (max-width: 760px)", ".iris-nav"), "min-height"),
  ).toBe("0");
  // The foot never shrinks away, and under 760 px the lists dissolve into the row (no scroller).
  expect(value(find(sheet, "", ".rail-foot"), "flex")).toBe("none");
  expect(value(find(sheet, narrow, ".rail-content:not(.is-open) .rail-projects"), "display")).toBe(
    "contents",
  );
});

test("the Coming tag is gone with the entries that wore it (D46 L8)", () => {
  expect(read("style.css")).not.toContain(".nav-soon");
});

test("the Work tabs are one row of links at the top of Work, the current one marked like the rail's", () => {
  const row = find(sheet, "", ".work-tabs");
  expect(value(row, "display")).toBe("flex");
  expect(value(row, "flex-wrap")).toBe("wrap");
  expect(find(sheet, "", '.work-tabs a[aria-current="page"]').length).toBeGreaterThan(0);
  expect(value(find(sheet, "", '.work-tabs a[aria-current="page"]'), "background")).toBe(
    "var(--accent-soft)",
  );
});

test("the Settings layer fills the window and scrolls its sections in one column", () => {
  const layer = find(layers, "", ".settings-layer");
  expect(value(layer, "display")).toBe("grid");
  expect(value(layer, "height")).toMatch(/dvh/);
  expect(value(layer, "grid-template-columns")).toMatch(/var\(--rail-width\)/);
  const column = find(layers, "", ".set-main");
  expect(value(column, "overflow-y")).toBe("auto");
  // The last sections can reach the top of the column thanks to space at its end.
  expect(value(find(layers, "", ".set-content"), "padding-bottom")).toMatch(/vh|dvh/);
  // Scrolling to a section leaves it a margin, and the menu keeps the rail's current style.
  expect(value(find(layers, "", ".pane"), "scroll-margin-top")).toMatch(/px|rem/);
  expect(value(find(layers, "", '.set-tabs button[aria-current="location"]'), "background")).toBe(
    "var(--accent-soft)",
  );
});

test("under 760 px the Settings menu becomes tabs under the title, Back beside it", () => {
  const tabs = find(layers, narrow, ".set-tabs");
  expect(value(tabs, "display")).toBe("flex");
  expect(value(tabs, "overflow-x")).toBe("auto");
  expect(value(find(layers, narrow, ".set-group-label"), "display")).toBe("none");
  expect(value(find(layers, narrow, ".set-tabs .iris-icon"), "display")).toBe("none");
  const stacked = find(layers, narrow, ".settings-layer");
  expect(value(stacked, "grid-template-columns")).toBe("minmax(0, 1fr)");
  expect(value(find(layers, narrow, ".set-back"), "grid-column")).toBe("1");
});

test("a notice sits at the foot of the Settings layer, never over Back, the title or the tabs", () => {
  const notice = find(layers, "", ".app:has(.settings-layer) > .feedback:not(:empty)");
  expect(value(notice, "position")).toBe("fixed");
  // Beside the menu on a desktop (Back is at its foot), full width on a phone (Back is at the top).
  expect(value(notice, "inset")).toBe("auto 0 0 var(--rail-width)");
  const phone = find(layers, narrow, ".app:has(.settings-layer) > .feedback:not(:empty)");
  expect(value(phone, "inset")).toBe("auto 0 0");
});

test("a focused control scrolls clear of the notice at the foot of the column", () => {
  // scroll-padding makes the browser keep a focused control above the fixed notice (WCAG 2.4.11).
  const padding = value(find(layers, "", ".set-main"), "scroll-padding-bottom");
  expect(padding).toMatch(/^\d+(\.\d+)?rem$/);
  expect(Number.parseFloat(padding ?? "0")).toBeGreaterThanOrEqual(6);
});

test("the Settings layer never asks for smooth scrolling in CSS (the script checks reduced motion)", () => {
  expect(read("settings-layer.css")).not.toMatch(/scroll-behavior:\s*smooth/);
});
