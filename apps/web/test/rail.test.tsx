// Restyle lot 2b-2, red first: the main rail (DIRECTION §10, "The rail's lower group", D38, D39
// item 12), the three placeholders and the address Usage moved to.
import type { ProjectDto } from "@crewmunk/contracts";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { ComingSoon } from "../src/coming-soon";
import { type Locale, type MessageKey, t } from "../src/i18n";
import { Brand, ProjectNavigation, Rail, WorkTabs } from "../src/iris-navigation";
import type { Area } from "../src/locator";

const lang = (value: Locale) => vi.stubGlobal("document", { documentElement: { lang: value } });
afterEach(() => vi.unstubAllGlobals());

const id = "11111111-1111-4111-8111-111111111111";
const project = (capabilities: ProjectDto["capabilities"]): ProjectDto => ({
  id,
  name: "Projet",
  organization: { id, name: "Organisation" },
  capabilities,
});
const reader = project(["project.read"]);
const manager = project(["project.read", "project.submit_requests", "project.manage_access"]);
const other = (n: number, name: string): ProjectDto => ({
  ...project(["project.read"]),
  id: `2222222${n}-2222-4222-8222-222222222222`,
  name,
});
const rail = (
  options: {
    area?: Area | null;
    chatOpen?: boolean;
    needsYou?: number;
    solo?: boolean;
    project?: ProjectDto | null;
    projects?: ProjectDto[];
    canCreate?: boolean;
    creationOpen?: boolean;
    creationUnavailable?: boolean;
    /** The handlers the shell gives the rail: open a project, create, and (team) refresh. */
    actions?: boolean;
  } = {},
) =>
  renderToStaticMarkup(
    <ProjectNavigation
      project={options.project === undefined ? manager : options.project}
      projects={options.projects ?? (options.project === null ? [] : [options.project ?? manager])}
      phase={<span className="phase-tag">MVP</span>}
      busy={false}
      canCreate={options.canCreate ?? true}
      creationOpen={options.creationOpen ?? false}
      creationUnavailable={options.creationUnavailable ?? false}
      onProject={options.actions ? () => {} : undefined}
      onCreate={options.actions ? () => {} : undefined}
      onRefresh={options.actions && !options.solo ? () => {} : undefined}
      area={options.area ?? "requests"}
      chatOpen={options.chatOpen ?? false}
      needsYou={options.needsYou}
      solo={options.solo ?? false}
      onArea={() => {}}
      onChat={() => {}}
      onSettings={() => {}}
    />,
  );
/** Each entry of the rail in document order: its id and everything written inside it. */
const entries = (html: string) =>
  [...html.matchAll(/<a [^>]*?id="(nav-[a-z-]+)"[^>]*>(.*?)<\/a>/g)].map(([, name, inner]) => ({
    id: String(name),
    text: String(inner)
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .replaceAll("&amp;", "&")
      .trim(),
  }));
const ids = (html: string) => entries(html).map((entry) => entry.id);
const placeholders = ["apps", "channels", "vault"] as const;

test("the rail keeps work at the top and Settings at the foot, in the order of the mock", () => {
  // D46 L8: Architecture and Branches are tabs of Work, and Apps, Channels and Vault are hidden
  // until they work (their addresses stay readable): six entries, the same in solo.
  const six = [
    "nav-chat",
    "nav-area-requests",
    "nav-area-work",
    "nav-area-review",
    "nav-area-usage",
    "nav-area-settings",
  ];
  expect(ids(rail())).toEqual(six);
  expect(ids(rail({ solo: true }))).toEqual(six);
});

const three = [manager, other(1, "Site vitrine"), other(2, "Application mobile")];

test("the rail is the project list: the open project is expanded in place, the others link to their Chat", () => {
  lang("fr");
  const html = rail({ projects: three, actions: true });
  expect(html).toMatch(/<ul [^>]*aria-labelledby="rail-projects"/);
  expect(html).toMatch(/id="rail-projects"[^>]*>Projets</);
  const at = (needle: string) => html.indexOf(needle);
  // The open project's name, its phase, then its areas, then the next projects of the list.
  const order = [
    at('id="rail-project"'),
    at("phase-tag"),
    at('id="nav-chat"'),
    at('id="nav-area-review"'),
    at("Site vitrine"),
    at("Application mobile"),
  ];
  expect(
    order.every((index) => index > -1),
    order.join(),
  ).toBe(true);
  expect([...order].sort((a, b) => a - b)).toEqual(order);
  expect(html).toMatch(/id="rail-project"[^>]*aria-current="true"/);
  expect(html).toContain(`href="?project=${other(1, "").id}&amp;area=requests&amp;view=chat"`);
  // Only the open project is current among the project links; its area is the "page".
  expect(html.match(/aria-current="true"/g)).toHaveLength(1);
});

test("Refresh sits beside the Projects label in team and is absent in solo", () => {
  lang("fr");
  const team = rail({ projects: three, actions: true });
  expect(team).toMatch(
    /id="rail-projects"[^>]*>Projets<[\s\S]*?<button[^>]*>Actualiser mes accès<\/button>/,
  );
  expect(team.indexOf("Actualiser mes accès")).toBeLessThan(team.indexOf('id="rail-project"'));
  expect(rail({ projects: three, actions: true, solo: true })).not.toContain("Actualiser");
  lang("en");
  expect(rail({ projects: three, actions: true })).toContain(">Refresh my access</button>");
  expect(rail({ projects: three, actions: true })).toContain(">Projects<");
});

test("the last line of the list is + New project, or + Join a project when the person cannot create", () => {
  for (const [locale, create, join] of [
    ["fr", "Nouveau projet", "Rejoindre un projet"],
    ["en", "New project", "Join a project"],
  ] as const) {
    lang(locale);
    const html = rail({ projects: three, actions: true });
    expect(html).toMatch(
      new RegExp(`<button[^>]*id="rail-create"[^>]*>(?:<svg.*?</svg>)?${create}</button>`),
    );
    // After the last project, before the lower group.
    expect(html.indexOf('id="rail-create"')).toBeGreaterThan(html.indexOf("Application mobile"));
    expect(html.indexOf('id="rail-create"')).toBeLessThan(html.indexOf('id="nav-area-usage"'));
    const cannot = rail({ projects: three, actions: true, canCreate: false });
    expect(cannot).toContain(`${join}</button>`);
    expect(cannot).not.toContain(`${create}</button>`);
    // Solo has nobody to join: without creation there is no entry at all.
    const solo = rail({ projects: three, actions: true, canCreate: false, solo: true });
    expect(solo).not.toContain('id="rail-create"');
  }
});

test("the creation entry is current while its page is open", () => {
  expect(rail({ projects: three, actions: true, creationOpen: true })).toMatch(
    /id="rail-create"[^>]*aria-current="page"/,
  );
  expect(rail({ projects: three, actions: true })).not.toMatch(/id="rail-create"[^>]*aria-current/);
});

test("with no open project the rail shows the list and the entry, no area and no lower group", () => {
  lang("fr");
  const html = rail({ project: null, projects: three.slice(1), actions: true });
  expect(ids(html)).toEqual([]);
  expect(html).not.toContain('id="rail-project"');
  expect(html).toContain("Site vitrine");
  expect(html).toContain('id="rail-create"');
  expect(rail({ project: null, projects: [], actions: true })).toContain(
    "Aucun projet accessible pour le moment.",
  );
  expect(rail({ project: null, projects: [], actions: true, solo: true })).toContain(
    "Aucun projet pour le moment.",
  );
});

test("a refused creation is said under the list, in the words of the mode", () => {
  lang("fr");
  expect(rail({ actions: true, creationUnavailable: true })).toContain(
    t("tools.creationUnavailable"),
  );
  expect(rail({ actions: true, creationUnavailable: true, solo: true })).toContain(
    t("solo.creationUnavailable"),
  );
});

test("each entry carries its icon and name in English and French", () => {
  const names = [
    ["nav-chat", "nav.chat"],
    ["nav-area-requests", "nav.requests"],
    ["nav-area-work", "nav.work"],
    ["nav-area-review", "nav.review"],
    ["nav-area-usage", "nav.usage"],
    ["nav-area-settings", "nav.settings"],
  ] as const;
  for (const locale of ["en", "fr"] as const) {
    lang(locale);
    const found = entries(rail({ solo: true }));
    for (const [entry, key] of names)
      expect(found.find((item) => item.id === entry)?.text, `${locale} ${entry}`).toContain(
        t(key as MessageKey).replaceAll("&amp;", "&"),
      );
  }
  lang("en");
  const html = rail();
  // One Lucide icon per entry and one for the open project, hidden from assistive technology (§8).
  expect(html.match(/class="lucide [^"]*iris-icon"/g)).toHaveLength(7);
  expect(t("nav.settings")).toBe("Settings");
  expect(t("nav.work")).toBe("Work");
});

test("the lower group follows the top group and is set apart by space only", () => {
  const html = rail();
  // The first entry of the lower group is the one the stylesheet pushes down; no rule, no label.
  expect(html.match(/class="rail-low"/g)).toHaveLength(1);
  expect(html).toMatch(
    /<a [^>]*id="nav-area-usage"[^>]*class="rail-low"|class="rail-low"[^>]*id="nav-area-usage"/,
  );
  expect(html).not.toContain("<hr");
  expect(html).not.toContain("<h2");
  expect(html).not.toContain("<h3");
});

test("Apps, Channels and Vault are not in the rail, and nothing says Coming", () => {
  for (const locale of ["en", "fr"] as const) {
    lang(locale);
    const html = rail();
    for (const hidden of placeholders) {
      expect(html, `${locale} ${hidden}`).not.toContain(`id="nav-area-${hidden}"`);
      expect(html).not.toContain(`area=${hidden}`);
      expect(html).not.toContain(t(`nav.${hidden}`));
    }
    expect(html).not.toContain("nav-soon");
    expect(html).not.toContain(locale === "en" ? "Coming" : "Bientôt");
  }
});

test("Architecture and Branches are no entries of the rail either", () => {
  const html = rail();
  expect(html).not.toContain("nav-architecture");
  expect(html).not.toContain("nav-branches");
  expect(html).not.toContain("view=architecture");
  expect(html).not.toContain("view=branches");
});

const tabs = (
  options: { solo?: boolean; map?: "architecture" | "branches" | null; request?: string } = {},
) =>
  renderToStaticMarkup(
    <WorkTabs
      project={id}
      solo={options.solo ?? false}
      map={options.map ?? null}
      request={options.request}
      onBoard={() => {}}
      onMap={() => {}}
    />,
  );

test("the Work tabs are links in a navigation: Board, Branches, Architecture, and in solo no Branches", () => {
  lang("fr");
  const team = tabs();
  expect(team).toMatch(/^<nav class="work-tabs" aria-label="Vues du travail">/);
  expect([...team.matchAll(/<a [^>]*>([^<]*)<\/a>/g)].map(([, name]) => name)).toEqual([
    "Tableau",
    "Branches",
    "Architecture",
  ]);
  expect(team).toContain(`href="?project=${id}&amp;area=work"`);
  expect(team).toContain(`href="?project=${id}&amp;area=work&amp;view=branches"`);
  expect(team).toContain(`href="?project=${id}&amp;area=work&amp;view=architecture"`);
  expect(
    [...tabs({ solo: true }).matchAll(/<a [^>]*>([^<]*)<\/a>/g)].map(([, name]) => name),
  ).toEqual(["Tableau", "Architecture"]);
  lang("en");
  expect(tabs()).toContain(">Board</a>");
  expect(tabs()).toContain('aria-label="Work views"');
});

test("one Work tab is current, the open map or the board, and the open request stays in each address", () => {
  const current = (html: string) =>
    html.match(/id="work-tab-([a-z]+)"[^>]*aria-current="page"/)?.[1];
  expect(current(tabs())).toBe("board");
  expect(current(tabs({ map: "branches" }))).toBe("branches");
  expect(current(tabs({ map: "architecture" }))).toBe("architecture");
  for (const map of [null, "branches", "architecture"] as const)
    expect(tabs({ map }).match(/aria-current="page"/g)).toHaveLength(1);
  const request = "33333333-3333-4333-8333-333333333333";
  expect(tabs({ request })).toContain(`area=work&amp;request=${request}"`);
  expect(tabs({ request })).toContain(`area=work&amp;view=branches&amp;request=${request}"`);
});

test("with no open project the rail still reaches Settings, for the language and the theme", () => {
  lang("fr");
  // D46 L8: first run and a team without any project have no other way to the preferences.
  const html = rail({ project: null, projects: [], actions: true });
  // A button: there is no address for it, the language and the theme are the person's own.
  expect(html).toMatch(/<button[^>]*id="nav-area-settings"[^>]*>(?:<svg.*?<\/svg>)?Paramètres</);
  // Usage reads a project: it stays out until one is open.
  expect(html).not.toContain('id="nav-area-usage"');
});

test("Usage sits in the rail with its own address, outside Settings", () => {
  const html = rail();
  expect(html).toContain(`href="?project=${id}&amp;area=usage"`);
  expect(html).not.toContain("view=usage");
  expect(rail({ area: "usage" })).toMatch(/id="nav-area-usage"[^>]*aria-current="page"/);
});

test("one entry is current: the open area, Chat or the open map", () => {
  const current = (html: string) => html.match(/id="(nav-[a-z-]+)"[^>]*aria-current="page"/)?.[1];
  expect(current(rail({ area: "requests" }))).toBe("nav-area-requests");
  expect(current(rail({ area: "requests", chatOpen: true }))).toBe("nav-chat");
  expect(current(rail({ area: "work" }))).toBe("nav-area-work");
  for (const area of ["review", "usage", "settings"] as const)
    expect(current(rail({ area })), area).toBe(`nav-area-${area}`);
  // The maps are tabs of Work: the rail's Work entry stays current on them (area "work").
  expect(rail({ chatOpen: true }).match(/aria-current="page"/g)).toHaveLength(1);
});

test("the Review count stays on its entry", () => {
  lang("en");
  const html = rail({ needsYou: 2 });
  expect(html).toMatch(/id="nav-area-review"[^>]*aria-label="Review, Needs you: 2"/);
  expect(html.match(/class="nav-count"/g)).toHaveLength(1);
  expect(rail({ needsYou: 0 })).not.toContain("nav-count");
});

test("every entry is a link to an address, so a modified click keeps the browser's behaviour", () => {
  const html = rail();
  expect(html).not.toContain("<button");
  for (const href of [
    `?project=${id}&amp;area=requests&amp;view=chat`,
    `?project=${id}&amp;area=requests`,
    `?project=${id}&amp;area=work`,
    `?project=${id}&amp;area=review`,
    `?project=${id}&amp;area=usage`,
    `?project=${id}&amp;area=settings`,
  ])
    expect(html, href).toContain(`href="${href}"`);
});

test("a reader sees the same rail: only the content behind it is gated", () => {
  expect(ids(rail({ project: reader }))).toEqual(ids(rail()));
});

const screen = (kind: (typeof placeholders)[number]) =>
  renderToStaticMarkup(<ComingSoon kind={kind} />);
const actionable = /<(?:button|a|input|select|textarea|form)\b/;

test("Apps, Channels and Vault are placeholders: words only, no control that does anything", () => {
  for (const locale of ["en", "fr"] as const) {
    lang(locale);
    for (const kind of placeholders) {
      const html = screen(kind);
      expect(html, `${locale} ${kind}`).not.toMatch(actionable);
      expect(html).not.toContain("onclick");
      expect(html).toContain(t(`coming.${kind}.title`));
      expect(html).toContain(t(`coming.${kind}.lede`));
      expect(html).toContain(t(`coming.${kind}.tag`));
      // The rules that will hold, as plain sentences.
      expect(html.match(/<li>/g)?.length).toBeGreaterThanOrEqual(1);
      expect(html).toMatch(/<h2 [^>]*id="coming-title"[^>]*tabindex="-1"/);
    }
  }
});

test("the placeholders say what DIRECTION §10 says, in both languages", () => {
  lang("en");
  expect(t("coming.apps.lede")).toBe("Apps arrive after the E9 pilot, so this is off for now.");
  expect(screen("apps")).toContain(
    "Until then Iris works only on this project and on GitHub; nothing reaches outside tools.",
  );
  expect(screen("channels")).toContain(
    "Telegram first; no decisions from a channel; titles and status only.",
  );
  expect(screen("vault")).toContain(
    "Write-only: a secret is never shown again after saving. You can only replace or delete it.",
  );
  expect(screen("vault")).toContain("Managed by people who can manage the project.");
  expect(t("coming.apps.tag")).toBe("Coming · after the E9 pilot");
  expect(t("coming.channels.tag")).toBe("Coming · M3");
  expect(t("coming.vault.tag")).toBe("Coming · after the E9 pilot");
  lang("fr");
  for (const kind of placeholders) expect(screen(kind)).not.toContain("Until then");
});

test("the placeholders leak no untranslated text in the pseudo-locale", () => {
  lang("en-XA");
  const pieces = (element: ReactElement) =>
    [...renderToStaticMarkup(element).matchAll(/>([^<]+)</g)]
      .map(([, text]) => String(text).replaceAll("&#x27;", "'").trim())
      .filter((text) => /\p{L}/u.test(text));
  for (const kind of placeholders)
    for (const text of pieces(<ComingSoon kind={kind} />)) expect(text).toMatch(/^\[.*\]$/);
});

// D46 L9, red first: under 760 px the rail is a project button over a row of tabs, and the button
// opens the project list full screen. The markup is the same at every width (plain CSS decides),
// and the page renders with the sheet closed.
const narrowRail = (current: ProjectDto | null) =>
  renderToStaticMarkup(
    <Rail head={<Brand className="rail-brand" />} project={current}>
      <p>content</p>
    </Rail>,
  );
const toggleTag = (html: string) => /<button[^>]*class="rail-toggle"[^>]*>/.exec(html)?.[0] ?? "";

test("the rail carries a project button, closed, named after the open project", () => {
  const html = narrowRail(manager);
  const tag = toggleTag(html);
  expect(tag).toContain('type="button"');
  expect(tag).toContain('aria-expanded="false"');
  expect(html).toMatch(/<button[^>]*class="rail-toggle"[^>]*>.*Projet.*<\/button>/s);
  // The button follows the brand and precedes whatever the rail holds.
  expect(html.indexOf('class="rail-brand"')).toBeLessThan(html.indexOf('class="rail-toggle"'));
  expect(html.indexOf('class="rail-toggle"')).toBeLessThan(html.indexOf("<p>content</p>"));
  // The sheet is closed: no `is-open` state on the rail.
  expect(html).not.toContain("is-open");
});

test("the button controls the sheet and is named for what it opens", () => {
  const html = narrowRail(manager);
  expect(toggleTag(html)).toContain('aria-controls="rail-sheet"');
  expect(html).toContain('id="rail-sheet"');
  expect(toggleTag(html)).toContain(`aria-label="${t("rail.toggle", { name: manager.name })}"`);
  // With no project the visible word already says it.
  expect(toggleTag(narrowRail(null))).not.toContain("aria-label");
});

test("with no project open the button says Projects", () => {
  expect(narrowRail(null)).toMatch(
    new RegExp(`<button[^>]*class="rail-toggle"[^>]*>.*${t("rail.projects")}.*</button>`, "s"),
  );
});
