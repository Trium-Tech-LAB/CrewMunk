// Build the current API and web client, then build the web client at 9e2a131 in .cache/e8-legacy-src.
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { chromium, expect } from "@playwright/test";
import { ROOT, environmentFor } from "../e2/run.mjs";
import { openProjectRequests } from "../e2e/project-rail.mjs";
import { privateJson, readE3RecipeState } from "../e3/recipe-state.mjs";

const oldCommit = "9e2a131aa7fc78403127601ca14abbe1e3e12168";
const oldRoot = join(ROOT, ".cache/e8-legacy-src");
const oldWeb = join(oldRoot, "apps/web/dist");
const web = "http://127.0.0.1:4175";
const representationHeader = "x-crewmunk-project-representation";
const args = process.argv.slice(2);
const diagnostic = args.length === 1 && args[0] === "--filter-capabilities-for-diagnosis";
if (args.length && !diagnostic) {
  console.error(
    "Usage : node quality/e8/mixed-client-local.mjs [--filter-capabilities-for-diagnosis]",
  );
  process.exit(1);
}
const report = {
  control: "E8-LAB-CLIENT-01",
  oldCommit,
  currentCommit: execFileSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim(),
  diagnosticCapabilityProjection: diagnostic,
  checks: [],
  externalRequestsBlocked: 0,
  modelCalls: 0,
};
let phase = "read-legacy-build";
let child;
let closed;
let browser;
let stateRoot;

class ControlFailure extends Error {}

function check(condition, reason) {
  if (!condition) throw new ControlFailure(reason);
}

function observe(name, passed, details = {}) {
  report.checks.push({ name, passed, ...details });
}

async function deadline(pending, milliseconds, reason) {
  let countdown;
  try {
    return await Promise.race([
      pending,
      new Promise((_, reject) => {
        countdown = setTimeout(() => reject(new ControlFailure(reason)), milliseconds);
      }),
    ]);
  } finally {
    clearTimeout(countdown);
  }
}

const excluded = new Set(["project.review_candidate", "project.accept_candidate"]);

// Rewrite the selected GET responses only in diagnostic mode.
function projectCapabilities(path, data) {
  const strip = (entry) => {
    entry.capabilities = entry.capabilities.filter((capability) => !excluded.has(capability));
  };
  if (path === "/api/e1/projects") data.projects.forEach(strip);
  else if (path.endsWith("/members")) data.members.forEach(strip);
  else if (path.endsWith("/roles")) data.assignments.forEach(strip);
  else if (path.endsWith("/config")) {
    const caps = data.capabilities;
    caps.current = caps.current.filter((capability) => !excluded.has(capability));
    caps.vocabulary = caps.vocabulary.filter((capability) => !excluded.has(capability));
  } else strip(data.project);
}

function capabilitiesResponse(path) {
  return (
    /^\/api\/e1\/projects(?:\/[^/]+(?:\/members)?)?$/.test(path) ||
    /^\/api\/e3\/projects\/[^/]+\/(?:config|roles)$/.test(path)
  );
}

const waitGet = (page, path) =>
  page.waitForResponse(
    (response) =>
      response.request().method() === "GET" && new URL(response.url()).pathname === path,
    { timeout: 10_000 },
  );
const unrecognized = (page) =>
  page.getByText("La réponse du service local n’est pas reconnue.", { exact: true });
const candidate = (page) => page.getByRole("region", { name: "Candidate manuelle" });
const registry = (page) => page.getByRole("region", { name: "Registre de l’écran" });
const scenarioTitle = "Recette E8 — navigateur antérieur";

async function currentJson(response, scope) {
  check(response.ok(), `current-${scope}-http-${response.status()}`);
  check(
    (await response.request().headerValue(representationHeader)) === "3",
    `current-${scope}-representation-header`,
  );
  return response.json();
}

async function api(page, method, path, data, expected = 200) {
  const response = await page.request.fetch(web + path, {
    method,
    data,
    headers: { origin: web, "x-crewmunk-csrf": "1" },
    maxRedirects: 0,
    timeout: 5_000,
  });
  check(response.status() === expected, `request-${method}-http-${response.status()}`);
  return response.json();
}

async function login(page, fixture, who) {
  await page.goto(web);
  await page
    .getByLabel("Identifiant de recette", { exact: true })
    .fill(fixture.identities[who].email);
  await page.getByLabel("Mot de passe", { exact: true }).fill(fixture.identities[who].password);
  const projects = waitGet(page, "/api/e1/projects");
  await page.getByRole("button", { name: "Se connecter", exact: true }).click();
  return projects;
}

async function openRequests(page, name, prefix, legacy = true) {
  await expect(page.getByRole("button", { name: "Se déconnecter", exact: true })).toBeVisible();
  // S6: the current client opens the request list with the project, so it reads the workflow
  // config at once and shows the candidate in Review; the 9e2a131 client still has the entry.
  const early = legacy ? [] : [waitGet(page, `${prefix}/config`), waitGet(page, `${prefix}/roles`)];
  if (!legacy) {
    // D46 L5: the current client lists its projects in the rail and opens one on its Chat.
    await openProjectRequests(page, name);
    return Promise.all(early);
  }
  await page
    .getByRole("navigation", { name: "Projets accessibles" })
    .getByRole("button", { name })
    .click();
  await expect(page.getByRole("heading", { name, level: 1, exact: true })).toBeVisible();
  const config = waitGet(page, `${prefix}/config`);
  const roles = waitGet(page, `${prefix}/roles`);
  await page.getByRole("button", { name: "Demandes et décisions", exact: true }).click();
  return Promise.all([config, roles]);
}

async function openCandidate(page, current = false) {
  await page
    .getByRole("navigation", { name: "Demandes du projet" })
    .getByRole("button")
    .filter({ has: page.getByText(scenarioTitle, { exact: true }) })
    .click();
  // S6: the current client shows the candidate in Review, where the chosen request follows.
  if (current)
    await page
      .getByRole("navigation", { name: "Projets et navigation", exact: true })
      .getByRole("link", { name: /^Revue(?:,|$)/ })
      .click();
}

function rejectContext() {
  child?.kill("SIGINT");
}

try {
  const oldSchemas = await import(
    pathToFileURL(join(oldRoot, "packages/contracts/dist/index.js")).href
  );
  const legacyHtml = readFileSync(join(oldWeb, "index.html"));
  const oldAssets = new Map(
    readdirSync(join(oldWeb, "assets"))
      .filter((file) => /^[a-z0-9_.-]+\.(js|css)$/i.test(file))
      .sort()
      .map((file) => [`/assets/${file}`, readFileSync(join(oldWeb, "assets", file))]),
  );
  report.oldAssetHashes = Object.fromEntries(
    [["index.html", legacyHtml], ...oldAssets].map(([name, bytes]) => [
      name,
      createHash("sha256").update(bytes).digest("hex"),
    ]),
  );
  check(oldAssets.size > 0, "legacy-build-empty");
  phase = "start-owned-e6";
  child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      'import { runE6Local } from "./quality/e6/run.mjs"; process.exitCode = await runE6Local({ ephemeral: true });',
    ],
    { cwd: ROOT, env: environmentFor("base", {}), stdio: ["ignore", "pipe", "ignore"] },
  );
  closed = new Promise((resolve) => {
    child.once("error", () => resolve({ code: 1 }));
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  const ready = Promise.withResolvers();
  const prefix = `Preuves E6 : ${ROOT}/implementation/evidence/e6-local/lifecycle/runs/`;
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    if (line.startsWith(prefix)) {
      const runId = line.slice(prefix.length);
      if (/^[a-f0-9-]{36}$/.test(runId)) report.runId = runId;
      return;
    }
    if (!line.startsWith("{")) return;
    try {
      const value = JSON.parse(line);
      if (value.event === "e6-local-ready") ready.resolve(value);
    } catch {}
  });
  process.once("SIGINT", rejectContext);
  process.once("SIGTERM", rejectContext);
  const notification = await deadline(
    Promise.race([
      ready.promise,
      closed.then(() => {
        throw new ControlFailure("runner-exited-before-ready");
      }),
    ]),
    120_000,
    "runner-not-ready",
  );
  stateRoot = notification.stateRoot;
  const { context, resource } = readE3RecipeState(stateRoot);
  check(context.webOrigin === web, "unexpected-origin");
  const fixture = privateJson(context.fixturePath);
  report.postgresImage = resource.image;
  browser = await chromium.launch({ headless: true, channel: "chrome" });
  report.chrome = browser.version();
  const loadedOldScripts = new Set();
  async function createPage(legacy) {
    const browserContext = await browser.newContext({ locale: "fr-FR", serviceWorkers: "block" });
    await browserContext.route("**/*", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== web) {
        report.externalRequestsBlocked += 1;
        return route.abort();
      }
      if (legacy && request.method() === "GET") {
        if (request.isNavigationRequest() && url.pathname === "/") {
          return route.fulfill({ status: 200, contentType: "text/html", body: legacyHtml });
        }
        if (oldAssets.has(url.pathname)) {
          const css = url.pathname.endsWith(".css");
          if (!css) loadedOldScripts.add(url.pathname);
          return route.fulfill({
            status: 200,
            contentType: css ? "text/css" : "text/javascript",
            body: oldAssets.get(url.pathname),
          });
        }
        if (diagnostic && capabilitiesResponse(url.pathname)) {
          const response = await route.fetch({ maxRedirects: 0 });
          if (!response.ok()) return route.fulfill({ response });
          const body = await response.json();
          projectCapabilities(url.pathname, body);
          return route.fulfill({ response, json: body });
        }
      }
      return route.continue();
    });
    return browserContext.newPage();
  }

  const [modern, oldA, oldB] = await Promise.all([
    createPage(false),
    createPage(true),
    createPage(true),
  ]);
  const projectId = encodeURIComponent(fixture.projects.a);
  const e3 = `/api/e3/projects/${projectId}`;
  phase = "modern-control-and-fixture";
  check((await login(modern, fixture, "a")).ok(), "modern-login-projects");
  await expect(modern.getByRole("button", { name: "Se déconnecter", exact: true })).toBeVisible();
  const { project } = await api(modern, "GET", `/api/e1/projects/${projectId}`);
  const { preview } = await api(
    modern,
    "POST",
    `${e3}/submission-previews`,
    {
      requestKey: randomUUID(),
      source: {
        kind: "direct",
        title: scenarioTitle,
        objective: "Observer la régression sur le banc local",
        result: "Comparer les contrats",
        criteria: ["Respect du mandat courant"],
        impacts: "",
        target: { kind: "unqualified" },
      },
    },
    201,
  );
  await api(modern, "POST", `${e3}/submission-previews/${preview.id}/confirm`, {
    sha256: preview.sha256,
  });
  const { request } = await api(
    modern,
    "POST",
    `${e3}/requests`,
    {
      requestKey: randomUUID(),
      previewId: preview.id,
      sha256: preview.sha256,
    },
    201,
  );
  const e5 = `/api/e5/projects/${projectId}/requests/${request.id}`;
  const e6 = `/api/e6/projects/${projectId}/requests/${request.id}`;
  observe("modern-session-seeded-one-synthetic-request", true);

  phase = "legacy-a-e3-contract";
  const aProjects = await login(oldA, fixture, "a");
  check(
    aProjects.ok() && oldSchemas.ProjectsResponseSchema.safeParse(await aProjects.json()).success,
    "legacy-a-e1-projects",
  );
  const [configResponse, rolesResponse] = await openRequests(oldA, project.name, e3);
  check(configResponse.ok() && rolesResponse.ok(), "legacy-a-e3-http");
  const config = await configResponse.json();
  const roles = await rolesResponse.json();
  const acceptedConfig = oldSchemas.E3ConfigResponseSchema.safeParse(config).success;
  const acceptedRoles = oldSchemas.E3RolesResponseSchema.safeParse(roles).success;
  if (!acceptedConfig || !acceptedRoles) {
    await expect(unrecognized(oldA)).toBeVisible();
    await expect(oldA.getByRole("button", { name: "Nouvelle demande directe" })).toHaveCount(0);
  } else {
    await expect(oldA.getByText(scenarioTitle, { exact: true })).toBeVisible();
  }
  observe("legacy-a-e3-workspace", acceptedConfig && acceptedRoles, {
    configHttp: configResponse.status(),
    rolesHttp: rolesResponse.status(),
    acceptedConfig,
    acceptedRoles,
    addedVocabulary: config.capabilities.vocabulary.filter((value) => excluded.has(value)),
  });

  phase = "legacy-b-e1-contract";
  const bProjects = await login(oldB, fixture, "b");
  check(bProjects.ok(), "legacy-b-e1-projects-http");
  const projects = await bProjects.json();
  const acceptedB = oldSchemas.ProjectsResponseSchema.safeParse(projects).success;
  const oldRepresentationHeaders = await Promise.all(
    [aProjects, configResponse, rolesResponse, bProjects].map((response) =>
      response.request().headerValue(representationHeader),
    ),
  );
  check(
    oldRepresentationHeaders.every((header) => header === null),
    "legacy-sent-version-header",
  );
  if (!acceptedB) {
    await expect(unrecognized(oldB)).toBeVisible();
    await expect(oldB.getByRole("button", { name: "Se déconnecter" })).toHaveCount(0);
  } else {
    await expect(oldB.getByRole("button", { name: "Se déconnecter" })).toBeVisible();
  }
  observe("legacy-b-e1-projects", acceptedB, {
    http: bProjects.status(),
    addedCapabilities: projects.projects.flatMap((value) =>
      value.capabilities.filter((capability) => excluded.has(capability)),
    ),
  });
  check(loadedOldScripts.size > 0, "legacy-assets-not-served");

  if (acceptedConfig && acceptedRoles && acceptedB) {
    phase = "legacy-vacant-mandate-contract";
    await openRequests(oldB, project.name, e3);
    const delivered = waitGet(oldB, e6);
    await openCandidate(oldB);
    const returned = await delivered;
    check(returned.ok(), "legacy-registry-http");
    check(
      (await returned.request().headerValue(representationHeader)) === null,
      "legacy-registry-sent-version-header",
    );
    let state = await returned.json();
    const acceptedRegistry = oldSchemas.E6RegistryResponseSchema.safeParse(state).success;
    if (!acceptedRegistry) {
      await expect(unrecognized(oldB)).toBeVisible();
      await expect(registry(oldB)).toHaveCount(0);
    } else {
      await expect(registry(oldB)).toBeVisible();
      check(
        state.reviewer.available === false && state.decider.available === false,
        "legacy-projection-granted-vacant-mandate",
      );
      await expect(registry(oldB).getByText("Mandat indisponible", { exact: true })).toHaveCount(2);
      await expect(
        candidate(oldB).getByRole("button", { name: "Consigner la vérification" }),
      ).toHaveCount(0);
    }
    observe("legacy-vacant-gallery", acceptedRegistry, {
      http: returned.status(),
      vacantReviewer: state.reviewer.actorId === null,
      vacantDecider: state.decider.actorId === null,
      reviewerAvailable: state.reviewer.available,
      deciderAvailable: state.decider.available,
    });

    if (acceptedRegistry) {
      phase = "current-viewer-representation";
      const currentB = await createPage(false);
      const currentProjects = await currentJson(await login(currentB, fixture, "b"), "projects");
      const currentProject = currentProjects.projects.find(({ id }) => id === fixture.projects.a);
      check(
        currentProject?.capabilities.includes("project.review_candidate"),
        "current-e1-review-capability-missing",
      );
      const [currentConfigReply, currentRolesReply] = await openRequests(
        currentB,
        project.name,
        e3,
        false,
      );
      const currentConfig = await currentJson(currentConfigReply, "config");
      const currentRoles = await currentJson(currentRolesReply, "roles");
      check(
        [...excluded].every((capability) =>
          currentConfig.capabilities.vocabulary.includes(capability),
        ) && currentConfig.capabilities.current.includes("project.review_candidate"),
        "current-e3-capability-config-missing",
      );
      check(
        currentRoles.assignments
          .find(({ user }) => user.id === fixture.identities.b.id)
          ?.capabilities.includes("project.review_candidate") &&
          currentRoles.assignments
            .find(({ user }) => user.id === fixture.identities.c.id)
            ?.capabilities.includes("project.accept_candidate"),
        "current-e3-capability-assignment-missing",
      );
      const currentRegistryReply = waitGet(currentB, e6);
      await openCandidate(currentB, true);
      const currentRegistry = await currentJson(await currentRegistryReply, "registry");
      check(
        currentRegistry.reviewer.actorId === null &&
          currentRegistry.reviewer.available === false &&
          currentRegistry.decider.actorId === null &&
          currentRegistry.decider.available === false,
        "current-e6-native-vacancy-missing",
      );
      check(
        currentRegistry.expectedVersion === state.expectedVersion &&
          currentRegistry.fingerprint === state.fingerprint,
        "legacy-representation-changed-current-basis",
      );
      await expect(registry(currentB)).toBeVisible();
      observe("current-browser-keeps-native-capabilities-and-mandate-shape", true, {
        versionedBrowserGets: 4,
        nativeVacantMandates: 2,
        sameBasisAsLegacy: true,
      });

      phase = "legacy-open-draft-after-mandate-revocation";
      const setMandates = (reviewerId, { expectedVersion, fingerprint }) =>
        api(modern, "PUT", `${e6}/mandates`, {
          requestKey: randomUUID(),
          expectedVersion,
          fingerprint,
          reviewerId,
          deciderId: fixture.identities.c.id,
        });
      state = await setMandates(fixture.identities.b.id, state);
      await api(modern, "POST", `${e5}/annotation`, {
        requestKey: randomUUID(),
        expectedVersion: state.expectedVersion,
        comment: "Témoin d’annotation synthétique",
        target: "instructions",
      });
      const note = "Brouillon de vérification encore local";
      const notes = candidate(oldB).getByRole("textbox", { name: "Constats de la vérification" });
      await expect(notes).toBeVisible({ timeout: 15_000 });
      await notes.fill(note);
      await expect(notes).toHaveValue(note);
      const before = await api(oldB, "GET", e5);
      check(before.canReview && before.proof === null, "review-draft-was-not-local");
      await setMandates(null, before);
      await expect(
        candidate(oldB).getByText("Votre saisie locale est conservée.", { exact: true }),
      ).toBeVisible({ timeout: 15_000 });
      await expect(candidate(oldB).getByText(note, { exact: true })).toBeVisible();
      await expect(
        candidate(oldB).getByRole("button", { name: "Consigner la vérification" }),
      ).toHaveCount(0);
      const refusal = await api(
        oldB,
        "POST",
        `${e5}/review`,
        {
          requestKey: randomUUID(),
          expectedVersion: before.expectedVersion,
          fingerprint: before.fingerprint,
          status: "passed",
          notes: note,
        },
        403,
      );
      const after = await api(modern, "GET", e5);
      check(
        refusal.error?.code === "FORBIDDEN" && after.proof === null,
        "incompatible-write-must-not-persist",
      );
      observe("legacy-live-draft-survives-revocation", true, { staleMutationHttp: 403 });
    }
  }
} catch (error) {
  observe(phase, false, {
    failure: error instanceof ControlFailure ? error.message : "browser-or-runtime-assertion",
    line: String(error.stack).match(/mixed-client-local\.mjs:(\d+):/)?.[1],
  });
} finally {
  await browser?.close();
  rejectContext();
  if (closed) {
    try {
      const result = await deadline(closed, 60_000, "runner-cleanup-timeout");
      observe(
        "owned-ephemeral-cleanup",
        result.code === 0 && result.signal === null && !!stateRoot && !existsSync(stateRoot),
      );
    } catch {
      observe("owned-ephemeral-cleanup", false);
    }
  }
  report.passed =
    !diagnostic &&
    report.checks.every(({ passed }) => passed) &&
    report.checks.some(
      ({ name, passed }) => name === "legacy-live-draft-survives-revocation" && passed,
    ) &&
    report.externalRequestsBlocked === 0;
  console.log(JSON.stringify(report, null, 2));
  if (!report.passed) process.exitCode = 1;
}
