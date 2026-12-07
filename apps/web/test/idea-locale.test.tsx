import type { ProjectDto } from "@crewmunk/contracts";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { type Locale, t } from "../src/i18n";
import { IdeaBriefPanel, ProjectCreationForm } from "../src/project-idea";

const lang = (value: Locale) => vi.stubGlobal("document", { documentElement: { lang: value } });
afterEach(() => vi.unstubAllGlobals());
const texts = (element: ReactElement) =>
  [...renderToStaticMarkup(element).matchAll(/>([^<]+)</g)]
    .map(([, text]) => text.replaceAll("&#x27;", "'").replaceAll("&amp;", "&").trim())
    .filter((text) => /\p{L}/u.test(text));

const id = "11111111-1111-4111-8111-111111111111";
const project: ProjectDto = {
  id,
  name: "Projet",
  organization: { id, name: "Organisation" },
  capabilities: ["project.read", "project.submit_requests"],
};
// Only the need is filled, so the panel lists what the first request still lacks.
const brief = {
  revision: 2,
  content: { objective: "Besoin public", audience: "", result: "", criteria: [] },
  firstRequestId: null,
};
const panel = (
  <IdeaBriefPanel
    project={project}
    brief={brief}
    disabled={false}
    readBrief={async () => ({ brief })}
    onBrief={() => {}}
    onOpenRequest={() => {}}
    onFailure={() => {}}
  />
);
const creation = (
  <ProjectCreationForm
    entry="idea"
    organizations={[project.organization]}
    disabled={false}
    onCreated={() => {}}
    onCancel={() => {}}
    onFailure={() => {}}
  />
);

test("the idea brief and project creation leak no untranslated text in the pseudo-locale", () => {
  lang("en-XA");
  const verbatim = new Set(["Besoin public", "Organisation"]);
  const leaks = [panel, creation]
    .flatMap((element) => texts(element))
    .filter((text) => !verbatim.has(text) && !/^\[.*\]$/.test(text));
  expect(leaks).toEqual([]);
});

test("the missing brief items are listed in the reader's language", () => {
  for (const locale of ["en", "fr"] as const) {
    lang(locale);
    const missing = ["audience", "result", "criteria"] as const;
    expect(renderToStaticMarkup(panel)).toContain(
      t("idea.missing", { missing: missing.map((key) => t(`idea.missing.${key}`)).join(", ") }),
    );
  }
  lang("fr");
  const html = renderToStaticMarkup(panel);
  expect(html).toContain(
    "Pour préparer la première demande, précisez le public visé, le premier résultat attendu, au moins un critère de réussite.",
  );
  expect(html).toContain("Révision 2");
  expect(renderToStaticMarkup(creation)).toContain("Créer le projet et partager le cadrage");
});
