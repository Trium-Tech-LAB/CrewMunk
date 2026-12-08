// Restyle lot 2b-2, red first: Settings as one scrolling layer (DIRECTION §10, "Settings: its own
// menu"): one column of stacked sections, a menu whose current item follows the scroll, Back and
// Esc to leave. The DOM is not available here, so the scroll-spy and the leave rule are pure
// functions and the markup is checked as static HTML.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { type Locale, t } from "../src/i18n";
import {
  type SettingsGroup,
  SettingsLayer,
  closeOnEscape,
  leavesSettings,
  paneOfView,
  projectTexts,
  spySection,
} from "../src/settings-layer";

const lang = (value: Locale) => vi.stubGlobal("document", { documentElement: { lang: value } });
afterEach(() => vi.unstubAllGlobals());

const groups: SettingsGroup[] = [
  {
    id: "you",
    label: "For you",
    panes: [
      {
        id: "look",
        icon: "appearance",
        label: "Appearance",
        lede: "Only for you.",
        content: <p>A</p>,
      },
      { id: "expert", icon: "expert", label: "Expert", lede: "Only for you.", content: <p>E</p> },
    ],
  },
  {
    id: "project",
    label: "For this project",
    panes: [
      {
        id: "harness",
        icon: "harness",
        label: "Harness",
        lede: "For everyone.",
        content: <p>H</p>,
      },
      {
        id: "access",
        icon: "team",
        label: "Project access",
        lede: "For everyone.",
        content: <p>P</p>,
      },
    ],
  },
];
const layer = () => renderToStaticMarkup(<SettingsLayer groups={groups} onBack={() => {}} />);

test("the sections are stacked in one scrolling column, in the order of the menu", () => {
  const html = layer();
  const column = html.indexOf('class="set-main"');
  expect(column).toBeGreaterThan(-1);
  const panes = [...html.slice(column).matchAll(/<section [^>]*id="pane-([a-z]+)"/g)].map(
    (m) => m[1],
  );
  expect(panes).toEqual(["look", "expert", "harness", "access"]);
  // Every section is in that one column and has its own heading and lede.
  expect(html.slice(column).match(/<h2 /g)).toHaveLength(4);
  for (const lede of ["Only for you.", "For everyone."]) expect(html).toContain(lede);
  expect(html.match(/class="set-main"/g)).toHaveLength(1);
});

test("the menu is a column of two groups, with Back at its foot and the title first", () => {
  const html = layer();
  expect(html).toMatch(/<h1 [^>]*id="settings-title"[^>]*tabindex="-1"[^>]*>Settings<\/h1>/);
  expect(html.indexOf("For you")).toBeLessThan(html.indexOf("For this project"));
  const menu = html.slice(0, html.indexOf('class="set-main"'));
  const buttons = [...menu.matchAll(/<button [^>]*aria-controls="pane-([a-z]+)"/g)].map(
    (m) => m[1],
  );
  expect(buttons).toEqual(["look", "expert", "harness", "access"]);
  // Back is the last control of the menu and says Escape does the same.
  expect(menu.lastIndexOf("set-back")).toBeGreaterThan(menu.lastIndexOf("aria-controls"));
  expect(menu).toMatch(
    /class="set-back"[^>]*aria-keyshortcuts="Escape"|aria-keyshortcuts="Escape"[^>]*class="set-back"/,
  );
  expect(menu).toContain(">Back<");
});

test("the first section is the current one before any scroll, marked as a location", () => {
  const html = layer();
  expect(html.match(/aria-current="location"/g)).toHaveLength(1);
  expect(html).toMatch(
    /<button [^>]*aria-controls="pane-look"[^>]*aria-current="location"|aria-current="location"[^>]*aria-controls="pane-look"/,
  );
});

test("the menu and Back read in French", () => {
  lang("fr");
  const html = layer();
  expect(html).toContain(t("settings.title"));
  expect(html).toContain(t("settings.back"));
  expect(t("settings.title")).toBe("Paramètres");
  expect(t("settings.back")).toBe("Retour");
});

test("scroll-spy: the current section is the last one whose top has reached the reading line", () => {
  const tops = [0, 400, 900, 1500];
  expect(spySection(tops, 0)).toBe(0);
  expect(spySection(tops, 399)).toBe(0);
  expect(spySection(tops, 400)).toBe(1);
  expect(spySection(tops, 899)).toBe(1);
  expect(spySection(tops, 950)).toBe(2);
  expect(spySection(tops, 1500)).toBe(3);
  // Past the last top (the space at the end of the column) the last section stays current.
  expect(spySection(tops, 9000)).toBe(3);
  // Above the first section, or with nothing laid out yet, the first one is current.
  expect(spySection(tops, -50)).toBe(0);
  expect(spySection([], 100)).toBe(0);
  expect(spySection([120, 600], 10)).toBe(0);
});

test("Esc leaves Settings anywhere in the layer, unless something already took it", () => {
  expect(leavesSettings({ key: "Escape", defaultPrevented: false })).toBe(true);
  expect(leavesSettings({ key: "Escape", defaultPrevented: true })).toBe(false);
  expect(leavesSettings({ key: "Escape", defaultPrevented: false, isComposing: true })).toBe(false);
  for (const key of ["Enter", "Tab", "Esc", "ArrowLeft", "Backspace"])
    expect(leavesSettings({ key, defaultPrevented: false })).toBe(false);
});

test("Esc keeps the typed text: it is ignored in a text field that holds a value", () => {
  const key = { key: "Escape", defaultPrevented: false };
  const field = (tagName: string, value: string, type = "text") => ({ tagName, value, type });
  // The invite email and the repository name, branch and usage fields.
  expect(leavesSettings({ ...key, target: field("INPUT", "lea@example.test", "email") })).toBe(
    false,
  );
  expect(leavesSettings({ ...key, target: field("INPUT", "galerie") })).toBe(false);
  expect(leavesSettings({ ...key, target: field("TEXTAREA", "Usage notes") })).toBe(false);
  // An empty field, a button, a switch or the page still leave.
  expect(leavesSettings({ ...key, target: field("INPUT", "", "email") })).toBe(true);
  expect(leavesSettings({ ...key, target: field("TEXTAREA", "") })).toBe(true);
  expect(leavesSettings({ ...key, target: field("BUTTON", "") })).toBe(true);
  expect(leavesSettings({ ...key, target: field("INPUT", "on", "radio") })).toBe(true);
  expect(leavesSettings({ ...key, target: field("INPUT", "on", "checkbox") })).toBe(true);
  expect(leavesSettings({ ...key, target: null })).toBe(true);
});

test("Esc on an edit or a question closes it and is kept from leaving Settings", () => {
  const close = vi.fn();
  const press = (key: string) => {
    const event = { key, preventDefault: vi.fn(), stopPropagation: vi.fn() };
    closeOnEscape(close)(event as never);
    return event;
  };
  const other = press("Enter");
  expect(close).not.toHaveBeenCalled();
  expect(other.preventDefault).not.toHaveBeenCalled();
  const esc = press("Escape");
  expect(close).toHaveBeenCalledOnce();
  // Prevented, so the layer's own rule (leavesSettings) ignores it; stopped, so no parent acts.
  expect(esc.preventDefault).toHaveBeenCalledOnce();
  expect(esc.stopPropagation).toHaveBeenCalledOnce();
  expect(leavesSettings({ key: "Escape", defaultPrevented: true })).toBe(false);
});

test("the Settings column is the page's main landmark, named by the title", () => {
  expect(layer()).toMatch(/<main [^>]*aria-labelledby="settings-title"/);
});

test("an address that names a view scrolls to its section", () => {
  expect(paneOfView(["access"])).toBe("access");
  expect(paneOfView(["tests"])).toBe("code");
  expect(paneOfView([])).toBeUndefined();
});

test("in solo the texts do not speak of everyone, and the code section is only tests", () => {
  lang("en");
  expect(projectTexts(false, "Studio").lede).toBe("For everyone in Studio.");
  expect(projectTexts(false, "Studio").code).toBe("Repository and tests");
  const solo = projectTexts(true, "Studio");
  expect(solo.lede).not.toMatch(/everyone|Studio/);
  expect(solo.code).toBe("Tests");
  lang("fr");
  expect(projectTexts(true, "Studio").lede).not.toMatch(/toutes|Studio/);
});
