// After pnpm build, run node --test quality/e7/four-areas.test.mjs.
// S8_CAPTURES=1 also writes the top-bar captures to implementation/evidence/p4-final/captures.
// P4 S8: the four areas, the language and theme switches, and the Review journey in en and fr.
// The production build is served from apps/web/dist and every /api call is answered in the page
// by synthetic DTOs; no server or container runs. Every write is recorded, never sent.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { chromium, expect } from "@playwright/test";
import { config, detail, plan, projectId, time } from "../../apps/web/test/workflow-fixtures.ts";
import { projectHeading, projectLink, projectLinks, railNavigation } from "../e2e/project-rail.mjs";

const web = "https://crewmunk.four-areas.test";
const dist = fileURLToPath(new URL("../../apps/web/dist/", import.meta.url));
// The dark page colour is read from the stylesheet (the first :root is the dark palette), so a
// palette change cannot leave this suite stale.
const darkPage = await (async () => {
  const css = await readFile(new URL("../../apps/web/src/style.css", import.meta.url), "utf8");
  const hex = /:root \{[^}]*?--page: (#[0-9a-f]{6});/s.exec(css)?.[1];
  assert.ok(hex, "the dark --page token");
  const [r, g, b] = [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));
  return { hex, rgb: `rgb(${r}, ${g}, ${b})` };
})();
const e3 = `/api/e3/projects/${projectId}`;
const e6 = `/api/e6/projects/${projectId}`;
// ASCII names, so any French-looking character in English text is a translation leak.
const person = (id, name) => ({ id, name, email: `${id}@example.test` });
const reviewer = person("reviewer-a", "Reviewer A");
const author = person("author-b", "Author B");
const viewer = person("viewer-c", "Viewer C");
const reviewerRights = [
  "project.read",
  "project.submit_requests",
  "project.use_workshop",
  "project.review_plans",
  "project.manage_access",
];
const project = (capabilities) => ({
  id: projectId,
  name: "Gallery project",
  organization: { id: "77777777-7777-4777-8777-777777777777", name: "Studio org" },
  capabilities,
});
const basis = "4f1c9a7e2b".padEnd(64, "0");
const request = (eligibility) => ({
  ...detail,
  title: "Browse the selection on a phone",
  author,
  revision: 2,
  version: 4,
  state: "awaiting_decision",
  plan: { revision: 3, sha256: basis, author, payload: plan },
  decisionRule: {
    revision: 2,
    rule: {
      mode: "two_distinct",
      reviewerIds: [reviewer.id, author.id],
      businessReviewerIds: [],
      technicalReviewerIds: [],
      independent: true,
    },
  },
  approvalBasisHash: basis,
  decisions: [
    {
      id: "b2000000-0000-4000-8000-000000000000",
      actor: author,
      choice: "approve",
      comment: "Two tasks are fine.",
      basisHash: basis,
      createdAt: time,
      invalidated: false,
    },
  ],
  currentDecisionEligibility: eligibility,
  decision: { status: "pending", waitingOn: "reviewers", resolutionOwnerId: null },
  eligibility: { canAmend: false, canManage: false, canAdmit: false, blockedReasons: [] },
});
const summary = (row) =>
  Object.fromEntries(
    [
      "id",
      "title",
      "author",
      "revision",
      "version",
      "state",
      "channel",
      "risk",
      "priority",
      "target",
      "updatedAt",
    ].map((key) => [key, row[key]]),
  );

/** Every GET the four areas read, for one reader and one decision eligibility. */
function answers(identity, rights, eligibility) {
  const current = request(eligibility);
  return {
    "GET /api/e1/session": { user: identity, expiresAt: "2026-12-27T00:00:00.000Z" },
    "GET /api/e1/projects": { projects: [project(rights)] },
    [`GET /api/e1/projects/${projectId}`]: { project: project(rights) },
    [`GET ${e3}/config`]: { ...config, capabilities: { ...config.capabilities, current: rights } },
    [`GET ${e3}/roles`]: {
      assignments: [
        { user: reviewer, roles: [], capabilities: reviewerRights },
        { user: author, roles: [], capabilities: reviewerRights.slice(0, 4) },
        { user: viewer, roles: [], capabilities: ["project.read"] },
      ],
    },
    [`GET ${e3}/requests`]: { requests: [summary(current)] },
    [`GET ${e3}/requests/${current.id}`]: { request: current },
    // TASK-KANBAN K2: Work reads its task board; this plan awaits a decision, so no card yet.
    [`GET ${e3}/task-board`]: { tasks: [] },
    [`GET ${e6}/config`]: { enabled: true },
    [`GET /api/e1/projects/${projectId}/members`]: {
      members: [
        { user: reviewer, capabilities: reviewerRights },
        { user: author, capabilities: reviewerRights.slice(0, 4) },
      ],
    },
    "GET /api/e3/idea/organizations": { organizations: [] },
    [`GET /api/e2/projects/${projectId}/conversations`]: { conversations: [] },
    [`GET ${e3}/idea`]: { brief: null },
    [`GET /api/e1/projects/${projectId}/capability-grants`]: {
      capabilities: ["project.submit_requests", "project.review_plans", "project.manage_access"],
      members: [
        { userId: reviewer.id, version: "3", capabilities: reviewerRights, editable: false },
        {
          userId: author.id,
          version: "2",
          capabilities: reviewerRights.slice(0, 4),
          editable: true,
        },
      ],
    },
    [`GET /api/e1/projects/${projectId}/access-audit`]: { events: [] },
    [`GET /api/e1/projects/${projectId}/branch-map`]: { repositories: [] },
  };
}
const eligible = { canDecide: true, reason: null };
const readers = {
  reviewer: answers(reviewer, reviewerRights, eligible),
  viewer: answers(viewer, ["project.read"], { canDecide: false, reason: "MISSING_CAPABILITY" }),
};
const base = `${web}/?project=${projectId}`;
const areas = {
  // S6: Requests is the request list and Work opens on its work board.
  requests: `${base}&area=requests`,
  review: `${base}&area=review&request=${detail.id}`,
  work: `${base}&area=work`,
  branches: `${base}&area=work&view=branches`,
  settings: `${base}&area=settings`,
};
const labels = {
  en: {
    decision: "Plan decision",
    approve: "Approve the plan",
    comment: "Decision comment",
    addComment: "Add a comment",
    revoked: "Access to the project was removed.",
  },
  fr: {
    decision: "Décision sur le plan",
    approve: "Approuver le plan",
    comment: "Commentaire de décision",
    addComment: "Ajouter un commentaire",
    theme: "Thème",
    revoked: "L’accès au projet a été retiré.",
  },
};
const browserLocale = { en: "en-US", fr: "fr-FR", "en-XA": "en-US" };

/**
 * Opens `url` for one reader in a fresh browser. `stored` seeds localStorage before any script;
 * `holdScripts` keeps the app bundle from loading, so only index.html can have run.
 */
async function open(context, url, options = {}) {
  const {
    who = "reviewer",
    locale = "fr",
    colorScheme = "light",
    viewport = { width: 1440, height: 900 },
    stored = {},
    overrides = {},
    holdScripts = false,
    browser: shared,
    dist: root = dist,
  } = options;
  const browser = shared ?? (await chromium.launch({ channel: "chrome", headless: true }));
  if (!shared) context.after(() => browser.close());
  const browserContext = await browser.newContext({
    locale: browserLocale[locale],
    colorScheme,
    reducedMotion: "reduce",
    viewport,
  });
  const page = await browserContext.newPage();
  page.setDefaultTimeout(8000);
  const html = await readFile(join(root, "index.html"), "utf8");
  page.served = html;
  await page.route("**/*", async (route) => {
    const address = new URL(route.request().url());
    if (
      address.origin !== web ||
      !/^\/(?:assets\/[\w.-]+\.(?:css|js|webp|svg))?$/.test(address.pathname)
    )
      return route.abort();
    if (address.pathname === "/") return route.fulfill({ body: html, contentType: "text/html" });
    if (holdScripts && address.pathname.endsWith(".js")) return; // never answered
    return route.fulfill({ path: join(root, address.pathname.slice(1)) });
  });
  await page.addInitScript(
    ({ responses, stored }) => {
      // Seeded once per browser context, so a reload keeps what the page itself saved.
      if (!sessionStorage.getItem("fixture-seeded")) {
        for (const [key, value] of Object.entries(stored)) localStorage.setItem(key, value);
        sessionStorage.setItem("fixture-seeded", "1");
      }
      const state = { writes: [], holdWrites: false, held: [], responses };
      window.fixture = state;
      window.EventSource = class extends EventTarget {
        readyState = 0;
        constructor(url) {
          super();
          state.revoke = () => this.dispatchEvent(new Event("revoked"));
          state.streamUrl = url;
        }
        close() {}
      };
      window.fetch = async (url, init) => {
        const method = init?.method ?? "GET";
        if (method !== "GET") {
          state.writes.push(`${method} ${url}`);
          if (state.holdWrites)
            return new Promise((_, reject) =>
              state.held.push(() => reject(new TypeError("Fixture lost the HTTP response"))),
            );
        }
        if (!navigator.onLine) throw new TypeError("Fixture transport is offline");
        if (url === "/api/e1/session" && localStorage.getItem("fixture.holdSession"))
          return new Promise(() => {});
        const body = state.responses[`${method} ${url}`];
        if (url === "/api/e1/session" && body === undefined)
          return Response.json(
            { error: { code: "UNAUTHENTICATED", message: "Session absente." } },
            { status: 401 },
          );
        return Response.json(body ?? null, { status: body ? 200 : 404 });
      };
    },
    { responses: { ...readers[who], ...overrides }, stored },
  );
  if (holdScripts) await page.goto(url, { waitUntil: "commit" });
  else await page.goto(url);
  return page;
}
const writes = (page) => page.evaluate(() => window.fixture.writes);
const languageSwitch = (page) => page.getByRole("combobox", { name: /^(?:Language|Langue)$/ });
const themeSwitch = (page) =>
  page.getByRole("banner").getByRole("combobox", { name: /^(?:Theme|Thème)$/ });
// D46 L5: the window title is "area · project — Crewmunk".
const settingsTitles = {
  en: "Settings · Gallery project — Crewmunk",
  fr: "Paramètres · Gallery project — Crewmunk",
};

/** What a reader can do and hears, without the words: compared between en and fr. */
async function decisionFacts(page) {
  return page.evaluate(() => {
    // The plan decision card; it is gone once access is revoked.
    const region = document.querySelector(".outcome-pill")?.closest("section");
    const texts = (selector) =>
      [...document.querySelectorAll(selector)]
        .map((element) => element.textContent.trim())
        .filter(Boolean);
    return {
      outcome: region?.querySelector(".outcome-pill")?.dataset.outcome ?? null,
      // The card's decisions (approve, reject) by value; any other control by state only.
      actions: [...(region?.querySelectorAll("button") ?? [])].map(
        (button) =>
          `${button.closest(".decision-actions") ? button.value : "control"}:${
            button.disabled || button.getAttribute("aria-disabled") === "true"
              ? "locked"
              : "enabled"
          }`,
      ),
      decisions: [...(region?.querySelectorAll("[data-choice]") ?? [])].map(
        (row) => row.dataset.choice,
      ),
      announcements: texts("[aria-live], [role=status], [role=alert], output"),
    };
  });
}
const shape = (facts) => ({ ...facts, announcements: facts.announcements.length });

// Each step brings the Review area to one state the plan names; `outcome` is the card it shows
// (null once access is revoked and the card is gone) and `locked` says no decision is offered.
const journey = {
  current: { outcome: "open", locked: (who) => who === "viewer", setup: async () => {} },
  stale: {
    outcome: "stale",
    locked: () => true,
    overrides: () => ({
      [`GET ${e3}/requests/${detail.id}`]: {
        request: request({ canDecide: false, reason: "STALE_CONTEXT" }),
      },
    }),
    setup: async () => {},
  },
  offline: {
    outcome: "open",
    locked: () => true,
    setup: async (page) => {
      await page.context().setOffline(true);
    },
  },
  revoked: {
    outcome: null,
    locked: () => true,
    setup: async (page, words) => {
      await expect.poll(() => page.evaluate(() => typeof window.fixture.revoke)).toBe("function");
      await page.evaluate(() => window.fixture.revoke());
      await expect(page.getByRole("alert").filter({ hasText: words.revoked })).toBeVisible();
    },
  },
  unknown: {
    only: "reviewer",
    outcome: "unknown",
    locked: () => false,
    setup: async (page, words) => {
      await page.evaluate(() => {
        window.fixture.holdWrites = true;
      });
      await page.getByRole("button", { name: words.approve, exact: true }).click();
      await expect.poll(() => page.evaluate(() => window.fixture.held.length)).toBe(1);
      await page.evaluate(() => window.fixture.held[0]());
    },
  },
};

for (const who of ["reviewer", "viewer"]) {
  test(`S8 · the ${who}'s Review journey has the same actions, decisions and announcements in en and fr`, async (context) => {
    const browser = await chromium.launch({ channel: "chrome", headless: true });
    context.after(() => browser.close());
    for (const [state, step] of Object.entries(journey)) {
      if (step.only && step.only !== who) continue;
      const facts = {};
      for (const locale of ["en", "fr"]) {
        const words = labels[locale];
        const page = await open(context, areas.review, {
          who,
          locale,
          browser,
          overrides: step.overrides?.() ?? {},
        });
        await expect(page.getByRole("region", { name: words.decision })).toBeVisible();
        expect(await page.evaluate(() => document.documentElement.lang)).toBe(locale);
        await step.setup(page, words);
        await expect
          .poll(async () => {
            const { outcome, actions } = await decisionFacts(page);
            return { outcome, decidable: actions.includes("approve:enabled") };
          }, `${who} ${state} ${locale}`)
          .toEqual({ outcome: step.outcome, decidable: !step.locked(who) });
        // Two frames, so every announcement of the state is rendered.
        await page.evaluate(
          () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
        );
        facts[locale] = await decisionFacts(page);
        await page.context().close();
      }
      assert.deepEqual(shape(facts.en), shape(facts.fr), `${who} ${state}`);
      assert.notDeepEqual(facts.en.announcements, facts.fr.announcements, `${who} ${state}`);
      for (const text of facts.en.announcements)
        assert.doesNotMatch(text, /[À-ÖØ-öø-ÿŒœ’«»]/, `${who} ${state}: French in English`);
    }
  });
}

test("S6 · no temporary Project view: Requests, Review and Work each show their part of the request", async (context) => {
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  context.after(() => browser.close());
  const page = await open(context, `${base}&area=requests`, { browser });
  const nav = page.getByRole("navigation", { name: "Projets et navigation", exact: true });
  const workspace = page.getByRole("region", { name: "Demandes et décisions du projet" });
  const sections = {
    plan: page.getByRole("region", { name: "Plan", exact: true }),
    decision: page.getByRole("region", { name: "Décision sur le plan", exact: true }),
    run: page.getByRole("region", { name: "Ordonnancement local", exact: true }),
  };
  // Requests is the request list itself: no entry card, no button to open it.
  await expect(workspace).toBeVisible();
  await expect(page.locator("#workflow-entry, #workflow-entry-title")).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Demandes et décisions", exact: true }),
  ).toHaveCount(0);
  // Restyle lot 2b-2: the rail keeps work at the top and the lower group above Settings, last.
  const rail = await nav
    .locator("a[id^='nav-']")
    .evaluateAll((links) => links.map((link) => link.id));
  // D46 L8: Channels and Vault wait out of the rail, and the maps are tabs of Work. P3 lot A:
  // Apps is back, first of the lower group. P3 lot F: Scheduled closes the project's areas.
  const order = [
    "nav-chat",
    "nav-area-requests",
    "nav-area-work",
    "nav-area-review",
    "nav-area-scheduled",
    "nav-area-apps",
    "nav-area-usage",
    "nav-area-settings",
  ];
  expect(rail.filter((id) => id.startsWith("nav-"))).toEqual(order);
  await expect(page.locator("#nav-board")).toHaveCount(0);
  await workspace
    .getByRole("navigation", { name: "Demandes du projet" })
    .getByRole("button", { name: /Browse the selection on a phone/ })
    .click();
  await expect(page.getByRole("article", { name: "Fiche de la demande" })).toBeVisible();
  await expect(sections.plan).toBeVisible();
  // UI-FLOW U3: a plan awaiting a decision is the step, so its card tops the request here too.
  await expect(sections.decision).toHaveCount(1);
  await expect(sections.run).toHaveCount(0);
  // The open request follows the reader from area to area, each showing its own sections.
  for (const [area, link, shown] of [
    ["review", "Revue", ["decision"]],
    ["work", "Travail", ["run"]],
    ["requests", "Demandes", ["plan", "decision"]],
  ]) {
    await nav.getByRole("link", { name: link, exact: true }).click();
    await expect(nav.getByRole("link", { name: link, exact: true })).toHaveAttribute(
      "aria-current",
      "page",
    );
    await expect(page.getByRole("article", { name: "Fiche de la demande" })).toBeVisible();
    for (const [name, section] of Object.entries(sections))
      await expect(section, `${area}: ${name}`).toHaveCount(shown.includes(name) ? 1 : 0);
    await expect(page.locator("main#content h1")).toBeFocused();
  }
  // A direct address to a request in Work opens the same view.
  const direct = await open(context, `${base}&area=work&request=${detail.id}`, { browser });
  await expect(direct.getByRole("region", { name: "Ordonnancement local" })).toBeVisible();
  await expect(direct.locator("#nav-area-work")).toHaveAttribute("aria-current", "page");
});

test("S6 · a server without the request workflow keeps the project open in every area", async (context) => {
  // The plain API entry (apps/api/src/main.ts) registers no workflow routes: they answer 404
  // while the project itself still reads.
  const missing = Object.fromEntries(
    Object.keys(readers.reviewer)
      .filter((key) => key.startsWith(`GET ${e3}/`) && !key.endsWith("/idea"))
      .map((key) => [key, undefined]),
  );
  const page = await open(context, `${base}&area=requests`, { overrides: missing });
  const nav = page.getByRole("navigation", { name: "Projets et navigation", exact: true });
  for (const link of ["Demandes", "Revue", "Travail"]) {
    if (link !== "Demandes") await nav.getByRole("link", { name: link, exact: true }).click();
    await expect(projectHeading(page, "Gallery project")).toBeVisible();
    await expect(
      page.getByText("Les demandes ne sont pas disponibles sur ce serveur."),
    ).toBeVisible();
    await expect(page.getByRole("region", { name: "Demandes et décisions du projet" })).toHaveCount(
      0,
    );
  }
  await expect(projectLinks(page)).toHaveCount(1);
  // Already on Work without a board to focus, the Work entry moves the focus to the heading.
  await page.locator("#nav-area-work").click();
  await expect(page.locator("main#content h1")).toBeFocused();
});

// L6 (D46): the Chat is the whole screen. Synthetic Chat answers, as for the other areas.
const chatPath = `/api/chat/projects/${projectId}`;
const chatMain = "00000000-0000-4000-8000-000000000001";
const chatStamp = "2026-11-29T09:30:00.000Z";
const chatConversation = {
  id: chatMain,
  projectId,
  title: "Main",
  isDefault: true,
  createdAt: chatStamp,
  updatedAt: chatStamp,
};
const chatAnswers = (iris = { mode: "simulated" }, drafts = []) => ({
  [`GET ${chatPath}/conversations`]: {
    defaultConversationId: chatMain,
    conversations: [chatConversation],
  },
  [`GET ${chatPath}/conversations/${chatMain}`]: {
    conversation: chatConversation,
    messages: [
      ["user", "How do we speed up the gallery?"],
      ["iris", "Start with the thumbnails."],
    ].map(([role, text], index) => ({
      id: `00000000-0000-4000-8000-0000000000${11 + index}`,
      conversationId: chatMain,
      sequence: index + 1,
      role,
      text,
      createdAt: chatStamp,
    })),
    hasEarlier: false,
    hasLater: false,
    drafts,
    iris,
    summary: null,
  },
  [`GET ${chatPath}/drafts`]: { drafts },
});
const chatWords = {
  en: {
    heading: "Chat · Gallery project",
    search: "Search chat",
    drafts: "Drafts & requests",
    composer: "Message to Iris",
    private: /Nothing reaches the team until you share it/,
    mode: "Simulated replies",
    notice: "Iris does not reply yet.",
    who: /^You, /,
    refusal: "Iris cannot reply: the project’s spending cap is reached.",
  },
  fr: {
    heading: "Chat · Gallery project",
    search: "Rechercher dans le chat",
    drafts: "Brouillons et demandes",
    composer: "Message à Iris",
    private: /Rien n’arrive à l’équipe tant que vous ne le partagez pas/,
    mode: "Réponses simulées",
    notice: "Iris ne répond pas encore.",
    who: /^Vous, /,
    refusal: "Iris ne peut pas répondre : le plafond de dépense du projet est atteint.",
  },
};

for (const locale of ["en", "fr"])
  test(`L6 · Chat alone: no title, two icons, one quiet line in the composer, the composer pinned (${locale})`, async (context) => {
    const words = chatWords[locale];
    const page = await open(context, `${base}&area=requests&view=chat`, {
      locale,
      overrides: chatAnswers(),
    });
    const turns = page.locator(".chat-turn");
    await expect(turns).toHaveCount(2);
    // No visible title or sentence: a hidden heading takes the focus (the shell's openChat too).
    const heading = page.locator("#chat-title");
    await expect(heading).toHaveText(words.heading);
    await expect(heading).toBeFocused();
    expect((await heading.boundingBox()).width).toBeLessThanOrEqual(1);
    await expect(page.locator("#chat .chat-lede")).toHaveCount(0);
    await page.locator("#nav-chat").press("Enter");
    await expect(heading).toBeFocused();
    // Search and drafts are icons with names and no visible word; the Draft pill is gone.
    for (const name of [words.search, words.drafts]) {
      const icon = page.getByRole("button", { name, exact: true });
      await expect(icon).toBeVisible();
      expect(await icon.innerText()).toBe("");
    }
    await expect(page.getByRole("button", { name: /^(?:Draft|Brouillon)$/ })).toHaveCount(0);
    // One quiet line in the composer; the explanation opens on demand; the sentence describes the field.
    const composer = page.locator(".chat-composer");
    await expect(composer.getByText(words.mode)).toBeVisible();
    await expect(composer.getByText(words.notice)).toBeHidden();
    await composer.locator("summary").click();
    await expect(composer.getByText(words.notice)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(composer.getByText(words.notice)).toBeHidden();
    await expect(page.getByRole("textbox", { name: words.composer })).toHaveAccessibleDescription(
      words.private,
    );
    // Names and times are for screen readers; the time shows on hover.
    await expect(turns.first().locator(".sr-only").first()).toHaveText(words.who);
    const time = turns.first().locator(".chat-turn-time");
    await expect(time).toHaveCSS("opacity", "0");
    await turns.first().hover();
    await expect(time).toHaveCSS("opacity", "1");
    // Mine on the right, Iris on the left; the composer is pinned at the foot of the window.
    const [mine, iris] = await Promise.all(
      [".chat-user", ".chat-iris"].map((selector) => page.locator(selector).boundingBox()),
    );
    assert.ok(mine.x > iris.x, "my message sits to the right of Iris's");
    const { top, bottom, height } = await composer.evaluate((element) => ({
      ...element.getBoundingClientRect().toJSON(),
      height: innerHeight,
    }));
    assert.ok(top > 0 && bottom <= height && bottom >= height - 40, `composer ${bottom}/${height}`);
    expect(await writes(page)).toEqual([]);
  });

// D45 (L3): an empty address opens the Chat of a project, and the page never lands on a project list.
const chatAddress = `${web}/?project=${projectId}&area=requests&view=chat`;
const onChat = (page) => expect(page.locator("#chat-title")).toHaveText("Chat · Gallery project");

test("D45 · an empty address opens the Chat, replaces the history entry and remembers the project", async (context) => {
  const page = await open(context, web, { overrides: chatAnswers() });
  await onChat(page);
  await expect(page).toHaveURL(chatAddress);
  await expect(page.locator("#chat-title")).toBeFocused();
  expect(await page.evaluate(() => localStorage.getItem("crewmunk.lastProject:reviewer-a"))).toBe(
    projectId,
  );
  // Back leaves the app: the empty address was replaced, not left behind in the history.
  await page.goBack();
  expect(page.url()).not.toBe(`${web}/`);
});

test("D45 · a last project that is no longer listed is ignored, and a direct link is respected", async (context) => {
  const gone = "99999999-9999-4999-8999-999999999999";
  const stale = await open(context, web, {
    stored: { "crewmunk.lastProject:reviewer-a": gone },
    overrides: chatAnswers(),
  });
  await expect(stale).toHaveURL(chatAddress);
  const direct = await open(context, areas.work, { overrides: chatAnswers() });
  await expect(projectHeading(direct, "Gallery project")).toBeVisible();
  await expect(direct).toHaveURL(areas.work);
});

const studio = { id: "77777777-7777-4777-8777-777777777777", name: "Studio org" };
const organizations = { "GET /api/e3/idea/organizations": { organizations: [studio] } };
test("D45 · choosing a project in the rail opens its Chat, not its requests", async (context) => {
  const page = await open(context, areas.work, { overrides: chatAnswers() });
  await expect(projectHeading(page, "Gallery project")).toBeVisible();
  await projectLink(page, "Gallery project").click();
  await expect(page).toHaveURL(chatAddress);
  await onChat(page);
});

test("D45 · creation and sign-out pass through an empty address, refresh keeps the place; only a sign-in lands", async (context) => {
  const page = await open(context, web, {
    overrides: {
      ...chatAnswers(),
      ...organizations,
      "POST /api/e1/logout": { signedOut: true },
      "POST /api/e1/login": { user: reviewer, expiresAt: "2026-12-27T00:00:00.000Z" },
    },
  });
  await onChat(page);
  // The rail is the list: refreshing the accesses leaves the person on the Chat they were on.
  await page.getByRole("button", { name: "Actualiser mes accès", exact: true }).click();
  await onChat(page);
  await expect(page).toHaveURL(chatAddress);
  await page.getByRole("button", { name: "Nouveau projet", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Nouveau projet", level: 1 })).toBeVisible();
  await expect(page).toHaveURL(`${web}/`);
  await page.getByRole("button", { name: "Se déconnecter", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Connexion" })).toBeVisible();
  await expect(page).toHaveURL(`${web}/`);
  await page.getByLabel("Identifiant de recette").fill("reviewer-a@example.test");
  await page.getByLabel("Mot de passe").fill("synthetic-password");
  await page.getByRole("button", { name: "Se connecter", exact: true }).click();
  await onChat(page);
  await expect(page).toHaveURL(chatAddress);
});

const noProject = (extra = {}, solo = false) => ({
  "GET /api/e1/projects": { projects: [] },
  ...(solo && {
    "GET /api/e1/session": {
      user: reviewer,
      mode: "solo",
      expiresAt: "2026-12-27T00:00:00.000Z",
    },
  }),
  ...extra,
});

test("D46 · first run, solo: one question and one box, with no second list of projects", async (context) => {
  const page = await open(context, web, { overrides: noProject(organizations, true) });
  await expect(
    page.getByRole("heading", { name: "Quel projet lançons-nous ?", level: 1 }),
  ).toBeVisible();
  const detail = page.getByText("Détails (facultatif)", { exact: true });
  await expect(detail).toBeVisible();
  await expect(page.getByLabel("Public visé")).toBeHidden();
  await detail.click();
  await expect(page.getByLabel("Public visé")).toBeVisible();
  await expect(page.getByLabel("Organisation")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Créer le projet", exact: true })).toBeVisible();
  // The rail is the one list, and its last line is the way back to this box: no section of
  // projects under the page, no page of projects.
  await expect(page.getByRole("heading", { name: "Projets", level: 2 })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Nouveau projet", exact: true })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(page.getByRole("heading", { name: "Vos projets" })).toHaveCount(0);
});

test("D46 · first run, team: the box is alone, the invitation and Git ways are one entry away", async (context) => {
  const page = await open(context, web, { overrides: noProject(organizations) });
  await expect(
    page.getByRole("heading", { name: "Quel projet lançons-nous ?", level: 1 }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Partir d’une idée" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Reprendre un dépôt Git" })).toHaveCount(0);
  // The invitation form left the foot of the pages: it lives in the "Nouveau projet" page.
  await expect(page.getByRole("heading", { name: "Accepter une invitation" })).toHaveCount(0);
  await expect(page.getByLabel("Jeton reçu")).toHaveCount(0);
  await page.getByRole("button", { name: "Nouveau projet", exact: true }).click();
  await expect(page.getByRole("radio", { name: "Une idée" })).toBeChecked();
  await page.getByRole("radio", { name: "Une invitation" }).check();
  await expect(page.getByLabel("Jeton reçu")).toBeVisible();
});

// D46 (L4): "Nouveau projet" is one page with three choices in team.
const newProjectHeading = (page) =>
  page.getByRole("heading", { name: "Nouveau projet", level: 1, exact: true });
const accepted = {
  "POST /api/e1/invitations/accept": { project: project(reviewerRights), joined: true },
};
const token = "t".repeat(43);

test("L4 · team: the entry opens one page, the idea first, and the arrow keys change the choice", async (context) => {
  const page = await open(context, web, { overrides: { ...chatAnswers(), ...organizations } });
  await onChat(page);
  await page.getByRole("button", { name: "Nouveau projet", exact: true }).click();
  await expect(newProjectHeading(page)).toBeFocused();
  await expect(page.getByRole("radiogroup")).toBeVisible();
  await expect(page.getByRole("radio")).toHaveCount(3);
  await expect(page.getByRole("radio", { name: "Une idée" })).toBeChecked();
  await expect(page.getByLabel("Nom du projet")).toBeVisible();
  await expect(page.getByLabel("Jeton reçu")).toHaveCount(0);
  await page.getByRole("radio", { name: "Une idée" }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("radio", { name: "Un dépôt Git" })).toBeChecked();
  await expect(page.getByRole("radio", { name: "Un dépôt Git" })).toBeFocused();
  await expect(
    page.getByRole("button", { name: "Créer le projet depuis ce dépôt", exact: true }),
  ).toBeVisible();
  // A click on a choice works too, as the browser suites do.
  await page.getByRole("radio", { name: "Une idée" }).check();
  await expect(page.getByLabel("Nom du projet")).toBeVisible();
  await page.getByRole("radio", { name: "Un dépôt Git" }).check();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("radio", { name: "Une invitation" })).toBeChecked();
  await expect(page.getByLabel("Jeton reçu")).toBeVisible();
  await expect(page.getByLabel("Nom du projet")).toBeHidden();
  expect(await writes(page)).toEqual([]);
});

test("L4 · team: the choice is a pill group, and the details are folded away", async (context) => {
  const page = await open(context, web, { overrides: { ...chatAnswers(), ...organizations } });
  await onChat(page);
  await page.getByRole("button", { name: "Nouveau projet", exact: true }).click();
  const group = page.getByRole("radiogroup");
  await expect(group).toHaveCSS("border-top-width", "0px");
  const box = await group.boundingBox();
  assert.ok(box.height < 60, `the choice is ${box.height}px tall`);
  // One organization is no choice; the audience, result and criteria wait behind the details.
  await expect(page.getByLabel("Organisation")).toHaveCount(0);
  await expect(page.getByLabel("Public visé")).toBeHidden();
  await page.getByText("Détails (facultatif)", { exact: true }).click();
  await expect(page.getByLabel("Public visé")).toBeVisible();
});

test("L4 · team: Escape does not discard what was typed, nor close during a request", async (context) => {
  const page = await open(context, web, { overrides: { ...chatAnswers(), ...organizations } });
  await onChat(page);
  await page.getByRole("button", { name: "Nouveau projet", exact: true }).click();
  await page.getByLabel("Nom du projet").fill("Brouillon");
  await page.keyboard.press("Escape");
  await expect(newProjectHeading(page)).toBeVisible();
  await expect(page.getByLabel("Nom du projet")).toHaveValue("Brouillon");
  await page.getByLabel("Besoin", { exact: true }).fill("Un besoin");
  await page.evaluate(() => {
    window.fixture.holdWrites = true;
  });
  await page.getByRole("button", { name: /^Créer le projet/ }).click();
  await expect.poll(() => writes(page)).toHaveLength(1);
  await page.keyboard.press("Escape");
  await expect(newProjectHeading(page)).toBeVisible();
});

test("L4 · team: a draft survives a pass through the invitation, which can be cancelled", async (context) => {
  const page = await open(context, web, { overrides: { ...chatAnswers(), ...organizations } });
  await onChat(page);
  await page.getByRole("button", { name: "Nouveau projet", exact: true }).click();
  await page.getByLabel("Nom du projet").fill("Brouillon");
  await page.getByRole("radio", { name: "Une invitation" }).check();
  await expect(page.getByLabel("Nom du projet")).toBeHidden();
  await page.getByRole("radio", { name: "Une idée" }).check();
  await expect(page.getByLabel("Nom du projet")).toHaveValue("Brouillon");
  await page.getByRole("radio", { name: "Une invitation" }).check();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("radio", { name: "Une idée" })).toBeChecked();
  await page.getByRole("radio", { name: "Une invitation" }).check();
  await page.getByRole("button", { name: "Annuler", exact: true }).click();
  await expect(newProjectHeading(page)).toHaveCount(0);
});

const noProjectPage = (page) =>
  page.getByRole("heading", { name: "Aucun projet pour l’instant", level: 1 });

// Solo's form is not the page of three choices: Escape closes only the page.
for (const [label, extra] of [
  ["team", {}],
  [
    "solo",
    {
      "GET /api/e1/session": {
        user: reviewer,
        mode: "solo",
        expiresAt: "2026-12-27T00:00:00.000Z",
      },
    },
  ],
])
  for (const how of label === "solo" ? ["Annuler"] : ["Escape", "Annuler"])
    test(`L5 · ${label}: ${how} on Nouveau projet returns to a Chat, never to a page saying there is no project`, async (context) => {
      const page = await open(context, web, {
        overrides: { ...chatAnswers(), ...organizations, ...extra },
      });
      await onChat(page);
      await page.getByRole("button", { name: "Nouveau projet", exact: true }).click();
      await expect(newProjectHeading(page)).toBeVisible();
      if (how === "Escape") await page.keyboard.press("Escape");
      else await page.getByRole("button", { name: "Annuler", exact: true }).click();
      await onChat(page);
      await expect(page).toHaveURL(chatAddress);
      await expect(noProjectPage(page)).toHaveCount(0);
      await expect(page.getByText("Quittez puis rouvrez Crewmunk")).toHaveCount(0);
    });

/** Keeps the next read of `url` from answering until `release` is called. */
const hold = (page, url) =>
  page.evaluate((held) => {
    const real = window.fetch;
    window.fetch = (address, init) =>
      address === held
        ? new Promise((resolve) => {
            window.releaseHeld = () => resolve(real(address, init));
          })
        : real(address, init);
  }, url);
const release = (page) => page.evaluate(() => window.releaseHeld());
const second = {
  ...project(reviewerRights),
  id: "88888888-8888-4888-8888-888888888888",
  name: "Second project",
};

test("L5 · a project loading after a rail click shows no page saying there is no project", async (context) => {
  const page = await open(context, web, {
    overrides: {
      ...chatAnswers(),
      "GET /api/e1/projects": { projects: [project(reviewerRights), second] },
      [`GET /api/e1/projects/${second.id}`]: { project: second },
    },
  });
  await onChat(page);
  await hold(page, `/api/e1/projects/${second.id}`);
  await projectLink(page, "Second project").click();
  await expect(page).toHaveURL(`${web}/?project=${second.id}&area=requests&view=chat`);
  await expect(noProjectPage(page)).toHaveCount(0);
  await release(page);
});

test("L5 · refreshing the accesses shows no empty page meanwhile, keeps the place and adds no history entry", async (context) => {
  const page = await open(context, web, { overrides: chatAnswers() });
  await onChat(page);
  const entries = await page.evaluate(() => history.length);
  await hold(page, "/api/e1/session");
  await page.getByRole("button", { name: "Actualiser mes accès", exact: true }).click();
  await expect(noProjectPage(page)).toHaveCount(0);
  await release(page);
  await onChat(page);
  await expect(page).toHaveURL(chatAddress);
  expect(await page.evaluate(() => history.length)).toBe(entries);
});

test("L5 · removing one's own access lands on the Chat of the next project", async (context) => {
  const page = await open(context, `${base}&area=settings&view=access`, {
    overrides: {
      ...chatAnswers(),
      "GET /api/e1/projects": { projects: [project(reviewerRights), second] },
      [`GET /api/e1/projects/${second.id}`]: { project: second },
      [`GET /api/e1/projects/${projectId}/people`]: {
        canManage: true,
        members: [
          { user: reviewer, level: "manage", label: null, version: "1", editable: false },
          { user: author, level: "contribute", label: null, version: "2", editable: true },
        ],
      },
      [`DELETE /api/e1/projects/${projectId}/members/${reviewer.id}`]: {
        removed: true,
        cancelledInvitations: 0,
      },
    },
  });
  await page
    .getByRole("button", { name: `Retirer l’accès de ${reviewer.name}`, exact: true })
    .click();
  await page.getByRole("button", { name: "Confirmer le retrait", exact: true }).click();
  await expect(page).toHaveURL(`${web}/?project=${second.id}&area=requests&view=chat`);
  await expect(noProjectPage(page)).toHaveCount(0);
});

test("L4 · team: an accepted invitation opens the Chat of the project joined", async (context) => {
  const page = await open(context, web, {
    overrides: { ...noProject(organizations), ...chatAnswers(), ...accepted },
  });
  await page.getByRole("button", { name: "Nouveau projet", exact: true }).click();
  await page.getByRole("radio", { name: "Une invitation" }).check();
  await page.getByLabel("Jeton reçu").fill(token);
  await page.getByRole("button", { name: "Accepter l’invitation", exact: true }).click();
  await onChat(page);
  await expect(page).toHaveURL(chatAddress);
  await expect(projectHeading(page, "Gallery project")).toBeVisible();
  await expect(page.getByRole("link", { name: "Demandes", exact: true })).toBeVisible();
  await expect(page.getByLabel("Jeton reçu")).toHaveCount(0);
  expect(await writes(page)).toEqual(["POST /api/e1/invitations/accept"]);
});

// D45: whatever the way a project was made, it opens on its own Chat, never on its Requests, and
// never on the Chat of the project that was open (the new one has an id of its own).
const madeId = "22222222-2222-4222-8222-222222222222";
const made = { ...project(reviewerRights), id: madeId, name: "Made project" };
const madeChat = `${web}/?project=${madeId}&area=requests&view=chat`;
const sinceMade = (answers) =>
  Object.fromEntries(
    Object.entries(answers)
      .filter(([key]) => key.includes(projectId))
      .map(([key, value]) => [
        key.replaceAll(projectId, madeId),
        JSON.parse(JSON.stringify(value).replaceAll(projectId, madeId)),
      ]),
  );
const created = {
  ...sinceMade({ ...readers.reviewer, ...chatAnswers() }),
  [`GET /api/e1/projects/${madeId}`]: { project: made },
  "POST /api/e3/idea/projects": { project: made },
  "POST /api/e3/git/projects": { project: made },
  [`GET /api/e3/git/repositories?organizationId=${studio.id}`]: {
    repositories: ["studio/gallery"],
  },
  [`GET /api/e3/git/branches?organizationId=${studio.id}&repository=studio%2Fgallery`]: {
    branches: [{ name: "main", sha: "a".repeat(40) }],
  },
};
const withCreation = (extra = {}) => ({ ...chatAnswers(), ...organizations, ...created, ...extra });
const onMadeChat = async (page) => {
  await expect(page).toHaveURL(madeChat);
  await expect(page.locator("#chat-title")).toHaveText("Chat · Made project");
};
const idea = async (page) => {
  await onChat(page);
  await page.getByRole("button", { name: "Nouveau projet", exact: true }).click();
  await page.getByLabel("Nom du projet").fill("Made project");
  await page.getByLabel("Besoin", { exact: true }).fill("Un besoin");
  await page.getByRole("button", { name: /^Créer le projet/ }).click();
  await expect.poll(() => writes(page)).toEqual(["POST /api/e3/idea/projects"]);
};

test("D45 · a project made from an idea in a team opens on its Chat", async (context) => {
  const page = await open(context, web, { overrides: withCreation() });
  await idea(page);
  await onMadeChat(page);
});

test("D45 · a project made from a Git repository in a team opens on its Chat", async (context) => {
  const page = await open(context, web, { overrides: withCreation() });
  await onChat(page);
  await page.getByRole("button", { name: "Nouveau projet", exact: true }).click();
  await page.getByRole("radio", { name: "Un dépôt Git" }).check();
  await page.getByLabel("Nom du projet").fill("Made project");
  await page.getByLabel("Besoin", { exact: true }).fill("Un besoin");
  await page.getByLabel(/^Dépôt/).selectOption("studio/gallery");
  await page.getByLabel("Branche", { exact: true }).selectOption("main");
  await page.getByRole("button", { name: "Créer le projet depuis ce dépôt", exact: true }).click();
  await expect.poll(() => writes(page)).toEqual(["POST /api/e3/git/projects"]);
  await onMadeChat(page);
});

test("D45 · a project made from an idea in solo opens on its Chat", async (context) => {
  const solo = {
    "GET /api/e1/session": { user: reviewer, mode: "solo", expiresAt: "2026-12-27T00:00:00.000Z" },
  };
  const page = await open(context, web, { overrides: withCreation(solo) });
  await idea(page);
  await onMadeChat(page);
});

test("L4 · no right to create: the entry reads Join a project and opens only the invitation", async (context) => {
  const page = await open(context, web, {
    overrides: { ...noProject({ "GET /api/e3/idea/organizations": { organizations: [] } }) },
  });
  await expect(page.getByRole("button", { name: "Nouveau projet" })).toHaveCount(0);
  await page.getByRole("button", { name: "Rejoindre un projet", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Rejoindre un projet", level: 1, exact: true }),
  ).toBeFocused();
  await expect(page.getByRole("radio")).toHaveCount(0);
  await expect(page.getByLabel("Nom du projet")).toHaveCount(0);
  await expect(page.getByLabel("Jeton reçu")).toBeVisible();
  await page.getByRole("button", { name: "Annuler", exact: true }).click();
  await expect(page.getByLabel("Jeton reçu")).toHaveCount(0);
});

test("L4 · a refused token keeps the page, with the error, and the field empty", async (context) => {
  const page = await open(context, web, { overrides: noProject() });
  await page.getByRole("button", { name: "Rejoindre un projet", exact: true }).click();
  await page.getByLabel("Jeton reçu").fill(token);
  await page.getByRole("button", { name: "Accepter l’invitation", exact: true }).click();
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Rejoindre un projet", level: 1, exact: true }),
  ).toBeVisible();
  await expect(page.getByLabel("Jeton reçu")).toHaveValue("");
});

test("L4 · solo: the entry opens the idea form directly, with no choice and no invitation", async (context) => {
  const page = await open(context, web, {
    overrides: {
      ...chatAnswers(),
      ...organizations,
      "GET /api/e1/session": {
        user: reviewer,
        mode: "solo",
        expiresAt: "2026-12-27T00:00:00.000Z",
      },
    },
  });
  await onChat(page);
  await page.getByRole("button", { name: "Nouveau projet", exact: true }).click();
  await expect(newProjectHeading(page)).toBeVisible();
  await expect(page.getByLabel("Nom du projet")).toBeVisible();
  await expect(page.getByRole("radio")).toHaveCount(0);
  await expect(page.getByLabel("Jeton reçu")).toHaveCount(0);
});

// D46 (L5): the rail is the only list. Once signed in there is no top bar, no project title, no
// footer; the brand, the projects, the place and the person live in the rail.
const soloSession = {
  "GET /api/e1/session": { user: reviewer, mode: "solo", expiresAt: "2026-12-27T00:00:00.000Z" },
};
const pageScrolls = (page) =>
  page.evaluate(() => ({
    page: document.documentElement.scrollHeight,
    window: innerHeight,
    sideways: document.documentElement.scrollWidth > innerWidth,
  }));

test("L5 · team: no top bar, title or footer; the rail holds the brand, the projects and the foot", async (context) => {
  const withPhase = { ...project(reviewerRights), phase: "mvp" };
  const page = await open(context, web, {
    overrides: {
      ...chatAnswers(),
      ...organizations,
      "GET /api/e1/projects": { projects: [withPhase] },
      [`GET /api/e1/projects/${projectId}`]: { project: withPhase },
    },
  });
  await onChat(page);
  await expect(page.getByRole("banner")).toHaveCount(0);
  await expect(page.locator("footer")).toHaveCount(0);
  await expect(page.getByRole("combobox")).toHaveCount(0);
  // The hidden h1 says "area · project" and the window says it too.
  const title = page.locator("#content h1");
  await expect(title).toHaveText("Chat · Gallery project");
  // One hidden title, not two: the Chat's own heading is the h1 and the focus target.
  await expect(page.getByRole("heading", { name: "Chat · Gallery project" })).toHaveCount(1);
  await expect(page.locator("h1#chat-title")).toHaveCount(1);
  expect((await title.boundingBox()).width).toBeLessThanOrEqual(1);
  expect(await page.title()).toBe("Chat · Gallery project — Crewmunk");
  // The brand tops the rail, then the label of the list with its refresh, the project, its areas.
  const nav = page.getByRole("navigation", { name: "Projets et navigation", exact: true });
  await expect(page.locator(".sidebar .rail-brand")).toBeVisible();
  const label = nav.locator("#rail-projects");
  await expect(label).toHaveText("Projets");
  const refresh = nav.getByRole("button", { name: "Actualiser mes accès", exact: true });
  const [at, beside] = await Promise.all([label.boundingBox(), refresh.boundingBox()]);
  assert.ok(Math.abs(at.y - beside.y) < 12 && beside.x > at.x, "Refresh sits beside the label");
  await expect(nav.locator("#rail-project")).toHaveAttribute("aria-current", "true");
  await expect(nav.locator("#rail-project")).toHaveText("Gallery project");
  await expect(nav.locator(".phase-tag")).toBeVisible();
  await expect(nav.locator("#nav-chat")).toHaveAttribute("aria-current", "page");
  // The foot: the person with the sign-out, then the place, which Details explains.
  const foot = page.locator(".rail-foot");
  await expect(foot.getByText("Reviewer A", { exact: true })).toBeVisible();
  await expect(foot.getByRole("button", { name: "Se déconnecter", exact: true })).toBeVisible();
  await expect(foot.locator("details > p")).toBeHidden();
  await foot.locator("details > summary").click();
  await expect(foot.locator("details > p")).toBeVisible();
  expect(await writes(page)).toEqual([]);
});

test("L5 · solo: the foot says Local (solo) with Details, and there is no identity or refresh", async (context) => {
  const page = await open(context, web, { overrides: { ...chatAnswers(), ...soloSession } });
  await onChat(page);
  const foot = page.locator(".rail-foot");
  await expect(foot.locator(".environment")).toHaveText("Local (solo)");
  await expect(foot.getByRole("button", { name: "Se déconnecter" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Actualiser mes accès" })).toHaveCount(0);
  await foot.locator("details > summary").click();
  await expect(foot.locator("details > p")).toContainText("sans compte");
});

for (const [width, height] of [
  [1440, 900],
  [1392, 808],
])
  for (const [label, extra] of [
    ["team", organizations],
    ["solo", soloSession],
  ])
    test(`L5 · the Chat does not scroll the page at ${width}x${height} (${label})`, async (context) => {
      const page = await open(context, web, {
        viewport: { width, height },
        overrides: { ...chatAnswers(), ...extra },
      });
      await onChat(page);
      await expect(page.locator(".chat-turn")).toHaveCount(2);
      const size = await pageScrolls(page);
      assert.ok(
        size.page <= size.window,
        `the page is ${size.page}px in a ${size.window}px window`,
      );
      assert.equal(size.sideways, false);
    });

test("L5 · an area link focuses the hidden 'area · project' title, and Back restores the area and the focus", async (context) => {
  const page = await open(context, web, { overrides: chatAnswers() });
  await onChat(page);
  const nav = page.getByRole("navigation", { name: "Projets et navigation", exact: true });
  await nav.getByRole("link", { name: /^Revue/ }).click();
  await expect(page.locator("main#content h1")).toHaveText("Revue · Gallery project");
  await expect(page.locator("main#content h1")).toBeFocused();
  expect(await page.title()).toBe("Revue · Gallery project — Crewmunk");
  await expect(nav.getByRole("link", { name: /^Revue/ })).toHaveAttribute("aria-current", "page");
  await page.goBack();
  await onChat(page);
  await expect(nav.locator("#nav-chat")).toHaveAttribute("aria-current", "page");
});

test("L5 · the tab order runs through the rail: refresh, the project, its areas, the list's last line, the lower group", async (context) => {
  const page = await open(context, web, { overrides: { ...chatAnswers(), ...organizations } });
  await onChat(page);
  const nav = page.getByRole("navigation", { name: "Projets et navigation", exact: true });
  await nav.getByRole("button", { name: "Actualiser mes accès" }).focus();
  const order = ["#rail-project", "#nav-chat", "#nav-area-requests", "#nav-area-work"];
  for (const selector of order) {
    await page.keyboard.press("Tab");
    await expect(nav.locator(selector)).toBeFocused();
  }
  await nav.locator("#nav-area-review").focus();
  // P3 lot F: Scheduled closes the project's areas.
  await page.keyboard.press("Tab");
  await expect(nav.locator("#nav-area-scheduled")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(nav.locator("#rail-create")).toBeFocused();
  // P3 lot A: Apps opens the lower group.
  await page.keyboard.press("Tab");
  await expect(nav.locator("#nav-area-apps")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(nav.locator("#nav-area-usage")).toBeFocused();
});

for (const area of ["requests", "review", "work", "branches"])
  test(`L5 · ${area}: a project with a phase never widens the page at 375 px`, async (context) => {
    // The real API sends a phase; its tag's hidden text must stay inside the row of tabs.
    const withPhase = { ...project(reviewerRights), phase: "mvp" };
    const page = await open(context, areas[area], {
      viewport: { width: 375, height: 812 },
      overrides: {
        "GET /api/e1/projects": { projects: [withPhase] },
        [`GET /api/e1/projects/${projectId}`]: { project: withPhase },
      },
    });
    await expect(page.locator(".phase-tag")).toBeAttached();
    await expect(page.locator("main#content, #content").first()).toBeAttached();
    await page.waitForTimeout(500);
    assert.equal((await pageScrolls(page)).sideways, false);
  });

test("L5 · the rail row fits at 390 px, with the brand, the projects and the foot reachable", async (context) => {
  // A phase tag carries a hidden text: it must not widen the page (the row scroller contains it).
  const withPhase = { ...project(reviewerRights), phase: "mvp" };
  const page = await open(context, web, {
    viewport: { width: 390, height: 844 },
    overrides: {
      ...chatAnswers(),
      ...organizations,
      "GET /api/e1/projects": { projects: [withPhase] },
      [`GET /api/e1/projects/${projectId}`]: { project: withPhase },
    },
  });
  await onChat(page);
  await expect(page.locator(".phase-tag")).toBeAttached();
  assert.equal((await pageScrolls(page)).sideways, false);
  // D46 L9: the list, its last line and the foot wait in the sheet the project button opens.
  await projectButton(page).click();
  assert.equal((await pageScrolls(page)).sideways, false);
  await page.getByRole("button", { name: "Nouveau projet", exact: true }).click();
  await expect(newProjectHeading(page)).toBeVisible();
  // Visible is not enough: the sheet must be gone, not drawn over the page it opened.
  assert.equal(await onTop(newProjectHeading(page)), true, "the sheet still covers the page");
  assert.equal((await pageScrolls(page)).sideways, false);
});

// D46 L9: under 760 px the rail is a thin header (the brand, a project button, the phase) over the
// row of areas; the button opens the list of projects, "Nouveau projet" and the foot full screen.
const narrowAnswers = (phase = "mvp") => {
  const first = { ...project(reviewerRights), phase };
  return {
    ...chatAnswers(),
    ...organizations,
    "GET /api/e1/projects": { projects: [first, second] },
    [`GET /api/e1/projects/${projectId}`]: { project: first },
    [`GET /api/e1/projects/${second.id}`]: { project: second },
  };
};
// The button says what it opens: "Projets : <name>" (just "Projets" with no project open).
const projectButton = (page, name = "Gallery project") =>
  page.getByRole("button", { name: `Projets : ${name}`, exact: true });
const inertContent = (page) => page.evaluate(() => document.querySelector("#content")?.inert);
/** Everything outside the sheet is out of reach: the skip link, the messages, every page. */
const outsideInert = (page) =>
  page.evaluate(() =>
    [...document.querySelectorAll(".skip-link, .app > .feedback, .workspace > main")].every(
      (node) => node.closest("[inert]"),
    ),
  );
/** The element's centre is not drawn under anything else (a visible heading can still be covered). */
const onTop = (locator) =>
  locator.evaluate((node) => {
    const box = node.getBoundingClientRect();
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    return !!hit && node.contains(hit);
  });

test("L9 · at 390 px the project button opens the list full screen, Escape closes it and gives the focus back", async (context) => {
  const page = await open(context, web, {
    viewport: { width: 390, height: 844 },
    overrides: narrowAnswers(),
  });
  await onChat(page);
  const toggle = projectButton(page);
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  // Closed: the row of tabs holds the areas of the open project; the list and the foot wait.
  const nav = railNavigation(page);
  for (const name of ["Chat", "Demandes", "Travail", /^Revue/, "Usage", "Paramètres"])
    await expect(nav.getByRole("link", { name, exact: typeof name === "string" })).toBeVisible();
  await expect(projectLink(page, "Second project")).toBeHidden();
  await expect(page.locator(".rail-foot")).toBeHidden();
  await expect(page.locator("#rail-create")).toBeHidden();
  // A thin header: the brand, the button and the phase share its first 56 px.
  const [brand, button, tag] = await Promise.all(
    [".rail-brand", ".rail-toggle", ".phase-tag"].map((selector) =>
      page.locator(selector).boundingBox(),
    ),
  );
  for (const box of [brand, button, tag])
    assert.ok(box.y + box.height <= 56, `in the header: ${JSON.stringify({ brand, button, tag })}`);
  assert.ok(brand.x < button.x && button.x + button.width <= tag.x, "brand, button, phase");
  assert.equal((await pageScrolls(page)).sideways, false);
  assert.equal(await inertContent(page), false);

  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  // Full screen: the sheet covers the window, the button stays where it was, the page is out of reach.
  const sheet = await page.locator(".rail-content").boundingBox();
  assert.deepEqual([sheet.x, sheet.y, sheet.width, sheet.height], [0, 0, 390, 844]);
  assert.deepEqual(await toggle.boundingBox(), button);
  assert.equal(await outsideInert(page), true);
  // The button names what it controls: the rail's own sheet.
  const controls = await toggle.getAttribute("aria-controls");
  assert.ok(controls && (await page.locator(`#${controls}`).count()) === 1, "aria-controls");
  await expect(projectLink(page, "Second project")).toBeVisible();
  await expect(projectLink(page, "Gallery project")).toHaveAttribute("aria-current", "true");
  await expect(page.getByRole("button", { name: "Nouveau projet", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Actualiser mes accès" })).toBeVisible();
  // The foot and its Details panel are whole: inside the window, wrapped, no sideways scroll.
  const foot = page.locator(".rail-foot");
  await expect(foot.getByRole("button", { name: "Se déconnecter", exact: true })).toBeVisible();
  await foot.locator("details > summary").click();
  const hint = foot.locator("details > p");
  await expect(hint).toBeVisible();
  const cut = await hint.evaluate((node) => {
    const box = node.getBoundingClientRect();
    return { left: box.left, right: box.right, clipped: node.scrollWidth > node.clientWidth };
  });
  assert.ok(
    cut.left >= 0 && cut.right <= 390 && !cut.clipped,
    `Details is cut: ${JSON.stringify(cut)}`,
  );
  assert.equal((await pageScrolls(page)).sideways, false);

  await page.keyboard.press("Escape");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(toggle).toBeFocused();
  await expect(projectLink(page, "Second project")).toBeHidden();
  assert.equal(await inertContent(page), false);

  // The keyboard opens it again, and choosing a project opens its Chat and closes the sheet.
  await toggle.press("Enter");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await projectLink(page, "Second project").click();
  await expect(page).toHaveURL(`${web}/?project=${second.id}&area=requests&view=chat`);
  // (This fixture answers nothing for the second project's Chat, so the button reads "Projects".)
  const after = page.locator(".rail-toggle");
  await expect(after).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator(".rail-foot")).toBeHidden();
  // Pressing the button again opens, then closes, the sheet.
  await after.click();
  await expect(after).toHaveAttribute("aria-expanded", "true");
  await after.click();
  await expect(after).toHaveAttribute("aria-expanded", "false");
  expect(await writes(page)).toEqual([]);
});

test("L9 · the button shows up to 760 px and the column from 761 px, and nothing scrolls sideways", async (context) => {
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  context.after(() => browser.close());
  for (const [width, height, narrow] of [
    [390, 844, true],
    [760, 900, true],
    [761, 900, false],
    [1232, 688, false],
    [1440, 900, false],
  ]) {
    const label = `${width}×${height}`;
    const page = await open(context, web, {
      browser,
      viewport: { width, height },
      overrides: narrowAnswers(),
    });
    await onChat(page);
    const toggle = projectButton(page);
    if (narrow) {
      await expect(toggle, label).toBeVisible();
      await expect(projectLink(page, "Second project"), label).toBeHidden();
      await expect(page.locator(".rail-foot"), label).toBeHidden();
      assert.equal((await pageScrolls(page)).sideways, false, `${label} closed`);
      await toggle.click();
      await expect(projectLink(page, "Second project"), label).toBeVisible();
      assert.equal((await pageScrolls(page)).sideways, false, `${label} open`);
    } else {
      // The L5 and L8 column: every project, the foot and the last line in sight, no page scroll.
      await expect(toggle, label).toBeHidden();
      await expect(projectLink(page, "Second project"), label).toBeVisible();
      await expect(page.locator("#rail-create"), label).toBeVisible();
      await expect(page.locator(".rail-foot"), label).toBeVisible();
      const seen = await pageScrolls(page);
      assert.equal(seen.sideways, false, label);
      assert.ok(
        seen.page <= seen.window,
        `${label}: the page scrolls (${seen.page} > ${seen.window})`,
      );
      assert.equal(await inertContent(page), false);
    }
    await page.context().close();
  }
});

test("L9 · the sheet closes by itself when the window grows past 760 px, leaving the page usable", async (context) => {
  const page = await open(context, web, {
    viewport: { width: 700, height: 844 },
    overrides: narrowAnswers(),
  });
  await onChat(page);
  await projectButton(page).click();
  await expect(projectButton(page)).toHaveAttribute("aria-expanded", "true");
  await page.setViewportSize({ width: 900, height: 844 });
  await expect(projectButton(page)).toBeHidden();
  await expect.poll(() => inertContent(page)).toBe(false);
  await page.setViewportSize({ width: 700, height: 844 });
  await expect(projectButton(page)).toHaveAttribute("aria-expanded", "false");
});

const narrowView = { width: 390, height: 844 };

test("L9 · with the sheet open nothing behind it can be reached: the skip link, the messages, a page mounted later", async (context) => {
  const page = await open(context, web, { viewport: narrowView, overrides: narrowAnswers() });
  await onChat(page);
  await projectButton(page).click();
  assert.equal(await outsideInert(page), true);
  // Shift+Tab from the first control of the sheet does not land on the skip link under it.
  await page.locator(".rail-brand").focus();
  await page.keyboard.press("Shift+Tab");
  assert.equal(
    await page.evaluate(() => document.activeElement?.classList.contains("skip-link")),
    false,
  );
  assert.equal(await page.evaluate(() => location.hash), "");
  // A page that mounts while the sheet is open (a keyed map after a refresh) is out of reach too.
  await page.evaluate(() => {
    const later = document.createElement("main");
    later.id = "later";
    document.querySelector(".workspace").append(later);
  });
  await expect
    .poll(() => page.evaluate(() => !!document.querySelector("#later").closest("[inert]")))
    .toBe(true);
  await page.keyboard.press("Escape");
  await expect(page.locator(".rail-toggle")).toHaveAttribute("aria-expanded", "false");
  // Closed again: nothing stays inert, the late page included.
  assert.equal(await page.evaluate(() => document.querySelectorAll("[inert]").length), 0);
  // And it stays so: a page that mounts after the sheet closed (a keyed map, here a stand-in) and
  // a page change make nothing inert again, the watch on the page being gone with the sheet.
  await page.evaluate(() => {
    document.querySelector(".workspace").append(document.createElement("main"));
  });
  await railNavigation(page).getByRole("link", { name: "Demandes", exact: true }).click();
  await expect(page).toHaveURL(/area=requests$/);
  await expect.poll(() => page.evaluate(() => document.querySelectorAll("[inert]").length)).toBe(0);
});

test("L9 · a message from an action in the sheet closes the sheet and shows, whether it failed or not", async (context) => {
  const page = await open(context, web, { viewport: narrowView, overrides: narrowAnswers() });
  await onChat(page);
  const toggle = page.locator(".rail-toggle");
  await toggle.click();
  await page.getByRole("button", { name: "Actualiser mes accès" }).click();
  // The notice stays on screen a moment (the project then reloads): the sheet leaves for it, and
  // the focus ends on a control of the page, not lost on the body.
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await onChat(page);
  await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).not.toBe("BODY");

  await page.evaluate(() => {
    window.fixture.responses["GET /api/e1/session"] = null;
  });
  await toggle.click();
  await page.getByRole("button", { name: "Actualiser mes accès" }).click();
  const alert = page.getByRole("alert");
  await expect(alert).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  assert.equal(await onTop(alert), true, "the error is drawn under the sheet");
  await expect(alert).toBeFocused();
});

test("L9 · browser Back and Forward close the sheet", async (context) => {
  const page = await open(context, web, { viewport: narrowView, overrides: narrowAnswers() });
  await onChat(page);
  await railNavigation(page).getByRole("link", { name: "Demandes", exact: true }).click();
  await expect(page).toHaveURL(/area=requests$/);
  const toggle = page.locator(".rail-toggle");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await page.goBack();
  await expect(page).toHaveURL(chatAddress);
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  assert.equal(await outsideInert(page), false);
  await toggle.click();
  await page.goForward();
  await expect(page).toHaveURL(/area=requests$/);
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
});

test("L9 · one Escape closes the sheet only, and leaves a typed field alone", async (context) => {
  const page = await open(context, web, { viewport: narrowView, overrides: narrowAnswers() });
  await onChat(page);
  const toggle = page.locator(".rail-toggle");
  await toggle.click();
  await page.getByRole("button", { name: "Nouveau projet", exact: true }).click();
  await expect(newProjectHeading(page)).toBeVisible();
  const address = page.url();
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("Escape");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  // The page under the sheet answered nothing: "Nouveau projet" is still open, where it was.
  await expect(newProjectHeading(page)).toBeVisible();
  assert.equal(page.url(), address);
  // A field of the sheet that holds text keeps it: the first Escape is not for the sheet.
  await toggle.click();
  await page.evaluate(() => {
    const field = document.createElement("input");
    field.id = "probe";
    field.value = "typed";
    document.querySelector(".rail-foot").append(field);
    field.focus();
  });
  await page.keyboard.press("Escape");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await page.locator("#probe").fill("");
  await page.keyboard.press("Escape");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
});

// The VPS build (VITE_CREWMUNK_DEPLOYMENT=vps) puts the factor reset in the rail's foot; the default
// build every other test serves has none, so this one builds it, into the cache, once.
const vpsDist = fileURLToPath(new URL("../../.cache/e7-web-vps/", import.meta.url));
let vpsBuilt = false;
function buildVps() {
  if (!vpsBuilt) {
    try {
      execFileSync(
        "pnpm",
        [
          "--filter",
          "@crewmunk/web",
          "exec",
          "vite",
          "build",
          "--outDir",
          vpsDist,
          "--emptyOutDir",
        ],
        {
          cwd: fileURLToPath(new URL("../../", import.meta.url)),
          env: { ...process.env, VITE_CREWMUNK_DEPLOYMENT: "vps" },
          encoding: "utf8",
          stdio: "pipe",
        },
      );
    } catch (cause) {
      const missing = cause.code === "ENOENT";
      throw new Error(
        missing
          ? "pnpm is not on PATH: the VPS-flag build needs it (run the suite through pnpm or add it to PATH)"
          : `the VPS-flag build failed:\n${cause.stdout ?? ""}\n${cause.stderr ?? ""}`,
        { cause },
      );
    }
    vpsBuilt = true;
  }
  return vpsDist;
}

test("L9 · the VPS factor reset form in the foot is whole and reachable at 390 and 320 px", async (context) => {
  const root = buildVps();
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  context.after(() => browser.close());
  for (const width of [390, 320]) {
    const page = await open(context, web, {
      browser,
      dist: root,
      viewport: { width, height: 844 },
      overrides: narrowAnswers(),
    });
    await onChat(page);
    await projectButton(page).click();
    const foot = page.locator(".rail-foot");
    await foot.getByText("Vérification en deux étapes", { exact: true }).click();
    const form = foot.locator("details form");
    for (const part of [
      form.getByLabel("Mot de passe"),
      form.getByLabel("Code actuel ou code de secours"),
      form.getByRole("button", { name: "Réinitialiser", exact: true }),
    ]) {
      await part.scrollIntoViewIfNeeded();
      const box = await part.boundingBox();
      assert.ok(
        box.x >= 0 && box.x + box.width <= width,
        `${width}px: cut at ${JSON.stringify(box)}`,
      );
      assert.equal(await onTop(part), true, `${width}px: covered`);
    }
    assert.equal((await pageScrolls(page)).sideways, false, `${width}px`);
    await page.context().close();
  }
});

// The sign-in second step: the factor pages hold a long key and codes that must wrap at 390 px.
const factorWords = { start: "Commencer", confirm: "Confirmer" };
const longKey = "JBSWY3DPEHPK3PXP".repeat(4);
const factorAnswers = (secondFactor) => ({
  "GET /api/e1/session": undefined,
  "POST /api/e1/login": { secondFactor },
  "POST /api/e1/second-factor/enrol": {
    totpUri: `otpauth://totp/Crewmunk:alice?secret=${longKey}&issuer=Crewmunk`,
    recoveryCodes: ["abcd-efgh-ijkl-mnop-qrst", "uvwx-yzab-cdef-ghij-klmn"],
  },
});
const signInFactor = async (page) => {
  await page.getByLabel("Identifiant de recette").fill("alice@example.test");
  await page.getByLabel("Mot de passe").fill("synthetic-password");
  await page.getByRole("button", { name: "Se connecter", exact: true }).click();
};

test("L9 · the two-factor sign-in and enrolment pages fit at 390 px, a long key included", async (context) => {
  const challenge = await open(context, web, {
    viewport: { width: 390, height: 844 },
    overrides: factorAnswers("required"),
  });
  await signInFactor(challenge);
  await expect(
    challenge.getByRole("heading", { name: "Vérification en deux étapes", level: 1 }),
  ).toBeVisible();
  assert.equal((await pageScrolls(challenge)).sideways, false);
  const field = await challenge.getByLabel("Code de vérification").boundingBox();
  assert.ok(field.x >= 0 && field.x + field.width <= 390, "the code field is inside the window");

  const enrol = await open(context, web, {
    viewport: { width: 390, height: 844 },
    overrides: factorAnswers("enrolment_required"),
  });
  await signInFactor(enrol);
  await enrol.getByLabel("Mot de passe").fill("synthetic-password");
  await enrol.getByRole("button", { name: factorWords.start, exact: true }).click();
  const key = enrol.locator(".login-panel code").first();
  await expect(key).toHaveText(longKey);
  assert.equal((await pageScrolls(enrol)).sideways, false);
  // The key and every recovery code stay inside the panel's card.
  const card = await enrol.locator(".login-panel").boundingBox();
  for (const code of await enrol.locator(".login-panel code").all()) {
    const box = await code.boundingBox();
    assert.ok(box.x >= card.x && box.x + box.width <= card.x + card.width, "code inside the card");
  }
  await expect(enrol.getByRole("button", { name: factorWords.confirm, exact: true })).toBeVisible();
});

test("D46 · first run on a server without the idea routes says there is no project, not an empty page", async (context) => {
  // The fixture answers 404 to a route it has no answer for, like a server without them.
  const page = await open(context, web, {
    overrides: noProject({ "GET /api/e3/idea/organizations": undefined }),
  });
  await expect(
    page.getByRole("heading", { name: "Aucun projet pour l’instant", level: 1 }),
  ).toBeVisible();
  await expect(page.getByRole("heading", { name: "Vos projets" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Quel projet lançons-nous ?" })).toHaveCount(0);
  // The rail says it too, and offers the invitation.
  await expect(page.getByText("Aucun projet accessible pour le moment.")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Rejoindre un projet", exact: true }),
  ).toBeVisible();
});

test("L6 · a budget refusal shows above the composer, never folded away", async (context) => {
  const page = await open(context, `${base}&area=requests&view=chat`, {
    locale: "en",
    overrides: chatAnswers({ mode: "model", model: "deepseek-v4.1-flash", refusal: "CAP_REACHED" }),
  });
  const refusal = page.locator(".chat-dock output.error");
  await expect(refusal).toHaveText(chatWords.en.refusal);
  await expect(refusal).toBeVisible();
  await expect(page.locator(".chat-composer summary")).toContainText(
    "Real model: deepseek-v4.1-flash",
  );
  const [above, field] = await Promise.all(
    [refusal, page.locator(".chat-composer")].map((locator) => locator.boundingBox()),
  );
  assert.ok(above.y + above.height <= field.y, "the refusal ends where the composer begins");
});

test("L6 · the drafts panel opens from its icon with Start a draft first, and fits at 390 px", async (context) => {
  const page = await open(context, `${base}&area=requests&view=chat`, {
    locale: "fr",
    overrides: chatAnswers(),
  });
  const icon = page.getByRole("button", { name: chatWords.fr.drafts, exact: true });
  await expect(icon).toHaveAttribute("aria-pressed", "false");
  await icon.click();
  await expect(icon).toHaveAttribute("aria-pressed", "true");
  const panel = page.locator("#chat-panel-left");
  await expect(panel.locator(".chat-panel-body > :nth-child(2)")).toHaveClass("chat-new-draft");
  await expect(panel.getByRole("button", { name: "Commencer un brouillon" })).toBeVisible();
  // The pseudo-locale at 390 px: nothing scrolls sideways and the composer is still on screen.
  const narrow = await open(context, `${base}&area=requests&view=chat`, {
    locale: "en-XA",
    viewport: { width: 390, height: 844 },
    stored: { "crewmunk.locale": "en-XA" },
    overrides: chatAnswers(),
  });
  await expect(narrow.locator(".chat-turn")).toHaveCount(2);
  const { scrollWidth, clientWidth, bottom, height } = await narrow.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
    bottom: document.querySelector(".chat-composer").getBoundingClientRect().bottom,
    height: innerHeight,
  }));
  assert.ok(scrollWidth <= clientWidth, `chat: scrollWidth ${scrollWidth} > ${clientWidth}`);
  assert.ok(bottom <= height, `chat: the composer ends at ${bottom} in ${height}`);
});

// Review fix round of L6: keyboard paths. 1392x808 gives the Chat 976 to 1183 px: a draft panel
// opens inline there, over an index that closes, so the focus has to be moved on purpose.
const chatDraft = (title, n = 20) => ({
  id: `00000000-0000-4000-8000-0000000000${n}`,
  conversationId: chatMain,
  title,
  state: "draft",
  requestId: null,
  createdAt: chatStamp,
  updatedAt: chatStamp,
});
const openDrafts = async (context, overrides) => {
  const page = await open(context, `${base}&area=requests&view=chat`, {
    locale: "fr",
    viewport: { width: 1392, height: 808 },
    overrides,
  });
  await expect(page.locator(".chat-turn")).toHaveCount(2);
  const icon = page.getByRole("button", { name: chatWords.fr.drafts, exact: true });
  await icon.focus();
  await page.keyboard.press("Enter");
  const layout = page.locator(".chat-layout");
  await expect(layout).toHaveAttribute("data-left", "open");
  await expect(layout).toHaveAttribute("data-sheet", "false");
  return { page, icon, layout, close: page.locator("#chat-panel-right .chat-close") };
};

test("L6 · 1392x808, keyboard: choosing a draft moves the focus into its panel, Esc gives it back", async (context) => {
  const { page, icon, layout, close } = await openDrafts(
    context,
    chatAnswers(undefined, [chatDraft("Galerie plus rapide")]),
  );
  const item = page.locator("#chat-panel-left .chat-list").getByRole("button", {
    name: /Galerie plus rapide/,
  });
  await item.focus();
  await page.keyboard.press("Enter");
  await expect(layout).toHaveAttribute("data-right", "open");
  await expect(layout).toHaveAttribute("data-left", "closed");
  await expect(close).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(layout).toHaveAttribute("data-right", "closed");
  await expect(icon).toBeFocused();
});

test("L6 · 1392x808, keyboard: Enter in Titre du brouillon starts the draft and focuses its panel", async (context) => {
  const started = chatDraft("Fiche photo plus lisible", 21);
  const { page, layout, close } = await openDrafts(context, {
    ...chatAnswers(),
    [`POST ${chatPath}/conversations/${chatMain}/drafts`]: { draft: started },
  });
  const field = page.getByRole("textbox", { name: "Titre du brouillon" });
  await field.focus();
  await page.keyboard.type(started.title);
  await page.keyboard.press("Enter");
  await expect(layout).toHaveAttribute("data-right", "open");
  await expect(layout).toHaveAttribute("data-left", "closed");
  await expect(close).toBeFocused();
  expect(await writes(page)).toEqual([`POST ${chatPath}/conversations/${chatMain}/drafts`]);
});

test("L6 · the thread is one tab stop with a visible ring that shows every time; a time can be hovered", async (context) => {
  const page = await open(context, `${base}&area=requests&view=chat`, {
    locale: "en",
    overrides: chatAnswers(),
  });
  const turns = page.locator(".chat-turn");
  await expect(turns).toHaveCount(2);
  await expect(page.locator(".chat-turn[tabindex]")).toHaveCount(0);
  await page.getByRole("button", { name: chatWords.en.drafts, exact: true }).focus();
  await page.keyboard.press("Tab");
  const log = page.getByRole("log");
  await expect(log).toBeFocused();
  for (const time of await page.locator(".chat-turn-time").all())
    await expect(time).toHaveCSS("opacity", "1");
  expect(await log.evaluate((element) => getComputedStyle(element).outlineStyle)).not.toBe("none");
  // Off the thread the times hide again; hovering one keeps it (WCAG 1.4.13).
  await page.locator("#chat-title").focus();
  const time = turns.first().locator(".chat-turn-time");
  await expect(time).toHaveCSS("opacity", "0");
  await turns.first().hover();
  await expect(time).toHaveCSS("opacity", "1");
  await time.hover();
  await expect(time).toHaveCSS("opacity", "1");
});

test("L6 · the composer line: Esc anywhere closes the explanation, which also holds the privacy sentence", async (context) => {
  const page = await open(context, `${base}&area=requests&view=chat`, {
    locale: "en",
    overrides: chatAnswers(),
  });
  const words = chatWords.en;
  const composer = page.locator(".chat-composer");
  await composer.locator("summary").click();
  await expect(composer.locator("details")).toContainText(words.notice);
  await expect(composer.locator("details")).toContainText(words.private);
  // The description copy is hidden, so a reader is not told the sentence twice.
  await expect(page.locator("#chat-private-note")).toHaveAttribute("hidden", "");
  await expect(page.getByRole("textbox", { name: words.composer })).toHaveAccessibleDescription(
    words.private,
  );
  await page.getByRole("textbox", { name: words.composer }).focus();
  await page.keyboard.press("Escape");
  await expect(composer.getByText(words.notice)).toBeHidden();
  // The refusal status exists, empty, before any refusal.
  const status = page.locator(".chat-dock output.error");
  await expect(status).toHaveCount(1);
  await expect(status).toBeEmpty();
});

test("S8 · index.html no longer forces French; the browser language picks it", async (context) => {
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  context.after(() => browser.close());
  const english = await open(context, areas.review, { locale: "en", browser });
  assert.doesNotMatch(english.served, /<html[^>]*\slang=/);
  await expect(english.getByRole("region", { name: labels.en.decision })).toBeVisible();
  expect(await english.evaluate(() => document.documentElement.lang)).toBe("en");
  const french = await open(context, areas.review, { locale: "fr", browser });
  await expect(french.getByRole("region", { name: labels.fr.decision })).toBeVisible();
  expect(await french.evaluate(() => document.documentElement.lang)).toBe("fr");
});

test("S8 · switching fr→en→fr in Settings keeps a typed draft and the focus, retitles the window and sends nothing", async (context) => {
  const page = await open(context, areas.settings);
  await expect(page.locator("#settings-title")).toHaveText("Paramètres");
  // A draft in the layer (the invitation's address) survives a re-render in the other language.
  const draft = page.locator('input[name="targetEmail"]');
  await draft.fill("draft-kept@example.test");
  const picker = languageSwitch(page);
  await picker.focus();
  for (const locale of ["en", "fr"]) {
    await picker.selectOption(locale);
    await expect(draft).toHaveValue("draft-kept@example.test");
    await expect(page.locator("#settings-title")).toHaveText(
      locale === "en" ? "Settings" : "Paramètres",
    );
    expect(await page.evaluate(() => document.documentElement.lang)).toBe(locale);
    await expect(picker).toBeFocused();
    expect(await page.title()).toBe(settingsTitles[locale]);
  }
  expect(await writes(page)).toEqual([]);
});

test("S8 · the language choice is saved per person and survives a reload", async (context) => {
  const page = await open(context, areas.settings);
  await expect(page.locator("#settings-title")).toHaveText("Paramètres");
  await languageSwitch(page).selectOption("en");
  expect(await page.evaluate(() => localStorage.getItem("crewmunk.locale:reviewer-a"))).toBe("en");
  await page.reload();
  // The browser says French; the saved choice wins.
  await expect(page.locator("#settings-title")).toHaveText("Settings");
  expect(await page.title()).toBe(settingsTitles.en);
  // Before the session is known, the device key already gives English.
  expect(await page.evaluate(() => localStorage.getItem("crewmunk.locale"))).toBe("en");
  await page.evaluate(() => localStorage.setItem("fixture.holdSession", "1"));
  await page.reload();
  await expect(page.getByText("Checking the session…", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.lang)).toBe("en");
  expect(await writes(page)).toEqual([]);
});

test("S8 · the sign-in screen has the language switch and keeps its own choice", async (context) => {
  const page = await open(context, web, { overrides: { "GET /api/e1/session": undefined } });
  await expect(page.getByRole("heading", { name: "Connexion" })).toBeVisible();
  const picker = languageSwitch(page);
  await picker.focus();
  // Each language is named in itself.
  expect(await picker.locator("option").allTextContents()).toEqual(["English", "Français"]);
  expect(await picker.locator("option").evaluateAll((all) => all.map((o) => o.lang))).toEqual([
    "en",
    "fr",
  ]);
  await picker.selectOption("en");
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  await expect(picker).toBeFocused();
  expect(await page.evaluate(() => localStorage.getItem("crewmunk.locale"))).toBe("en");
  expect(await writes(page)).toEqual([]);
});

test("S8 · keyboard only: the sign-in switch is reached with Tab, changed by typing and keeps focus", async (context) => {
  const page = await open(context, web, { overrides: { "GET /api/e1/session": undefined } });
  await expect(page.getByRole("heading", { name: "Connexion" })).toBeVisible();
  const picker = languageSwitch(page);
  for (let presses = 0; presses < 10; presses++) {
    if (await picker.evaluate((element) => element === document.activeElement)) break;
    await page.keyboard.press("Tab");
  }
  await expect(picker).toBeFocused();
  // Type-ahead on the closed select: the platform's keyboard change on every OS.
  await page.keyboard.press("E");
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  await expect(picker).toBeFocused();
  // Focus moves on to the next control of the top bar, never back to the top of the page.
  await page.keyboard.press("Tab");
  expect(await page.evaluate(() => document.activeElement?.closest("header") !== null)).toBe(true);
  await page.keyboard.press("Shift+Tab");
  await expect(picker).toBeFocused();
  await page.waitForTimeout(1100); // the type-ahead buffer resets after about a second
  await page.keyboard.press("F");
  await expect(page.getByRole("heading", { name: "Connexion" })).toBeVisible();
  await expect(picker).toBeFocused();
  expect(await writes(page)).toEqual([]);
});

test("S8 · the pseudo-locale fits at 390×844 in every area", async (context) => {
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  context.after(() => browser.close());
  for (const [area, url] of Object.entries({ ...areas, projects: web })) {
    const page = await open(context, url, {
      browser,
      locale: "en-XA",
      viewport: { width: 390, height: 844 },
      stored: { "crewmunk.locale": "en-XA" },
    });
    // Settings is a layer whose title (an h1) sits in its own column, beside #content; elsewhere the
    // area's h1 is hidden, so the page is ready once it is there.
    await expect(page.locator("#content h1, #settings-title").first()).toBeAttached();
    expect(await page.evaluate(() => document.documentElement.lang)).toBe("en-XA");
    await page.evaluate(
      () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
    );
    const { scrollWidth, clientWidth } = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    assert.ok(scrollWidth <= clientWidth, `${area}: scrollWidth ${scrollWidth} > ${clientWidth}`);
    await page.context().close();
  }
});

const accentToken = (page) =>
  page.evaluate(() =>
    getComputedStyle(document.documentElement).getPropertyValue("--accent").trim(),
  );
const accentNames = {
  en: { group: "Accent colour", heather: "Heather", sky: "Sky", sage: "Sage" },
  fr: { group: "Couleur d’accent", heather: "Bruyère", sky: "Ciel", sage: "Sauge" },
};

for (const locale of ["en", "fr"])
  test(`D31 · Settings › Appearance: the accent defaults to Heather, applies at once and is kept (${locale})`, async (context) => {
    const page = await open(context, areas.settings, { locale, colorScheme: "light" });
    const names = accentNames[locale];
    const group = page.getByRole("radiogroup", { name: names.group });
    await expect(group).toBeVisible();
    await expect(group.getByRole("radio")).toHaveCount(7);
    await expect(group.getByRole("radio", { name: names.heather })).toBeChecked();
    expect(await accentToken(page)).toBe("#cbb2d8");
    // A person clicks the named swatch; its radio is visually hidden inside it.
    await group.getByText(names.sky, { exact: true }).click();
    expect(await page.evaluate(() => document.documentElement.dataset.accent)).toBe("blue");
    expect(await accentToken(page)).toBe("#a3dcf5");
    // Arrow keys move the choice; the focus ring shows on the chosen swatch.
    await page.keyboard.press("ArrowRight");
    await expect(group.getByRole("radio", { name: names.sage })).toBeChecked();
    await expect(group.getByRole("radio", { name: names.sage })).toBeFocused();
    expect(
      await page.evaluate(
        () => getComputedStyle(document.activeElement.closest("label")).outlineStyle,
      ),
    ).toBe("solid");
    expect(await accentToken(page)).toBe("#bcd6b4");
    // Stored per person, like the theme, and nothing is sent.
    expect(await page.evaluate(() => localStorage.getItem("crewmunk.accent:reviewer-a"))).toBe(
      "sage",
    );
    expect(await writes(page)).toEqual([]);
    await page.reload();
    await expect(group.getByRole("radio", { name: names.sage })).toBeChecked();
    expect(await accentToken(page)).toBe("#bcd6b4");
    await page.evaluate(() => {
      document.documentElement.dataset.theme = "dark";
    });
    expect(await accentToken(page)).toBe("#a9c9a0");
  });

const themeTiles = {
  en: { group: "Theme", system: "System", light: "Light", dark: "Dark" },
  fr: { group: "Thème", system: "Système", light: "Clair", dark: "Sombre" },
};

for (const locale of ["en", "fr"])
  test(`D31 · Settings › Appearance: the theme is three preview tiles, chosen by keyboard and kept (${locale})`, async (context) => {
    const page = await open(context, areas.settings, { locale, colorScheme: "light" });
    const names = themeTiles[locale];
    const group = page.getByRole("radiogroup", { name: names.group, exact: true });
    await expect(group.getByRole("radio")).toHaveCount(3);
    await expect(group.getByRole("radio", { name: names.system })).toBeChecked();
    const theme = () => page.evaluate(() => document.documentElement.dataset.theme ?? null);
    // Each tile draws its own palette whatever the theme shown: Light stays light, Dark dark.
    const page_ = (preview) =>
      page.evaluate(
        (p) =>
          getComputedStyle(document.querySelector(`[data-preview="${p}"] .mini`)).backgroundColor,
        preview,
      );
    expect([await page_("light"), await page_("dark")]).toEqual([
      "rgb(247, 246, 243)",
      darkPage.rgb,
    ]);
    await group.getByText(names.dark, { exact: true }).click();
    expect(await theme()).toBe("dark");
    expect([await page_("light"), await page_("dark")]).toEqual([
      "rgb(247, 246, 243)",
      darkPage.rgb,
    ]);
    // Settings has no top bar, so the tiles are the one control; the choice is kept for the person.
    await expect(themeSwitch(page)).toHaveCount(0);
    expect(await page.evaluate(() => localStorage.getItem("crewmunk.theme:reviewer-a"))).toBe(
      "dark",
    );
    // Arrow keys move the choice and the focus ring shows on the chosen tile.
    await page.keyboard.press("ArrowLeft");
    await expect(group.getByRole("radio", { name: names.light })).toBeChecked();
    await expect(group.getByRole("radio", { name: names.light })).toBeFocused();
    expect(await theme()).toBe("light");
    expect(
      await page.evaluate(
        () => getComputedStyle(document.activeElement.closest("label")).outlineStyle,
      ),
    ).toBe("solid");
    // Only the chosen tile carries the check.
    await expect(group.locator(".lucide-check")).toHaveCount(1);
    await expect(
      group.locator("label", { hasText: names.light }).locator(".lucide-check"),
    ).toHaveCount(1);
    expect(await page.evaluate(() => localStorage.getItem("crewmunk.theme:reviewer-a"))).toBe(
      "light",
    );
    expect(await writes(page)).toEqual([]);
    await page.reload();
    await expect(group.getByRole("radio", { name: names.light })).toBeChecked();
    expect(await theme()).toBe("light");
  });

test("D31 · a saved accent is painted before the app script runs", async (context) => {
  const page = await open(context, areas.settings, {
    colorScheme: "light",
    stored: { "crewmunk.accent": "rose" },
    holdScripts: true,
  });
  await expect
    .poll(() => page.evaluate(() => document.documentElement.dataset.accent))
    .toBe("rose");
  // The stylesheet may still be loading right after "commit": poll the token.
  await expect.poll(() => accentToken(page)).toBe("#e8b9c2");
  const unknown = await open(context, areas.settings, {
    colorScheme: "light",
    stored: { "crewmunk.accent": "neon" },
    holdScripts: true,
  });
  await expect.poll(() => unknown.evaluate(() => document.readyState)).not.toBe("loading");
  expect(await unknown.evaluate(() => "accent" in document.documentElement.dataset)).toBe(false);
});

const themeColors = (page) =>
  page.evaluate(() =>
    [...document.querySelectorAll('meta[name="theme-color"]')].map((meta) => meta.content),
  );

test("S8 · the theme tiles go light→dark→system in Settings, sending nothing", async (context) => {
  const page = await open(context, areas.settings, { colorScheme: "dark" });
  const group = page.getByRole("radiogroup", { name: "Thème", exact: true });
  await expect(group.getByRole("radio", { name: "Système" })).toBeChecked();
  const theme = () => page.evaluate(() => document.documentElement.getAttribute("data-theme"));
  await group.getByText("Clair", { exact: true }).click();
  expect(await theme()).toBe("light");
  expect(await themeColors(page)).toEqual(["#f7f6f3", "#f7f6f3"]);
  await group.getByText("Sombre", { exact: true }).click();
  expect(await theme()).toBe("dark");
  expect(await themeColors(page)).toEqual([darkPage.hex, darkPage.hex]);
  await group.getByText("Système", { exact: true }).click();
  expect(await theme()).toBe(null);
  expect(await themeColors(page)).toEqual(["#f7f6f3", darkPage.hex]);
  await expect(group.getByRole("radio", { name: "Système" })).toBeFocused();
  expect(await writes(page)).toEqual([]);
  expect(await page.evaluate(() => localStorage.getItem("crewmunk.theme:reviewer-a"))).toBe(
    "system",
  );
  // Signed in, no select is left for the theme: the top bar is the sign-in page's.
  await expect(page.getByRole("combobox", { name: labels.fr.theme })).toHaveCount(0);
});

test("S8 · the sign-in screen has the theme switch next to the language switch", async (context) => {
  const page = await open(context, web, { overrides: { "GET /api/e1/session": undefined } });
  await expect(page.getByRole("heading", { name: "Connexion" })).toBeVisible();
  const picker = themeSwitch(page);
  // Each option says what it sets, since only the selected one is visible.
  expect(await picker.locator("option").allTextContents()).toEqual([
    "Thème : système",
    "Thème : clair",
    "Thème : sombre",
  ]);
  await picker.selectOption("dark");
  expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe("dark");
  expect(await page.evaluate(() => localStorage.getItem("crewmunk.theme"))).toBe("dark");
  expect(await writes(page)).toEqual([]);
});

test("S8 · a theme chosen on the sign-in screen is kept and saved at sign-in", async (context) => {
  const page = await open(context, web, {
    colorScheme: "light",
    overrides: {
      ...chatAnswers(),
      "GET /api/e1/session": undefined,
      "POST /api/e1/login": { user: reviewer, expiresAt: "2026-12-27T00:00:00.000Z" },
    },
  });
  await expect(page.getByRole("heading", { name: "Connexion" })).toBeVisible();
  await themeSwitch(page).selectOption("dark");
  await page.getByLabel("Identifiant de recette").fill("reviewer-a@example.test");
  await page.getByLabel("Mot de passe").fill("synthetic-password");
  await page.getByRole("button", { name: "Se connecter", exact: true }).click();
  await onChat(page);
  await expect(themeSwitch(page)).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe("dark");
  expect(await page.evaluate(() => localStorage.getItem("crewmunk.theme:reviewer-a"))).toBe("dark");
});

test("S8 · at 390 px the switches share one right-aligned row under the brand on sign-in", async (context) => {
  const page = await open(context, web, {
    overrides: { "GET /api/e1/session": undefined },
    viewport: { width: 390, height: 844 },
  });
  await expect(page.locator("#content h1").first()).toBeVisible();
  const box = await page.evaluate(() => {
    const bar = document.querySelector("header.topbar").getBoundingClientRect();
    const brand = document.querySelector(".brand").getBoundingClientRect();
    const own = document.querySelector(".preferences").getBoundingClientRect();
    return { ownRow: own.top >= brand.bottom };
  });
  assert.equal(box.ownRow, true);
});

test("S8 · a person without a saved theme gets System after sign-in, not the device's", async (context) => {
  const page = await open(context, web, {
    stored: { "crewmunk.theme": "dark" },
    overrides: chatAnswers(),
  });
  await onChat(page);
  expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe(undefined);
});

test("S8 · a sign-out in progress says so and stays locked", async (context) => {
  const page = await open(context, web, { overrides: chatAnswers() });
  await onChat(page);
  await page.evaluate(() => {
    window.fixture.holdWrites = true;
  });
  await page.getByRole("button", { name: "Se déconnecter", exact: true }).click();
  await expect(page.getByText("Déconnexion en cours…", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Se déconnecter", exact: true })).toBeDisabled();
});

test("S8 · a saved theme is painted before the app script runs (no flash)", async (context) => {
  // The app bundle is never answered: only index.html can apply the theme here.
  const page = await open(context, areas.settings, {
    colorScheme: "light",
    stored: { "crewmunk.theme": "dark" },
    holdScripts: true,
  });
  await expect
    .poll(() => page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor))
    .toBe(darkPage.rgb);
  expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe("dark");
  expect(await themeColors(page)).toEqual([darkPage.hex, darkPage.hex]);
  expect(await page.evaluate(() => ["theme", "meta"].filter((name) => name in window))).toEqual([]);
  // A blocked storage leaves the system theme, without an error.
  const blocked = await open(context, areas.settings, { colorScheme: "light", holdScripts: true });
  await blocked.addInitScript(() => {
    Object.defineProperty(window, "localStorage", {
      get() {
        throw new DOMException("blocked", "SecurityError");
      },
    });
  });
  const errors = [];
  blocked.on("pageerror", (error) => errors.push(error.message));
  await blocked.reload({ waitUntil: "commit" });
  await expect
    .poll(() => blocked.evaluate(() => getComputedStyle(document.documentElement).backgroundColor))
    .toBe("rgb(247, 246, 243)");
  assert.deepEqual(errors, []);
});

// The sign-in screen's top bar with both switches, light and dark, 1440 and 390.
test("S8 · top-bar captures", { skip: !process.env.S8_CAPTURES }, async (context) => {
  const out = fileURLToPath(
    new URL("../../implementation/evidence/p4-final/captures/", import.meta.url),
  );
  await mkdir(out, { recursive: true });
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  context.after(() => browser.close());
  for (const [screen, url, overrides] of [["sign-in", web, { "GET /api/e1/session": undefined }]])
    for (const locale of ["en", "fr"])
      for (const colorScheme of ["light", "dark"])
        for (const [width, height] of [
          [1440, 900],
          [390, 844],
        ]) {
          const page = await open(context, url, {
            browser,
            locale,
            colorScheme,
            overrides,
            viewport: { width, height },
          });
          await expect(page.locator("#content h1").first()).toBeVisible();
          await page.mouse.move(0, height - 1);
          await page.locator("header.topbar").screenshot({
            path: `${out}/topbar-${screen}-${locale}-${width}-${colorScheme}.png`,
            animations: "disabled",
          });
          await page.context().close();
        }
});

test("API-S5-1 · the Review entry counts what waits on the reader; Review lists it first", async (context) => {
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  context.after(() => browser.close());
  const current = { ...request(eligible), reviewQueue: "needs_you" };
  const decided = {
    ...summary(current),
    id: "c724c9dd-24b9-42c0-b1fd-d788ba80552e",
    title: "Archive the old gallery",
    state: "ready",
    reviewQueue: "decided",
  };
  const overrides = {
    [`GET ${e3}/requests`]: {
      requests: [decided, { ...summary(current), reviewQueue: "needs_you" }],
    },
    [`GET ${e3}/requests/${current.id}`]: { request: current },
  };
  const words = {
    en: { count: "Needs you: 1", name: "Review, Needs you: 1", queues: ["Needs you", "Decided"] },
    fr: {
      count: "Vous attend : 1",
      name: "Revue, Vous attend : 1",
      queues: ["Vous attend", "Décidées"],
    },
  };
  for (const locale of ["en", "fr"]) {
    // Outside the workspace the shell reads the list; inside, the workspace reports it.
    for (const url of [areas.branches, areas.review]) {
      const page = await open(context, url, { locale, browser, overrides });
      await expect(page.locator("#nav-area-review .nav-count")).toHaveText(words[locale].count);
      // The count is read as part of the entry, after a pause.
      await expect(page.getByRole("link", { name: words[locale].name, exact: true })).toBeVisible();
      if (url === areas.branches) {
        // An area change keeps the last count instead of reading the list again.
        await page.evaluate((key) => {
          const listed = window.fixture.responses[key];
          window.fixture.responses[key] = {
            requests: listed.requests.map((row) => ({ ...row, reviewQueue: "needs_you" })),
          };
        }, `GET ${e3}/requests`);
        // Channels is a placeholder out of the rail (D46 L8): its address reads nothing (Usage and
        // Apps would read `/usage` and `/apps`, which this fixture does not answer). An address
        // change in the page, not a reload.
        await page.evaluate(() => {
          history.pushState(
            {},
            "",
            `?project=${location.search.match(/project=([^&]+)/)[1]}&area=channels`,
          );
          dispatchEvent(new PopStateEvent("popstate"));
        });
        await expect(page.locator("#content h1").first()).toBeVisible();
        // A read the change started would have landed by now.
        await page.waitForTimeout(500);
        await expect(page.locator("#nav-area-review .nav-count")).toHaveText(words[locale].count);
      }
      if (url === areas.review) {
        const board = page.locator(".workflow-board");
        await expect(board.locator("section[data-queue] h3")).toHaveText(words[locale].queues);
        await expect(board.locator("section[data-queue]").first()).toContainText(current.title);
      }
      await page.context().close();
    }
    // Moving from the open board to Review keeps the workspace, and so the count.
    const page = await open(context, areas.requests, { locale, browser, overrides });
    const count = page.locator("#nav-area-review .nav-count");
    await expect(count).toHaveText(words[locale].count);
    await page.locator("#nav-area-review").click();
    await expect(page.locator(".workflow-board section[data-queue] h3")).toHaveText(
      words[locale].queues,
    );
    await expect(count).toHaveText(words[locale].count);
    await page.context().close();
  }
});

// D46 (L8): the rail is lighter. Channels and Vault wait out of it until they work, and the two
// maps of Work are tabs at its top. P3 lot A brings Apps back, first of the lower group.
const railOf = (page) =>
  page.getByRole("navigation", { name: "Projets et navigation", exact: true });
const tabsOf = (page) => page.getByRole("navigation", { name: "Vues du travail", exact: true });
const tabLinks = (page) => tabsOf(page).getByRole("link");
const mapTitle = (page, name) => page.getByRole("heading", { name, level: 1, exact: true });

test("L8 · the rail has eight entries, with no Channels, Vault, Architecture or Branches", async (context) => {
  const page = await open(context, web, { overrides: chatAnswers() });
  await onChat(page);
  await expect(railOf(page).locator("a[id^='nav-']")).toHaveText([
    "Chat",
    "Demandes",
    "Travail",
    /^Revue/,
    "Planifié",
    "Apps",
    "Usage",
    "Paramètres",
  ]);
  await expect(railOf(page).getByText("Bientôt")).toHaveCount(0);
});

for (const kind of ["channels", "vault"])
  test(`L8 · the old address of ${kind} still reads, with no crash and no entry in the rail`, async (context) => {
    const page = await open(context, `${base}&area=${kind}`, { overrides: chatAnswers() });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await expect(page.locator("#coming-title")).toBeVisible();
    await expect(projectHeading(page, "Gallery project")).toBeAttached();
    await expect(railOf(page).locator("[aria-current='page']")).toHaveCount(0);
    await expect(page.getByText("Bientôt", { exact: false }).first()).toBeVisible();
    assert.deepEqual(errors, []);
  });

// P3 lot A: the address of Apps opens its screen, current in the rail, read only for a member.
test("L8 · the address of apps opens the Apps screen, current in the rail", async (context) => {
  const page = await open(context, `${base}&area=apps`, {
    overrides: {
      ...chatAnswers(),
      [`GET ${e3}/apps`]: { available: true, canEdit: false, apps: [] },
    },
  });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await expect(page.locator("#apps-title")).toBeVisible();
  await expect(railOf(page).locator("#nav-area-apps")).toHaveAttribute("aria-current", "page");
  await expect(page.getByText("GitHub (lecture seule)")).toBeVisible();
  await expect(page.locator("#coming-title")).toHaveCount(0);
  assert.deepEqual(errors, []);
});

test("L8 · team: Work opens on Tableau, Branches, Architecture tabs, with the right current one", async (context) => {
  const page = await open(context, areas.work);
  await expect(railOf(page).locator("#nav-area-work")).toHaveAttribute("aria-current", "page");
  await expect(tabLinks(page)).toHaveText(["Tableau", "Branches", "Architecture"]);
  await expect(tabLinks(page).nth(0)).toHaveAttribute("aria-current", "page");
  await expect(tabLinks(page).nth(1)).not.toHaveAttribute("aria-current");
  // Real addresses: the tabs are links, so a modified click opens them in a new tab.
  await expect(tabLinks(page).nth(1)).toHaveAttribute("href", /area=work&view=branches/);
  await expect(tabLinks(page).nth(2)).toHaveAttribute("href", /area=work&view=architecture/);
});

test("L8 · a tab opens its map, titled and focused, and Work stays the current entry of the rail", async (context) => {
  const page = await open(context, areas.work);
  await tabLinks(page).nth(1).click();
  await expect(page).toHaveURL(areas.branches);
  await expect(mapTitle(page, "Branches du projet")).toBeFocused();
  // The same tabs sit under the map's title, Branches current; Work keeps the rail's mark.
  await expect(tabLinks(page)).toHaveText(["Tableau", "Branches", "Architecture"]);
  await expect(tabLinks(page).nth(1)).toHaveAttribute("aria-current", "page");
  await expect(railOf(page).locator("#nav-area-work")).toHaveAttribute("aria-current", "page");
  expect(await page.title()).toBe("Branches · Gallery project — Crewmunk");
  // The tabs sit above the title, in the same place on the board: Shift+Tab reaches them, last first.
  for (const index of [2, 1, 0]) {
    await page.keyboard.press("Shift+Tab");
    await expect(tabLinks(page).nth(index)).toBeFocused();
  }
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await expect(tabLinks(page).nth(2)).toBeFocused();
  await tabLinks(page).nth(2).press("Enter");
  await expect(page).toHaveURL(`${base}&area=work&view=architecture`);
  await expect(mapTitle(page, "Architecture du projet")).toBeFocused();
  await expect(tabLinks(page).nth(2)).toHaveAttribute("aria-current", "page");
  // Tableau leads back to the board, whose hidden title takes the focus.
  await tabLinks(page).nth(0).click();
  await expect(page).toHaveURL(areas.work);
  await expect(page.locator("main#content h1")).toHaveText("Travail · Gallery project");
  await expect(page.locator("main#content h1")).toBeFocused();
  await expect(tabLinks(page).nth(0)).toHaveAttribute("aria-current", "page");
  // Back restores the previous map.
  await page.goBack();
  await expect(mapTitle(page, "Architecture du projet")).toBeVisible();
});

test("L8 · solo: Tableau and Architecture only, and a Branches address falls back to Architecture", async (context) => {
  const page = await open(context, areas.work, { overrides: soloSession });
  await expect(tabLinks(page)).toHaveText(["Tableau", "Architecture"]);
  const direct = await open(context, areas.branches, { overrides: soloSession });
  await expect(mapTitle(direct, "Architecture du projet")).toBeVisible();
  await expect(tabLinks(direct)).toHaveText(["Tableau", "Architecture"]);
  await expect(tabLinks(direct).nth(1)).toHaveAttribute("aria-current", "page");
});

test("L8 · the tabs speak English and fit a 375 px window", async (context) => {
  const page = await open(context, areas.work, {
    locale: "en",
    viewport: { width: 375, height: 812 },
  });
  const english = page.getByRole("navigation", { name: "Work views", exact: true });
  await expect(english.getByRole("link")).toHaveText(["Board", "Branches", "Architecture"]);
  assert.equal((await pageScrolls(page)).sideways, false);
});

test("L8 · no other area shows the tabs", async (context) => {
  for (const url of [areas.requests, areas.review, `${base}&area=requests&view=chat`]) {
    const page = await open(context, url, { overrides: chatAnswers() });
    await expect(page.locator("main#content")).toBeVisible();
    await expect(tabsOf(page)).toHaveCount(0);
  }
});

// D46 L5 carry-over: a long list hides the open project.
const uuidOf = (n) => `${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`;
const listOf = (count, at) => {
  const others = Array.from({ length: count - 1 }, (_, index) => ({
    ...project(["project.read"]),
    id: uuidOf(index + 1),
    name: `Projet ${String(index + 1).padStart(2, "0")}`,
  }));
  return {
    others,
    projects: [...others.slice(0, at), project(reviewerRights), ...others.slice(at)],
  };
};
// A person lands on the Chat of the project opened last (D45): the one the fixture answers.
const lastGallery = { "crewmunk.lastProject:reviewer-a": projectId };
// The Chat's answers for another project: the same, with its id (a read refused would drop it).
const chatFor = (id) =>
  Object.fromEntries(
    Object.entries(chatAnswers()).map(([key, body]) => [
      key.replace(projectId, id),
      JSON.parse(JSON.stringify(body).replaceAll(projectId, id)),
    ]),
  );
const answersFor = ({ others, projects }) => ({
  ...chatAnswers(),
  ...organizations,
  "GET /api/e1/projects": { projects },
  ...Object.fromEntries(
    others.flatMap((item) => [
      [`GET /api/e1/projects/${item.id}`, { project: item }],
      ...Object.entries(chatFor(item.id)),
    ]),
  ),
});

test("L8 · with 25 projects the open one is scrolled into view in the rail, areas included", async (context) => {
  const list = listOf(25, 21);
  const page = await open(context, `${base}&area=requests&view=chat`, {
    viewport: { width: 1392, height: 808 },
    overrides: answersFor(list),
  });
  await onChat(page);
  const visible = async (selector) => {
    const box = await page.locator(selector).boundingBox();
    return box.y >= 0 && box.y + box.height <= 808;
  };
  await expect.poll(() => visible("#rail-project")).toBe(true);
  assert.equal(await visible("#nav-area-review"), true, "its areas are in view too");
  // Choosing a project far down the list, then one at the top, keeps the open one in view.
  for (const name of ["Projet 24", "Projet 01"]) {
    await projectLink(page, name).click();
    await expect(page.locator("#rail-project")).toHaveText(name);
    await expect.poll(() => visible("#rail-project")).toBe(true);
  }
  assert.equal((await pageScrolls(page)).sideways, false);
});

// D46 L5 carry-over: Back and Cancel around "Nouveau projet".
test("L8 · Cancel on Nouveau projet leaves no duplicate entry: Back from the Chat leaves the app", async (context) => {
  const page = await open(context, web, { overrides: { ...chatAnswers(), ...organizations } });
  await onChat(page);
  await page.getByRole("button", { name: "Nouveau projet", exact: true }).click();
  await expect(newProjectHeading(page)).toBeVisible();
  await page.getByRole("button", { name: "Annuler", exact: true }).click();
  await onChat(page);
  await expect(page).toHaveURL(chatAddress);
  // The page it returns to is announced by its title, as on any arrival.
  await expect(page.locator("#chat-title")).toBeFocused();
  await page.goBack();
  expect(page.url()).not.toContain("project=");
});

test("L8 · Back from Nouveau projet returns to the Chat, and Forward never shows an empty page", async (context) => {
  const page = await open(context, web, { overrides: { ...chatAnswers(), ...organizations } });
  await onChat(page);
  await page.getByRole("button", { name: "Nouveau projet", exact: true }).click();
  await expect(newProjectHeading(page)).toBeVisible();
  await page.goBack();
  await onChat(page);
  await expect(page).toHaveURL(chatAddress);
  // Forward is the empty address again, with nothing open: it leads to the Chat, not to a blank page.
  await page.goForward();
  await expect(page).toHaveURL(/view=chat/);
  await expect(page.locator("#chat-title")).toBeAttached();
  await expect(page.locator("main#content")).not.toBeEmpty();
});

test("L8 · New project clicked twice, then Cancel: back to where it was opened from, no duplicate entry", async (context) => {
  const page = await open(context, areas.work, {
    overrides: { ...chatAnswers(), ...organizations },
  });
  await expect(tabLinks(page).first()).toBeVisible();
  const create = page.getByRole("button", { name: "Nouveau projet", exact: true });
  await create.click();
  await expect(newProjectHeading(page)).toBeVisible();
  await create.click();
  await page.getByRole("button", { name: "Annuler", exact: true }).click();
  // Work, not the last project's Chat, and the history holds it once.
  await expect(page).toHaveURL(areas.work);
  await expect(tabLinks(page).first()).toBeVisible();
  await page.goBack();
  expect(page.url()).not.toContain("project=");
});

test("L8 · Back onto the empty address, after a project was chosen from the creation page, lands on a Chat", async (context) => {
  const list = listOf(3, 1);
  const page = await open(context, web, { stored: lastGallery, overrides: answersFor(list) });
  await onChat(page);
  await page.getByRole("button", { name: "Nouveau projet", exact: true }).click();
  await expect(newProjectHeading(page)).toBeVisible();
  await projectLink(page, "Projet 02").click();
  await expect(page.locator("#rail-project")).toHaveText("Projet 02");
  await page.goBack();
  // The empty address is no place: it leads to a Chat, whose title takes the focus.
  await expect(page).toHaveURL(/view=chat/);
  await expect(page.locator("#chat-title")).toBeAttached();
  await expect(page.locator("#chat-title")).toBeFocused();
});

test("L9 · Back onto the empty creation address returns to the Chat it was opened from, not the last one opened", async (context) => {
  const list = listOf(3, 1);
  const page = await open(context, web, { stored: lastGallery, overrides: answersFor(list) });
  await onChat(page);
  await page.getByRole("button", { name: "Nouveau projet", exact: true }).click();
  await expect(newProjectHeading(page)).toBeVisible();
  await projectLink(page, "Projet 02").click();
  await expect(page.locator("#rail-project")).toHaveText("Projet 02");
  await page.goBack();
  await expect(page).toHaveURL(chatAddress);
  await onChat(page);
  await expect(page.locator("#chat-title")).toBeFocused();
  // The address was replaced, not left behind: Forward does not show an empty page either.
  await page.goForward();
  await expect(page).toHaveURL(/project=00000002-/);
  await expect(page.locator("#rail-project")).toHaveText("Projet 02");
});

// D46 L5 carry-over: the heading levels of the Chat.
test("L8 · the Chat's headings never skip a level", async (context) => {
  const page = await open(context, web, {
    overrides: chatAnswers(undefined, [
      {
        id: "00000000-0000-4000-8000-0000000000d1",
        conversationId: chatMain,
        title: "Vignettes à la demande",
        state: "draft",
        requestId: null,
        createdAt: chatStamp,
        updatedAt: chatStamp,
      },
    ]),
  });
  await onChat(page);
  const levels = await page
    .locator("#content :is(h1, h2, h3, h4, h5, h6)")
    .evaluateAll((all) => all.map((h) => [Number(h.tagName[1]), h.textContent.trim()]));
  assert.equal(levels[0][0], 1);
  levels.reduce((previous, [level, text]) => {
    assert.ok(level <= previous + 1, `"${text}" is an h${level} after an h${previous}`);
    return level;
  }, 1);
  assert.ok(
    levels.some(([, text]) => text === "Brouillons et demandes"),
    "the drafts heading is there",
  );
});

// D46 L5 carry-over: the foot of the rail is never out of the window.
for (const [width, height, label, extra] of [
  [1232, 688, "team", organizations],
  [1392, 808, "team", organizations],
  [1232, 688, "solo", soloSession],
])
  test(`L8 · the rail's foot stays in the window at ${width}x${height} (${label})`, async (context) => {
    const small = await open(context, web, {
      viewport: { width, height },
      stored: lastGallery,
      overrides: { ...answersFor(listOf(3, 1)), ...extra },
    });
    await onChat(small);
    const foot = await small.locator(".rail-foot").boundingBox();
    assert.ok(foot.y + foot.height <= height, `the foot ends at ${foot.y + foot.height}px`);
    const size = await pageScrolls(small);
    assert.ok(size.page <= size.window, `the page is ${size.page}px in ${size.window}px`);
    // A long list scrolls inside the rail; the foot stays where it is.
    const long = await open(context, web, {
      viewport: { width, height },
      stored: lastGallery,
      overrides: { ...answersFor(listOf(25, 21)), ...extra },
    });
    await onChat(long);
    const kept = await long.locator(".rail-foot").boundingBox();
    assert.ok(
      kept.y + kept.height <= height,
      `with 25 projects the foot ends at ${kept.y + kept.height}px`,
    );
  });

// D46 L5 carry-over: language and theme with no open project.
test("L8 · first run, solo: the rail reaches Settings, where the language and the theme are", async (context) => {
  const page = await open(context, web, { overrides: noProject(organizations, true) });
  await expect(
    page.getByRole("heading", { name: "Quel projet lançons-nous ?", level: 1 }),
  ).toBeVisible();
  await railOf(page).getByRole("button", { name: "Paramètres", exact: true }).click();
  await expect(page.locator("#settings-title")).toHaveText("Paramètres");
  await expect(page.getByRole("radiogroup", { name: "Thème", exact: true })).toBeVisible();
  // Nothing of a project: no memory, no project group.
  await expect(page.getByRole("button", { name: /Mémoire/ })).toHaveCount(0);
  await languageSwitch(page).selectOption("en");
  await expect(page.locator("#settings-title")).toHaveText("Settings");
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await expect(page.locator("#settings-title")).toHaveCount(0);
  await expect(
    page
      .getByRole("navigation", { name: "Projects and navigation", exact: true })
      .getByRole("button", { name: "Settings", exact: true }),
  ).toBeFocused();
});

test("L8 · Settings opened with no project takes the focus on its title", async (context) => {
  const page = await open(context, web, { overrides: noProject(organizations, true) });
  await railOf(page).getByRole("button", { name: "Paramètres", exact: true }).click();
  await expect(page.locator("#settings-title")).toBeFocused();
});

test("L8 · solo first run: the typed name and need survive Settings and Retour", async (context) => {
  const page = await open(context, web, { overrides: noProject(organizations, true) });
  await page.getByLabel("Nom du projet").fill("Galerie du soir");
  await page.getByLabel("Besoin", { exact: true }).fill("Une galerie rapide");
  await railOf(page).getByRole("button", { name: "Paramètres", exact: true }).click();
  await expect(page.locator("#settings-title")).toBeVisible();
  await expect(page.locator("main#content")).toHaveCount(1);
  await page.getByRole("button", { name: "Retour", exact: true }).click();
  await expect(page.getByLabel("Nom du projet")).toHaveValue("Galerie du soir");
  await expect(page.getByLabel("Besoin", { exact: true })).toHaveValue("Une galerie rapide");
});

test("L8 · team Nouveau projet page: the typed name survives Settings and Escape", async (context) => {
  const page = await open(context, web, { overrides: { ...chatAnswers(), ...organizations } });
  await onChat(page);
  await page.getByRole("button", { name: "Nouveau projet", exact: true }).click();
  await expect(newProjectHeading(page)).toBeVisible();
  await page.getByLabel("Nom du projet").fill("Brouillon d’équipe");
  await railOf(page).getByRole("button", { name: "Paramètres", exact: true }).click();
  await expect(page.locator("#settings-title")).toBeVisible();
  // The page under the layer is hidden, and so is its id: one main#content, the layer's.
  await expect(page.locator("main#content")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(newProjectHeading(page)).toBeVisible();
  // Escape leaves Settings only: the hidden page's own Escape must not close it (and Back, losing
  // the draft), so the address stays the empty one and the draft stays, after a pause.
  await page.waitForTimeout(400);
  await expect(page).toHaveURL(`${web}/`);
  await expect(newProjectHeading(page)).toBeVisible();
  await expect(page.getByLabel("Nom du projet")).toHaveValue("Brouillon d’équipe");
  await expect(page.locator("main#content")).toHaveCount(1);
});

test("L8 · team without any project: Escape leaves the same Settings layer", async (context) => {
  const page = await open(context, web, { overrides: noProject(organizations) });
  await railOf(page).getByRole("button", { name: "Paramètres", exact: true }).click();
  await expect(page.locator("#settings-title")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("#settings-title")).toHaveCount(0);
  await expect(
    page.getByRole("heading", { name: "Quel projet lançons-nous ?", level: 1 }),
  ).toBeVisible();
});
