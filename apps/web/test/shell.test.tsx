import type { GitOrigin, ProjectDto } from "@crewmunk/contracts";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { type Locale, t } from "../src/i18n";
import { ProjectNavigation } from "../src/iris-navigation";
import { type Area, areas } from "../src/locator";
import { GitOriginPanel } from "../src/project-git";
import { ProjectTestSettingsPanel } from "../src/project-test-settings";
import { SettingsAccess } from "../src/settings-access";

const lang = (value: Locale) => vi.stubGlobal("document", { documentElement: { lang: value } });
afterEach(() => vi.unstubAllGlobals());

const id = "11111111-1111-4111-8111-111111111111";
const reader: ProjectDto["capabilities"] = ["project.read"];
const contributor: ProjectDto["capabilities"] = [
  "project.read",
  "project.submit_requests",
  "project.use_workshop",
];
const manager: ProjectDto["capabilities"] = [...contributor, "project.manage_access"];
const project = (capabilities: ProjectDto["capabilities"]): ProjectDto => ({
  id,
  name: "Projet",
  organization: { id, name: "Organisation" },
  capabilities,
});
const navigation = (capabilities: ProjectDto["capabilities"], area: Area = "requests") => (
  <ProjectNavigation
    project={project(capabilities)}
    projects={[project(capabilities)]}
    area={area}
    chatOpen={false}
    onArea={() => {}}
    onChat={() => {}}
    onSettings={() => {}}
  />
);
const origin: GitOrigin = {
  repository: "team/product",
  repositoryId: "123",
  visibility: "private",
  branch: "main",
  sha: "a".repeat(40),
  rootEntries: ["package.json"],
  scripts: [{ name: "test", command: "vitest" }],
  manifest: "read",
  truncated: true,
};
const texts = (element: ReactElement) =>
  [...renderToStaticMarkup(element).matchAll(/>([^<]+)</g)]
    .map(([, text]) => text.replaceAll("&#x27;", "'").replaceAll("&amp;", "&").trim())
    .filter((text) => /\p{L}/u.test(text));

test("the rail renders every area and the entries each capability set allows", () => {
  for (const locale of ["en", "fr", "en-XA"] as const) {
    lang(locale);
    for (const capabilities of [reader, contributor, manager]) {
      const html = renderToStaticMarkup(navigation(capabilities, "usage"));
      // D46 L8: Apps, Channels and Vault are not in the rail (their addresses still read).
      for (const area of areas.filter((area) => !["apps", "channels", "vault"].includes(area))) {
        expect(html).toContain(`href="?project=${id}&amp;area=${area}"`);
        expect(html).toContain(t(`nav.${area}`).replaceAll("&", "&amp;"));
      }
      // One current entry, the open area; Chat is an entry of its own, so it is not current here.
      expect(html.match(/aria-current="page"/g)).toHaveLength(1);
      expect(html).toMatch(/id="nav-area-usage"[^>]*aria-current="page"/);
      expect(html.includes(`>${t("nav.chat")}<`), `${locale} chat`).toBe(true);
      // The Team link and the settings toggles moved into the Settings layer.
      expect(html).not.toContain('id="nav-team"');
      expect(html).not.toContain('id="nav-test-settings"');
    }
  }
});

test("the Review entry says how many decisions wait on the reader, and nothing when none or unknown", () => {
  for (const locale of ["en", "fr"] as const) {
    lang(locale);
    const render = (needsYou?: number) =>
      renderToStaticMarkup(
        <ProjectNavigation
          project={project(reader)}
          projects={[project(reader)]}
          area="requests"
          needsYou={needsYou}
          chatOpen={false}
          onArea={() => {}}
          onChat={() => {}}
          onSettings={() => {}}
        />,
      );
    // Inside the link, after a spoken pause: the entry reads "Review, Needs you: 2".
    expect(render(2)).toMatch(
      new RegExp(
        `id="nav-area-review"[^>]*aria-label="${t("nav.reviewNeedsYou", { count: 2 })}"[^>]*>(?:(?!</a>).)*${t("nav.review")}<span class="nav-count">${t("nav.needsYou", { count: 2 })}</span></a>`,
      ),
    );
    for (const none of [0, undefined]) expect(render(none)).not.toContain('class="nav-count"');
  }
});

test("the shell and the settings area leak no untranslated text in the pseudo-locale", () => {
  lang("en-XA");
  // User content and technical values are shown as they are.
  const verbatim = new Set([
    "Projet",
    "team/product",
    "main",
    "package.json",
    "test",
    "vitest",
    origin.sha,
  ]);
  const views = [
    navigation(manager),
    <SettingsAccess key="rights" solo={false} project={project(manager)} />,
    <GitOriginPanel key="origin" origin={origin} />,
    <ProjectTestSettingsPanel
      key="settings"
      open
      onToggle={() => {}}
      projectId={id}
      disabled={false}
      onFailure={() => {}}
    />,
  ];
  for (const view of views)
    for (const text of texts(view))
      if (!verbatim.has(text)) expect(text).toMatch(/^\[.*\]$|^\[.*\] ·$|^· \[.*\]$/);
});

test("the French shell keeps the existing texts", () => {
  lang("fr");
  const html = renderToStaticMarkup(navigation(manager));
  for (const text of [
    "Projets et navigation",
    "Chat",
    "Demandes",
    "Travail",
    "Revue",
    "Usage",
    "Paramètres",
  ])
    expect(html).toContain(text);
  // D46 L8: the maps are tabs of Work, and Apps, Channels and Vault wait out of the rail.
  for (const text of ["Branches", "Architecture", "Coffre", "Canaux", "Bientôt"])
    expect(html).not.toContain(text);
  expect(renderToStaticMarkup(<GitOriginPanel origin={origin} />)).toContain("Dépôt de départ");
});
