import type { ProjectDto } from "@crewmunk/contracts";
import { expect, test } from "vitest";
import { catalogue } from "../src/i18n";
import { type Locator, areas, formatLocator, parseLocator, resolveLocator } from "../src/locator";

const id = "11111111-1111-4111-8111-111111111111";
const other = "22222222-2222-4222-8222-222222222222";
const project = (capabilities: ProjectDto["capabilities"]): ProjectDto => ({
  id,
  name: "Projet",
  organization: { id: other, name: "Organisation" },
  capabilities,
});

const canonical: Locator[] = [
  {},
  { project: id, area: "requests" },
  { project: id, area: "requests", view: ["workshop"] },
  { project: id, area: "requests", view: ["workshop"], request: other },
  { project: id, area: "requests", request: other },
  // S6: Work opens on the work board; the request open there follows the reader.
  { project: id, area: "work" },
  { project: id, area: "work", request: other },
  { project: id, area: "work", view: ["branches"] },
  { project: id, area: "work", view: ["architecture"], detail: "back" },
  { project: id, area: "review", request: other },
  { project: id, area: "settings", view: ["access"] },
  { project: id, area: "settings", view: ["tests"] },
  // Restyle lot 2b-2: Usage and the placeholders are rail entries of their own, outside Settings.
  { project: id, area: "usage" },
  { project: id, area: "apps" },
  { project: id, area: "channels" },
  { project: id, area: "vault" },
  { project: id, area: "settings" },
];

test("the locator round-trips through the query string", () => {
  for (const locator of canonical) {
    const search = formatLocator(locator);
    expect(parseLocator(search), search).toEqual(locator);
    expect(formatLocator(parseLocator(search) ?? {})).toBe(search);
  }
  expect(formatLocator({ project: id, area: "requests", view: ["workshop"], request: other })).toBe(
    `?project=${id}&area=requests&view=workshop&request=${other}`,
  );
  // A project without an area opens the default area (P4-D6).
  expect(parseLocator(`?project=${id}`)).toEqual({ project: id, area: "requests" });
});

test("S6 · links to the former board still open: Requests keeps the request, Work its board", () => {
  // Before S6, opening a request pushed `area=requests&view=board&request=<id>`.
  expect(parseLocator(`?project=${id}&area=requests&view=board&request=${other}`)).toEqual({
    project: id,
    area: "requests",
    request: other,
  });
  expect(parseLocator(`?project=${id}&view=board&request=${other}`)).toEqual({
    project: id,
    area: "requests",
    request: other,
  });
  expect(parseLocator(`?project=${id}&area=requests&view=board+workshop`)).toEqual({
    project: id,
    area: "requests",
    view: ["workshop"],
  });
  // P4 plan §2 spells the work board `area=work&view=board`; Work without a view is that board.
  expect(parseLocator(`?project=${id}&area=work&view=board&request=${other}`)).toEqual({
    project: id,
    area: "work",
    request: other,
  });
});

test("non-UUIDs, unknown areas or views and stray parameters are malformed", () => {
  for (const search of [
    "?project=1",
    "?project=AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA",
    `?project=${id}x`,
    "?area=requests",
    `?project=${id}&area=projects`,
    `?project=${id}&area=Demandes`,
    `?project=${id}&area=requests&view=branches`,
    `?project=${id}&area=work&view=branches+architecture`,
    `?project=${id}&area=requests&view=workshop+workshop`,
    `?project=${id}&area=requests&view=workshop+board`,
    `?project=${id}&area=review&view=board`,
    `?project=${id}&area=settings&request=${other}`,
    `?project=${id}&area=usage&request=${other}`,
    `?project=${id}&area=apps&request=${other}`,
    `?project=${id}&area=usage&view=tests`,
    `?project=${id}&area=vault&view=usage`,
    `?project=${id}&area=requests&request=42`,
    `?project=${id}&area=work&view=branches&detail=back`,
    `?project=${id}&area=work&view=architecture&detail=frontend`,
    `?project=${id}&project=${other}`,
    `?project=${id}&lang=fr`,
  ])
    expect(parseLocator(search), search).toBeNull();
});

test("malformed, unknown, forbidden and not permitted locators give the same output", () => {
  const listed = [project(["project.read"])];
  const unavailable = [
    resolveLocator(parseLocator("?project=1"), listed),
    // Unknown and forbidden ids are both absent from the accessible list.
    resolveLocator(parseLocator(`?project=${other}`), listed),
    resolveLocator(parseLocator(`?project=${id}`), []),
    // The workshop needs its capability.
    resolveLocator(parseLocator(`?project=${id}&area=requests&view=workshop`), listed),
  ];
  for (const scope of unavailable) expect(scope).toEqual({ state: "unavailable" });
  expect(resolveLocator(parseLocator(""), listed)).toEqual({ state: "none" });
  expect(
    resolveLocator(parseLocator(`?project=${id}&area=requests&view=workshop`), [
      project(["project.read", "project.use_workshop"]),
    ]).state,
  ).toBe("project");
});

test("the address carries neither a locale nor a label", () => {
  const labels = (["en", "fr", "en-XA"] as const).flatMap((locale) =>
    areas.map((area) => String(catalogue(locale)[`nav.${area}`])),
  );
  for (const locator of canonical) {
    const search = formatLocator(locator);
    const values = [...new URLSearchParams(search).values()].flatMap((value) => value.split(" "));
    for (const value of values) expect(value, search).toMatch(/^[a-z]+$|^[0-9a-f-]{36}$/);
    for (const label of labels) expect(values, search).not.toContain(label);
    expect(search).not.toMatch(/\b(?:fr|en|lang|locale)\b/);
  }
});

test("2b-2 · the old Usage address keeps opening Usage", () => {
  // Before the rail entry, Usage was reached by `?area=settings&view=usage` (lot Usage, D38).
  const old = `?project=${id}&area=settings&view=usage`;
  expect(parseLocator(old)).toEqual({ project: id, area: "usage" });
  // The alias lands on the address the rail now writes, so the next history entry is canonical.
  expect(formatLocator(parseLocator(old) ?? {})).toBe(`?project=${id}&area=usage`);
  expect(resolveLocator(parseLocator(old), [project(["project.read"])]).state).toBe("project");
  // The other Settings views keep their meaning.
  expect(parseLocator(`?project=${id}&area=settings&view=tests`)).toEqual({
    project: id,
    area: "settings",
    view: ["tests"],
  });
  expect(parseLocator(`?project=${id}&area=settings&view=access`)).toEqual({
    project: id,
    area: "settings",
    view: ["access"],
  });
});

test("2b-2 · every rail area has a label in both languages", () => {
  expect([...areas]).toEqual([
    "requests",
    "work",
    "review",
    "scheduled",
    "usage",
    "apps",
    "channels",
    "vault",
    "settings",
  ]);
  for (const locale of ["en", "fr"] as const)
    for (const area of areas)
      expect(String(catalogue(locale)[`nav.${area}`]).length).toBeGreaterThan(2);
});
