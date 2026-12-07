// After pnpm build, run node --test quality/e7/workflow-background.test.mjs.
import { createHash } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { E3ErrorMessages } from "@crewmunk/contracts";
import { chromium, expect } from "@playwright/test";
import {
  config,
  detail,
  plan,
  preview,
  previewId,
  projectId,
  rule,
  run,
  time,
  user,
} from "../../apps/web/test/workflow-fixtures.ts";
import {
  openProjectRequests,
  projectHeading as pageTitle,
  projectLink,
} from "../e2e/project-rail.mjs";

const web = "https://crewmunk.e7.test";
const dist = fileURLToPath(new URL("../../apps/web/dist/", import.meta.url));
// S5: the candidate card's status always holds its plain sentence; before any decision is
// recorded it asks for one or names who it waits for, and announces no outcome.
const openCandidateLead =
  /^(?:Acceptez cette candidate ou demandez une correction\.|Cette candidate attend la décision d(?:e |u ).+\.)$/;
// A lost decision response is first-class: the card says the outcome is unknown, never decided.
const unknownCandidateLead =
  "Votre décision n’a peut-être pas été enregistrée. Vérifiez la candidate avant de décider à nouveau.";
const e3 = `/api/e3/projects/${projectId}`;
const e5 = `/api/e5/projects/${projectId}`;
const e6 = `/api/e6/projects/${projectId}`;
const project = {
  id: projectId,
  name: "Projet E7",
  organization: { id: "77777777-7777-4777-8777-777777777777", name: "Organisation E7" },
  capabilities: ["project.read", "project.submit_requests"],
};
const gallery = { sourceSha: "a".repeat(40), sha256: "a".repeat(64) };
function chatReads(id = projectId) {
  const path = `/api/chat/projects/${id}`;
  const conversation = {
    id: "00000000-0000-4000-8000-000000000001",
    projectId: id,
    title: "Main",
    isDefault: true,
    createdAt: time,
    updatedAt: time,
  };
  return {
    [`${path}/conversations`]: {
      defaultConversationId: conversation.id,
      conversations: [conversation],
    },
    [`${path}/conversations/${conversation.id}`]: {
      conversation,
      messages: [],
      hasEarlier: false,
      hasLater: false,
      drafts: [],
      iris: { mode: "simulated" },
      summary: null,
    },
    [`${path}/drafts`]: { drafts: [] },
  };
}
// A second project opens on its Chat from the rail (D46 L5): its Chat reads must answer too.
const chatOverrides = (id) =>
  Object.fromEntries(Object.entries(chatReads(id)).map(([path, body]) => [`GET ${path}`, body]));
const responses = {
  "/api/e1/session": { user, expiresAt: time },
  "/api/e1/projects": { projects: [project] },
  [`/api/e1/projects/${projectId}`]: { project },
  [`${e3}/config`]: {
    ...config,
    capabilities: { ...config.capabilities, current: project.capabilities },
  },
  [`${e3}/roles`]: { assignments: [] },
  // TASK-KANBAN K2: Work reads its task board; empty unless a test serves cards.
  [`${e3}/task-board`]: { tasks: [] },
  [`${e5}/config`]: { enabled: true, route: "/", screen: "Galerie", base: gallery },
  [`${e6}/config`]: { enabled: true },
  // The session opens on the Chat of a project (D45): without these three reads the shell would
  // take the Chat's 404 for lost access and drop the project from the list.
  ...chatReads(),
};
const requestSummary = Object.fromEntries(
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
  ].map((key) => [key, detail[key]]),
);

async function openWorkflow(
  context,
  overrides = {},
  enableGalleryCollaboration = true,
  linkedOffline = false,
  // { search, lang }: open this address directly, optionally under another document language.
  entry = null,
) {
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  context.after(() => browser.close());
  // S8: the browser language picks French; another language is the saved pre-sign-in choice.
  const page = await browser.newPage({ locale: "fr-FR" });
  page.setDefaultTimeout(5000);
  if (entry?.lang)
    await page.addInitScript((lang) => localStorage.setItem("crewmunk.locale", lang), entry.lang);
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== web || !/^\/(?:assets\/[\w.-]+\.(?:css|js))?$/.test(url.pathname)) {
      await route.abort();
      return;
    }
    const path = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
    await route.fulfill({ path: join(dist, path) });
  });
  await page.addInitScript(
    ({
      responses,
      overrides,
      requestPath,
      submissionPath,
      confirmationPath,
      enabledPath,
      projectConfigPath,
      projectPath,
      galleryConfigPath,
      previewPath,
      resultPath,
      decisionPath,
      enableGalleryCollaboration,
      linkedOffline,
    }) => {
      const state = {
        list: [],
        listReads: 0,
        resultReads: 0,
        results: [],
        streams: 0,
        opened: [],
        refused: [],
        catalog: [],
        catalogReads: 0,
        prepare: [],
        confirmations: [],
        previews: [],
        decisions: [],
        writes: [],
        failures: {},
        hold: false,
        holdCatalog: false,
        holdResult: false,
        holdPaths: [],
        heldRequests: [],
        reads: {},
        access: true,
        overrides,
      };
      window.workflowFixture = state;
      class FixtureStream extends EventTarget {
        static CLOSED = 2;
        readyState = 0;
        constructor() {
          super();
          state.streams++;
          state.opened.push(performance.now());
          state.interrupt = () => this.onerror?.(new Event("error"));
          // EventSource hides the status: a 429 or 503 answer closes the source.
          state.refuse = () => {
            state.refused.push(performance.now());
            this.readyState = FixtureStream.CLOSED;
            this.onerror?.(new Event("error"));
          };
          state.reconnect = (revision) => {
            this.onopen?.(new Event("open"));
            state.emit(revision);
          };
          state.revoke = () => this.dispatchEvent(new Event("revoked"));
          state.emit = (revision) =>
            this.dispatchEvent(
              new MessageEvent("revision", {
                data: JSON.stringify({ revision }),
                lastEventId: revision,
              }),
            );
        }
        close() {}
      }
      window.EventSource = FixtureStream;
      function held(entries, options) {
        return new Promise((resolve, reject) => {
          entries.push({
            options,
            respond: (body, status = 200) => resolve(Response.json(body, { status })),
            loseResponse: () => reject(new TypeError("Fixture lost the HTTP response")),
          });
        });
      }
      window.fetch = async (url, options) => {
        const method = options?.method ?? "GET";
        if (method === "GET") state.reads[url] = (state.reads[url] ?? 0) + 1;
        else state.writes.push({ method, url, body: options.body });
        if (linkedOffline && !navigator.onLine && url.startsWith("/api/"))
          throw new TypeError("Fixture transport is offline");
        // A revoked member reads neither the workflow nor the project itself (the real API).
        if (
          !state.access &&
          (url === projectConfigPath || url === enabledPath || url === projectPath)
        )
          return Response.json(null, { status: 404 });
        if (method === "GET" && url === requestPath) state.listReads++;
        if (method === "GET" && url === resultPath) {
          state.resultReads++;
          if (state.holdResult) return held(state.results, options);
        }
        if (method === "GET" && url === galleryConfigPath) {
          state.catalogReads++;
          if (state.holdCatalog) return held(state.catalog, options);
        }
        const failure = state.failures[`${method} ${url}`];
        if (failure) return Response.json(failure.body, { status: failure.status });
        if (state.holdPaths.includes(`${method} ${url}`)) return held(state.heldRequests, options);
        const overridden = state.overrides[`${method} ${url}`];
        if (overridden !== undefined)
          return Response.json(overridden, { status: overridden === null ? 404 : 200 });
        if (!enableGalleryCollaboration && (url === enabledPath || url === galleryConfigPath))
          return Response.json(null, { status: 404 });
        if (url === requestPath)
          return state.hold ? held(state.list, options) : Response.json({ requests: [] });
        if (url === submissionPath && options?.method === "POST")
          return held(state.prepare, options);
        if (url === confirmationPath && method === "POST")
          return held(state.confirmations, options);
        if (method === "POST" && (url === previewPath || url === `${resultPath}/preview`))
          return held(state.previews, options);
        if (url === decisionPath && options?.method === "POST")
          return held(state.decisions, options);
        return Response.json(responses[url] ?? null, { status: responses[url] ? 200 : 404 });
      };
    },
    {
      responses,
      overrides,
      requestPath: `${e3}/requests`,
      submissionPath: `${e3}/submission-previews`,
      confirmationPath: `${e3}/submission-previews/${previewId}/confirm`,
      enabledPath: `${e6}/config`,
      projectConfigPath: `${e3}/config`,
      projectPath: `/api/e1/projects/${projectId}`,
      galleryConfigPath: `${e5}/config`,
      previewPath: `${e5}/preview`,
      resultPath: `${e5}/requests/${detail.id}`,
      decisionPath: `${e5}/requests/${detail.id}/decision`,
      enableGalleryCollaboration,
      linkedOffline,
    },
  );

  await page.goto(`${web}/${entry?.search ?? ""}`);
  if (entry) return page;
  await openProjectRequests(page, project.name);
  if (linkedOffline) {
    const link = page.getByRole("button", { name: "Ouvrir la première demande", exact: true });
    await expect(link).toBeEnabled();
    await page.context().setOffline(true);
    await link.click();
  } else {
    // S6: the Requests area is the request list; no entry opens it.
    await expect(
      page.getByRole("region", { name: "Demandes et décisions du projet" }),
    ).toBeVisible();
  }
  return page;
}

const areaNames = {
  requests: /^(?:Demandes|Requests)$/,
  review: /^(?:Revue|Review)(?:,|$)/,
  work: /^(?:Travail|Work)$/,
};
/** Follows the open request into another area (S6), from the project navigation. */
async function toArea(page, area) {
  const link = page
    .getByRole("navigation", { name: /^(?:Projets et navigation|Projects and navigation)$/ })
    .getByRole("link", { name: areaNames[area] });
  await link.click();
  await expect(link).toHaveAttribute("aria-current", "page");
}
/** UI-FLOW U4: opens the request's one « Détails » (its forms and history), never shuts it. */
async function openMore(request) {
  const more = request.locator("details.workflow-request-more");
  if (!(await more.evaluate((node) => node.open))) await more.locator(":scope > summary").click();
}
/** Runs checks on the part of the request another area shows, then comes back (S6). */
async function inArea(page, area, back, check) {
  await toArea(page, area);
  await check();
  await toArea(page, back);
}

const submissionTransitions = [
  {
    label: "préparation",
    queue: "prepare",
    trigger: "Préparer l’aperçu de soumission",
    target: { role: "heading", name: "Contenu exact de la soumission" },
    result: preview,
  },
  {
    label: "confirmation",
    queue: "confirmations",
    trigger: "Confirmer cette soumission",
    target: { role: "button", name: "Transmettre au projet" },
    result: { ...preview, confirmed: true },
  },
];

async function answerSubmission(page, queue, record) {
  await expect
    .poll(() => page.evaluate((queue) => window.workflowFixture[queue].length, queue))
    .toBe(1);
  await page.evaluate(
    ({ queue, record }) => window.workflowFixture[queue][0].respond({ preview: record }),
    { queue, record },
  );
}

for (const transition of submissionTransitions) {
  for (const input of ["au clavier", "à la souris"]) {
    for (const movesAway of [true, false]) {
      const scenario = movesAway
        ? "conserve le focus choisi ailleurs"
        : "guide vers l’étape suivante";
      test(`E7 · soumission · ${transition.label} ${input} ${scenario}`, async (context) => {
        const page = await openWorkflow(context);
        await page.getByRole("button", { name: "Nouvelle demande", exact: true }).click();
        const form = page.getByRole("region", { name: "Nouvelle demande", exact: true });
        await form
          .getByRole("textbox", { name: "Titre de la nouvelle demande", exact: true })
          .fill("Modification publique");
        await form
          .getByRole("textbox", { name: "Modification souhaitée", exact: true })
          .fill("Modifier le formulaire");
        await form
          .getByRole("textbox", { name: "Résultat attendu", exact: true })
          .fill("Afficher le champ");
        await form
          .getByRole("textbox", { name: "Critères — un par ligne", exact: true })
          .fill("Champ présent");

        if (transition.queue === "confirmations") {
          await form
            .getByRole("button", { name: submissionTransitions[0].trigger, exact: true })
            .click();
          await answerSubmission(page, "prepare", preview);
        }
        const trigger = form.getByRole("button", { name: transition.trigger, exact: true });
        const destination = form.getByRole(transition.target.role, {
          name: transition.target.name,
          exact: true,
        });
        if (input === "au clavier") await trigger.press("Enter");
        else await trigger.click();
        await expect
          .poll(() =>
            page.evaluate((queue) => window.workflowFixture[queue].length, transition.queue),
          )
          .toBe(1);

        if (movesAway) {
          // A control after the form; the invitation form that served here moved to the new-project page (L4).
          const elsewhere = page.getByRole("button", { name: "Kanban", exact: true });
          if (input === "au clavier") {
            for (let step = 0; step < 40; step++) {
              if (await elsewhere.evaluate((element) => element === document.activeElement)) break;
              await page.keyboard.press("Tab");
            }
          } else await elsewhere.click();
          await expect(elsewhere).toBeFocused();
          await answerSubmission(page, transition.queue, transition.result);
          await expect(destination).toBeVisible();
          if (transition.queue === "confirmations") await expect(destination).toBeEnabled();
          await expect(elsewhere).toBeFocused({ timeout: 1000 });
        } else {
          await answerSubmission(page, transition.queue, transition.result);
          await expect(destination).toBeFocused();
        }
      });
    }
  }
}

test("E7 · une lecture SSE lente préserve le focus et cède la place à une action", async (context) => {
  const page = await openWorkflow(context);
  await page.getByRole("button", { name: "Nouvelle demande", exact: true }).click();
  const form = page.getByRole("region", { name: "Nouvelle demande", exact: true });
  const title = form.getByRole("textbox", { name: "Titre de la nouvelle demande", exact: true });
  await form.getByRole("textbox", { name: "Modification souhaitée", exact: true }).fill("Modifier");
  await form.getByRole("textbox", { name: "Résultat attendu", exact: true }).fill("Vérifier");
  await form.getByRole("textbox", { name: "Critères — un par ligne", exact: true }).fill("Critère");
  await title.fill("Brouillon");
  await expect.poll(() => page.evaluate(() => typeof window.workflowFixture.emit)).toBe("function");
  const heldReads = () => page.evaluate(() => window.workflowFixture.list.length);
  await page.evaluate(() => {
    window.workflowFixture.hold = true;
    window.workflowFixture.emit("1");
  });
  await expect.poll(heldReads).toBe(1);
  await expect(title).toBeFocused({ timeout: 1500 });
  await title.press("End");
  await page.keyboard.insertText(" conservé");

  await form.getByRole("button", { name: "Préparer l’aperçu de soumission", exact: true }).click();
  const sent = () =>
    page.evaluate(() =>
      window.workflowFixture.prepare.map(({ options }) => JSON.parse(options.body).source.title),
    );
  await expect.poll(sent).toEqual(["Brouillon conservé"]);
  await expect
    .poll(() => page.evaluate(() => window.workflowFixture.list[0].options.signal.aborted))
    .toBe(true);
  const stale = "Lecture de fond périmée";
  await page.evaluate(
    (request) => {
      window.workflowFixture.emit("2");
      window.workflowFixture.list[0].respond({ requests: [request] });
    },
    { ...requestSummary, title: stale },
  );
  await expect(page.getByText("Préparation de la soumission…", { exact: true })).toBeVisible();
  expect(await heldReads()).toBe(1);

  await page.evaluate(
    (record) => window.workflowFixture.prepare[0].respond({ preview: record }),
    preview,
  );
  await expect(page.getByRole("region", { name: "Aperçu de soumission au projet" })).toBeVisible();
  await expect.poll(heldReads).toBe(2);
  await expect(page.getByText(stale, { exact: true })).toHaveCount(0);

  // Process a notification that arrives during a read once that read finishes.
  await page.evaluate(async () => {
    window.workflowFixture.emit("3");
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  expect(await heldReads()).toBe(2);
  await page.evaluate(() => window.workflowFixture.list[1].respond({ requests: [] }));
  await expect.poll(heldReads).toBe(3);
  const fresh = "Demande après resynchronisation";
  await page.evaluate(
    (request) => window.workflowFixture.list[2].respond({ requests: [request] }),
    {
      ...requestSummary,
      title: fresh,
    },
  );
  await expect(page.getByText(fresh, { exact: true })).toBeVisible();
  expect(await sent()).toEqual(["Brouillon conservé"]);

  await page.evaluate(() => window.workflowFixture.emit("4"));
  await expect.poll(heldReads).toBe(4);
  await page.evaluate(() => window.workflowFixture.list[3].respond({}, 403));
  await expect.poll(heldReads).toBe(5);
  await expect(page.getByText(fresh, { exact: true })).toBeVisible();
  await page.evaluate(() => {
    window.workflowFixture.access = false;
    window.workflowFixture.list[4].respond({}, 404);
  });
  await expect(page.getByText(fresh, { exact: true })).toHaveCount(0);
  await expect(projectLink(page, project.name)).toHaveCount(0);
});

test("F10 · le canal suggéré laisse la décision au gestionnaire et ne lance aucune exécution", async (context) => {
  const current = { ...detail, title: "Préparer une maquette d’interface" };
  const requestPath = `${e3}/requests/${current.id}`;
  const triagePath = `${requestPath}/triage`;
  const channels = [
    "application",
    "design",
    "marketing",
    "architecture",
    "documentation",
    "research",
    "operations",
    "triage",
  ].map((id) => ({ id, executionAvailable: id === "application" }));
  const page = await openWorkflow(
    context,
    {
      [`GET ${e3}/config`]: {
        ...config,
        channels,
        capabilities: {
          ...config.capabilities,
          current: ["project.read", "project.manage_workflow"],
        },
      },
      [`GET ${e3}/requests`]: { requests: [{ ...requestSummary, title: current.title }] },
      [`GET ${requestPath}`]: { request: current },
      [`PUT ${triagePath}`]: {
        request: { ...current, channel: "operations", version: 2, state: "planning" },
      },
    },
    false,
  );
  const writes = () =>
    page.evaluate(() =>
      window.workflowFixture.writes.map(({ method, url, body }) => ({
        method,
        url,
        body: body === undefined ? undefined : JSON.parse(body),
      })),
    );
  await page
    .getByRole("navigation", { name: "Demandes du projet" })
    .getByRole("button", { name: new RegExp(current.title) })
    .click();
  const request = page.getByRole("article", { name: "Fiche de la demande" });
  await openMore(request);
  await request.getByText("Qualification", { exact: true }).click();
  const channel = request.getByRole("combobox", { name: "Canal", exact: true });
  const suggestion = request.getByText(/Canal suggéré/);
  await expect(channel).toHaveValue("triage");
  await expect(suggestion).toContainText("Design");
  expect(await writes()).toEqual([]);
  await channel.selectOption("operations");
  await expect(channel).toHaveValue("operations");
  expect(await writes()).toEqual([]);
  await request.getByRole("button", { name: "Enregistrer le triage", exact: true }).click();
  await expect(suggestion).toHaveCount(0);
  await expect(channel).toHaveValue("operations");
  expect(await writes()).toEqual([
    {
      method: "PUT",
      url: triagePath,
      body: {
        requestKey: expect.any(String),
        expectedVersion: 1,
        channel: "operations",
        risk: "low",
        priority: 0,
      },
    },
  ]);
});

// B10-R3 (contract 2.10): a non-decision write whose response is lost has an unknown outcome:
// the client says so, re-reads the request and never resends the write on its own.
test("CLR-B10 · a lost response to a non-decision write is unknown, re-read and not replayed", async (context) => {
  const current = { ...detail, title: "Qualifier une demande interrompue" };
  const requestPath = `${e3}/requests/${current.id}`;
  const triagePath = `${requestPath}/triage`;
  const page = await openWorkflow(
    context,
    {
      [`GET ${e3}/config`]: {
        ...config,
        channels: ["application", "operations", "triage"].map((id) => ({
          id,
          executionAvailable: id === "application",
        })),
        capabilities: {
          ...config.capabilities,
          current: ["project.read", "project.manage_workflow"],
        },
      },
      [`GET ${e3}/requests`]: { requests: [{ ...requestSummary, title: current.title }] },
      [`GET ${requestPath}`]: { request: current },
    },
    false,
  );
  await page
    .getByRole("navigation", { name: "Demandes du projet" })
    .getByRole("button", { name: new RegExp(current.title) })
    .click();
  const request = page.getByRole("article", { name: "Fiche de la demande" });
  await openMore(request);
  await request.getByText("Qualification", { exact: true }).click();
  await request.getByRole("combobox", { name: "Canal", exact: true }).selectOption("operations");
  const reads = () => page.evaluate((path) => window.workflowFixture.reads[path] ?? 0, requestPath);
  const before = await reads();
  await page.evaluate((path) => {
    window.workflowFixture.holdPaths = [`PUT ${path}`];
  }, triagePath);
  await request.getByRole("button", { name: "Enregistrer le triage", exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.workflowFixture.heldRequests.length)).toBe(1);
  await page.evaluate(() => {
    const fixture = window.workflowFixture;
    fixture.holdPaths = [];
    fixture.heldRequests[0].loseResponse();
  });
  await expect(
    page.getByRole("alert").filter({ hasText: "L’issue de la commande est inconnue" }),
  ).toBeVisible();
  await expect.poll(reads).toBeGreaterThan(before);
  const writes = await page.evaluate(() =>
    window.workflowFixture.writes.map(({ method, url }) => `${method} ${url}`),
  );
  expect(writes).toEqual([`PUT ${triagePath}`]);
});

// B10-R3 (contract 2.10): only the write's own lost response makes it unknown. A stream drop
// during the write leaves it to finish: its answer applies and it is sent once.
test("CLR-B10 · a stream drop during a non-decision write lets its answer apply", async (context) => {
  const current = { ...detail, title: "Qualifier pendant une coupure" };
  const requestPath = `${e3}/requests/${current.id}`;
  const triagePath = `${requestPath}/triage`;
  const page = await openWorkflow(context, {
    [`GET ${e3}/config`]: {
      ...config,
      channels: ["application", "operations", "triage"].map((id) => ({
        id,
        executionAvailable: id === "application",
      })),
      capabilities: {
        ...config.capabilities,
        current: ["project.read", "project.manage_workflow"],
      },
    },
    [`GET ${e3}/requests`]: { requests: [{ ...requestSummary, title: current.title }] },
    [`GET ${requestPath}`]: { request: current },
    [`GET ${e5}/config`]: null,
  });
  await page
    .getByRole("navigation", { name: "Demandes du projet" })
    .getByRole("button", { name: new RegExp(current.title) })
    .click();
  await connectCandidateStream(page);
  const request = page.getByRole("article", { name: "Fiche de la demande" });
  await openMore(request);
  await request.getByText("Qualification", { exact: true }).click();
  const channel = request.getByRole("combobox", { name: "Canal", exact: true });
  await channel.selectOption("operations");
  await page.evaluate((path) => {
    window.workflowFixture.holdPaths = [`PUT ${path}`];
  }, triagePath);
  await request.getByRole("button", { name: "Enregistrer le triage", exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.workflowFixture.heldRequests.length)).toBe(1);
  const aborted = await page.evaluate(
    (triaged) => {
      const fixture = window.workflowFixture;
      fixture.holdPaths = [];
      fixture.interrupt();
      const aborted = fixture.heldRequests[0].options.signal.aborted;
      fixture.heldRequests[0].respond({ request: triaged });
      return aborted;
    },
    { ...current, channel: "operations", version: 2, state: "planning" },
  );
  expect(aborted).toBe(false);
  await expect(page.getByText("Reconnexion à la collaboration…", { exact: true })).toBeVisible();
  await expect(request.getByText("Plan à écrire", { exact: true }).first()).toBeVisible();
  await expect(page.getByText(/L’issue de la commande est inconnue/)).toHaveCount(0);
  const writes = await page.evaluate(() =>
    window.workflowFixture.writes.map(({ method, url }) => `${method} ${url}`),
  );
  expect(writes).toEqual([`PUT ${triagePath}`]);
});

// L6-RES-UI (contract 2.5, 2.10): a request whose shared content was revoked or lost stays
// readable as its recovery view, with the stale state and the recovery actions in EN and FR.
test("CLR-B11 · a request without its shared content keeps its recovery view and actions", async (context) => {
  const current = {
    ...detail,
    title: "Demande au contenu retiré",
    packetAvailable: false,
    packet: null,
    eligibility: { ...detail.eligibility, canAmend: true, canManage: true },
  };
  const requestPath = `${e3}/requests/${current.id}`;
  const page = await openWorkflow(
    context,
    {
      [`GET ${e3}/requests`]: { requests: [{ ...requestSummary, title: current.title }] },
      [`GET ${requestPath}`]: { request: current },
    },
    false,
  );
  await page
    .getByRole("navigation", { name: "Demandes du projet" })
    .getByRole("button", { name: new RegExp(current.title) })
    .click();
  const request = page.getByRole("article", { name: "Fiche de la demande" });
  // UI-FLOW U3: the step card's own status output sits in the request too.
  await expect(request.getByRole("status").filter({ hasText: "Le contenu partagé" })).toHaveText(
    "Le contenu partagé de cette révision n’est plus disponible. L’auteur de la demande ou un responsable du déroulé peut la réviser sans lui, la replanifier ou l’annuler.",
  );
  await openMore(request);
  await expect(request.getByRole("button", { name: "Annuler la demande" })).toBeEnabled();
  await expect(request.getByText("Éléments joints")).toHaveCount(0);
  // The revision payload still refuses; the refusal shows without removing the recovery view.
  const unavailable = E3ErrorMessages.CONTENT_UNAVAILABLE;
  await page.evaluate(
    ({ path, message }) => {
      window.workflowFixture.failures[`GET ${path}/revisions/1`] = {
        status: 409,
        body: { error: { code: "CONTENT_UNAVAILABLE", message } },
      };
    },
    { path: requestPath, message: unavailable },
  );
  await openMore(request);
  await request.getByText("Historique", { exact: true }).click();
  await request.getByRole("button", { name: "Examiner la révision 1" }).click();
  await expect(page.getByRole("alert").filter({ hasText: unavailable })).toBeVisible();
  await expect(
    request.getByRole("button", { name: "Annuler la demande" }),
    "L6-RES-UI a refused revision read removed the recovery view",
  ).toBeEnabled();
  await page.evaluate(() => {
    document.documentElement.lang = "en";
  });
  await page.getByRole("button", { name: "Actualiser cette demande" }).click();
  // The request view follows the document language, its own label included.
  const english = page.getByRole("article", { name: "Request record" });
  await expect(english.getByRole("status").filter({ hasText: "The shared content" })).toHaveText(
    "The shared content of this revision is no longer available. The request author or a workflow manager can revise the request without it, replan or cancel it.",
  );
});

// L6-RES-UI (contract 2.5): a shared copy read before a revocation leaves the screen once a read
// meets CONTENT_UNAVAILABLE, while the request itself stays.
test("CLR-B11 · a refused revision read drops the shared copy read before the revocation", async (context) => {
  const shared = "Message partagé avant le retrait";
  const current = {
    ...detail,
    title: "Demande au contenu partagé",
    packet: {
      format: "e2-share-v1",
      policyVersion: "e2-local-v1",
      projectId,
      conversationId: "99999999-9999-4999-8999-999999999999",
      conversationRevision: 1,
      draftRevision: 1,
      title: null,
      objective: "Objectif partagé",
      result: "Résultat partagé",
      criteria: ["Critère partagé"],
      impacts: "",
      messages: [
        {
          id: "99999999-9999-4999-8999-999999999998",
          role: "user",
          text: shared,
          sha256: "c".repeat(64),
        },
      ],
      sources: [],
      attachments: [],
      preparedAt: time,
    },
  };
  const requestPath = `${e3}/requests/${current.id}`;
  const page = await openWorkflow(
    context,
    {
      [`GET ${e3}/requests`]: { requests: [{ ...requestSummary, title: current.title }] },
      [`GET ${requestPath}`]: { request: current },
    },
    false,
  );
  await page
    .getByRole("navigation", { name: "Demandes du projet" })
    .getByRole("button", { name: new RegExp(current.title) })
    .click();
  const request = page.getByRole("article", { name: "Fiche de la demande" });
  await expect(request.getByText("Éléments joints")).toHaveCount(1);
  const unavailable = E3ErrorMessages.CONTENT_UNAVAILABLE;
  await page.evaluate(
    ({ path, message }) => {
      window.workflowFixture.failures[`GET ${path}/revisions/1`] = {
        status: 409,
        body: { error: { code: "CONTENT_UNAVAILABLE", message } },
      };
    },
    { path: requestPath, message: unavailable },
  );
  await openMore(request);
  await request.getByText("Historique", { exact: true }).click();
  await request.getByRole("button", { name: "Examiner la révision 1" }).click();
  await expect(page.getByRole("alert").filter({ hasText: unavailable })).toBeVisible();
  await expect(
    request.getByText("Éléments joints"),
    "L6-RES-UI the shared copy read before the revocation stayed on screen",
  ).toHaveCount(0);
  await expect(page.getByText(shared)).toHaveCount(0);
  await expect(
    request.locator("output.workflow-warning", {
      hasText: "Le contenu partagé de cette révision n’est plus disponible.",
    }),
    "L6-RES-UI the request card does not say its shared content is unavailable",
  ).toBeVisible();
  await expect(request.getByText(current.title).first()).toBeVisible();
});

// L6-RES-UI (contract 2.5): a refused read of an older revision says nothing about the current
// revision, whose shared copy stays on screen without the unavailable-content warning.
test("CLR-B11 · a refused older revision read keeps the current revision's shared copy", async (context) => {
  const shared = "Message partagé de la révision courante";
  const current = {
    ...detail,
    title: "Demande révisée au contenu partagé",
    revision: 2,
    revisionHistory: [
      { revision: 1, createdAt: time },
      { revision: 2, createdAt: time },
    ],
    packet: {
      format: "e2-share-v1",
      policyVersion: "e2-local-v1",
      projectId,
      conversationId: "99999999-9999-4999-8999-999999999999",
      conversationRevision: 1,
      draftRevision: 1,
      title: null,
      objective: "Objectif partagé",
      result: "Résultat partagé",
      criteria: ["Critère partagé"],
      impacts: "",
      messages: [
        {
          id: "99999999-9999-4999-8999-999999999998",
          role: "user",
          text: shared,
          sha256: "c".repeat(64),
        },
      ],
      sources: [],
      attachments: [],
      preparedAt: time,
    },
  };
  const requestPath = `${e3}/requests/${current.id}`;
  const page = await openWorkflow(
    context,
    {
      [`GET ${e3}/requests`]: {
        requests: [{ ...requestSummary, title: current.title, revision: 2 }],
      },
      [`GET ${requestPath}`]: { request: current },
    },
    false,
  );
  await page
    .getByRole("navigation", { name: "Demandes du projet" })
    .getByRole("button", { name: new RegExp(current.title) })
    .click();
  const request = page.getByRole("article", { name: "Fiche de la demande" });
  await expect(page.getByText(shared)).toHaveCount(1);
  const unavailable = E3ErrorMessages.CONTENT_UNAVAILABLE;
  await page.evaluate(
    ({ path, message }) => {
      window.workflowFixture.failures[`GET ${path}/revisions/1`] = {
        status: 409,
        body: { error: { code: "CONTENT_UNAVAILABLE", message } },
      };
    },
    { path: requestPath, message: unavailable },
  );
  await openMore(request);
  await request.getByText("Historique", { exact: true }).click();
  await request.getByRole("button", { name: "Examiner la révision 1" }).click();
  await expect(page.getByRole("alert").filter({ hasText: unavailable })).toBeVisible();
  await expect(
    page.getByText(shared),
    "L6-RES-UI a refused read of revision 1 dropped the shared copy of revision 2",
  ).toHaveCount(1);
  await expect(
    request.locator("output.workflow-warning", {
      hasText: "Le contenu partagé de cette révision n’est plus disponible.",
    }),
  ).toHaveCount(0);
});

// L6-RES-UI (contract 2.5): a revise copies the previous packet, so the current revision may share
// the item that made the older read fail. The refusal re-reads the detail, and the server's
// redacted view drops the copy and shows the unavailable-content warning.
test("CLR-B11 · a refused older revision re-reads the detail, which can drop the current copy", async (context) => {
  const shared = "Message partagé hérité de la révision 1";
  const current = {
    ...detail,
    title: "Demande révisée au contenu hérité",
    revision: 2,
    revisionHistory: [
      { revision: 1, createdAt: time },
      { revision: 2, createdAt: time },
    ],
    packet: {
      format: "e2-share-v1",
      policyVersion: "e2-local-v1",
      projectId,
      conversationId: "99999999-9999-4999-8999-999999999999",
      conversationRevision: 1,
      draftRevision: 1,
      title: null,
      objective: "Objectif partagé",
      result: "Résultat partagé",
      criteria: ["Critère partagé"],
      impacts: "",
      messages: [
        {
          id: "99999999-9999-4999-8999-999999999998",
          role: "user",
          text: shared,
          sha256: "c".repeat(64),
        },
      ],
      sources: [],
      attachments: [],
      preparedAt: time,
    },
  };
  const requestPath = `${e3}/requests/${current.id}`;
  const page = await openWorkflow(
    context,
    {
      [`GET ${e3}/requests`]: {
        requests: [{ ...requestSummary, title: current.title, revision: 2 }],
      },
      [`GET ${requestPath}`]: { request: current },
    },
    false,
  );
  await page
    .getByRole("navigation", { name: "Demandes du projet" })
    .getByRole("button", { name: new RegExp(current.title) })
    .click();
  const request = page.getByRole("article", { name: "Fiche de la demande" });
  await expect(page.getByText(shared)).toHaveCount(1);
  const unavailable = E3ErrorMessages.CONTENT_UNAVAILABLE;
  // The inherited item is revoked: revision 1 is refused and the detail becomes the redacted view.
  await page.evaluate(
    ({ path, message, redacted }) => {
      window.workflowFixture.failures[`GET ${path}/revisions/1`] = {
        status: 409,
        body: { error: { code: "CONTENT_UNAVAILABLE", message } },
      };
      window.workflowFixture.overrides[`GET ${path}`] = { request: redacted };
    },
    {
      path: requestPath,
      message: unavailable,
      redacted: { ...current, packet: null, packetAvailable: false },
    },
  );
  await openMore(request);
  await request.getByText("Historique", { exact: true }).click();
  await request.getByRole("button", { name: "Examiner la révision 1" }).click();
  await expect(page.getByRole("alert").filter({ hasText: unavailable })).toBeVisible();
  await expect(
    page.getByText(shared),
    "L6-RES-UI the current copy sharing the revoked item stayed on screen",
  ).toHaveCount(0);
  await expect(
    request.locator("output.workflow-warning", {
      hasText: "Le contenu partagé de cette révision n’est plus disponible.",
    }),
    "L6-RES-UI the request card does not say its shared content is unavailable",
  ).toBeVisible();
});

test("E6 · une nouvelle demande n’affiche que son propre historique", async (context) => {
  const first = { ...detail, title: "Demande de référence A" };
  const second = { ...detail, id: "88888888-8888-4888-8888-888888888888" };
  const result = {
    route: "/",
    screen: "Galerie",
    base: gallery,
    candidate: gallery,
    fingerprint: gallery.sha256,
    requestRevision: detail.revision,
    expectedVersion: detail.version,
    annotation: null,
    annotationCurrent: false,
    decision: null,
    proof: null,
    available: true,
    canAnnotate: false,
    canReview: false,
    canDecide: false,
    canAccept: false,
    criteria: [],
    limits: [],
  };
  const registry = {
    current: "first",
    first: gallery,
    corrected: gallery,
    annotationBuild: null,
    annotationTargetMissing: false,
    firstAnnotation: null,
    firstCorrection: null,
    canSelectCorrected: false,
    reviewer: { actorId: null, available: false },
    decider: { actorId: null, available: false },
    fingerprint: gallery.sha256,
    expectedVersion: detail.version,
  };
  const markerA = "Objectif historique propre à A";
  const markerB = "Objectif historique propre à B";
  const overrides = {
    [`GET ${e3}/requests`]: { requests: [{ ...requestSummary, title: first.title }] },
    [`POST ${e3}/submission-previews`]: { preview },
    [`POST ${e3}/submission-previews/${preview.id}/confirm`]: {
      preview: { ...preview, confirmed: true },
    },
    [`POST ${e3}/requests`]: { request: second },
  };
  for (const [request, marker] of [
    [first, markerA],
    [second, markerB],
  ]) {
    overrides[`GET ${e3}/requests/${request.id}`] = { request };
    overrides[`GET ${e5}/requests/${request.id}`] = result;
    overrides[`GET ${e6}/requests/${request.id}`] = registry;
    overrides[`GET ${e3}/requests/${request.id}/revisions/1`] = {
      revision: {
        requestId: request.id,
        revision: request.revision,
        title: request.title,
        author: request.author,
        content: { ...request.content, objective: marker },
        target: request.target,
        packet: null,
        packetAvailable: true,
        createdAt: time,
      },
    };
  }
  const page = await openWorkflow(context, overrides);
  const list = page.getByRole("navigation", { name: "Demandes du projet" });
  const record = page.getByRole("article", { name: "Fiche de la demande" });
  const history = record.getByRole("region", { name: "Version historique examinée" });
  const showHistory = async () => {
    await openMore(record);
    await record.getByText("Historique", { exact: true }).click();
  };
  const readRevision = () => record.getByRole("button", { name: "Examiner la révision 1" }).click();
  const openFirst = () => list.getByRole("button", { name: new RegExp(first.title) }).click();
  await openFirst();
  await showHistory();
  await readRevision();
  await expect(history.getByText(markerA)).toBeVisible();

  await page.getByRole("button", { name: "Nouvelle demande", exact: true }).click();
  const form = page.getByRole("region", { name: "Nouvelle demande", exact: true });
  await form.getByRole("textbox", { name: "Titre de la nouvelle demande" }).fill(second.title);
  await form
    .getByRole("textbox", { name: "Modification souhaitée" })
    .fill(second.content.objective);
  await form.getByRole("textbox", { name: "Résultat attendu" }).fill(second.content.result);
  await form
    .getByRole("textbox", { name: "Critères — un par ligne" })
    .fill(second.content.criteria[0]);
  await form.getByRole("textbox", { name: "Impacts déclarés" }).fill(second.content.impacts);
  await form.getByRole("button", { name: "Préparer l’aperçu de soumission" }).click();
  await page.getByRole("button", { name: "Confirmer cette soumission" }).click();
  await page.getByRole("button", { name: "Transmettre au projet" }).click();
  await expect(record.getByRole("heading", { name: second.title, exact: true })).toBeVisible();
  await showHistory();
  await expect(history).toHaveCount(0);
  await readRevision();
  await expect(history.getByText(markerB)).toBeVisible();

  await openFirst();
  await showHistory();
  await readRevision();
  await expect(history.getByText(markerA)).toBeVisible();
});

test("E7 · l’aperçu préparé au clavier respecte le focus pendant l’attente", async (context) => {
  const page = await openWorkflow(context);
  const galleryRegion = page.getByRole("region", { name: "Galerie de référence", exact: true });
  const link = galleryRegion.getByRole("link", { name: /Ouvrir la galerie de départ/ });
  const previewRequests = () => page.evaluate(() => window.workflowFixture.previews.length);

  await galleryRegion.getByRole("button", { name: /^Préparer l’accès/ }).press("Enter");
  await expect.poll(previewRequests).toBe(1);
  const firstUrl = `/api/e5/preview/open/${"a".repeat(43)}`;
  await page.evaluate((url) => window.workflowFixture.previews[0].respond({ url }), firstUrl);
  await expect(link).toHaveAttribute("href", firstUrl);
  await expect(link).toBeFocused();

  await page.keyboard.press("Shift+Tab");
  const renew = galleryRegion.getByRole("button", { name: /^Renouveler l’accès/ });
  await expect(renew).toBeFocused();
  await page.keyboard.press("Enter");
  await expect.poll(previewRequests).toBe(2);
  await page.keyboard.press("Shift+Tab");
  const kanban = page
    .getByRole("navigation", { name: "Demandes du projet" })
    .getByRole("button", { name: "Kanban", exact: true });
  await expect(kanban).toBeFocused();
  const secondUrl = `/api/e5/preview/open/${"b".repeat(43)}`;
  await page.evaluate((url) => window.workflowFixture.previews[1].respond({ url }), secondUrl);
  await expect(link).toHaveAttribute("href", secondUrl);
  await expect(kanban).toBeFocused();
});

async function openCandidateDecision(context) {
  const request = {
    ...detail,
    author: { id: "exercise-author", name: "Auteur de la demande", email: "author@example.test" },
    channel: "application",
    target: { kind: "verified_screen", route: "/", ...gallery },
  };
  const candidate = { sourceSha: "b".repeat(40), sha256: "b".repeat(64) };
  const fingerprint = "c".repeat(64);
  const result = {
    route: "/",
    screen: "Galerie",
    base: gallery,
    candidate,
    fingerprint,
    requestRevision: request.revision,
    expectedVersion: request.version,
    annotationCurrent: true,
    annotation: { actorId: user.id, at: time, comment: "Écran annoté", requestRevision: 1 },
    proof: {
      actorId: "reviewer",
      at: time,
      status: "passed",
      notes: "Examiné",
      criteria: [],
      fingerprint,
    },
    decision: null,
    available: true,
    canAnnotate: false,
    canReview: false,
    canDecide: true,
    canAccept: true,
    criteria: [],
    limits: [],
  };
  const registry = {
    current: "corrected",
    first: { sourceSha: "d".repeat(40), sha256: "d".repeat(64) },
    corrected: candidate,
    annotationBuild: candidate,
    annotationTargetMissing: false,
    firstAnnotation: null,
    firstCorrection: null,
    canSelectCorrected: false,
    reviewer: { actorId: "reviewer", available: true },
    decider: { actorId: user.id, available: true },
    fingerprint,
    expectedVersion: request.version,
  };
  function snapshot(current) {
    return {
      [`GET ${e3}/requests`]: {
        requests: [
          {
            ...requestSummary,
            author: request.author,
            channel: request.channel,
            target: request.target,
          },
        ],
      },
      [`GET ${e3}/requests/${request.id}`]: { request },
      [`GET ${e5}/requests/${request.id}`]: current,
      [`GET ${e6}/requests/${request.id}`]: registry,
    };
  }
  const page = await openWorkflow(context, snapshot(result));
  await page
    .getByRole("navigation", { name: "Demandes du projet" })
    .getByRole("button", { name: new RegExp(request.title) })
    .click();
  // S6: the candidate decision is a Review section.
  await toArea(page, "review");
  const decision = page.getByRole("region", { name: "Décision métier", exact: true });
  const accept = decision.getByRole("button", { name: "Accepter la candidate", exact: true });
  await expect(accept).toBeEnabled();
  const accepted = {
    ...result,
    canAccept: false,
    canDecide: false,
    decision: {
      actorId: user.id,
      at: time,
      outcome: "accepted",
      note: "Décision de recette",
      valid: true,
      requestRevision: request.revision,
      fingerprint,
    },
  };
  return {
    page,
    request,
    result,
    registry,
    decision,
    accept,
    accepted,
    acceptedReads: snapshot(accepted),
  };
}

const catalogPath = `GET ${e5}/config`;
const rootScreen = { enabled: true, route: "/", screen: "Galerie", base: gallery };
const helpScreen = {
  enabled: true,
  route: "/aide",
  screen: "Aide au pilote",
  base: {
    sourceSha: "f".repeat(40),
    sha256: "f".repeat(64),
    captureSha256: "e".repeat(64),
  },
};
const expandedCatalog = { ...rootScreen, screens: [rootScreen, helpScreen] };

async function connectCandidateStream(page) {
  await expect.poll(() => page.evaluate(() => typeof window.workflowFixture.emit)).toBe("function");
  await page.evaluate(() => window.workflowFixture.emit("17"));
  await expect(page.getByText("Collaboration connectée", { exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.workflowFixture.listReads)).toBeGreaterThan(1);
}

async function interruptCandidateStream(page) {
  await page.evaluate(() => window.workflowFixture.interrupt());
  await expect(page.getByText("Reconnexion à la collaboration…", { exact: true })).toBeVisible();
}

test("E6 · la reconnexion au même curseur retrouve le catalogue et la candidate de la nouvelle route", async (context) => {
  const { page, request, result, registry } = await openCandidateDecision(context);
  await connectCandidateStream(page);
  // S6: the screen reference and the new request are Requests; the candidate decision is Review.
  await toArea(page, "requests");
  const screen = page.getByRole("combobox", { name: "Écran de référence" });
  await expect(screen).toHaveCount(0);
  const catalogReads = () => page.evaluate(() => window.workflowFixture.catalogReads);
  const priorCatalogReads = await catalogReads();
  await interruptCandidateStream(page);
  await page.evaluate(
    ({ catalogPath, expandedCatalog }) => {
      const fixture = window.workflowFixture;
      fixture.overrides[catalogPath] = expandedCatalog;
      fixture.failures[catalogPath] = { status: 503, body: {} };
      fixture.reconnect("17");
    },
    { catalogPath, expandedCatalog },
  );
  await expect.poll(catalogReads).toBeGreaterThan(priorCatalogReads);
  await expect(screen).toHaveCount(0);
  await page.evaluate((path) => delete window.workflowFixture.failures[path], catalogPath);
  await expect(screen.locator("option[value='/aide']")).toHaveText("Aide au pilote · /aide");
  await screen.selectOption(helpScreen.route);

  const next = {
    ...request,
    id: "11111111-2222-4222-8222-111111111111",
    title: "Demande liée à la nouvelle route",
    target: { kind: "verified_screen", route: helpScreen.route, ...helpScreen.base },
  };
  const summary = Object.fromEntries(Object.keys(requestSummary).map((key) => [key, next[key]]));
  const resultPath = `GET ${e5}/requests/${next.id}`;
  const registryPath = `GET ${e6}/requests/${next.id}`;
  const afterReconnect = await catalogReads();
  await page.evaluate(
    ({ updates }) => {
      Object.assign(window.workflowFixture.overrides, updates);
      window.workflowFixture.emit("18");
    },
    {
      updates: {
        [`GET ${e3}/requests`]: { requests: [summary] },
        [`GET ${e3}/requests/${next.id}`]: { request: next },
        [resultPath]: {
          ...result,
          route: helpScreen.route,
          screen: helpScreen.screen,
          base: helpScreen.base,
        },
        [registryPath]: registry,
      },
    },
  );
  const nextRequest = page
    .getByRole("navigation", { name: "Demandes du projet" })
    .getByRole("button", { name: new RegExp(next.title) });
  await nextRequest.click();
  const decision = page.getByRole("region", { name: "Décision métier", exact: true });
  await inArea(page, "review", "requests", () =>
    expect(decision.getByRole("button", { name: "Accepter la candidate" })).toBeEnabled(),
  );
  expect(await catalogReads()).toBe(afterReconnect);
  await page.getByRole("button", { name: "Demander une modification sur cet écran" }).click();
  const draft = page.getByRole("region", { name: "Nouvelle demande", exact: true });
  const draftRoute = draft.getByText(helpScreen.route, { exact: true });
  const draftCommit = draft.getByText(helpScreen.base.sourceSha, { exact: true });
  const draftDigest = draft.getByText(helpScreen.base.sha256, { exact: true });
  await expect(draftRoute).toBeVisible();
  await expect(draftCommit).toBeVisible();
  await expect(draftDigest).toBeVisible();
  await nextRequest.click();

  await interruptCandidateStream(page);
  await page.evaluate(
    ({ catalogPath, rootScreen, resultPath, registryPath, mismatchMessage }) => {
      const fixture = window.workflowFixture;
      fixture.overrides[catalogPath] = rootScreen;
      const unavailable = {
        status: 409,
        body: {
          error: {
            code: "SCREEN_TARGET_MISMATCH",
            message: mismatchMessage,
          },
        },
      };
      Object.assign(fixture.failures, { [resultPath]: unavailable, [registryPath]: unavailable });
      fixture.reconnect("18");
    },
    {
      catalogPath,
      rootScreen,
      resultPath,
      registryPath,
      mismatchMessage: E3ErrorMessages.SCREEN_TARGET_MISMATCH,
    },
  );
  await inArea(page, "review", "requests", async () => {
    await expect(
      page.getByText("La build de référence de cette demande est indisponible.", { exact: true }),
    ).toBeVisible();
    await expect(decision).toHaveCount(0);
  });
  await expect(screen).toHaveCount(0);
  await expect(draftRoute).toBeVisible();
  await expect(draftCommit).toBeVisible();
  await expect(draftDigest).toBeVisible();
  expect(await page.evaluate(() => window.workflowFixture.writes)).toEqual([]);
});

test("E6 · la reconnexion relit un instantané plus ancien et reprend les mises à jour", async (context) => {
  const { page, request } = await openCandidateDecision(context);
  await connectCandidateStream(page);
  const item = page
    .getByRole("navigation", { name: "Demandes du projet" })
    .getByRole("button", { name: new RegExp(request.title) });
  await expect(item).toBeVisible();
  await interruptCandidateStream(page);

  const listPath = `GET ${e3}/requests`;
  const requests = await page.evaluate((path) => {
    const fixture = window.workflowFixture;
    const requests = fixture.overrides[path];
    fixture.overrides[path] = { requests: [] };
    fixture.reconnect("5");
    return requests;
  }, listPath);
  await expect(page.getByText("Collaboration connectée", { exact: true })).toBeVisible();
  await expect(item).toHaveCount(0);

  await page.evaluate(
    ({ listPath, requests }) => {
      const fixture = window.workflowFixture;
      fixture.overrides[listPath] = requests;
      fixture.emit("6");
    },
    { listPath, requests },
  );
  await expect(item).toBeVisible();
  expect(await page.evaluate(() => window.workflowFixture.writes)).toEqual([]);
});

async function candidateReads(page) {
  return page.evaluate(() => {
    const { listReads, resultReads } = window.workflowFixture;
    return { listReads, resultReads };
  });
}

const planRequestPath = `${e3}/requests/${detail.id}`;
const planRulePath = `${planRequestPath}/decision-rule`;
const planVotePath = `${planRequestPath}/decisions`;
const planAdmissionPath = `${planRequestPath}/tasks/change/runs`;

async function openPlanDecision(context, live = true, area = "review") {
  const reviewer = {
    id: rule.reviewerIds[0],
    name: "Autre valideur",
    email: "reviewer@example.test",
  };
  const planAuthor = { id: "plan-author", name: "Auteur du plan", email: "plan@example.test" };
  const decisionCapabilities = [
    "project.read",
    "project.review_plans",
    "project.manage_workflow",
    "project.admit_recipe",
  ];
  const basis = "a".repeat(64);
  const request = {
    ...detail,
    channel: "application",
    version: 3,
    approvalBasisHash: basis,
    plan: { revision: 1, sha256: basis, payload: plan, author: planAuthor },
    decisionRule: { revision: 1, rule },
    currentDecisionEligibility: { canDecide: true, reason: null },
    taskEligibility: [{ taskKey: "change", planRevision: 1, canAdmit: true, blockedReasons: [] }],
  };
  const page = await openWorkflow(context, {
    [`GET ${e5}/config`]: null,
    [`GET ${e6}/config`]: live ? { enabled: true } : null,
    [`GET ${e3}/config`]: {
      ...config,
      capabilities: { ...config.capabilities, current: decisionCapabilities },
    },
    [`GET ${e3}/roles`]: {
      assignments: [
        { user, roles: [], capabilities: decisionCapabilities },
        { user: reviewer, roles: [], capabilities: ["project.read", "project.review_plans"] },
      ],
    },
    [`GET ${e3}/requests`]: { requests: [{ ...requestSummary, version: request.version }] },
    [`GET ${planRequestPath}`]: { request },
  });
  await page
    .getByRole("navigation", { name: "Demandes du projet" })
    .getByRole("button", { name: new RegExp(request.title) })
    .click();
  // S6: the plan vote and rule are Review sections; admissions and runs are Work sections.
  await toArea(page, area);
  if (live) await connectCandidateStream(page);
  return { page, request };
}

test("COLLAB14 · a newer collaboration frame blocks admission until the authorized snapshot", async (context) => {
  const { page, request } = await openPlanDecision(context, true, "work");
  const admit = page.getByRole("button", { name: "Lancer « Modifier »", exact: true });
  await expect(admit).toBeEnabled();
  await admit.evaluate((button, path) => {
    const fixture = window.workflowFixture;
    fixture.holdPaths = [`GET ${path}`];
    fixture.emit("19");
    button.click();
  }, planRequestPath);
  await expect.poll(() => page.evaluate(() => window.workflowFixture.heldRequests.length)).toBe(1);
  await expect(admit).toBeDisabled();
  const denied = {
    ...request,
    version: request.version + 1,
    taskEligibility: request.taskEligibility.map((task) => ({
      ...task,
      canAdmit: false,
      blockedReasons: ["MISSING_CAPABILITY"],
    })),
  };
  await page.evaluate((request) => {
    const fixture = window.workflowFixture;
    fixture.holdPaths = [];
    fixture.heldRequests[0].respond({ request });
  }, denied);
  await expect(
    page
      .getByRole("region", { name: "Ordonnancement local" })
      .getByText("Droit requis absent", { exact: true }),
  ).toBeVisible();
  await expect(admit).toBeDisabled();
  expect(await page.evaluate(() => window.workflowFixture.writes)).toEqual([]);
});

// UI-FLOW review: the step card of an approved plan, as the server reads it for a reader who can
// start it, opened in one area.
const stepCapabilities = [
  "project.read",
  "project.submit_requests",
  "project.review_plans",
  "project.manage_workflow",
  "project.admit_recipe",
];
const stepBasis = "a".repeat(64);
const stepReady = {
  ...detail,
  channel: "application",
  state: "ready",
  version: 3,
  approvalBasisHash: stepBasis,
  plan: { revision: 1, sha256: stepBasis, payload: plan, author: user },
  decisionRule: { revision: 1, rule },
  decision: { status: "approved", waitingOn: "none", resolutionOwnerId: null },
  currentDecisionEligibility: { canDecide: false, reason: "ALREADY_DECIDED" },
  taskEligibility: [{ taskKey: "change", planRevision: 1, canAdmit: true, blockedReasons: [] }],
  eligibility: { canAmend: true, canManage: true, canAdmit: true, blockedReasons: [] },
};
const stepQueued = {
  ...stepReady,
  state: "queued",
  version: 4,
  runs: [run],
  taskEligibility: [
    { taskKey: "change", planRevision: 1, canAdmit: false, blockedReasons: ["RUN_ACTIVE"] },
  ],
  eligibility: { ...stepReady.eligibility, canAdmit: false, blockedReasons: ["RUN_ACTIVE"] },
};
const stepRow = (request) => ({
  ...requestSummary,
  version: request.version,
  state: request.state,
});
async function openStep(context, request, area = "requests") {
  const page = await openWorkflow(context, {
    [`GET ${e5}/config`]: null,
    [`GET ${e6}/config`]: null,
    [`GET ${e3}/config`]: {
      ...config,
      capabilities: { ...config.capabilities, current: stepCapabilities },
    },
    [`GET ${e3}/roles`]: { assignments: [{ user, roles: [], capabilities: stepCapabilities }] },
    [`GET ${e3}/requests`]: { requests: [stepRow(request)] },
    [`GET ${planRequestPath}`]: { request },
  });
  await page
    .getByRole("navigation", { name: "Demandes du projet" })
    .getByRole("button", { name: new RegExp(request.title) })
    .click();
  if (area !== "requests") await toArea(page, area);
  // A full reload would drop this mark: in-app links keep it.
  await page.evaluate(() => {
    window.stepMark = true;
  });
  return {
    page,
    card: page.locator("section.subject-status"),
    lead: page.locator("section.subject-status .decision-lead"),
  };
}
/** The next read of the request and its list row answer `request`. */
async function serveStep(page, request, write = {}) {
  await page.evaluate(
    ({ path, list, request, row, write }) => {
      const fixture = window.workflowFixture;
      fixture.overrides[`GET ${path}`] = { request };
      fixture.overrides[`GET ${list}`] = { requests: [row] };
      Object.assign(fixture.overrides, write);
    },
    { path: planRequestPath, list: `${e3}/requests`, request, row: stepRow(request), write },
  );
}
const inRail = (page, area) =>
  page
    .getByRole("navigation", { name: /^(?:Projets et navigation|Projects and navigation)$/ })
    .getByRole("link", { name: areaNames[area] });

test("UI-FLOW review · Lancer from the step card leaves the focus on the step", async (context) => {
  const { page, card, lead } = await openStep(context, stepReady);
  await serveStep(page, stepQueued, {
    [`POST ${planAdmissionPath}`]: { run, requestVersion: stepQueued.version },
  });
  await card.getByRole("button", { name: "Lancer « Modifier »", exact: true }).click();
  await expect(lead).toBeFocused();
  await expect(lead).toHaveText("« Modifier » est lancée et attend son tour.");
  await expect(lead).toBeFocused();
});

test("UI-FLOW review · Annuler from the step card leaves the focus on the step", async (context) => {
  const { page, card, lead } = await openStep(context, stepQueued);
  const cancelled = {
    ...stepReady,
    version: 5,
    runs: [{ ...run, state: "cancelled", reason: "CANCELLED_BY_USER", finishedAt: time }],
  };
  await serveStep(page, cancelled, {
    [`POST ${planRequestPath}/runs/${run.id}/cancel`]: {
      run: cancelled.runs[0],
      requestVersion: cancelled.version,
    },
  });
  await card.getByRole("button", { name: "Annuler « Modifier »", exact: true }).click();
  await expect(lead).toBeFocused();
  await expect(
    card.getByRole("button", { name: "Lancer « Modifier »", exact: true }),
  ).toBeVisible();
  await expect(lead).toBeFocused();
});

test("UI-FLOW review · cancelling a first plan returns the focus to the step", async (context) => {
  const planning = {
    ...detail,
    channel: "application",
    state: "planning",
    version: 2,
    decision: { status: "none", waitingOn: "none", resolutionOwnerId: null },
  };
  const { page, card, lead } = await openStep(context, planning);
  await card.getByRole("button", { name: "Écrire le plan", exact: true }).click();
  const cancel = page.getByRole("button", { name: "Annuler", exact: true });
  await expect(cancel).toBeVisible();
  await cancel.click();
  await expect(lead).toBeFocused();
  await expect(card.getByRole("button", { name: "Écrire le plan", exact: true })).toBeVisible();
});

test("UI-FLOW review · the step card's links open Revue and Travail in place", async (context) => {
  const asked = {
    ...stepReady,
    questions: [
      {
        id: "9d1c6a52-4a0e-4f0e-9a57-2b8f3c1d7e60",
        revision: 1,
        text: "Quel format ?",
        recipient: user,
        blocking: true,
        taskKeys: [],
        contextHash: "d".repeat(64),
        answer: null,
        answerEligibility: { canAnswer: true, reason: null },
      },
    ],
  };
  const { page, card } = await openStep(context, asked);
  await expect(card.getByText("Une question vous est posée.", { exact: true })).toBeVisible();
  await card.getByRole("link", { name: "Répondre dans Revue", exact: true }).click();
  await expect(inRail(page, "review")).toHaveAttribute("aria-current", "page");
  await expect(card.getByRole("button", { name: "Répondre", exact: true })).toBeVisible();
  expect(new URL(page.url()).searchParams.get("area")).toBe("review");
  expect(await page.evaluate(() => window.stepMark)).toBe(true);

  // Every task ran: the step says so and opens the run in Travail, in place too.
  const done = {
    ...stepReady,
    runs: [
      {
        ...run,
        state: "simulated",
        startedAt: time,
        finishedAt: time,
        receipt: {
          kind: "simulated",
          taskKey: "change",
          planHash: stepBasis,
          artifactHash: "b".repeat(64),
          externalCalls: 0,
          modelTokens: null,
          modelLatencyMs: null,
          modelCostEur: null,
        },
      },
    ],
  };
  await serveStep(page, done);
  await toArea(page, "requests");
  await page.getByRole("button", { name: "Actualiser cette demande" }).click();
  await card.getByRole("link", { name: "Voir l’exécution", exact: true }).click();
  await expect(inRail(page, "work")).toHaveAttribute("aria-current", "page");
  expect(await page.evaluate(() => window.stepMark)).toBe(true);
});

test("COLLAB14 · late admission is reconciled by reading and an exact run can still be cancelled", async (context) => {
  const { page, request } = await openPlanDecision(context, true, "work");
  const admit = page.getByRole("button", { name: "Lancer « Modifier »", exact: true });
  const cancel = page.getByRole("button", { name: "Annuler « Modifier »", exact: true });
  const writes = () => page.evaluate(() => window.workflowFixture.writes.map(({ url }) => url));
  const admitted = { ...request, state: "queued", version: request.version + 1, runs: [run] };
  await expect(admit).toBeEnabled();
  await page.evaluate((path) => {
    window.workflowFixture.holdPaths = [`POST ${path}`];
  }, planAdmissionPath);
  await admit.click();
  await expect.poll(writes).toEqual([planAdmissionPath]);
  const interrupted = await page.evaluate(
    async ({ admitted, run, path }) => {
      const fixture = window.workflowFixture;
      const reads = fixture.reads[path];
      fixture.interrupt();
      const aborted = fixture.heldRequests[0].options.signal.aborted;
      fixture.overrides[`GET ${path}`] = { request: admitted };
      fixture.heldRequests[0].respond({ run, requestVersion: admitted.version });
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return { aborted, extraReads: fixture.reads[path] - reads };
    },
    { admitted, run, path: planRequestPath },
  );
  expect(interrupted).toEqual({ aborted: true, extraReads: 0 });
  await expect(page.getByText(/L’issue de la commande est inconnue/)).toBeVisible();
  await expect(cancel).toHaveCount(0);
  await page.getByRole("button", { name: "Actualiser cette demande" }).click();
  await expect(cancel).toBeEnabled();
  await expect(admit).toBeDisabled();
  expect(await writes()).toEqual([planAdmissionPath]);

  const cancelPath = `${planRequestPath}/runs/${run.id}/cancel`;
  const cancelledRun = {
    ...run,
    state: "cancelled",
    reason: "CANCELLED_BY_USER",
    finishedAt: time,
  };
  const cancelled = { ...admitted, version: admitted.version + 1, runs: [cancelledRun] };
  await page.evaluate(
    ({ path, cancelPath, cancelled, cancelledRun }) => {
      const fixture = window.workflowFixture;
      fixture.overrides[`POST ${cancelPath}`] = {
        run: cancelledRun,
        requestVersion: cancelled.version,
      };
      fixture.overrides[`GET ${path}`] = { request: cancelled };
    },
    { path: planRequestPath, cancelPath, cancelled, cancelledRun },
  );
  await cancel.click();
  await expect(cancel).toHaveCount(0);
  expect(await writes()).toEqual([planAdmissionPath, cancelPath]);
  await expect(admit).toBeDisabled();
});

test("COLLAB14 · each reconnect without SSE waits for a new authorized HTTP snapshot", async (context) => {
  const { page, request } = await openPlanDecision(context, false);
  const vote = page.getByRole("button", { name: "Approuver le plan", exact: true });
  await expect(vote).toBeEnabled();
  for (const attempt of [1, 2]) {
    await page.context().setOffline(true);
    await expect(vote).toBeDisabled();
    await page.evaluate((path) => {
      window.workflowFixture.holdPaths = [`GET ${path}`];
    }, planRequestPath);
    await page.context().setOffline(false);
    await expect
      .poll(() => page.evaluate(() => window.workflowFixture.heldRequests.length))
      .toBe(attempt);
    await expect(vote).toBeDisabled();
    const changed = { ...request, version: request.version + attempt };
    await page.evaluate(
      ({ request, attempt }) => {
        const fixture = window.workflowFixture;
        fixture.holdPaths = [];
        fixture.heldRequests[attempt - 1].respond({ request });
      },
      { request: changed, attempt },
    );
    await expect(vote).toBeEnabled();
  }
  expect(await page.evaluate(() => window.workflowFixture.writes)).toEqual([]);
});

test("COLLAB14 · opening a linked request offline retries the complete bootstrap online", async (context) => {
  const request = { ...detail, title: "Demande liée à retrouver" };
  const { objective, result, criteria } = request.content;
  const page = await openWorkflow(
    context,
    {
      "GET /api/e3/idea/organizations": { organizations: [] },
      [`GET ${e3}/idea`]: {
        brief: {
          revision: 1,
          content: { audience: "Équipe", objective, result, criteria },
          firstRequestId: request.id,
        },
      },
      [`GET ${e3}/requests`]: { requests: [{ ...requestSummary, title: request.title }] },
      [`GET ${planRequestPath}`]: { request },
    },
    true,
    true,
  );
  const record = page.getByRole("article", { name: "Fiche de la demande" });
  const reload = page.getByRole("button", { name: "Recharger le service des demandes" });
  await expect(reload).toBeVisible();
  await expect(record).toHaveCount(0);
  const afterBootstrap = () =>
    page.evaluate(
      ({ galleryPath, enabledPath, requestPath }) => {
        const fixture = window.workflowFixture;
        return [galleryPath, enabledPath, requestPath].map((path) => fixture.reads[path] ?? 0);
      },
      { galleryPath: `${e5}/config`, enabledPath: `${e6}/config`, requestPath: planRequestPath },
    );
  const readsBefore = await afterBootstrap();
  // S6: the Requests list was already open (and live) before the link reopened it offline.
  const streamsBefore = await page.evaluate(() => window.workflowFixture.streams);

  await page.context().setOffline(false);
  await expect.poll(afterBootstrap).toEqual(readsBefore.map((reads) => reads + 1));
  await expect(record.getByRole("heading", { name: request.title, exact: true })).toBeVisible();
  await expect(
    page.getByText(/^(?:Collaboration connectée|Reconnexion à la collaboration…)/),
  ).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => window.workflowFixture.streams))
    .toBe(streamsBefore + 1);
  expect(await page.evaluate(() => window.workflowFixture.writes)).toEqual([]);
});

for (const lost of ["vote response", "admission readback"]) {
  test(`COLLAB14 · a lost ${lost} requires readback while SSE stays online`, async (context) => {
    const voting = lost === "vote response";
    const here = voting ? "review" : "work";
    const there = voting ? "work" : "review";
    const { page, request } = await openPlanDecision(context, true, here);
    // The vote case switches the document to English before the command; the run panel and the
    // plan decision card follow it.
    const vote = page.getByRole("button", {
      name: voting ? /^(?:Approuver le plan|Approve the plan)$/ : "Approuver le plan",
    });
    const admit = page.getByRole("button", {
      name: voting ? "Start “Modifier”" : "Lancer « Modifier »",
      exact: true,
    });
    const cancel = page.getByRole("button", { name: "Annuler « Modifier »", exact: true });
    const button = voting ? vote : admit;
    const other = voting ? admit : vote;
    // The fence covers both commands; the other one sits in its own area (S6).
    const bothDisabled = async () => {
      await expect(button).toBeDisabled();
      await inArea(page, there, here, () => expect(other).toBeDisabled());
    };
    const command = voting ? planVotePath : planAdmissionPath;
    const writes = () => page.evaluate(() => window.workflowFixture.writes.map(({ url }) => url));
    const held = () => page.evaluate(() => window.workflowFixture.heldRequests.length);
    const current = {
      ...request,
      version: request.version + 1,
      ...(voting
        ? {
            decisions: [
              {
                id: run.id,
                actor: user,
                choice: "approve",
                comment: "Accord à vérifier",
                basisHash: request.approvalBasisHash,
                createdAt: time,
                invalidated: false,
              },
            ],
            currentDecisionEligibility: { canDecide: false, reason: "ALREADY_DECIDED" },
          }
        : {
            state: "queued",
            runs: [run],
            taskEligibility: request.taskEligibility.map((task) => ({
              ...task,
              canAdmit: false,
              blockedReasons: ["RUN_ACTIVE"],
            })),
          }),
    };
    if (voting) {
      // S5: the optional comment opens on demand.
      await page.getByRole("button", { name: "Ajouter un commentaire", exact: true }).click();
      await page
        .getByRole("textbox", { name: "Commentaire de décision" })
        .fill("Accord à vérifier");
      await page.evaluate(() => {
        document.documentElement.lang = "en";
      });
    }
    await page.evaluate(
      ({ voting, command, requestPath, run, version }) => {
        const fixture = window.workflowFixture;
        fixture.holdPaths = [voting ? `POST ${command}` : `GET ${requestPath}`];
        if (!voting) fixture.overrides[`POST ${command}`] = { run, requestVersion: version };
      },
      { voting, command, requestPath: planRequestPath, run, version: current.version },
    );

    await button.click();
    await expect.poll(held).toBe(1);
    await page.evaluate((requestPath) => {
      const fixture = window.workflowFixture;
      fixture.holdPaths = [`GET ${requestPath}`];
      fixture.heldRequests[0].loseResponse();
    }, planRequestPath);
    await expect(
      page.getByRole("alert").filter({
        hasText: voting ? "The command outcome is unknown" : "L’issue de la commande est inconnue",
      }),
    ).toBeVisible();
    await expect.poll(held).toBe(2);
    // The workspace follows the document language too.
    await expect(
      page.getByText(voting ? "Collaboration connected" : "Collaboration connectée", {
        exact: true,
      }),
    ).toBeVisible();
    expect(await page.evaluate(() => navigator.onLine)).toBe(true);
    await bothDisabled();
    expect(await writes()).toEqual([command]);
    // Reloading the request list and project rights cannot satisfy the exact request check.
    await page
      .getByRole("button", {
        name: voting ? "Refresh requests and rights" : "Actualiser les demandes et droits",
      })
      .click();
    await expect.poll(held).toBe(3);
    await bothDisabled();
    await expect(
      page.getByText(
        voting ? "Up to date with the server." : "État enregistré depuis le serveur.",
        {
          exact: true,
        },
      ),
    ).toHaveCount(0);

    let resolution = 2;
    if (!voting) {
      const staleReads = [
        request,
        { ...current, version: request.version },
        { ...current, version: current.version + 1, runs: [] },
      ];
      for (const stale of staleReads) {
        await page.evaluate(
          ({ resolution, stale }) => {
            window.workflowFixture.heldRequests[resolution].respond({ request: stale });
          },
          { resolution, stale },
        );
        resolution++;
        await expect.poll(held).toBe(resolution + 1);
        await bothDisabled();
        expect(await writes()).toEqual([command]);
      }
      current.version += 2;
    }
    await page.evaluate(
      ({ requestPath, current, resolution }) => {
        const fixture = window.workflowFixture;
        fixture.holdPaths = [];
        fixture.overrides[`GET ${requestPath}`] = { request: current };
        fixture.heldRequests[resolution].respond({ request: current });
      },
      { requestPath: planRequestPath, current, resolution },
    );
    if (voting) {
      const card = page.getByRole("region", { name: "Plan decision", exact: true });
      await expect(
        card.getByRole("listitem").getByText("Accord à vérifier", { exact: true }),
      ).toBeVisible();
      // S5: once the reader's decision is read back, the card says what they did, in one sentence.
      await expect(vote).toHaveCount(0);
      await expect(
        card.getByRole("heading", { name: /^You approved version \d+ of the plan\.$/ }),
      ).toBeVisible();
      await inArea(page, there, here, () => expect(admit).toBeEnabled());
    } else {
      await expect(admit).toBeDisabled();
      await inArea(page, there, here, () => expect(vote).toBeEnabled());
      const cancelPath = `${planRequestPath}/runs/${run.id}/cancel`;
      const cancelledRun = {
        ...run,
        state: "cancelled",
        reason: "CANCELLED_BY_USER",
        finishedAt: time,
      };
      const cancelled = { ...current, version: current.version + 1, runs: [cancelledRun] };
      await page.evaluate(
        ({ requestPath, cancelled, cancelPath, cancelledRun }) => {
          const fixture = window.workflowFixture;
          fixture.overrides[`POST ${cancelPath}`] = {
            run: cancelledRun,
            requestVersion: cancelled.version,
          };
          fixture.overrides[`GET ${requestPath}`] = { request: cancelled };
        },
        { requestPath: planRequestPath, cancelled, cancelPath, cancelledRun },
      );
      await cancel.click();
      await expect(cancel).toHaveCount(0);
      await expect.poll(writes).toEqual([command, cancelPath]);
    }
    expect((await writes()).filter((path) => path === command)).toHaveLength(1);
  });
}

for (const [kind, name, method, path] of [
  ["vote", "Approuver le plan", "POST", planVotePath],
  ["rule", "Enregistrer le mandat", "PUT", planRulePath],
  ["admission", "Lancer « Modifier »", "POST", planAdmissionPath],
]) {
  test(`COLLAB14 · an SSE-only interruption fences a plan ${kind} until authorized refresh`, async (context) => {
    const area = kind === "admission" ? "work" : "review";
    const { page, request } = await openPlanDecision(context, true, area);
    const button = page.getByRole("button", { name, exact: true });
    const comment = page.getByRole("textbox", { name: "Commentaire de décision" });
    const reviewer = page.getByRole("combobox", { name: "Valideur nommé" });
    if (kind === "vote") {
      await page.getByRole("button", { name: "Ajouter un commentaire", exact: true }).click();
      await comment.fill("Commentaire local conservé");
    }
    if (kind === "rule") {
      await page.getByText("Définir le mandat et sa règle", { exact: true }).click();
      await reviewer.selectOption(user.id);
    }
    await expect(button).toBeEnabled();
    const writes = () => page.evaluate(() => window.workflowFixture.writes);

    const browserWasOnline = await button.evaluate(async (button) => {
      window.workflowFixture.interrupt();
      button.click();
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return navigator.onLine;
    });
    expect(browserWasOnline).toBe(true);
    expect(await writes()).toEqual([]);
    await expect(button).toBeDisabled();

    const nextRequest = {
      ...request,
      version: request.version + 1,
      approvalBasisHash: "b".repeat(64),
      plan: { ...request.plan, revision: 2, sha256: "b".repeat(64) },
      taskEligibility: request.taskEligibility.map((task) => ({ ...task, planRevision: 2 })),
    };
    await page.evaluate((path) => {
      const fixture = window.workflowFixture;
      fixture.holdPaths = [`GET ${path}`];
      fixture.reconnect("18");
    }, planRequestPath);
    await expect
      .poll(() => page.evaluate(() => window.workflowFixture.heldRequests.length))
      .toBe(1);
    await expect(button).toBeDisabled();
    await page.evaluate(
      ({ nextRequest, requestPath, method, path, run }) => {
        const fixture = window.workflowFixture;
        fixture.overrides[`GET ${requestPath}`] = { request: nextRequest };
        if (path.endsWith("/runs")) {
          const admittedRun = { ...run, planRevision: 2 };
          const version = nextRequest.version + 1;
          fixture.overrides[`${method} ${path}`] = { run: admittedRun, requestVersion: version };
          fixture.overrides[`GET ${requestPath}`] = {
            request: { ...nextRequest, version, state: "queued", runs: [admittedRun] },
          };
        } else fixture.overrides[`${method} ${path}`] = { request: nextRequest };
        fixture.holdPaths = [];
        fixture.heldRequests[0].respond({ request: nextRequest });
      },
      { nextRequest, requestPath: planRequestPath, method, path, run },
    );
    if (kind !== "admission") {
      const recheck = page.getByRole("button", {
        name:
          kind === "vote"
            ? "Reprendre le commentaire sur la version actuelle"
            : "Reprendre la règle sur la version actuelle",
        exact: true,
      });
      await expect(recheck).toBeEnabled();
      await expect(button).toBeDisabled();
      if (kind === "vote") await expect(comment).toHaveValue("Commentaire local conservé");
      else await expect(reviewer).toHaveValue(user.id);
      await recheck.click();
    }
    await expect(button).toBeEnabled();
    expect(await writes()).toEqual([]);
    await button.click();
    await expect.poll(writes).toHaveLength(1);
    if (kind === "admission")
      await expect(
        page.getByRole("button", { name: "Annuler « Modifier »", exact: true }),
      ).toBeVisible();
    const [write] = await writes();
    expect(write).toMatchObject({ method, url: path });
    expect(JSON.parse(write.body)).toEqual({
      requestKey: expect.stringMatching(/^[a-f0-9-]{36}$/),
      expectedVersion: nextRequest.version,
      ...(kind === "admission" && { basisHash: nextRequest.approvalBasisHash, planRevision: 2 }),
      ...(kind === "vote" && {
        basisHash: nextRequest.approvalBasisHash,
        choice: "approve",
        comment: "Commentaire local conservé",
      }),
      ...(kind === "rule" && { rule: { ...rule, reviewerIds: [user.id] } }),
    });
  });
}

for (const [locale, labels] of Object.entries({
  fr: {
    panel: "Transfert de tâche · Modifier",
    take: "Reprendre et lancer la simulation locale",
    // S6: the card leads with one sentence naming the task and who acts.
    assigned: "Vous pouvez reprendre « Modifier ».",
    offline: "Le transfert est indisponible hors ligne",
    accepted: "Auteur public a repris « Modifier ».",
    outdated: "La demande a changé. Actualisez pour vérifier le transfert courant.",
    recorded: "Décision enregistrée. L’affichage sera mis à jour dès la relecture de la demande.",
    strip: "État de la demande",
    takeOver: "À vous de reprendre la tâche suspendue.",
    stripOffline: "Hors ligne : dernier état connu, peut-être dépassé.",
    stopping: "« Modifier » est suspendue jusqu’à la confirmation de son arrêt.",
    next: "Prochain intervenant",
    noOwner: "Aucun gestionnaire de workflow habilité",
    refresh: "Actualiser le transfert",
    bound: "Plafond de coût réservé",
    managerGrant:
      "Un administrateur des accès, ou un opérateur si le projet n’en a aucun, doit accorder la gestion du workflow à un autre membre.",
    successorGrant:
      "Aucun successeur habilité. Un administrateur des accès doit accorder l’admission locale à un autre membre.",
  },
  en: {
    panel: "Task handover · Modifier",
    take: "Take over and start local simulation",
    assigned: "You can take over Modifier.",
    offline: "Handover is unavailable offline",
    accepted: "Auteur public took over Modifier.",
    outdated: "The request changed. Refresh to check the current handover.",
    recorded: "Decision recorded. The display will update once the request is read again.",
    strip: "Request status",
    takeOver: "Take over the suspended task.",
    stripOffline: "Offline: last known state, possibly outdated.",
    stopping: "Modifier is paused until its run is confirmed stopped.",
    next: "Next actor",
    noOwner: "No eligible workflow manager",
    refresh: "Refresh handover",
    bound: "Reserved cost ceiling",
    managerGrant:
      "An access administrator, or an operator if the project has none, must grant workflow management to another member.",
    successorGrant:
      "No eligible successor. An access administrator must grant local admission to another member.",
  },
})) {
  async function openHandover(context, view = {}) {
    const basisHash = "a".repeat(64);
    const grantId = "55555555-5555-4555-8555-555555555555";
    const nextRun = { ...run, id: "66666666-6666-4666-8666-666666666666" };
    const request = {
      ...detail,
      channel: "application",
      version: 3,
      state: "failed",
      approvalBasisHash: basisHash,
      plan: { revision: 1, sha256: basisHash, payload: plan, author: user },
      runs: [
        {
          ...run,
          startedAt: time,
          finishedAt: time,
          state: "failed",
          reason: "AUTHORIZATION_CHANGED",
        },
      ],
      // The server's projection of a suspended task for a reader without workflow management.
      taskEligibility: [
        {
          taskKey: "change",
          planRevision: 1,
          canAdmit: false,
          blockedReasons: ["HANDOVER_REQUIRED"],
        },
      ],
      eligibility: {
        canAmend: true,
        canManage: false,
        canAdmit: false,
        blockedReasons: ["HANDOVER_REQUIRED"],
      },
    };
    const grant = {
      id: grantId,
      assignedById: "workflow-manager",
      successorId: user.id,
      requestVersion: request.version,
      planRevision: 1,
      basisHash,
      businessDependencyHash: "b".repeat(64),
      profileId: "e3-local-simulation-v1",
      maxCostCents: 300,
      acceptedRunId: null,
    };
    const assigned = {
      status: "assigned",
      requestVersion: request.version,
      planRevision: 1,
      basisHash,
      predecessor: { id: run.id, actorId: "departing-person" },
      grant,
      resolutionOwnerId: "workflow-manager",
      waitingOn: "none",
      canAssign: false,
      canAccept: true,
    };
    const requestPath = `${e3}/requests/${detail.id}`;
    const handoverPath = `${requestPath}/tasks/change/handover`;
    const acceptPath = `${handoverPath}/${grant.id}/accept`;
    const page = await openWorkflow(
      context,
      {
        [`GET ${e3}/requests`]: { requests: [{ ...requestSummary, version: request.version }] },
        [`GET ${e3}/roles`]: {
          assignments: [
            { user, roles: [], capabilities: ["project.read", "project.admit_recipe"] },
          ],
        },
        [`GET ${requestPath}`]: { request },
        [`GET ${handoverPath}`]: { ...assigned, ...view },
      },
      false,
    );
    await page.evaluate((language) => {
      document.documentElement.lang = language;
    }, locale);
    await page
      // The list loaded before the language change, so it may still read in French.
      .getByRole("navigation", { name: /^(?:Demandes du projet|Project requests)$/ })
      .getByRole("button", { name: new RegExp(detail.title) })
      .click();
    // S6: the handover is a Work section; the request status strip stays in Requests.
    await toArea(page, "work");
    const panel = page.getByRole("region", { name: labels.panel });
    const take = panel.getByRole("button", { name: labels.take });
    if (!view.status) {
      await expect(panel.getByRole("status")).toHaveText(labels.assigned);
      await expect(take).toBeEnabled();
    }
    const updated = { ...request, version: 4, runs: [...request.runs, nextRun] };
    // Overrides that acknowledge the acceptance and make every later read current.
    const acceptance = {
      [`POST ${acceptPath}`]: { run: nextRun, requestVersion: updated.version },
      [`GET ${requestPath}`]: { request: updated },
      [`GET ${handoverPath}`]: {
        ...assigned,
        status: "accepted",
        canAccept: false,
        requestVersion: updated.version,
        grant: { ...grant, acceptedRunId: nextRun.id },
      },
    };
    const writes = () => page.evaluate(() => window.workflowFixture.writes);
    return {
      page,
      panel,
      take,
      request,
      grant,
      basisHash,
      handoverPath,
      requestPath,
      acceptPath,
      acceptance,
      writes,
    };
  }

  test(`COLLAB18 · a suspended task names who acts next or the grant it waits on (${locale})`, async (context) => {
    const { page, panel, handoverPath } = await openHandover(context, {
      status: "awaiting_stop",
      grant: null,
      canAccept: false,
      resolutionOwnerId: user.id,
      waitingOn: "successor_grant",
    });
    await expect(panel.getByRole("status")).toHaveText(labels.stopping);
    // NR-NEXT-01: the owner stays visible while the stop is awaited (CLR-B12).
    await expect(panel.getByText(`${labels.next} · ${user.name}`, { exact: true })).toBeVisible();
    await expect(panel.getByText(labels.successorGrant, { exact: true })).toBeVisible();
    await page.evaluate(
      ({ path, view }) => {
        window.workflowFixture.overrides[path] = view;
      },
      {
        path: `GET ${handoverPath}`,
        view: {
          status: "awaiting_assignment",
          requestVersion: 3,
          planRevision: 1,
          basisHash: "a".repeat(64),
          predecessor: { id: run.id, actorId: "departing-person" },
          grant: null,
          resolutionOwnerId: null,
          waitingOn: "manager_grant",
          canAssign: false,
          canAccept: false,
        },
      },
    );
    await panel.getByRole("button", { name: labels.refresh }).click();
    await expect(panel.getByText(labels.noOwner, { exact: true })).toBeVisible();
    await expect(panel.getByText(labels.managerGrant, { exact: true })).toBeVisible();
    await expect(panel.getByText(labels.successorGrant, { exact: true })).toHaveCount(0);
  });

  test(`COLLAB18 · the reserved cost ceiling uses the euro formatter (${locale})`, async (context) => {
    const { panel, grant } = await openHandover(context);
    // fmt.eur's Intl options: whole euros drop the decimals, so 300 cents read "3 €" / "€3".
    const eur = new Intl.NumberFormat(locale === "fr" ? "fr-FR" : "en", {
      style: "currency",
      currency: "EUR",
      minimumFractionDigits: 0,
      maximumFractionDigits: 2,
    }).format(grant.maxCostCents / 100);
    // Not followed by decimals: "€3" must not pass as a prefix of "€3.00".
    await expect(panel).toContainText(new RegExp(`${labels.bound} ${eur}(?![.,]\\d)`));
  });

  test(`COLLAB18 · handover has a current named action after reconnection (${locale})`, async (context) => {
    const { page, panel, take, request, grant, basisHash, acceptPath, acceptance, writes } =
      await openHandover(context);
    await expect(panel.getByText(user.name, { exact: false })).toHaveCount(2);
    // S6: the profile, versions and cost wait behind the closed Details disclosure.
    const profile = panel.getByText(grant.profileId, { exact: true });
    await expect(profile).toBeHidden();
    await panel.getByText(locale === "fr" ? "Détails" : "Details", { exact: true }).click();
    await expect(profile).toBeVisible();
    const strip = page.getByRole("region", { name: labels.strip });
    await inArea(page, "requests", "work", () => expect(strip).toContainText(labels.takeOver));

    await page.context().setOffline(true);
    await expect(panel.getByRole("status")).toHaveText(labels.offline);
    // Offline, the strip keeps the last-known handover step, marked offline.
    await inArea(page, "requests", "work", async () => {
      await expect(strip).toContainText(labels.stripOffline);
      await expect(strip).toContainText(labels.takeOver);
    });
    await expect(take).toHaveCount(0);
    await page.context().setOffline(false);
    await expect(take).toBeEnabled();
    expect(await writes()).toEqual([]);

    await page.evaluate(
      (overrides) => Object.assign(window.workflowFixture.overrides, overrides),
      acceptance,
    );
    await take.click();
    await expect(panel.getByRole("status")).toHaveText(labels.accepted);
    await expect(take).toHaveCount(0);
    const [write] = await writes();
    expect(write.url).toBe(acceptPath);
    expect(JSON.parse(write.body)).toEqual({
      requestKey: expect.stringMatching(/^[a-f0-9-]{36}$/),
      expectedVersion: request.version,
      planRevision: 1,
      basisHash,
      businessDependencyHash: grant.businessDependencyHash,
    });
    expect(await writes()).toHaveLength(1);
  });

  test(`COLLAB18 · an acknowledged handover whose readback fails online is recorded (${locale})`, async (context) => {
    const { page, panel, take, requestPath, acceptance, writes } = await openHandover(context);
    const recorded = page.getByText(labels.recorded, { exact: true });
    const readback = `GET ${requestPath}`;
    await page.evaluate(
      ({ acceptance, readback }) => {
        const fixture = window.workflowFixture;
        Object.assign(fixture.overrides, acceptance);
        fixture.failures[readback] = { status: 503, body: {} };
      },
      { acceptance, readback },
    );
    await take.click();
    await expect(recorded).toBeVisible();
    await expect(page.getByRole("alert")).toHaveCount(0);
    // The accepted grant names a newer request version than the one still displayed.
    await expect(panel.getByRole("status")).toHaveText(labels.outdated);
    await expect(take).toHaveCount(0);

    await page.evaluate((readback) => {
      delete window.workflowFixture.failures[readback];
    }, readback);
    await expect(recorded).toHaveCount(0);
    await expect(panel.getByRole("status")).toHaveText(labels.accepted);
    await expect(page.getByRole("alert")).toHaveCount(0);
    expect(await writes()).toHaveLength(1);
  });
}

test("COLLAB13 · gaps refresh the snapshot and older frames cannot regress it", async (context) => {
  const { page, request, result, decision, accepted, acceptedReads } =
    await openCandidateDecision(context);
  await connectCandidateStream(page);
  const decisionStatus = decision.getByRole("status");
  await expect(decisionStatus).toHaveText(openCandidateLead);

  const before = await candidateReads(page);
  await page.evaluate((reads) => {
    const fixture = window.workflowFixture;
    Object.assign(fixture.overrides, reads);
    fixture.emit("20"); // Revisions 18 and 19 never arrive.
  }, acceptedReads);
  await expect(decisionStatus).toHaveText("Vous avez accepté cette candidate.");
  const afterGap = await candidateReads(page);
  expect(afterGap.listReads).toBeGreaterThan(before.listReads);
  expect(afterGap.resultReads).toBeGreaterThan(before.resultReads);

  const resultPath = `GET ${e5}/requests/${request.id}`;
  await page.evaluate(
    async ({ resultPath, result }) => {
      const fixture = window.workflowFixture;
      // A new read triggered by either stale frame would return an older view.
      fixture.overrides[resultPath] = result;
      fixture.emit("20");
      fixture.emit("18");
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    },
    { resultPath, result },
  );
  expect(await candidateReads(page)).toEqual(afterGap);
  await expect(decisionStatus).toHaveText("Vous avez accepté cette candidate.");

  await interruptCandidateStream(page);
  const restoredNote = "Preuve courante après reconnexion";
  await page.evaluate(
    ({ resultPath, restoredResult }) => {
      const fixture = window.workflowFixture;
      fixture.overrides[resultPath] = restoredResult;
      fixture.reconnect("20");
    },
    {
      resultPath,
      restoredResult: { ...accepted, decision: { ...accepted.decision, note: restoredNote } },
    },
  );
  await expect(page.getByText("Collaboration connectée", { exact: true })).toBeVisible();
  await expect(decision.getByText(restoredNote, { exact: true })).toBeVisible();
  expect((await candidateReads(page)).resultReads).toBeGreaterThan(afterGap.resultReads);
  expect(await page.evaluate(() => window.workflowFixture.writes)).toEqual([]);
});

test("CLR-B10 · a refused stream backs off visibly and an HTTP snapshot lets a decision succeed", async (context) => {
  const { page, decision, accept, accepted, acceptedReads } = await openCandidateDecision(context);
  await connectCandidateStream(page);
  const note = decision.getByRole("textbox", { name: "Commentaire de décision métier" });
  const status = decision.getByRole("status");
  const saturated = page.getByText("Direct indisponible. Nouvel essai automatique.", {
    exact: true,
  });
  const streams = () => page.evaluate(() => window.workflowFixture.streams);
  const sends = () => page.evaluate(() => window.workflowFixture.decisions.length);
  await interruptCandidateStream(page);
  await expect(accept).toBeDisabled();

  const before = await candidateReads(page);
  await page.evaluate(() => window.workflowFixture.refuse()); // The browser's reconnect gets 429.
  await expect(saturated).toBeVisible();
  await expect(accept).toBeEnabled();
  expect((await candidateReads(page)).listReads).toBeGreaterThan(before.listReads);

  await expect.poll(streams).toBe(2);
  // Every refusal re-reads the server, not only the one that lifted the fence.
  const second = await candidateReads(page);
  await page.evaluate(() => window.workflowFixture.refuse());
  await expect
    .poll(async () => (await candidateReads(page)).listReads)
    .toBeGreaterThan(second.listReads);
  await note.fill("Décision de recette");
  await accept.click();
  await expect.poll(sends).toBe(1);
  // A further refusal while the decision is in flight neither fences nor retires it.
  await expect.poll(streams, { timeout: 4000 }).toBe(3);
  const third = await candidateReads(page);
  await page.evaluate(() => window.workflowFixture.refuse());
  await expect(saturated).toBeVisible();
  expect(
    await page.evaluate(() => window.workflowFixture.decisions[0].options.signal.aborted),
  ).toBe(false);
  await page.evaluate(
    ({ accepted, acceptedReads }) => {
      const fixture = window.workflowFixture;
      Object.assign(fixture.overrides, acceptedReads);
      fixture.decisions[0].respond(accepted);
    },
    { accepted, acceptedReads },
  );
  await expect(status).toHaveText("Vous avez accepté cette candidate.");
  await expect
    .poll(async () => (await candidateReads(page)).listReads)
    .toBeGreaterThan(third.listReads);
  await expect(page.getByText(/L’issue de la décision est inconnue/)).toHaveCount(0);

  await expect.poll(streams, { timeout: 7000 }).toBe(4);
  const waits = await page.evaluate(() => {
    const { opened, refused } = window.workflowFixture;
    return refused.map((at, index) => opened[index + 1] - at);
  });
  // Each retry waits twice as long as the previous one.
  expect(waits.length).toBe(3);
  for (const [index, wait] of waits.entries())
    expect(wait).toBeGreaterThanOrEqual(1000 * 2 ** index);
  await page.evaluate(() => window.workflowFixture.reconnect("18"));
  await expect(page.getByText("Collaboration connectée", { exact: true })).toBeVisible();
  await expect(saturated).toHaveCount(0);
  expect(await sends()).toBe(1);
});

// B10-UNV-FIRSTLOAD: the very first stream is refused. The client says so, re-reads once by HTTP
// so decisions are enabled, and its retry delay stops growing at 16 seconds.
test("CLR-B10 · a stream refused on first load re-reads, enables decisions and caps its backoff", async (context) => {
  const { page, accept } = await openCandidateDecision(context);
  const saturated = page.getByText("Direct indisponible. Nouvel essai automatique.", {
    exact: true,
  });
  await expect
    .poll(() => page.evaluate(() => typeof window.workflowFixture.refuse))
    .toBe("function");
  // An installed clock still flows with the wall clock: under load the real time between two
  // steps fired a retry early. Paused, only runFor moves it. The pause is 10 s after an explicit
  // start, so a slow step between the two calls cannot put it in the clock's past.
  const start = new Date();
  await page.clock.install({ time: start });
  await page.clock.pauseAt(new Date(start.getTime() + 10_000));
  const before = await candidateReads(page);
  await page.evaluate(() => window.workflowFixture.refuse());
  await expect(saturated).toBeVisible();
  await expect(accept).toBeEnabled();
  expect((await candidateReads(page)).listReads).toBeGreaterThan(before.listReads);
  const streams = () => page.evaluate(() => window.workflowFixture.streams);
  // Refuse every retry: 1, 2, 4, 8, 16 and again 16 seconds.
  for (const [index, wait] of [1000, 2000, 4000, 8000, 16000, 16000].entries()) {
    await page.clock.runFor(wait - 1);
    expect(await streams(), `retry ${index + 1} came before ${wait} ms`).toBe(index + 1);
    await page.clock.runFor(1);
    await expect.poll(streams).toBe(index + 2);
    await page.evaluate(() => window.workflowFixture.refuse());
    await expect(saturated).toBeVisible();
  }
});

// B10-RACE: a revision arrives while the fence's HTTP read is pending, then that stream is
// refused before a stream sync runs. The read applies under the older revision, so the next
// refusal must read again or the fence never lifts.
test("CLR-B10 · a refusal re-reads when the fence's read applied under an older revision", async (context) => {
  const { page, accept } = await openCandidateDecision(context);
  await connectCandidateStream(page);
  const listPath = `GET ${e3}/requests`;
  const streams = () => page.evaluate(() => window.workflowFixture.streams);
  const held = () => page.evaluate(() => window.workflowFixture.heldRequests.length);
  await interruptCandidateStream(page);
  await page.evaluate((listPath) => {
    const fixture = window.workflowFixture;
    fixture.holdPaths.push(listPath);
    fixture.refuse();
  }, listPath);
  await expect.poll(held).toBe(1); // The fence's HTTP read is pending.
  await expect.poll(streams).toBe(2);
  await page.evaluate(() => window.workflowFixture.reconnect("18")); // Revision during the read.
  await expect(page.getByText("Collaboration connectée", { exact: true })).toBeVisible();
  await page.evaluate(() => window.workflowFixture.refuse()); // Dropped before a stream sync.
  await expect(
    page.getByText("Direct indisponible. Nouvel essai automatique.", { exact: true }),
  ).toBeVisible();
  await page.evaluate((listPath) => {
    const fixture = window.workflowFixture;
    fixture.holdPaths.length = 0;
    fixture.heldRequests[0].respond(fixture.overrides[listPath]);
  }, listPath);
  await expect(accept).toBeDisabled(); // Applied under the older revision: still fenced.
  const before = await candidateReads(page);
  await expect.poll(streams, { timeout: 4000 }).toBe(3);
  await page.evaluate(() => window.workflowFixture.refuse());
  await expect
    .poll(async () => (await candidateReads(page)).listReads)
    .toBeGreaterThan(before.listReads);
  await expect(accept).toBeEnabled();
  expect(await page.evaluate(() => window.workflowFixture.writes)).toEqual([]);
});

test("CLR-B10 · a revocation found on a refused stream's access check clears the project", async (context) => {
  const { page, request, accept } = await openCandidateDecision(context);
  await connectCandidateStream(page);
  const heading = page.getByRole("heading", { name: request.title, exact: true });
  await interruptCandidateStream(page);
  await page.evaluate(() => window.workflowFixture.refuse());
  await expect(accept).toBeEnabled();
  await expect.poll(() => page.evaluate(() => window.workflowFixture.streams)).toBe(2);
  await expect(heading).toBeVisible();
  await page.evaluate(() => {
    const fixture = window.workflowFixture;
    fixture.access = false;
    fixture.refuse();
  });
  await expect(heading).toHaveCount(0);
  await expect(accept).toHaveCount(0);
});

test("CLR-B10 · the live collaboration states read in English", async (context) => {
  const { page } = await openCandidateDecision(context);
  await page.evaluate(() => {
    document.documentElement.lang = "en";
  });
  const hint = (text) => page.getByText(text, { exact: true });
  await expect.poll(() => page.evaluate(() => typeof window.workflowFixture.emit)).toBe("function");
  await page.evaluate(() => window.workflowFixture.emit("17"));
  await expect(hint("Collaboration connected")).toBeVisible();
  await page.evaluate(() => window.workflowFixture.interrupt());
  await expect(hint("Reconnecting to collaboration…")).toBeVisible();
  await page.evaluate(() => window.workflowFixture.refuse());
  await expect(hint("Live updates unavailable. Retrying automatically.")).toBeVisible();
});

test("COLLAB13 · revocation discards a cached preview and a late decision response", async (context) => {
  const { page, request, result, decision, accept, accepted } =
    await openCandidateDecision(context);
  await connectCandidateStream(page);
  const candidate = page.getByRole("region", { name: "Version après", exact: true });
  const preview = candidate.getByRole("link", { name: /Ouvrir la version après/ });
  const previewUrl = `/api/e5/preview/open/${"r".repeat(43)}`;
  await candidate.getByRole("button", { name: "Préparer l’accès à la version après" }).click();
  await expect.poll(() => page.evaluate(() => window.workflowFixture.previews.length)).toBe(1);
  await page.evaluate((url) => window.workflowFixture.previews[0].respond({ url }), previewUrl);
  await expect(preview).toHaveAttribute("href", previewUrl);
  const heading = page.getByRole("heading", { name: request.title, exact: true });
  await expect(heading).toBeVisible();
  await expect(candidate.getByText(result.candidate.sourceSha, { exact: true })).toBeVisible();

  await decision
    .getByRole("textbox", { name: "Commentaire de décision métier" })
    .fill("Décision de recette");
  await accept.click();
  await expect.poll(() => page.evaluate(() => window.workflowFixture.decisions.length)).toBe(1);
  await page.evaluate(() => {
    const fixture = window.workflowFixture;
    fixture.access = false;
    fixture.revoke();
  });
  await expect(heading).toHaveCount(0);
  await expect(preview).toHaveCount(0);
  await expect(page.getByText(result.candidate.sourceSha, { exact: true })).toHaveCount(0);
  await expect
    .poll(() => page.evaluate(() => window.workflowFixture.decisions[0].options.signal.aborted))
    .toBe(true);

  const afterRevocation = await candidateReads(page);
  await page.evaluate(async (lateDecision) => {
    const fixture = window.workflowFixture;
    // The held fetch deliberately resolves despite its aborted signal.
    fixture.decisions[0].respond(lateDecision);
    fixture.emit("18");
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }, accepted);
  expect(await candidateReads(page)).toEqual(afterRevocation);
  await expect(heading).toHaveCount(0);
  await expect(candidate).toHaveCount(0);
  await expect(page.locator(`a[href="${previewUrl}"]`)).toHaveCount(0);
  await expect(page.getByText("Vous avez accepté cette candidate.", { exact: true })).toHaveCount(
    0,
  );
  const writes = await page.evaluate(() =>
    window.workflowFixture.writes.map(({ method, url, body }) => ({
      method,
      url,
      body: JSON.parse(body),
    })),
  );
  expect(writes).toMatchObject([
    {
      method: "POST",
      url: `${e5}/requests/${request.id}/preview`,
      body: { build: "candidate", candidateSha256: result.candidate.sha256 },
    },
    {
      method: "POST",
      url: `${e5}/requests/${request.id}/decision`,
      body: { outcome: "accepted", note: "Décision de recette", fingerprint: result.fingerprint },
    },
  ]);
});

test("COLLAB14 · reconnection requires current authority and an explicit fresh decision", async (context) => {
  const { page, request, result, registry, decision, accept, accepted } =
    await openCandidateDecision(context);
  await connectCandidateStream(page);
  const status = decision.getByRole("status");
  const note = decision.getByRole("textbox", { name: "Commentaire de décision métier" });
  const originalNote = "Accord préparé sur la candidate précédente";
  const draft = page.getByText("Votre saisie locale est conservée.", { exact: true });
  const resume = page.getByRole("button", { name: "Reprendre la saisie sur la version courante" });
  const writeBodies = () =>
    page.evaluate(() => window.workflowFixture.writes.map(({ body }) => JSON.parse(body)));

  await note.fill(originalNote);
  await accept.click();
  await expect.poll(async () => (await writeBodies()).length).toBe(1);
  const [oldCommand] = await writeBodies();
  expect(oldCommand).toMatchObject({
    expectedVersion: request.version,
    fingerprint: result.fingerprint,
    outcome: "accepted",
    note: originalNote,
  });

  await page.context().setOffline(true);
  await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(false);
  await expect(page.getByText("Reconnexion à la collaboration…", { exact: true })).toBeVisible();
  await page.evaluate(() => window.workflowFixture.decisions[0].loseResponse());
  await expect(page.getByText(/L’issue de la décision est inconnue/)).toBeVisible();
  await expect(status).toHaveText(unknownCandidateLead);

  const nextRequest = {
    ...request,
    version: request.version + 1,
    revision: request.revision + 1,
    revisionHistory: [
      ...request.revisionHistory,
      { revision: request.revision + 1, createdAt: time },
    ],
  };
  const currentCandidate = { sourceSha: "e".repeat(40), sha256: "e".repeat(64) };
  const currentResult = {
    ...result,
    candidate: currentCandidate,
    fingerprint: "f".repeat(64),
    expectedVersion: nextRequest.version,
    requestRevision: nextRequest.revision,
    annotation: { ...result.annotation, requestRevision: nextRequest.revision },
    proof: { ...result.proof, fingerprint: "f".repeat(64) },
  };
  const currentRegistry = {
    ...registry,
    corrected: currentCandidate,
    annotationBuild: currentCandidate,
    fingerprint: currentResult.fingerprint,
    expectedVersion: nextRequest.version,
  };
  const resultPath = `GET ${e5}/requests/${request.id}`;
  const registryPath = `GET ${e6}/requests/${request.id}`;
  await page.evaluate((reads) => Object.assign(window.workflowFixture.overrides, reads), {
    [`GET ${e3}/requests`]: {
      requests: [
        Object.fromEntries(Object.keys(requestSummary).map((key) => [key, nextRequest[key]])),
      ],
    },
    [`GET ${e3}/requests/${request.id}`]: { request: nextRequest },
    [resultPath]: { ...currentResult, canDecide: false, canAccept: false },
    [registryPath]: { ...currentRegistry, decider: { actorId: "next-decider", available: true } },
  });

  await page.context().setOffline(false);
  await expect.poll(() => page.evaluate(() => window.workflowFixture.streams)).toBe(2);
  await expect(accept).toBeDisabled({ timeout: 1500 });
  await expect(note).toBeEditable();
  expect(await writeBodies()).toEqual([oldCommand]);
  await page.evaluate(() => {
    const fixture = window.workflowFixture;
    fixture.holdCatalog = true;
    fixture.reconnect("18");
  });
  await expect.poll(() => page.evaluate(() => window.workflowFixture.catalog.length)).toBe(1);
  await expect(accept).toBeDisabled();
  await expect(note).toBeEditable();
  expect(await writeBodies()).toEqual([oldCommand]);
  await page.evaluate((catalog) => {
    const fixture = window.workflowFixture;
    fixture.holdCatalog = false;
    fixture.catalog[0].respond(catalog);
  }, rootScreen);
  await expect(
    page.getByText("Prochaine étape : la décision de Membre indisponible.", {
      exact: true,
    }),
  ).toBeVisible();
  await expect(accept).toHaveCount(0);
  await expect(resume).toHaveCount(0);
  await expect(draft).toBeVisible();
  await expect(page.getByText(originalNote, { exact: true })).toBeVisible();
  await expect(
    page
      .getByRole("region", { name: "Version après", exact: true })
      .getByText(currentCandidate.sourceSha, { exact: true }),
  ).toBeVisible();
  expect(await writeBodies()).toEqual([oldCommand]);

  const freshResult = {
    ...currentResult,
    fingerprint: "1".repeat(64),
  };
  await page.evaluate(
    (reads) => {
      const fixture = window.workflowFixture;
      Object.assign(fixture.overrides, reads);
      fixture.emit("19");
    },
    {
      [resultPath]: freshResult,
      [registryPath]: { ...currentRegistry, fingerprint: freshResult.fingerprint },
    },
  );
  await expect(resume).toBeVisible();
  await expect(accept).toBeDisabled();
  await expect(status).toHaveText(unknownCandidateLead);
  expect(await writeBodies()).toEqual([oldCommand]);
  await resume.click();
  await expect(note).toHaveValue(originalNote);
  await expect(accept).toBeEnabled();
  expect(await writeBodies()).toEqual([oldCommand]);

  const freshNote = "Accord confirmé sur la candidate courante";
  await note.fill(freshNote);
  await accept.click();
  await expect.poll(async () => (await writeBodies()).length).toBe(2);
  const [, freshCommand] = await writeBodies();
  expect(freshCommand).toMatchObject({
    expectedVersion: nextRequest.version,
    fingerprint: freshResult.fingerprint,
    outcome: "accepted",
    note: freshNote,
  });
  expect(freshCommand.requestKey).not.toBe(oldCommand.requestKey);
  await page.evaluate(
    ({ resultPath, confirmed }) => {
      const fixture = window.workflowFixture;
      fixture.overrides[resultPath] = confirmed;
      fixture.decisions[1].respond(confirmed);
    },
    {
      resultPath,
      confirmed: {
        ...freshResult,
        canAccept: false,
        canDecide: false,
        decision: {
          ...accepted.decision,
          fingerprint: freshResult.fingerprint,
          note: freshNote,
          requestRevision: nextRequest.revision,
        },
      },
    },
  );
  await expect(status).toHaveText("Vous avez accepté cette candidate.");
  expect(await writeBodies()).toEqual([oldCommand, freshCommand]);
});

test("COLLAB14 · late results and superseded reconnect reads cannot reopen decision", async (context) => {
  const { page, request, result, registry, decision, accept, accepted, acceptedReads } =
    await openCandidateDecision(context);
  await connectCandidateStream(page);
  const note = decision.getByRole("textbox", { name: "Commentaire de décision métier" });
  const status = decision.getByRole("status");
  const reads = () => page.evaluate(() => window.workflowFixture.results.length);
  const sends = () => page.evaluate(() => window.workflowFixture.decisions.length);
  await note.fill("Décision de recette");
  await accept.click();
  await expect.poll(sends).toBe(1);

  await page.context().setOffline(true);
  await expect(page.getByText(/L’issue de la décision est inconnue/)).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => window.workflowFixture.decisions[0].options.signal.aborted))
    .toBe(true);
  const beforeLateReply = await candidateReads(page);
  await page.evaluate(
    async ({ accepted, acceptedReads }) => {
      const fixture = window.workflowFixture;
      // The client can lose the response even if the original effect was accepted elsewhere.
      Object.assign(fixture.overrides, acceptedReads);
      fixture.decisions[0].respond(accepted);
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    },
    { accepted, acceptedReads },
  );
  expect(await candidateReads(page)).toEqual(beforeLateReply);
  await expect(note).toHaveValue("Décision de recette");
  await expect(status).toHaveText(unknownCandidateLead);

  await page.evaluate(() => {
    window.workflowFixture.holdResult = true;
  });
  await page.context().setOffline(false);
  await expect.poll(() => page.evaluate(() => window.workflowFixture.streams)).toBe(2);
  await page.evaluate(() => window.workflowFixture.reconnect("18"));
  await expect.poll(reads).toBe(1);
  await expect(accept).toBeDisabled();

  const denied = { ...result, fingerprint: "9".repeat(64), canDecide: false, canAccept: false };
  await page.evaluate(
    ({ registryPath, currentRegistry, earlierResult }) => {
      const fixture = window.workflowFixture;
      fixture.overrides[registryPath] = currentRegistry;
      fixture.emit("19"); // The first response belongs to revision 18.
      fixture.results[0].respond(earlierResult);
    },
    {
      registryPath: `GET ${e6}/requests/${request.id}`,
      currentRegistry: {
        ...registry,
        fingerprint: denied.fingerprint,
        decider: { actorId: "next-decider", available: true },
      },
      earlierResult: result,
    },
  );
  await expect.poll(reads).toBe(2);
  // The older valid-looking snapshot was applied. The newer authority read is still pending.
  await expect(accept).toBeDisabled({ timeout: 1500 });
  await expect(note).toHaveValue("Décision de recette");
  expect(await sends()).toBe(1);
  await page.evaluate((result) => {
    const fixture = window.workflowFixture;
    fixture.holdResult = false;
    fixture.results[1].respond(result);
  }, denied);
  await expect(
    page.getByText("Prochaine étape : la décision de Membre indisponible.", {
      exact: true,
    }),
  ).toBeVisible();
  await expect(accept).toHaveCount(0);
  await expect(page.getByText("Votre saisie locale est conservée.", { exact: true })).toBeVisible();
  await expect(status).toHaveText(unknownCandidateLead);
  expect(await sends()).toBe(1);
});

test("COLLAB14 · an SSE-only interruption immediately retires a pending decision", async (context) => {
  const { page, decision, accept, accepted, acceptedReads } = await openCandidateDecision(context);
  await connectCandidateStream(page);
  const note = decision.getByRole("textbox", { name: "Commentaire de décision métier" });
  const status = decision.getByRole("status");
  const sends = () => page.evaluate(() => window.workflowFixture.decisions.length);
  await note.fill("Accord en attente");
  await accept.click();
  await expect.poll(sends).toBe(1);

  const before = await candidateReads(page);
  const interruption = await page.evaluate(
    async ({ accepted, acceptedReads }) => {
      const fixture = window.workflowFixture;
      fixture.interrupt();
      const aborted = fixture.decisions[0].options.signal.aborted;
      Object.assign(fixture.overrides, acceptedReads);
      fixture.decisions[0].respond(accepted);
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return { aborted, online: navigator.onLine };
    },
    { accepted, acceptedReads },
  );
  expect(interruption).toEqual({ aborted: true, online: true });
  expect(await candidateReads(page)).toEqual(before);
  await expect(page.getByText(/L’issue de la décision est inconnue/)).toBeVisible();
  await expect(note).toHaveValue("Accord en attente");
  await expect(status).toHaveText(unknownCandidateLead);
  await expect(accept).toBeDisabled();

  await page.evaluate(() => {
    const fixture = window.workflowFixture;
    fixture.holdResult = true;
    fixture.reconnect("18");
  });
  await expect.poll(() => page.evaluate(() => window.workflowFixture.results.length)).toBe(1);
  await expect(accept).toBeDisabled();
  await page.evaluate((accepted) => {
    const fixture = window.workflowFixture;
    fixture.holdResult = false;
    fixture.results[0].respond(accepted);
  }, accepted);
  await expect(status).toHaveText("Vous avez accepté cette candidate.");
  await expect(page.getByText(/L’issue de la décision est inconnue/)).toHaveCount(0);
  expect(await sends()).toBe(1);
});

for (const readback of ["answered offline", "refused online", "lost online"]) {
  test(`COLLAB14 · an acknowledged decision whose readback is ${readback} converges after reconnection`, async (context) => {
    const { page, request, result, registry, decision, accept } =
      await openCandidateDecision(context);
    await connectCandidateStream(page);
    const note = decision.getByRole("textbox", { name: "Commentaire de décision métier" });
    const correction = decision.getByRole("button", {
      name: "Demander une correction",
      exact: true,
    });
    const recorded = page.getByText(
      "Décision enregistrée. L’affichage sera mis à jour dès la relecture de la demande.",
      { exact: true },
    );
    const failure = page.getByRole("alert").filter({ hasText: /réessayez|inconnue/i });
    const results = () => page.evaluate(() => window.workflowFixture.results.length);
    const writeBodies = () =>
      page.evaluate(() => window.workflowFixture.writes.map(({ body }) => JSON.parse(body)));
    await note.fill("Ajouter une réinitialisation clavier");
    await correction.click();
    await expect.poll(async () => (await writeBodies()).length).toBe(1);
    // The server acknowledges the write. Only the follow-up read is still pending.
    await page.evaluate((result) => {
      const fixture = window.workflowFixture;
      fixture.holdResult = true;
      fixture.decisions[0].respond(result);
    }, result);
    await expect.poll(results).toBe(1);

    const candidate = { sourceSha: "e".repeat(40), sha256: "e".repeat(64) };
    const fingerprint = "f".repeat(64);
    const fresh = { ...result, candidate, fingerprint, proof: { ...result.proof, fingerprint } };
    const reads = {
      [`GET ${e5}/requests/${request.id}`]: fresh,
      [`GET ${e6}/requests/${request.id}`]: {
        ...registry,
        corrected: candidate,
        annotationBuild: candidate,
        fingerprint,
      },
    };
    if (readback !== "answered offline") {
      // A 503 or a network error without any offline event: the browser stays online.
      await page.evaluate(
        ({ reads, lost }) => {
          const fixture = window.workflowFixture;
          Object.assign(fixture.overrides, reads);
          if (lost) fixture.results[0].loseResponse();
          else fixture.results[0].respond({}, 503);
        },
        { reads, lost: readback === "lost online" },
      );
      await expect(recorded).toBeVisible();
      await expect(failure).toHaveCount(0);
      // The failed readback requires a fresh snapshot before the next decision.
      await expect.poll(results).toBe(2);
      await expect(accept).toBeDisabled();
      await page.evaluate((fresh) => {
        const fixture = window.workflowFixture;
        fixture.holdResult = false;
        fixture.results[1].respond(fresh);
      }, fresh);
    } else {
      await page.context().setOffline(true);
      await expect(
        page.getByText("Reconnexion à la collaboration…", { exact: true }),
      ).toBeVisible();
      await page.evaluate(
        ({ reads, stale }) => {
          const fixture = window.workflowFixture;
          Object.assign(fixture.overrides, reads);
          fixture.holdResult = false;
          fixture.results[0].respond(stale);
        },
        { reads, stale: result },
      );
      await expect(recorded).toBeVisible();
      await expect(failure).toHaveCount(0);
      await page.context().setOffline(false);
      await expect.poll(() => page.evaluate(() => window.workflowFixture.streams)).toBe(2);
      await page.evaluate(() => window.workflowFixture.reconnect("18"));
      await expect(page.getByText("Collaboration connectée", { exact: true })).toBeVisible();
    }
    await expect(recorded).toHaveCount(0);
    await expect(failure).toHaveCount(0);
    await expect(page.getByText("Votre saisie locale est conservée.", { exact: true })).toHaveCount(
      0,
    );

    await note.fill("Version corrigée et vérifiée");
    await expect(accept).toBeEnabled();
    await accept.click();
    await expect.poll(async () => (await writeBodies()).length).toBe(2);
    expect((await writeBodies())[1]).toMatchObject({ fingerprint, outcome: "accepted" });
  });
}

test("COLLAB14 · a business decision waits for the refresh the stream announced", async (context) => {
  const { page, result, decision, accept } = await openCandidateDecision(context);
  await connectCandidateStream(page);
  const note = decision.getByRole("textbox", { name: "Commentaire de décision métier" });
  const sends = () => page.evaluate(() => window.workflowFixture.decisions.length);
  await note.fill("Accord sur la révision annoncée");
  await page.evaluate(() => {
    const fixture = window.workflowFixture;
    fixture.holdResult = true;
    fixture.emit("18");
  });
  await expect.poll(() => page.evaluate(() => window.workflowFixture.results.length)).toBe(1);
  await expect(accept).toBeDisabled();
  await expect(
    decision.getByText("Actualisation de la candidate et de vos droits avant décision.", {
      exact: true,
    }),
  ).toBeVisible();
  await accept.evaluate(async (button) => {
    button.click();
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  expect(await sends()).toBe(0);

  await page.evaluate((result) => {
    const fixture = window.workflowFixture;
    fixture.holdResult = false;
    fixture.results[0].respond(result);
  }, result);
  await expect(accept).toBeEnabled();
  await accept.click();
  await expect.poll(sends).toBe(1);
});

test("COLLAB14 · a decision submitted in the task that announced a refresh is not sent", async (context) => {
  const { page, result, decision, accept } = await openCandidateDecision(context);
  await connectCandidateStream(page);
  const note = decision.getByRole("textbox", { name: "Commentaire de décision métier" });
  const sends = () => page.evaluate(() => window.workflowFixture.decisions.length);
  await note.fill("Accord sur la révision annoncée");
  await expect(accept).toBeEnabled();
  // The click runs before React renders the announced refresh, so only the synchronous guard applies.
  await accept.evaluate(async (button) => {
    const fixture = window.workflowFixture;
    fixture.holdResult = true;
    fixture.emit("18");
    button.click();
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  expect(await sends()).toBe(0);
  await expect.poll(() => page.evaluate(() => window.workflowFixture.results.length)).toBe(1);
  await expect(accept).toBeDisabled();

  await page.evaluate((result) => {
    const fixture = window.workflowFixture;
    fixture.holdResult = false;
    fixture.results[0].respond(result);
  }, result);
  await expect(accept).toBeEnabled();
  expect(await sends()).toBe(0);
  await accept.click();
  await expect.poll(sends).toBe(1);
});

test("COLLAB14 · an unanswered business decision is unknown and only resubmitted explicitly", async (context) => {
  const { page, result, decision, accept } = await openCandidateDecision(context);
  await connectCandidateStream(page);
  const note = decision.getByRole("textbox", { name: "Commentaire de décision métier" });
  const sends = () => page.evaluate(() => window.workflowFixture.decisions.length);
  await note.fill("Décision sans réponse");
  await accept.click();
  await expect.poll(sends).toBe(1);
  await page.evaluate(() => {
    const fixture = window.workflowFixture;
    fixture.holdResult = true;
    fixture.decisions[0].respond({}, 503);
  });
  await expect(page.getByText(/L’issue de la décision est inconnue/)).toBeVisible();
  await expect(page.getByRole("alert").filter({ hasText: /réessayez/i })).toHaveCount(0);
  await expect(note).toHaveValue("Décision sans réponse");
  // A fresh snapshot is required before any new decision.
  await expect.poll(() => page.evaluate(() => window.workflowFixture.results.length)).toBe(1);
  await expect(accept).toBeDisabled();

  await page.evaluate((result) => {
    const fixture = window.workflowFixture;
    fixture.holdResult = false;
    fixture.results[0].respond(result);
  }, result);
  await expect(accept).toBeEnabled();
  await expect(page.getByText(/L’issue de la décision est inconnue/)).toHaveCount(0);
  expect(await sends()).toBe(1);
  await accept.click();
  await expect.poll(sends).toBe(2);
  const keys = await page.evaluate(() =>
    window.workflowFixture.writes.map(({ body }) => JSON.parse(body).requestKey),
  );
  expect(keys).toHaveLength(2);
  expect(keys[1]).toBe(keys[0]);
});

test("COLLAB14 · a stream error before the first snapshot fences the next decision", async (context) => {
  const { page, decision, accept, result } = await openCandidateDecision(context);
  await expect
    .poll(() => page.evaluate(() => typeof window.workflowFixture.interrupt))
    .toBe("function");
  const note = decision.getByRole("textbox", { name: "Commentaire de décision métier" });
  const sends = () => page.evaluate(() => window.workflowFixture.decisions.length);
  await note.fill("Accord préparé");
  await accept.evaluate((button) => {
    window.workflowFixture.interrupt();
    button.click();
  });
  await expect(accept).toBeDisabled();
  await expect(note).toHaveValue("Accord préparé");
  expect(await sends()).toBe(0);

  await page.evaluate(() => {
    const fixture = window.workflowFixture;
    fixture.holdResult = true;
    fixture.reconnect("17");
  });
  await expect.poll(() => page.evaluate(() => window.workflowFixture.results.length)).toBe(1);
  await expect(accept).toBeDisabled();
  await page.evaluate((result) => {
    const fixture = window.workflowFixture;
    fixture.holdResult = false;
    fixture.results[0].respond(result);
  }, result);
  await expect(accept).toBeEnabled();
  expect(await sends()).toBe(0);
  await accept.click();
  await expect.poll(sends).toBe(1);
});

test("E6 · le catalogue absent après reconnexion laisse la fiche E3 lisible", async (context) => {
  const { page, request, decision } = await openCandidateDecision(context);
  await connectCandidateStream(page);
  await interruptCandidateStream(page);
  await page.evaluate(
    ({ catalogPath, resultPath, registryPath }) => {
      const absent = { status: 404, body: {} };
      const fixture = window.workflowFixture;
      Object.assign(fixture.failures, {
        [catalogPath]: absent,
        [resultPath]: absent,
        [registryPath]: absent,
      });
      fixture.reconnect("17");
    },
    {
      catalogPath,
      resultPath: `GET ${e5}/requests/${request.id}`,
      registryPath: `GET ${e6}/requests/${request.id}`,
    },
  );
  await expect(page.getByRole("heading", { name: request.title, exact: true })).toBeVisible();
  await expect(decision).toHaveCount(0);
  expect(await page.evaluate(() => window.workflowFixture.writes)).toEqual([]);
});

test("E6 · le retrait d’accès ignore le catalogue revenu après le retrait", async (context) => {
  const { page, request } = await openCandidateDecision(context);
  await connectCandidateStream(page);
  await interruptCandidateStream(page);
  await page.evaluate(() => {
    const fixture = window.workflowFixture;
    fixture.holdCatalog = true;
    fixture.reconnect("17");
  });
  await expect.poll(() => page.evaluate(() => window.workflowFixture.catalog.length)).toBe(1);
  await page.evaluate(() => {
    window.workflowFixture.access = false;
    window.workflowFixture.revoke();
  });
  await expect(page.getByRole("heading", { name: request.title, exact: true })).toHaveCount(0);
  await expect
    .poll(() => page.evaluate(() => window.workflowFixture.catalog[0].options.signal.aborted))
    .toBe(true);
  await page.evaluate(async (catalog) => {
    window.workflowFixture.catalog[0].respond(catalog);
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }, expandedCatalog);
  await expect(page.getByRole("combobox", { name: "Écran de référence" })).toHaveCount(0);
  expect(await page.evaluate(() => window.workflowFixture.writes)).toEqual([]);
});

test("E6 · un catalogue devenu introuvable ne garde pas un projet dont l’accès a été retiré", async (context) => {
  const page = await openWorkflow(context, {
    [`GET ${e3}/requests`]: { requests: [requestSummary] },
  });
  await connectCandidateStream(page);
  const request = page
    .getByRole("navigation", { name: "Demandes du projet" })
    .getByRole("button", { name: new RegExp(detail.title) });
  await expect(request).toBeVisible();
  await interruptCandidateStream(page);
  await page.evaluate(() => {
    window.workflowFixture.holdCatalog = true;
    window.workflowFixture.reconnect("17");
  });
  await expect.poll(() => page.evaluate(() => window.workflowFixture.catalog.length)).toBe(1);
  await page.evaluate((configPath) => {
    const fixture = window.workflowFixture;
    fixture.access = false;
    fixture.failures[configPath] = { status: 404, body: {} };
    // The client no longer receives a revoked event on this connection.
    fixture.catalog[0].respond({}, 404);
  }, `GET ${e3}/config`);
  await expect(request).toHaveCount(0);
  expect(await page.evaluate(() => window.workflowFixture.writes)).toEqual([]);
});

test("E7 · l’acceptation au clavier garde le focus puis le déplace vers la décision confirmée", async (context) => {
  const { page, decision, accept, accepted, acceptedReads } = await openCandidateDecision(context);
  await decision
    .getByRole("textbox", { name: "Commentaire de décision métier" })
    .fill("Décision de recette");
  await page.keyboard.press("Tab");
  await expect(accept).toBeFocused();
  await page.keyboard.press("Enter");
  const posts = () =>
    page.evaluate(() =>
      window.workflowFixture.decisions.map(({ options }) => JSON.parse(options.body)),
    );
  await expect.poll(async () => (await posts()).length).toBe(1);
  const active = () =>
    page.evaluate(() => {
      const node = document.activeElement;
      if (node === document.body) return "BODY";
      // S5: a choice's decorative letter is aria-hidden and not part of its name.
      const copy = node?.cloneNode(true);
      for (const hidden of copy?.querySelectorAll?.('[aria-hidden="true"]') ?? []) hidden.remove();
      return copy?.textContent?.trim();
    });
  const during = await active();
  const pending = await accept.getAttribute("aria-disabled");
  await page.keyboard.press("Enter");
  await page.evaluate(
    ({ accepted, acceptedReads }) => {
      const state = window.workflowFixture;
      Object.assign(state.overrides, acceptedReads);
      state.decisions[0].respond(accepted);
    },
    { accepted, acceptedReads },
  );
  await expect(
    decision.getByText("Vous avez accepté cette candidate.", { exact: true }),
  ).toBeVisible();
  await expect(accept).toHaveCount(0);
  expect({ during, pending, after: await active() }).toEqual({
    during: "Accepter la candidate",
    pending: "true",
    after: "Vous avez accepté cette candidate.",
  });
  await expect(decision.getByRole("status")).toBeFocused();
  expect(await posts()).toMatchObject([{ outcome: "accepted", note: "Décision de recette" }]);
  expect(await posts()).toHaveLength(1);
});

for (const focusInside of [false, true]) {
  const name = focusInside ? "reprend le focus du contrôle retiré" : "laisse le focus ailleurs";
  test(`E7 · une décision reçue par SSE ${name}`, async (context) => {
    const { page, decision, accept, acceptedReads } = await openCandidateDecision(context);
    const target = focusInside
      ? accept
      : page.getByRole("button", { name: "Actualiser les demandes et droits", exact: true });
    const status = decision.getByRole("status");
    await target.focus();
    await expect(target).toBeFocused();
    await expect(status).toHaveText(openCandidateLead);
    await expect
      .poll(() => page.evaluate(() => typeof window.workflowFixture.emit))
      .toBe("function");
    await page.evaluate((reads) => {
      Object.assign(window.workflowFixture.overrides, reads);
      window.workflowFixture.emit("1");
    }, acceptedReads);
    await expect(status).toHaveText("Vous avez accepté cette candidate.");
    await expect(focusInside ? status : target).toBeFocused();
    expect(await page.evaluate(() => window.workflowFixture.decisions.length)).toBe(0);
  });
}

test("E6 · l’historique lie les revues et acceptations aux brouillons exacts", async (context) => {
  const request = { ...detail, channel: "architecture" };
  const path = `${e6}/requests/${request.id}/document`;
  const sharedText = "Texte identique pour ces deux versions.";
  const revisedText = "Texte corrigé.";
  const hash = (text) => createHash("sha256").update(text).digest("hex");
  const sha256 = hash(sharedText);
  const otherSha = hash(revisedText);
  const architecture = {
    kind: "adr",
    task: { requestId: request.id, planRevision: 1, taskKey: "conception" },
    code: { commitSha: "a".repeat(40), path: "docs/exercice.md" },
  };
  const metadata = (version) => ({ version, actorId: user.id, createdAt: time });
  const draft = (version, digest, ref) => ({
    kind: "draft",
    ...metadata(version),
    requestVersion: request.version,
    requestRevision: request.revision,
    sha256: digest,
    architecture: ref,
  });
  const review = (version, sha256, outcome = "approved", current = false) => ({
    kind: "review",
    ...metadata(version),
    sha256,
    outcome,
    current,
    note: "Constat de recette",
  });
  const accept = (version, sha256) => ({
    kind: "accept",
    ...metadata(version),
    sha256,
    current: false,
  });
  const toVersion = ({ kind: _kind, ...record }, text) => ({ ...record, text });
  const adr = draft(1, sha256, architecture);
  const contract = draft(5, sha256, { ...architecture, kind: "contract" });
  const revised = draft(8, otherSha, contract.architecture);
  const page = await openWorkflow(
    context,
    {
      [`GET ${e3}/requests`]: { requests: [{ ...requestSummary, channel: request.channel }] },
      [`GET ${e3}/requests/${request.id}`]: { request },
      [`GET ${path}`]: {
        requestId: request.id,
        requestVersion: request.version,
        version: 9,
        status: "changes_requested",
        basis: "e".repeat(64),
        draft: toVersion(revised, revisedText),
        mandate: { ...metadata(2), reviewerId: "reviewer", acceptorId: "acceptor" },
        actions: { draft: false, mandate: false, review: false, accept: false },
        history: [
          adr,
          { kind: "mandate", ...metadata(2), reviewerId: "reviewer", acceptorId: "acceptor" },
          review(3, sha256),
          accept(4, sha256),
          contract,
          review(6, sha256),
          accept(7, sha256),
          revised,
          review(9, otherSha, "changes_requested", true),
        ],
      },
      [`GET ${path}/revisions/1`]: { draft: toVersion(adr, sharedText) },
      [`GET ${path}/revisions/5`]: { draft: toVersion(contract, sharedText) },
    },
    false,
  );
  await page
    .getByRole("navigation", { name: "Demandes du projet" })
    .getByRole("button", { name: new RegExp(request.title) })
    .click();
  // S6: the document deliverable is a Work section.
  await toArea(page, "work");
  const document = page.getByRole("region", { name: "Livrable documentaire" });
  // The history is a log: it mounts only once the reader opens it.
  const history = document.locator("details").filter({ hasText: "Historique du livrable" });
  await expect(history).toHaveCount(1);
  await expect(history.locator("ol > li")).toHaveCount(0);
  await history.getByText("Historique du livrable", { exact: true }).click();
  await expect(history.locator("ol > li")).toHaveCount(9);
  for (const [label, event, version] of [
    ["Revue approuvée", 3, 1],
    ["Acceptation", 4, 1],
    ["Revue approuvée", 6, 5],
    ["Acceptation", 7, 5],
    ["Correction demandée", 9, 8],
  ]) {
    const expected = `${label} · événement ${event} · brouillon ${version}`;
    await expect(document.getByRole("listitem").filter({ hasText: expected })).toHaveCount(1);
  }
  const snapshot = document.getByRole("article", { name: "Brouillon historique", exact: true });
  for (const [version, kind] of [
    [1, "Décision d’architecture"],
    [5, "Contrat"],
  ]) {
    await document
      .getByRole("button", { name: `Lire le brouillon ${version}`, exact: true })
      .click();
    await expect(
      snapshot.getByRole("heading", { name: `Brouillon historique · version ${version}` }),
    ).toBeVisible();
    await expect(snapshot.getByText(kind, { exact: true })).toBeVisible();
    await expect(snapshot.getByText(sharedText, { exact: true })).toBeVisible();
  }
  await page.evaluate(
    ({ path, sha256 }) => {
      const projection = window.workflowFixture.overrides[`GET ${path}`];
      projection.history.at(-1).sha256 = sha256;
    },
    { path, sha256 },
  );
  await document.getByRole("button", { name: "Actualiser le livrable", exact: true }).click();
  await expect(
    document.getByRole("listitem").filter({
      hasText: "Correction demandée · événement 9 · brouillon non identifié",
    }),
  ).toHaveCount(1);
});

const settingsPath = `/api/e1/projects/${projectId}/test-settings`;
const shellOverrides = {
  [`GET ${settingsPath}`]: { mode: "propose", revision: 1, canManage: false },
};
const projectHeading = (page) => pageTitle(page, project.name);
const settingsTitle = (page, name = "Paramètres") =>
  page.getByRole("heading", { level: 1, name, exact: true });
const areaLink = (page, name) =>
  page
    .getByRole("navigation", { name: "Projets et navigation", exact: true })
    .getByRole("link", { name, exact: true });

test("P4 · a direct address opens its area, and unknown or malformed ones look the same", async (context) => {
  let page = await openWorkflow(context, shellOverrides, true, false, {
    search: `?project=${projectId}&area=settings&view=tests`,
  });
  // Restyle lot 2b-2: Settings is a layer of its own, with no rail and no project heading.
  await expect(settingsTitle(page)).toBeFocused();
  await expect(
    page.getByRole("navigation", { name: "Projets et navigation", exact: true }),
  ).toHaveCount(0);
  await expect(projectHeading(page)).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Paramètres du projet", exact: true }),
  ).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByRole("region", { name: "Demandes et décisions du projet" })).toHaveCount(
    0,
  );

  page = await openWorkflow(context, shellOverrides, true, false, {
    search: `?project=${projectId}&area=review`,
  });
  await expect(areaLink(page, "Revue")).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("region", { name: "Demandes et décisions du projet" })).toBeVisible();

  const unavailable = [];
  for (const search of [
    "?project=99999999-9999-4999-8999-999999999999",
    "?project=not-an-id",
    `?project=${projectId}&area=projects`,
    `?project=${projectId}&area=requests&view=workshop`,
  ]) {
    page = await openWorkflow(context, shellOverrides, true, false, { search });
    const main = page.locator("main#content");
    await expect(main.getByRole("heading", { level: 1, name: "Page indisponible" })).toBeVisible();
    await expect(projectHeading(page)).toHaveCount(0);
    unavailable.push(await main.innerHTML());
  }
  // The same state, whatever the reason: the address never tells whether a subject exists.
  expect(new Set(unavailable).size).toBe(1);
});

test("P4 · back and forward restore the area and the focus", async (context) => {
  const page = await openWorkflow(context, shellOverrides, true, false, {
    search: `?project=${projectId}`,
  });
  await expect(projectHeading(page)).toBeFocused();
  await expect(areaLink(page, "Demandes")).toHaveAttribute("aria-current", "page");
  // Settings is a layer: its title takes the focus, and Esc returns to the screen and the control.
  await areaLink(page, "Paramètres").press("Enter");
  await expect(page).toHaveURL(`${web}/?project=${projectId}&area=settings`);
  await expect(settingsTitle(page)).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(areaLink(page, "Demandes")).toHaveAttribute("aria-current", "page");
  await expect(areaLink(page, "Paramètres")).toBeFocused();
  await areaLink(page, "Revue").press("Enter");
  await expect(page).toHaveURL(`${web}/?project=${projectId}&area=review`);
  await expect(page.getByRole("region", { name: "Demandes et décisions du projet" })).toBeVisible();
  await expect(projectHeading(page)).toBeFocused();

  await page.goBack();
  await expect(areaLink(page, "Demandes")).toHaveAttribute("aria-current", "page");
  await expect(areaLink(page, "Revue")).toBeFocused();
  await page.goForward();
  await expect(areaLink(page, "Revue")).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("region", { name: "Demandes et décisions du projet" })).toBeVisible();
  await expect(projectHeading(page)).toBeFocused();

  // An entry of the rail is an entry too: Work (S6: the work board) is left by Back, and the
  // focus returns to its link.
  const board = areaLink(page, "Travail");
  await board.press("Enter");
  await expect(page).toHaveURL(`${web}/?project=${projectId}&area=work`);
  await expect(board).toHaveAttribute("aria-current", "page");
  // Requests, Review and Work all take the focus to the page heading.
  await expect(projectHeading(page)).toBeFocused();
  await expect(page.getByRole("heading", { name: "Travail", level: 2, exact: true })).toBeVisible();
  await page.goBack();
  await expect(areaLink(page, "Revue")).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("region", { name: "Demandes et décisions du projet" })).toBeVisible();
  await expect(board).toBeFocused();
});

test("P4 · the same address works in English and in French", async (context) => {
  const search = `?project=${projectId}&area=settings&view=tests`;
  const labels = {
    fr: ["Paramètres", "Paramètres du projet", "Retour"],
    en: ["Settings", "Project settings", "Back"],
  };
  for (const [lang, [title, toggle, back]] of Object.entries(labels)) {
    const page = await openWorkflow(context, shellOverrides, true, false, { search, lang });
    await expect(settingsTitle(page, title)).toBeFocused();
    await expect(page.getByRole("button", { name: back, exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: toggle, exact: true })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    expect(new URL(page.url()).search).toBe(search);
  }
});

test("P4 · the Requests workspace leaks no untranslated text in the pseudo-locale", async (context) => {
  const page = await openWorkflow(
    context,
    { ...shellOverrides, [catalogPath]: expandedCatalog },
    true,
    false,
    { search: `?project=${projectId}`, lang: "en-XA" },
  );
  const pseudo = /^\[[^\]]*~+\]$/;
  const workspace = page.locator("section.workflow-workspace");
  await expect(workspace).toHaveAttribute("aria-label", pseudo);
  // UI-FLOW U4: « Nouvelle demande » sits in the area head, beside its title.
  await workspace.locator(":scope > .section-heading > .button.primary").click();
  const compose = workspace.locator(".workflow-compose");
  await expect(compose).toHaveAttribute("aria-label", pseudo);
  // Only the workspace's own text: the panels it hosts belong to other slices.
  const own = workspace.locator(
    [
      ":scope > .section-heading > *",
      // The live line stays for screen readers while connected (UI-FLOW U4).
      ":scope > output",
      ":scope > .feedback > p.status.success",
      ":scope > .button-row > button",
      ".workflow-compose > h3",
      ".workflow-compose label.field",
      ".workflow-compose fieldset > button",
      ".workflow-reference label[for='e6-screen-route']",
    ].join(", "),
  );
  const leaks = async () =>
    (await own.allInnerTexts())
      .flatMap((text) => text.trim().split(" · "))
      .filter((text) => !pseudo.test(text));
  // S6: the heading no longer carries a close button (Requests is the list itself). UI-FLOW U4:
  // 14, the hint under the title is gone and « Nouvelle demande » moved into the heading.
  await expect(own).toHaveCount(14);
  expect(await leaks()).toEqual([]);
  await compose.locator("fieldset > button.secondary").click();
  await expect(compose.locator("fieldset > button.secondary")).toHaveText(pseudo);
  expect(await leaks()).toEqual([]);
});

test("P4 · changing scope aborts the project read in flight", async (context) => {
  const second = { ...project, id: "88888888-8888-4888-8888-888888888888", name: "Projet B" };
  const secondPath = `/api/e1/projects/${second.id}`;
  const page = await openWorkflow(
    context,
    {
      ...shellOverrides,
      "GET /api/e1/projects": { projects: [project, second] },
      [`GET ${secondPath}`]: { project: second },
      ...chatOverrides(second.id),
    },
    true,
    false,
    { search: `?project=${projectId}` },
  );
  await expect(projectHeading(page)).toBeVisible();
  await page.evaluate((path) => {
    window.workflowFixture.holdPaths = [`GET ${path}`];
  }, secondPath);
  // The read is held, so the page of the project is not there to wait for: only the click.
  await projectLink(page, second.name).click();
  await expect(page).toHaveURL(`${web}/?project=${second.id}&area=requests&view=chat`);
  await expect.poll(() => page.evaluate(() => window.workflowFixture.heldRequests.length)).toBe(1);
  await page.goBack();
  await expect(projectHeading(page)).toBeVisible();
  expect(
    await page.evaluate(() => window.workflowFixture.heldRequests[0].options.signal.aborted),
  ).toBe(true);
  // The late answer for the abandoned scope is never shown.
  await page.evaluate((body) => window.workflowFixture.heldRequests[0].respond(body), {
    project: second,
  });
  await expect(pageTitle(page, second.name)).toHaveCount(0);
  await expect(page).toHaveURL(`${web}/?project=${projectId}`);
});

test("P4 · switching project in the rail opens the next project on its Chat, whatever view was open", async (context) => {
  const workshopProject = {
    ...project,
    capabilities: [...project.capabilities, "project.use_workshop"],
  };
  const second = { ...project, id: "88888888-8888-4888-8888-888888888888", name: "Projet B" };
  const page = await openWorkflow(
    context,
    {
      ...shellOverrides,
      "GET /api/e1/projects": { projects: [workshopProject, second] },
      [`GET /api/e1/projects/${projectId}`]: { project: workshopProject },
      [`GET /api/e1/projects/${second.id}`]: { project: second },
      ...chatOverrides(second.id),
      [`GET /api/e2/projects/${projectId}/conversations`]: { conversations: [] },
      // S6: Requests opens on the request list, so the second project's workspace reads too.
      ...Object.fromEntries(
        ["e3/config", "e3/requests", "e3/roles", "e5/config", "e6/config"].map((path) => {
          const [api, read] = path.split("/");
          const same = responses[`/api/${api}/projects/${projectId}/${read}`];
          return [`GET /api/${api}/projects/${second.id}/${read}`, same ?? { requests: [] }];
        }),
      ),
    },
    true,
    false,
    { search: `?project=${projectId}&area=requests&view=workshop` },
  );
  await expect(
    page.getByRole("heading", { name: "Préparation privée d’une modification" }),
  ).toBeVisible();
  await projectLink(page, second.name).click();
  await expect(page).toHaveURL(`${web}/?project=${second.id}&area=requests&view=chat`);
  const main = page.locator("main#content");
  await expect(pageTitle(page, second.name)).toBeVisible();
  await expect(main.getByRole("heading", { level: 1, name: "Page indisponible" })).toHaveCount(0);
});

test("S6 · a late workflow 404 re-check for the project left behind keeps the next one open", async (context) => {
  const second = { ...project, id: "88888888-8888-4888-8888-888888888888", name: "Projet B" };
  const page = await openWorkflow(context, {
    ...shellOverrides,
    "GET /api/e1/projects": { projects: [project, second] },
    [`GET /api/e1/projects/${second.id}`]: { project: second },
    ...chatOverrides(second.id),
    ...Object.fromEntries(
      ["e3/config", "e3/requests", "e3/roles", "e5/config", "e6/config"].map((path) => {
        const [api, read] = path.split("/");
        const same = responses[`/api/${api}/projects/${projectId}/${read}`];
        return [`GET /api/${api}/projects/${second.id}/${read}`, same ?? { requests: [] }];
      }),
    ),
  });
  await expect.poll(() => page.evaluate(() => typeof window.workflowFixture.emit)).toBe("function");
  // A's workflow now answers 404; the shell's re-check of project A is held.
  await page.evaluate(
    ([config, projectPath]) => {
      const fixture = window.workflowFixture;
      fixture.failures[`GET ${config}`] = { status: 404, body: null };
      fixture.holdPaths = [`GET ${projectPath}`];
      fixture.emit("9");
    },
    [`${e3}/config`, `/api/e1/projects/${projectId}`],
  );
  await expect.poll(() => page.evaluate(() => window.workflowFixture.heldRequests.length)).toBe(1);
  await openProjectRequests(page, second.name);
  const main = page.locator("main#content");
  await expect(pageTitle(page, second.name)).toBeVisible();
  // A was revoked: its late answer must not close B.
  await page.evaluate(() => window.workflowFixture.heldRequests[0].respond(null, 404));
  await page.waitForTimeout(500);
  await expect(pageTitle(page, second.name)).toBeVisible();
  await expect(main.getByRole("heading", { level: 1, name: "Page indisponible" })).toHaveCount(0);
});

test("P4 · going back to an unavailable address moves the focus to its heading", async (context) => {
  const page = await openWorkflow(context, shellOverrides, true, false, {
    search: "?project=99999999-9999-4999-8999-999999999999",
  });
  const main = page.locator("main#content");
  const unavailable = main.getByRole("heading", { level: 1, name: "Page indisponible" });
  await expect(unavailable).toBeFocused();
  // The rail is the list; the project opens on its Chat, whose own heading takes the focus.
  await projectLink(page, project.name).click();
  await expect(page.locator("#chat-title")).toBeFocused();
  await page.goBack();
  await expect(unavailable).toBeFocused();
  await page.goForward();
  await expect(page.locator("#chat-title")).toBeFocused();
});

test("P4 · an unavailable request stops describing the strip once the view moves on", async (context) => {
  const requestPath = `${e3}/requests/${detail.id}`;
  const page = await openWorkflow(
    context,
    { [`GET ${e3}/requests`]: { requests: [requestSummary] } },
    false,
  );
  await page.evaluate((path) => {
    window.workflowFixture.failures[path] = {
      status: 409,
      body: {
        error: { code: "CONTENT_UNAVAILABLE", message: "Le contenu partagé est indisponible." },
      },
    };
  }, `GET ${requestPath}`);
  await page
    .getByRole("navigation", { name: "Demandes du projet" })
    .getByRole("button", { name: new RegExp(detail.title) })
    .click();
  const strip = page.getByRole("region", { name: "État de la demande" });
  await expect(strip).toContainText("Cette demande n’est pas disponible.");
  await page.getByRole("button", { name: "Nouvelle demande", exact: true }).click();
  await expect(strip).toHaveCount(0);
});

// TASK-KANBAN K2 (D60, D61): Travail's « Tableau » is the board of plan tasks, read from the
// server. One card per task; the card opens its request, « Fermer » closes it.
const boardPath = `${e3}/task-board`;
const boardCard = (over = {}) => ({
  requestId: detail.id,
  requestTitle: detail.title,
  taskKey: "change",
  title: "Modifier",
  column: "to_start",
  runState: null,
  finishedAt: null,
  canAdmit: true,
  blockedReasons: [],
  dependsOn: [],
  ...over,
});
const queuedCard = boardCard({ column: "in_progress", runState: "queued", canAdmit: false });
async function openBoard(context, request = stepReady, live = false) {
  const page = await openWorkflow(context, {
    [`GET ${e5}/config`]: null,
    [`GET ${e6}/config`]: live ? { enabled: true } : null,
    [`GET ${e3}/config`]: {
      ...config,
      capabilities: { ...config.capabilities, current: stepCapabilities },
    },
    [`GET ${e3}/roles`]: { assignments: [{ user, roles: [], capabilities: stepCapabilities }] },
    [`GET ${e3}/requests`]: { requests: [stepRow(request)] },
    [`GET ${planRequestPath}`]: { request },
    [`GET ${boardPath}`]: { tasks: [boardCard()] },
  });
  if (live) await connectCandidateStream(page);
  await toArea(page, "work");
  const board = page.getByRole("navigation", { name: "Tâches du projet", exact: true });
  const column = (name) => board.getByRole("region", { name, exact: true });
  // The card's name is its text in reading order: task, request, then its status line if any.
  const card = (name = "À lancer") =>
    column(name).getByRole("button", { name: new RegExp(`^Modifier ${detail.title}`) });
  await expect(card()).toBeVisible();
  // The card's « Lancer » names its task, as the pane does (a disclosure, so aria-expanded); its
  // confirmation's button carries the pane's own words.
  const named = board.getByRole("button", { name: "Lancer « Modifier »", exact: true });
  const launch = named.and(page.locator("[aria-expanded]"));
  const confirm = named.and(page.locator(":not([aria-expanded])"));
  return { page, board, column, card, launch, confirm };
}

test("TASK-KANBAN K2 · choosing a card opens its request and Fermer returns focus to it", async (context) => {
  const { page, board, card, launch, confirm } = await openBoard(context);
  await expect(card()).toHaveAccessibleName(`Modifier ${detail.title}`);
  await expect(board.getByRole("heading", { name: "Tableau de travail", level: 2 })).toHaveCount(1);
  await expect(launch).toHaveText("Lancer");
  await launch.click();
  await expect(confirm).toBeVisible();
  await card().click();
  const article = page.getByRole("article", { name: "Fiche de la demande", exact: true });
  await expect(
    article.getByRole("heading", { name: detail.title, level: 2, exact: true }),
  ).toBeFocused();
  await expect(card()).toHaveAttribute("aria-current", "true");
  // The open request has its own launch: its cards offer none, so one accent button shows.
  await expect(confirm).toHaveCount(0);
  await expect(launch).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Lancer « Modifier »", exact: true })).toHaveCount(
    1,
  );
  await article.getByRole("button", { name: `Fermer « ${detail.title} »`, exact: true }).click();
  await expect(article).toHaveCount(0);
  await expect(card()).toBeFocused();
  await expect(card()).not.toHaveAttribute("aria-current", "true");
  await expect(launch).toBeVisible();
});

// K2 review, bug 1: entering Work while another read runs must still read the board.
test("TASK-KANBAN K2 · entering Work while a request read runs still reads the board", async (context) => {
  const page = await openWorkflow(context, {
    [`GET ${e5}/config`]: null,
    [`GET ${e6}/config`]: null,
    [`GET ${e3}/config`]: {
      ...config,
      capabilities: { ...config.capabilities, current: stepCapabilities },
    },
    [`GET ${e3}/roles`]: { assignments: [{ user, roles: [], capabilities: stepCapabilities }] },
    [`GET ${e3}/requests`]: { requests: [stepRow(stepReady)] },
    [`GET ${boardPath}`]: { tasks: [boardCard()] },
  });
  const fixture = () => page.evaluate(() => window.workflowFixture);
  await page.evaluate((path) => {
    window.workflowFixture.holdPaths = [`GET ${path}`];
  }, planRequestPath);
  await page
    .getByRole("navigation", { name: "Demandes du projet" })
    .getByRole("button", { name: new RegExp(stepReady.title) })
    .click();
  await expect.poll(async () => (await fixture()).heldRequests.length).toBe(1);
  await toArea(page, "work");
  await page.evaluate((request) => {
    const fixture = window.workflowFixture;
    fixture.holdPaths = [];
    fixture.heldRequests[0].respond({ request });
  }, stepReady);
  const board = page.getByRole("navigation", { name: "Tâches du projet", exact: true });
  await expect(
    board
      .getByRole("region", { name: "À lancer", exact: true })
      .getByRole("button", { name: new RegExp(`^Modifier ${detail.title}`) }),
  ).toBeVisible();
  expect((await fixture()).reads[boardPath]).toBe(1);
});

// The board's reads in Travail, with the request open from Demandes; `failure` answers the board
// with that error instead.
async function openRequestThenWork(context, failure) {
  const page = await openWorkflow(context, {
    [`GET ${e5}/config`]: null,
    [`GET ${e6}/config`]: null,
    [`GET ${e3}/config`]: {
      ...config,
      capabilities: { ...config.capabilities, current: stepCapabilities },
    },
    [`GET ${e3}/roles`]: { assignments: [{ user, roles: [], capabilities: stepCapabilities }] },
    [`GET ${e3}/requests`]: { requests: [stepRow(stepReady)] },
    [`GET ${planRequestPath}`]: { request: stepReady },
    [`GET ${boardPath}`]: { tasks: [boardCard()] },
  });
  await page
    .getByRole("navigation", { name: "Demandes du projet" })
    .getByRole("button", { name: new RegExp(stepReady.title) })
    .click();
  const article = page.getByRole("article", { name: "Fiche de la demande", exact: true });
  await expect(article.getByRole("heading", { name: stepReady.title, level: 2 })).toBeVisible();
  await page.evaluate(
    ({ path, failure }) => {
      const fixture = window.workflowFixture;
      if (failure) fixture.failures[`GET ${path}`] = failure;
      else fixture.holdPaths = [`GET ${path}`];
    },
    { path: boardPath, failure },
  );
  await toArea(page, "work");
  const reads = () => page.evaluate((path) => window.workflowFixture.reads[path] ?? 0, boardPath);
  return { page, article, reads };
}

// K2 delta review: a board read aborted by a foreground action is read again once it ends.
test("TASK-KANBAN K2 · a board read aborted by a pane action is read again", async (context) => {
  const { page, article, reads } = await openRequestThenWork(context);
  // The board read is held, then a pane action aborts it before it answers.
  await expect.poll(reads).toBe(1);
  await page.evaluate(() => {
    window.workflowFixture.holdPaths = [];
  });
  await article.getByRole("button", { name: "Actualiser cette demande", exact: true }).click();
  const board = page.getByRole("navigation", { name: "Tâches du projet", exact: true });
  await expect(
    board
      .getByRole("region", { name: "À lancer", exact: true })
      .getByRole("button", { name: new RegExp(`^Modifier ${detail.title}`) }),
  ).toBeVisible();
  expect(await reads()).toBe(2);
});

// K2 delta review: an error answer ends the wish to read the board, so its reads stay flat.
test("TASK-KANBAN K2 · an error answer to the board read is not read again in a loop", async (context) => {
  const { page, reads } = await openRequestThenWork(context, {
    status: 500,
    body: { error: { code: "INTERNAL_ERROR", message: "Erreur interne." } },
  });
  await expect.poll(reads).toBe(1);
  await page.waitForTimeout(1500);
  expect(await reads()).toBe(1);
});

// K2 review, bug 2: a stream update that arrives during the board read after a launch is applied
// once that read ends (COLLAB14: every update is applied). Launched from the open request's task
// card; the board's « Lancer » ends in the same command, so the same read follows it.
test("TASK-KANBAN K2 · a stream update during the board read after a launch is applied", async (context) => {
  const { page, card } = await openBoard(context, stepReady, true);
  const fixture = () => page.evaluate(() => window.workflowFixture);
  await card().click();
  const admit = page
    .getByRole("region", { name: "Ordonnancement local" })
    .getByRole("button", { name: "Lancer « Modifier »", exact: true });
  await expect(admit).toBeEnabled();
  await page.evaluate(
    ({ request, row, list, path, board, admission, run }) => {
      const fixture = window.workflowFixture;
      fixture.overrides[`GET ${path}`] = { request };
      fixture.overrides[`GET ${list}`] = { requests: [row] };
      fixture.overrides[`POST ${admission}`] = { run, requestVersion: request.version };
      // The board read that follows the launch waits until the update below has arrived.
      fixture.holdPaths = [`GET ${board}`];
    },
    {
      request: stepQueued,
      row: stepRow(stepQueued),
      list: `${e3}/requests`,
      path: planRequestPath,
      board: boardPath,
      admission: planAdmissionPath,
      run,
    },
  );
  await admit.click();
  await expect.poll(async () => (await fixture()).heldRequests.length).toBe(1);
  const before = (await fixture()).listReads;
  await page.evaluate(() => window.workflowFixture.emit("19"));
  await page.evaluate(
    (tasks) => {
      const fixture = window.workflowFixture;
      fixture.holdPaths = [];
      fixture.heldRequests[0].respond({ tasks });
    },
    [queuedCard],
  );
  await expect
    .poll(async () => (await fixture()).listReads, { timeout: 3000 })
    .toBeGreaterThan(before);
});

test("TASK-KANBAN K2 · a focused card that changes column keeps focus", async (context) => {
  const { page, card } = await openBoard(context, stepReady, true);
  await card().focus();
  await page.evaluate(
    ({ path, tasks }) => {
      window.workflowFixture.overrides[`GET ${path}`] = { tasks };
      window.workflowFixture.emit("18");
    },
    { path: boardPath, tasks: [queuedCard] },
  );
  await expect(card("En cours")).toHaveAccessibleName(
    `Modifier ${detail.title} Lancée, en attente`,
  );
  await expect(card("En cours")).toBeFocused();
});

test("TASK-KANBAN K2 · Lancer on a ready card confirms with the pane's words and sends its admit body", async (context) => {
  const costed = {
    ...stepReady,
    plan: {
      ...stepReady.plan,
      payload: { ...plan, budgetEur: 20, tasks: [{ ...plan.tasks[0], maxCostEur: 4.5 }] },
    },
  };
  const { page, card, launch, confirm } = await openBoard(context, costed);
  const writes = () => page.evaluate(() => window.workflowFixture.writes);
  await expect(launch).toHaveAttribute("aria-expanded", "false");
  await launch.click();
  // The detail is read for the launch; nothing is sent before the confirmation.
  await expect(launch).toHaveAttribute("aria-expanded", "true");
  await expect(confirm).toBeFocused();
  // The step card's own words and format (fmt.eur), read as the button's description.
  await expect(confirm).toHaveAccessibleDescription(/^Coût maximal : 4,5\s€\.$/);
  expect(await writes()).toEqual([]);
  await page.evaluate(
    ({ request, row, list, path, board, tasks, admission, run }) => {
      const fixture = window.workflowFixture;
      fixture.overrides[`GET ${path}`] = { request };
      fixture.overrides[`GET ${list}`] = { requests: [row] };
      fixture.overrides[`GET ${board}`] = { tasks };
      fixture.overrides[`POST ${admission}`] = { run, requestVersion: request.version };
    },
    {
      request: { ...stepQueued, plan: costed.plan },
      row: stepRow(stepQueued),
      list: `${e3}/requests`,
      path: planRequestPath,
      board: boardPath,
      tasks: [queuedCard],
      admission: planAdmissionPath,
      run,
    },
  );
  await confirm.click();
  // The card moves to « En cours » and keeps the focus; the request stays closed.
  await expect(card("En cours")).toBeFocused();
  await expect(page.getByText("« Modifier » est lancée.", { exact: true })).toBeVisible();
  await expect(page.getByRole("article", { name: "Fiche de la demande" })).toHaveCount(0);
  const [sent] = await writes();
  expect(sent.url).toBe(planAdmissionPath);
  const { requestKey, ...body } = JSON.parse(sent.body);
  expect(typeof requestKey).toBe("string");
  // The same body the request pane sends for this detail: its version, basis and plan revision.
  expect(body).toEqual({ expectedVersion: costed.version, basisHash: stepBasis, planRevision: 1 });

  // The pane, from the same detail, sends the very same body.
  await page.evaluate(
    ({ request, row, list, path, board, tasks }) => {
      const fixture = window.workflowFixture;
      fixture.overrides[`GET ${path}`] = { request };
      fixture.overrides[`GET ${list}`] = { requests: [row] };
      fixture.overrides[`GET ${board}`] = { tasks };
    },
    {
      request: costed,
      row: stepRow(costed),
      list: `${e3}/requests`,
      path: planRequestPath,
      board: boardPath,
      tasks: [boardCard()],
    },
  );
  await page
    .getByRole("button", { name: "Actualiser les demandes et droits", exact: true })
    .click();
  await card().click();
  await page
    .getByRole("region", { name: "Ordonnancement local" })
    .getByRole("button", { name: "Lancer « Modifier »", exact: true })
    .click();
  await expect.poll(async () => (await writes()).length).toBe(2);
  const { requestKey: _key, ...pane } = JSON.parse((await writes())[1].body);
  expect(pane).toEqual(body);
});
