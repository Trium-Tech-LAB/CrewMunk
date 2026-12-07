// D45/D46 L3: the app opens on the Chat of a project, and a person with none starts from one box.
import type { OrganizationDto, ProjectDto } from "@crewmunk/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { type Locale, t } from "../src/i18n";
import { chatLocator, formatLocator, landing, parseLocator, resolveLocator } from "../src/locator";
import { chooseLastProject, savedLastProject } from "../src/preferences";
import { ProjectCreationForm } from "../src/project-idea";

afterEach(() => vi.unstubAllGlobals());

const person = "22222222-2222-4222-8222-222222222222";
const ids = [
  "11111111-1111-4111-8111-111111111111",
  "33333333-3333-4333-8333-333333333333",
  "44444444-4444-4444-8444-444444444444",
] as const;
const organization: OrganizationDto = { id: ids[0], name: "Solo" };
const project = (id: string, name: string): ProjectDto => ({
  id,
  name,
  organization,
  capabilities: ["project.read"],
});
const listed = [project(ids[0], "Alpha"), project(ids[1], "Beta"), project(ids[2], "Gamma")];

test("the Chat of a project is the Requests area with the chat view", () => {
  expect(chatLocator(ids[1])).toEqual({ project: ids[1], area: "requests", view: ["chat"] });
});

test("an address that names a project, or is malformed, is respected", () => {
  expect(landing({ project: ids[2], area: "work" }, listed, ids[1])).toBeUndefined();
  expect(landing(parseLocator("?project=nope"), listed, ids[1])).toBeUndefined();
});

test("an empty address opens the Chat of the last project when it is still listed", () => {
  expect(landing({}, listed, ids[1])).toEqual(chatLocator(ids[1]));
});

test("an unlisted or missing last project falls back to the first of the list", () => {
  expect(landing({}, listed, "55555555-5555-4555-8555-555555555555")).toEqual(chatLocator(ids[0]));
  expect(landing({}, listed)).toEqual(chatLocator(ids[0]));
  // Only the server's list counts: a last project that was removed is not opened.
  expect(landing({}, listed.slice(1), ids[0])).toEqual(chatLocator(ids[1]));
});

test("no project gives no landing, so the first-run screen shows", () => {
  expect(landing({}, [], ids[0])).toBeUndefined();
});

test("the landing address is canonical and resolves to the project", () => {
  const target = landing({}, listed, ids[2]);
  expect(target).toBeDefined();
  if (!target) return;
  expect(resolveLocator(parseLocator(formatLocator(target)), listed)).toEqual({
    state: "project",
    project: listed[2],
  });
});

function storage(stored: Record<string, string> = {}, broken = false) {
  const store = new Map(Object.entries(stored));
  const fail = () => {
    throw new DOMException("blocked", "SecurityError");
  };
  vi.stubGlobal("localStorage", {
    getItem: broken ? fail : (key: string) => store.get(key) ?? null,
    setItem: broken ? fail : (key: string, value: string) => store.set(key, value),
  });
  return store;
}

test("the last project is a bare id kept per person on this device", () => {
  const store = storage();
  expect(savedLastProject(person)).toBeUndefined();
  chooseLastProject(ids[1], person);
  expect([...store]).toEqual([[`crewmunk.lastProject:${person}`, ids[1]]]);
  expect(savedLastProject(person)).toBe(ids[1]);
  expect(savedLastProject("someone-else")).toBeUndefined();
});

test("a blocked storage never breaks the landing", () => {
  storage({}, true);
  expect(() => chooseLastProject(ids[1], person)).not.toThrow();
  expect(savedLastProject(person)).toBeUndefined();
});

const lang = (value: Locale) => vi.stubGlobal("document", { documentElement: { lang: value } });
const firstRun = (organizations: OrganizationDto[], solo = true) =>
  renderToStaticMarkup(
    createElement(ProjectCreationForm, {
      solo,
      entry: "idea",
      firstRun: true,
      organizations,
      disabled: false,
      onCreated: () => {},
      onCancel: () => {},
      onFailure: () => {},
    }),
  );

for (const locale of ["fr", "en"] as const) {
  test(`first run asks one question, with the optional details folded away (${locale})`, () => {
    lang(locale);
    const form = firstRun([organization]);
    expect(form).toContain(`>${t("shell.firstRunTitle")}</h1>`);
    expect(form).toContain(`>${t("solo.createIdea")}</button>`);
    // No second sentence, and nothing to cancel on the only screen there is.
    expect(form).not.toContain(t("solo.newHint"));
    expect(form).not.toContain(`>${t("idea.cancel")}</button>`);
    const details = form.indexOf("<details");
    expect(details).toBeGreaterThan(-1);
    expect(form).toContain(`>${t("shell.optionalDetails")}</summary>`);
    // Name and need are outside the disclosure; audience, first result and criteria are inside.
    for (const key of ["idea.projectName", "idea.need"] as const)
      expect(form.indexOf(t(key))).toBeLessThan(details);
    for (const key of ["idea.audience", "idea.result", "idea.criteriaField"] as const)
      expect(form.indexOf(t(key))).toBeGreaterThan(details);
  });

  test(`first run hides the organization when there is only one choice (${locale})`, () => {
    lang(locale);
    expect(firstRun([organization])).not.toContain(t("idea.organization"));
    const two = [organization, { id: ids[1], name: "Studio" }];
    expect(firstRun(two, false)).toContain(t("idea.organization"));
  });
}
