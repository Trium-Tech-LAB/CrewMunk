// D46 L5, red first: the rail is the only list. Once signed in there is no top bar, no project title
// above the areas, no section of projects or invitation below them and no footer; the window title
// reads "area · project". App renders only in a browser (main.tsx mounts itself), so its wiring is
// read from source, as solo-shell.test.tsx does.
import { readFileSync } from "node:fs";
import { afterEach, expect, test, vi } from "vitest";
import { type Locale, catalogue, t } from "../src/i18n";
import { find, rules, value } from "./css-rules";

const lang = (value: Locale) => vi.stubGlobal("document", { documentElement: { lang: value } });
afterEach(() => vi.unstubAllGlobals());
const read = (name: string) => readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8");
const main = read("main.tsx");
const sheet = rules(read("style.css"));
const body = (name: string) => {
  const start = main.indexOf(`function ${name}(`);
  return main.slice(start, main.indexOf("\n  }\n", start));
};

test("the top bar is the sign-in page's: the brand, the place, language and theme", () => {
  const header = main.slice(main.indexOf('<header className="topbar">'), main.indexOf("</header>"));
  expect(header).toContain("shell.language");
  expect(header).toContain("shell.theme");
  expect(main).toMatch(/\{!session && \(\s*<header className="topbar">/);
  // Nothing of a signed-in person is left in it.
  for (const gone of ["project-picker", "shell.changeProject", "PhaseTag", "identity", "signOut"])
    expect(header, gone).not.toContain(gone);
});

test("the shell has no project title, access summary, list section or footer any more", () => {
  for (const gone of [
    "AccessSummary",
    "ProjectTools",
    "ProjectsHome",
    "ProjectDirectory",
    "<Footer",
    "RailLinks",
    "project-heading",
    "projets-accessibles",
    "switchProject",
  ])
    expect(main, gone).not.toContain(gone);
});

test("a visually hidden h1 'area · project' keeps the heading reference", () => {
  expect(main).toMatch(
    /<h1 className="sr-only" ref=\{heading\} tabIndex=\{-1\}>\s*\{t\("shell\.pageTitle"/,
  );
  for (const locale of ["fr", "en"] as const)
    expect(Object.keys(catalogue(locale)), locale).toContain("shell.pageTitle");
  lang("fr");
  expect(t("shell.pageTitle", { area: "Chat", project: "Galerie" })).toBe("Chat · Galerie");
  lang("en");
  expect(t("shell.pageTitle", { area: "Review", project: "Gallery" })).toBe("Review · Gallery");
});

test("the window title is 'area · project — Crewmunk', and Crewmunk alone without a project", () => {
  for (const locale of ["fr", "en"] as const) {
    lang(locale);
    expect(Object.keys(catalogue(locale)), locale).toContain("shell.windowTitle");
    expect(t("shell.windowTitle", { area: "Chat", project: "Galerie" })).toBe(
      "Chat · Galerie — Crewmunk",
    );
    expect(t("shell.documentTitle")).toBe("Crewmunk");
  }
  expect(main).toContain("document.title");
  expect(main).toContain('t("shell.windowTitle"');
  expect(read("../index.html")).toContain("<title>Crewmunk</title>");
});

test("the rail takes the brand at its top and the place and identity at its foot", () => {
  expect(main).toMatch(/<Rail\s+head=\{<Brand[\s\S]*<ProjectNavigation[\s\S]*<RailFoot/);
  expect(main).toContain("onProject={");
  expect(main).toMatch(/onRefresh=\{solo \? undefined : refresh\}/);
});

test("opening the creation page starts again on the idea (a Git pick of an earlier opening must not read repositories)", () => {
  expect(body("openCreation")).toContain('formEntry.current = "idea"');
});

test("the page fills the window under the top bar that is gone", () => {
  const workspace = find(sheet, "", ".workspace");
  expect(value(workspace, "min-height")).toBe("100dvh");
  expect(value(find(sheet, "", ".rail-content"), "height")).toMatch(/^calc\(100dvh - [\d.]+rem\)$/);
  for (const gone of [
    ".project-picker",
    ".identity",
    ".footer",
    ".project-tools",
    ".tools-directory",
    ".project-heading",
    ".access-summary",
    ".rail-home",
    ".rail-links a",
  ])
    expect(find(sheet, "", gone), gone).toEqual([]);
});

test("the foot of the rail is a quiet mono line, its sentence a hint under it", () => {
  const foot = find(sheet, "", ".rail-foot");
  expect(value(foot, "margin-top")).toBeDefined();
  expect(value(find(sheet, "", ".rail-foot .environment"), "font")).toMatch(/var\(--mono\)/);
  expect(value(find(sheet, "", ".rail-projects-head"), "display")).toBe("flex");
});

test("the Chat thread is measured from its own top, below the sticky header, so the page does not scroll", () => {
  expect(read("chat-view.tsx")).toContain('section.querySelector(".chat-thread")');
});

test("the rail landmark says it holds the projects, in both languages", () => {
  for (const [locale, name] of [
    ["fr", "Projets et navigation"],
    ["en", "Projects and navigation"],
  ] as const) {
    lang(locale);
    expect(t("nav.label")).toBe(name);
  }
});

test("the row of tabs at 760 px keeps the last line of the list as wide as its label", () => {
  // Full width belongs to the column only: in the row a width of 100% made it 2000 px wide.
  const own = ".iris-nav .rail-projects > li > button";
  for (const rule of find(sheet, "", own)) expect(rule.body).not.toMatch(/width|background/);
  expect(value(find(sheet, "@media not all and (max-width: 760px)", own), "width")).toBe("100%");
  expect(find(sheet, "", `${own}:hover`)).toEqual([]);
  expect(find(sheet, "", `${own}[aria-current="page"]`)).toEqual([]);
  // The reset is low in specificity, so the hover, current and focus rules of the entries still win.
  expect(find(sheet, "", ".iris-nav :where(button)").length).toBeGreaterThan(0);
});

test("the foot's place and Details wrap as a unit instead of breaking inside a word", () => {
  expect(value(find(sheet, "", ".rail-details summary"), "flex-wrap")).toBe("wrap");
  expect(value(find(sheet, "", ".rail-details summary > *"), "flex")).toBe("none");
});

test("one hidden title on the Chat: the page's h1 is the Chat's own, and the shell adds none", () => {
  expect(main).toMatch(/\{!chatOpen && \(\s*<h1 className="sr-only" ref=\{heading\}/);
});

test("refresh replaces the empty address instead of pushing a second entry", () => {
  const refresh = body("refresh");
  expect(refresh).not.toContain("leaveProject()");
  expect(refresh).toContain("replaceLocator({})");
});

test("the empty-state page is only for a person without any project", () => {
  expect(main).toMatch(/projects\.length === 0 &&[^?]*\? \(\s*<section className="empty-state">/);
  // Cancelling the creation page lands on a Chat when there are projects.
  expect(body("closeCreation")).toContain("landing(");
});

test("L9: the sheet isolates the page with the shared helper, tells a wide window by one query and its negation, and closes on Back", () => {
  const rail = read("iris-navigation.tsx");
  expect(rail).toContain("isolate(");
  expect(rail).not.toContain("inert = true");
  // One query and its negation, so no width in between (a zoomed 760.5 px) matches neither.
  expect(rail).toContain('matchMedia("(max-width: 760px)")');
  expect(rail).not.toContain("761px");
  expect(rail).toContain('"popstate"');
  // The shell tells the rail a message came up, so it can leave the sheet for the message.
  expect(main).toMatch(/<Rail\s+head=\{<Brand[\s\S]*?message=\{notice \|\| error\}/);
});

test("L9: the toggle's name says it opens the projects, in both languages", () => {
  lang("fr");
  expect(t("rail.toggle", { name: "Galerie" })).toBe("Projets : Galerie");
  lang("en");
  expect(t("rail.toggle", { name: "Gallery" })).toBe("Projects: Gallery");
});

test("D44: the dead switchProject helper and the unused home icon are gone", () => {
  expect(read("locator.ts")).not.toContain("switchProject");
  expect(read("iris-navigation.tsx")).not.toContain("home: Folder");
});
