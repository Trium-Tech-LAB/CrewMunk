// Replay E6-REPRISE-01 on a fresh synthetic instance to check persistence.
import { deepStrictEqual } from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { basename, dirname, join } from "node:path";
import { chromium, expect } from "@playwright/test";
import { acquireRecipeLock } from "../e2/lifecycle-control.mjs";
import { ROOT, availablePort, environmentFor, resetRecipe } from "../e2/run.mjs";
import { openProjectRequests } from "../e2e/project-rail.mjs";
import {
  e3LocalStateRoot,
  privateJson,
  readE3RecipeState,
  validateE3ResetFiles,
} from "../e3/recipe-state.mjs";

const WEB = "http://127.0.0.1:4175";
const HEADERS = {
  origin: WEB,
  "x-crewmunk-csrf": "1",
  "x-crewmunk-project-representation": "3",
};
const results = [];
const headerChecks = [];
let phase = "startup";
let ready;
let browser;
let externalRequests = 0;
let previewCookieLeak = false;
class PublicFailure extends Error {}
function check(value, message) {
  if (!value) throw new PublicFailure(message);
}
function mark(name) {
  results.push({ name, passed: true });
  console.log(JSON.stringify({ check: name, passed: true }));
}
const node = process.execPath;
const stateRoot = e3LocalStateRoot(false, true);
const lifecycle = join(ROOT, "implementation/evidence/e6-local/lifecycle");
const lifecycleRoot = join(lifecycle, "runs");
const evidencePrefix = join(ROOT, ".cache/e6-restart-");
const lock = `${evidencePrefix}lock`;
let evidence;
let ownsLock = false;
let initialIdentity;
const ownedRuns = [];
let interrupted = false;
let cleanup;
const stopSignal = () => {
  interrupted = true;
  active?.child.kill("SIGINT");
};
process.once("SIGINT", stopSignal);
process.once("SIGTERM", stopSignal);
const runs = [];
const receiptPrefix = `Preuves E6 : ${lifecycleRoot}/`;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const ports = [3203, 4175, 4176];
function portClosed(port) {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", (error) => resolve(error.code === "ECONNREFUSED"));
    socket.setTimeout(1500, () => {
      socket.destroy();
      resolve(false);
    });
  });
}
let active;
function stateIdentity() {
  const { resource, recipe } = readE3RecipeState(stateRoot);
  return {
    resourceId: resource.resourceId,
    instanceId: recipe.instanceId,
    containerName: resource.containerName,
    volumeName: resource.volumeName,
    stateRoot,
  };
}

function launch(expectedResourceId) {
  check(!interrupted, "restart-interrupted");
  const child = spawn(
    node,
    [
      "--input-type=module",
      "-e",
      'import { readFileSync } from "node:fs"; import { runE6Local } from "./quality/e6/run.mjs"; process.exitCode = await runE6Local({ expectedResourceId: JSON.parse(readFileSync(0, "utf8")) });',
    ],
    {
      cwd: ROOT,
      env: environmentFor("base", {}),
      stdio: ["pipe", "pipe", "ignore"],
    },
  );
  child.stdin.on("error", () => child.kill("SIGINT"));
  child.stdin.end(JSON.stringify(expectedResourceId));
  const ended = new Promise((resolve) => child.once("close", (...args) => resolve(args)));
  const runner = { child, ended, expectedResourceId };
  active = runner;
  const waiting = new Promise((resolve, reject) => {
    let buffer = "";
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString();
      const lines = buffer.split("\n");
      buffer = lines.pop();
      for (const line of lines) {
        if (line.startsWith(receiptPrefix)) runner.runId = line.slice(receiptPrefix.length);
        try {
          const receipt = JSON.parse(line);
          if (receipt.event === "e6-local-ready") resolve(receipt);
        } catch {}
      }
    });
    child.once("error", reject);
    child.once("close", () => reject(new PublicFailure("runner-exited-before-ready")));
  });
  const timer = setTimeout(() => child.kill("SIGINT"), 100_000);
  return waiting.finally(() => clearTimeout(timer));
}

async function start(expectedResourceId) {
  const event = await launch(expectedResourceId);
  const stateLockPath = join(`${stateRoot}.lock`, "owner.json");
  const owner = privateJson(stateLockPath);
  check(
    owner.pid === active.child.pid && owner.worktree === ROOT && owner.stateRoot === stateRoot,
    "ready-from-unowned-runner",
  );
  check(
    event.webOrigin === WEB &&
      event.stateRoot === stateRoot &&
      event.fixturePath === join(stateRoot, "fixture.json"),
    "unexpected-recipe-identity",
  );
  active.identity = stateIdentity();
  deepStrictEqual(privateJson(stateLockPath), owner);
  return event;
}

async function stop() {
  const runner = active;
  active = undefined;
  const { child, ended, expectedResourceId, identity } = runner;
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGINT");
  const [code, signal] = await ended;
  check(uuid.test(runner.runId), "owned-lifecycle-receipt-required");
  const directory = join(lifecycleRoot, runner.runId);
  const summary = privateJson(join(directory, "RESULT.json"));
  const resources = privateJson(join(directory, "RESOURCE_REGISTER.json"));
  const preservation = privateJson(join(directory, "pg/PRESERVATION.json"));
  check(
    identity &&
      resources.runId === runner.runId &&
      summary.runId === runner.runId &&
      resources.resume === (expectedResourceId !== null) &&
      Object.entries(identity).every(([key, value]) => resources[key] === value),
    "owned-lifecycle-receipt-diverged",
  );
  ownedRuns.push(directory);
  const api = summary.ownedProcesses.find(({ name }) => name === "api-worker");
  const portsClosed = (await Promise.all(ports.map(portClosed))).every(Boolean);
  const run = {
    resume: resources.resume,
    persistent: resources.persistent,
    recipeReady: summary.recipeReady,
    exitCode: code,
    signal,
    cleanupSucceeded: summary.cleanupSucceeded,
    persistentDataPreserved: summary.persistentDataPreserved,
    containerAndVolumePreserved: preservation.preserved,
    portsClosed,
    apiStoppedNormally: api?.exitCode === 0,
    apiPid: api?.pid,
  };
  runs.push(run);
  check(
    code === 0 &&
      signal === null &&
      resources.persistent &&
      summary.recipeReady &&
      summary.cleanupSucceeded &&
      summary.persistentDataPreserved &&
      preservation.preserved &&
      existsSync(stateRoot) &&
      portsClosed &&
      api?.exitCode === 0,
    "owned-stop-and-preservation",
  );
  return identity;
}

async function verifyForeignResourceRefusal() {
  const refused = await launch(randomUUID()).then(
    () => false,
    (error) => error instanceof PublicFailure && error.message === "runner-exited-before-ready",
  );
  check(refused, "foreign-resource-started");
  const { ended, runId } = active;
  active = undefined;
  const [code, signal] = await ended;
  check(uuid.test(runId), "guard-receipt-required");
  const directory = join(lifecycleRoot, runId);
  const report = privateJson(join(directory, "RESULT.json"));
  check(
    code === 1 &&
      signal === null &&
      report.runId === runId &&
      report.stateRoot === stateRoot &&
      report.phase === "validate-persistent-ownership" &&
      report.recipeReady === false &&
      report.ownedProcesses.length === 0 &&
      !existsSync(join(directory, "pg")) &&
      engineStopped(),
    "foreign-resource-refusal-not-proven",
  );
  deepStrictEqual(stateIdentity(), initialIdentity);
  ownedRuns.push(directory);
  mark("different-persistent-resource-refused-before-runtime");
}

function engineStopped() {
  const result = spawnSync("/usr/local/bin/container", ["system", "status"], {
    env: environmentFor("base", {}),
    encoding: "utf8",
    timeout: 5000,
  });
  return (
    result.status === 1 &&
    !result.error &&
    !result.signal &&
    `${result.stdout}${result.stderr}`.trim() ===
      "apiserver is not running and not registered with launchd"
  );
}
let comparison;
const requestWait = (page, method, route) =>
  page.waitForResponse(
    (r) => r.request().method() === method && new URL(r.url()).pathname === route,
  );
async function call(page, method, route, data, headers = HEADERS) {
  return page.request.fetch(WEB + route, {
    method,
    ...(data === undefined ? {} : { data }),
    headers,
    maxRedirects: 0,
  });
}
async function json(page, method, route, data) {
  const r = await call(page, method, route, data);
  check(r.ok(), `http-${method}-${r.status()}`);
  return r.json();
}
async function openProject(page, fixture, who) {
  phase = `login-${who}`;
  await page.goto(WEB);
  await page.getByLabel("Identifiant de recette").fill(fixture.identities[who].email);
  await page.getByLabel("Mot de passe", { exact: true }).fill(fixture.identities[who].password);
  await page.getByRole("button", { name: "Se connecter", exact: true }).click();
  await expect(page.getByRole("button", { name: "Se déconnecter", exact: true })).toBeVisible();
  phase = `select-project-${who}`;
  const projectId = fixture.projects[who === "d" ? "b" : "a"];
  const { project } = await json(page, "GET", `/api/e1/projects/${projectId}`);
  await openProjectRequests(page, project.name);
  phase = `open-workflow-${who}`;
  // S6: the Requests area is the request list; it opens with the project.
  await expect(
    page.getByRole("button", { name: "Actualiser les demandes et droits", exact: true }),
  ).toBeVisible();
}
/** S6: follows the open request into an area of the project navigation. */
async function toArea(page, name) {
  const link = page
    .getByRole("navigation", { name: "Projets et navigation", exact: true })
    .getByRole("link", { name: new RegExp(`^${name}(?:,|$)`) });
  await link.click();
  await expect(link).toHaveAttribute("aria-current", "page");
}

async function choose(page, title) {
  // S6: the request is chosen in the Requests list, then followed into Review (its candidate).
  await toArea(page, "Demandes");
  await page
    .getByRole("navigation", { name: "Demandes du projet" })
    .getByRole("button")
    .filter({ has: page.getByText(title, { exact: true }) })
    .click();
  await expect(page.getByRole("heading", { name: title, level: 2, exact: true })).toBeVisible();
  await toArea(page, "Revue");
  await expect(page.getByRole("region", { name: "Candidate manuelle", exact: true })).toBeVisible();
}
async function create(page, projectId, title) {
  phase = "request-open-form";
  await toArea(page, "Demandes");
  await page.getByRole("button", { name: "Nouvelle demande", exact: true }).click();
  const form = page.getByRole("region", { name: "Nouvelle demande", exact: true });
  for (const [name, text] of [
    ["Titre de la nouvelle demande", title],
    ["Modification souhaitée", "Ajouter plusieurs photos"],
    ["Résultat attendu", "Deux images sélectionnables au clavier"],
    ["Critères — un par ligne", "Deux photos sélectionnables\nLe clavier fonctionne"],
  ]) {
    await form.getByRole("textbox", { name, exact: true }).fill(text);
  }
  phase = "request-prepare";
  const prepared = requestWait(page, "POST", `/api/e3/projects/${projectId}/submission-previews`);
  await form.getByRole("button", { name: "Préparer l’aperçu de soumission", exact: true }).click();
  const response = await prepared;
  check(response.ok(), "prepare-failed");
  const { preview } = await response.json();
  check(sha256(preview.canonicalJson) === preview.sha256, "submission-hash");
  const region = page.getByRole("region", { name: "Aperçu de soumission au projet", exact: true });
  await expect(
    region.getByRole("button", { name: "Transmettre au projet", exact: true }),
  ).toBeDisabled();
  phase = "request-confirm";
  const confirmed = requestWait(
    page,
    "POST",
    `/api/e3/projects/${projectId}/submission-previews/${preview.id}/confirm`,
  );
  await region.getByRole("button", { name: "Confirmer cette soumission", exact: true }).click();
  check((await confirmed).ok(), "confirm-failed");
  phase = "request-transmit";
  const submitted = requestWait(page, "POST", `/api/e3/projects/${projectId}/requests`);
  await region.getByRole("button", { name: "Transmettre au projet", exact: true }).click();
  const r = await submitted;
  check(r.ok(), "submit-failed");
  const { request } = await r.json();
  await expect(page.getByRole("heading", { name: title, level: 2, exact: true })).toBeVisible();
  // The author follows the new request into Review, where its candidate is shown.
  await toArea(page, "Revue");
  return request;
}
async function gallery(page, name, expectedCount, buildHash) {
  const preparing = page.getByRole("button", { name: `Préparer l’accès à ${name}`, exact: true });
  await expect(preparing).toBeEnabled();
  await preparing.click();
  const link = page.getByRole("link", { name: new RegExp(`Ouvrir ${name}`) });
  await expect(link).toBeVisible();
  const popup = page.context().waitForEvent("page");
  await link.click();
  const opened = await popup;
  await opened.waitForLoadState("domcontentloaded");
  check(new URL(opened.url()).origin === "http://localhost:4176", "preview-origin");
  const kind = expectedCount === 1 ? "radio" : "checkbox";
  await expect(opened.getByRole(kind)).toHaveCount(3);
  await opened.getByRole(kind).nth(0).focus();
  await opened.keyboard.press("Space");
  await opened.getByRole(kind).nth(1).focus();
  await opened.keyboard.press("Space");
  check((await opened.locator("input:checked").count()) === expectedCount, "keyboard-selection");
  const bytes = await opened.request.get(opened.url());
  check(bytes.status() === 200 && sha256(await bytes.body()) === buildHash, "served-artifact-hash");
  check(
    !(await page.context().cookies(opened.url())).some((c) => c.name !== "crewmunk-local-preview"),
    "preview-cookie-scope",
  );
  return opened;
}
try {
  check(process.argv.length === 2, "unexpected-arguments");
  check(
    !lstatSync(stateRoot, { throwIfNoEntry: false }) &&
      !lstatSync(`${stateRoot}.lock`, { throwIfNoEntry: false }) &&
      !lstatSync(lifecycle, { throwIfNoEntry: false }),
    "fresh-worktree-required",
  );
  mkdirSync(dirname(evidencePrefix), { recursive: true, mode: 0o700 });
  mkdirSync(lock, { mode: 0o700 });
  ownsLock = true;
  evidence = mkdtempSync(evidencePrefix);
  check(engineStopped(), "apple-container-must-be-stopped");
  check((await Promise.all(ports.map(portClosed))).every(Boolean), "initial-ports-closed");
  ready = await start(null);
  initialIdentity = active.identity;
  const f = privateJson(ready.fixturePath);
  check(f.fixtureVersion === 3 && f.projects.a !== f.projects.b, "fixture-identity");
  mark("persistent-instance-initialized");
  phase = "browser-launch";
  browser = await chromium.launch({ headless: true });
  const pages = {};
  for (const who of ["a", "b", "c"]) {
    const context = await browser.newContext({ locale: "fr-FR", serviceWorkers: "block" });
    await context.route("**/*", (route) => {
      const u = new URL(route.request().url());
      if ([WEB, "http://localhost:4176", "http://127.0.0.1:3203"].includes(u.origin))
        return route.continue();
      externalRequests++;
      return route.abort();
    });
    context.on("request", (req) => {
      if (new URL(req.url()).hostname === "localhost") {
        headerChecks.push(
          req.allHeaders().then((headers) => {
            if (/(?:better-auth|session_token)/i.test(headers.cookie ?? ""))
              previewCookieLeak = true;
          }),
        );
      }
    });
    pages[who] = await context.newPage();
    await openProject(pages[who], f, who);
  }
  const { a, b, c } = pages;
  const title = "Recette E6 — correction et convergence";
  const locator = (page) => page.getByRole("region", { name: "Registre de l’écran" });
  const visible = (element) => expect(element).toBeVisible({ timeout: 15000 });
  const button = (page, name) => page.getByRole("button", { name, exact: true });
  const textbox = (page, name) => page.getByRole("textbox", { name, exact: true });
  async function submit(page, name, suffix) {
    const response = requestWait(page, "POST", suffix);
    await button(page, name).click();
    const completed = await response;
    if (!completed.ok()) {
      const error = await completed.json().catch(() => null);
      const code =
        typeof error?.error?.code === "string" && /^[A-Z0-9_]{1,48}$/.test(error.error.code)
          ? error.error.code
          : "unavailable";
      throw new PublicFailure(`mutation-${completed.status()}-${code}`);
    }
  }
  const assertCurrent = (page, version) =>
    visible(locator(page).getByText(`Candidate courante · ${version}`, { exact: true }));
  phase = "three-streams";
  await Promise.all([a, b, c].map((page) => visible(page.getByText("Collaboration connectée"))));
  phase = "request-and-annotation";
  const request = await create(a, f.projects.a, title);
  const resultPath = `/api/e5/projects/${f.projects.a}/requests/${request.id}`;
  const registryPath = `/api/e6/projects/${f.projects.a}/requests/${request.id}`;
  phase = "request-auto-discovery";
  await Promise.all([b, c].map((page) => choose(page, title)));
  await Promise.all([a, b, c].map((page) => assertCurrent(page, "Première version")));
  phase = "explicit-mandates";
  const { expectedVersion, fingerprint, reviewer, decider } = await json(a, "GET", registryPath);
  check(reviewer.actorId === null && decider.actorId === null, "initial-mandates-not-vacant");
  const mandates = await json(a, "PUT", `${registryPath}/mandates`, {
    requestKey: randomUUID(),
    expectedVersion,
    fingerprint,
    reviewerId: f.identities.b.id,
    deciderId: f.identities.c.id,
  });
  check(
    mandates.reviewer.actorId === f.identities.b.id &&
      mandates.decider.actorId === f.identities.c.id,
    "explicit-mandates-not-applied",
  );
  mark("distinct-explicit-review-and-approval-mandates");
  phase = "request-annotation-form";
  await textbox(a, "Commentaire sur l’écran").fill("Annotation durable sur la première candidate.");
  await a.getByRole("textbox", { name: /^Cible dans l’écran/ }).fill("instructions");
  phase = "request-annotation-mutation";
  await submit(a, "Rattacher le commentaire", `${resultPath}/annotation`);
  mark("three-live-sessions-one-request");
  async function review(page, notes) {
    await page
      .getByRole("combobox", { name: "État de la vérification", exact: true })
      .selectOption("passed");
    await textbox(page, "Constats de la vérification").fill(notes);
    await submit(page, "Consigner la vérification", `${resultPath}/review`);
  }
  phase = "first-review";
  const firstProof = "Sélection présente, réinitialisation à ajouter.";
  const correctedProof = "Deux photos puis réinitialisation au clavier sur la version corrigée.";
  await review(b, firstProof);
  phase = "first-proof-convergence";
  await visible(c.getByText(firstProof, { exact: true }));
  phase = "first-correction";
  await textbox(c, "Commentaire de décision métier").fill("Ajouter une réinitialisation clavier.");
  await submit(c, "Demander une correction", `${resultPath}/decision`);
  const previous = await json(c, "GET", resultPath);
  check(
    previous.decision?.valid && previous.decision.outcome === "correction_requested",
    "first-decision",
  );
  const cContext = c.context();
  phase = "offline-and-select-corrected";
  await cContext.setOffline(true);
  await visible(c.getByText("Reconnexion à la collaboration…"));
  await submit(a, "Sélectionner la candidate corrigée", `${registryPath}/candidate`);
  await Promise.all([a, b].map((page) => assertCurrent(page, "Version corrigée")));
  await assertCurrent(c, "Première version");
  const corrected = await json(b, "GET", resultPath);
  check(corrected.candidate.sha256 !== previous.candidate.sha256, "distinct-build");
  check(!corrected.proof && !corrected.canAccept, "old-proof-not-inherited");
  mark("offline-and-select-corrected");
  phase = "corrected-preview";
  const preview = await gallery(b, "la version après", 2, corrected.candidate.sha256);
  await button(preview, "Réinitialiser la sélection").focus();
  await preview.keyboard.press("Space");
  await expect(preview.locator("input:checked")).toHaveCount(0);
  check((await preview.locator("#instructions").count()) === 0, "old-target-removed");
  await preview.close();
  await review(b, correctedProof);
  mark("corrected-preview-and-new-proof");
  phase = "reconnect-and-accept";
  await cContext.setOffline(false);
  await visible(c.getByText("Collaboration connectée"));
  await assertCurrent(c, "Version corrigée");
  const history = c.getByRole("region", { name: "Historique de la première candidate" });
  await visible(history);
  await expect
    .poll(() =>
      history
        .getByRole("img", { name: "Capture de la première candidate" })
        .evaluate((image) => image.naturalWidth),
    )
    .toBeGreaterThan(0);
  await visible(
    history.getByText("Annotation durable sur la première candidate.", { exact: true }),
  );
  await visible(c.getByText("La cible d’origine est absente de la candidate corrigée."));
  const current = await json(c, "GET", resultPath);
  check(
    current.canAccept && current.proof?.fingerprint !== previous.proof?.fingerprint,
    "proof-renewed",
  );
  const stale = await call(c, "POST", `${resultPath}/decision`, {
    requestKey: randomUUID(),
    expectedVersion: previous.expectedVersion,
    fingerprint: previous.fingerprint,
    outcome: "accepted",
    note: "Accord périmé pour la première version.",
  });
  check(stale.status() === 409, "stale-decision-rejected");
  await textbox(c, "Commentaire de décision métier").fill("Version corrigée et vérifiée.");
  await submit(c, "Accepter la candidate", `${resultPath}/decision`);
  for (const page of [a, b, c]) {
    await assertCurrent(page, "Version corrigée");
    await visible(page.getByText(/^(?:Vous avez|.+ a) accepté cette candidate\.$/));
  }
  mark("three-sessions-converged-on-corrected-accepted");
  const streamPath = `/api/e6/projects/${f.projects.a}/stream`;
  function readCursor(page, lastEventId) {
    return page.evaluate(
      async ({ streamPath, lastEventId }) => {
        const abort = new AbortController();
        try {
          const response = await fetch(streamPath, {
            headers: { "Last-Event-ID": lastEventId },
            signal: AbortSignal.any([abort.signal, AbortSignal.timeout(7000)]),
          });
          if (!response.ok) return null;
          const reader = response.body.getReader();
          let buffered = "";
          const decode = new TextDecoder();
          while (!buffered.includes("\n\n")) {
            const { done, value } = await reader.read();
            if (done) return null;
            buffered += decode.decode(value, { stream: true });
          }
          const frame = buffered.split("\n\n", 1)[0];
          const cursor = frame.match(/^id: (\d+)$/m)?.[1];
          return cursor &&
            frame === `id: ${cursor}\nevent: revision\ndata: {"revision":"${cursor}"}`
            ? cursor
            : null;
        } finally {
          abort.abort();
        }
      },
      { streamPath, lastEventId },
    );
  }
  const sessions = [a, b, c];
  const firstCaptureHash = read(join(ROOT, "quality/e5/gallery/manifest.json")).candidate
    .captureSha256;
  async function inspect(page) {
    const result = await json(page, "GET", resultPath);
    const { canManageMandates, canSelectCorrected, ...registry } = await json(
      page,
      "GET",
      registryPath,
    );
    check(
      canManageMandates === (page === a) && canSelectCorrected === false,
      "registry-permissions",
    );
    check(
      registry.reviewer.actorId === f.identities.b.id &&
        registry.decider.actorId === f.identities.c.id &&
        registry.mandateHistory.length === 1 &&
        registry.mandateHistory[0].actorId === f.identities.a.id &&
        registry.mandateHistory[0].reviewerId === f.identities.b.id &&
        registry.mandateHistory[0].deciderId === f.identities.c.id,
      "explicit-mandates-persisted",
    );
    check(result.candidate.sha256 === corrected.candidate.sha256, "corrected-candidate");
    check(
      result.decision?.valid &&
        result.decision.outcome === "accepted" &&
        result.decision.actorId === f.identities.c.id,
      "valid-decision",
    );
    check(
      result.proof?.status === "passed" &&
        result.proof.actorId === f.identities.b.id &&
        result.proof.notes === correctedProof &&
        result.decision.fingerprint === result.fingerprint,
      "independent-matching-proof",
    );
    check(
      registry.current === "corrected" &&
        registry.first.sha256 === previous.candidate.sha256 &&
        registry.annotationBuild?.sha256 === registry.first.sha256 &&
        registry.firstAnnotation?.actorId === f.identities.a.id &&
        registry.firstAnnotation.target === "instructions" &&
        registry.annotationTargetMissing &&
        registry.firstCorrection?.outcome === "correction_requested" &&
        registry.firstCorrection.valid === false,
      "historical-annotation-and-correction",
    );
    const capture = await call(page, "GET", `${registryPath}/captures/first`);
    check(
      capture.ok() && sha256(await capture.body()) === firstCaptureHash,
      "historical-image-bytes",
    );
    return {
      result: Object.fromEntries(
        [
          "candidate",
          "decision",
          "proof",
          "fingerprint",
          "expectedVersion",
          "requestRevision",
          "criteria",
        ].map((key) => [key, result[key]]),
      ),
      registry,
    };
  }
  phase = "before-stop";
  const before = await Promise.all(sessions.map(inspect));
  deepStrictEqual(before[0], before[1]);
  deepStrictEqual(before[1], before[2]);
  const cursor = await readCursor(a, "0");
  check(cursor && Number(cursor) > 0, "durable-cursor-before");
  const firstInstance = await stop();
  mark("persistent-stop-with-all-ports-closed");
  await Promise.all(
    sessions.map((page) => visible(page.getByText("Reconnexion à la collaboration…"))),
  );
  phase = "refuse-different-resource";
  await verifyForeignResourceRefusal();
  phase = "restart";
  const resumed = await start(initialIdentity.resourceId);
  deepStrictEqual(active.identity, initialIdentity);
  check(
    resumed.stateRoot === ready.stateRoot && resumed.fixturePath === ready.fixturePath,
    "resumed-root",
  );
  await Promise.all(sessions.map((page) => visible(page.getByText("Collaboration connectée"))));
  mark("same-three-browser-sessions-reconnected");
  phase = "compare-persisted-records";
  for (const page of sessions) {
    await assertCurrent(page, "Version corrigée");
    await visible(page.getByText(/^(?:Vous avez|.+ a) accepté cette candidate\.$/));
    await visible(
      page
        .getByRole("region", { name: "Historique de la première candidate" })
        .getByText("Annotation durable sur la première candidate.", { exact: true }),
    );
    await visible(page.getByText("La cible d’origine est absente de la candidate corrigée."));
  }
  const after = await Promise.all(sessions.map(inspect));
  deepStrictEqual(after, before);
  const cursorReads = await Promise.all([
    readCursor(a, "0"),
    readCursor(b, cursor),
    readCursor(c, cursor),
  ]);
  check(
    cursorReads.every((value) => value === cursor),
    "same-durable-cursor-on-three-sessions",
  );
  comparison = {
    beforeSha256: sha256(JSON.stringify(before)),
    afterSha256: sha256(JSON.stringify(after)),
    sameDurableCursor: true,
    correctedSha256: corrected.candidate.sha256,
    priorSha256: previous.candidate.sha256,
    sessions: 3,
    samePostgresInstance: false,
    liveMutationObserved: false,
  };
  mark("persistent-candidate-acceptance-proof-and-history-identical");
  phase = "post-restart-live-change";
  const nextTitle = "Recette E6 — mutation après redémarrage";
  await create(a, f.projects.a, nextTitle);
  await Promise.all([b, c].map((page) => choose(page, nextTitle)));
  const nextCursor = await readCursor(c, cursor);
  check(nextCursor && BigInt(nextCursor) > BigInt(cursor), "live-revision-advanced");
  comparison.liveMutationObserved = true;
  mark("post-restart-mutation-published-to-other-sessions");
  phase = "second-stop";
  const secondInstance = await stop();
  deepStrictEqual(secondInstance, firstInstance);
  check(runs.length === 2 && runs[0].apiPid !== runs[1].apiPid, "api-process-replaced");
  comparison.samePostgresInstance = true;
  mark("same-postgres-resource-preserved-twice");
  await Promise.all(headerChecks);
  check(externalRequests === 0 && !previewCookieLeak, "local-preview-only");
  mark("local-preview-only");
} catch (error) {
  results.push({
    name: phase,
    passed: false,
    reason: error instanceof PublicFailure ? error.message : "browser-or-harness-assertion",
    failingLine: String(error.stack).match(/restart-local\.mjs:(\d+):/)?.[1],
    errorName: ["Error", "TimeoutError", "AssertionError", "PublicFailure"].includes(error.name)
      ? error.name
      : "OtherError",
  });
} finally {
  const browserVersion = browser?.version();
  try {
    await browser?.close();
  } catch {
    results.push({ name: "browser-close", passed: false });
  }
  if (active) {
    try {
      await stop();
    } catch {
      results.push({ name: "cleanup-after-failure", passed: false });
    }
  }
  if (initialIdentity && ownedRuns.length) {
    try {
      const stateLock = acquireRecipeLock(stateRoot);
      try {
        const validateFiles = (target) => {
          check(target === stateRoot, "unexpected-reset-path");
          deepStrictEqual(stateIdentity(), initialIdentity);
          validateE3ResetFiles(target);
        };
        validateFiles(stateRoot);
        cleanup = await resetRecipe(stateRoot, join(evidence, "reset"), { validateFiles, ports });
        check(
          cleanup.code === 0 &&
            cleanup.nativeResourcesAbsent &&
            cleanup.preserved &&
            !existsSync(stateRoot),
          "owned-cleanup-failed",
        );
      } finally {
        stateLock.release();
      }
      check(engineStopped(), "apple-container-not-restored");
      mark("owned-cleanup");
    } catch {
      results.push({ name: "owned-cleanup", passed: false });
    }
  } else if (evidence && existsSync(stateRoot)) {
    results.push({ name: "unattested-state-preserved", passed: false });
  }
  if (ownedRuns.length) {
    try {
      const privateRuns = join(evidence, "runs");
      mkdirSync(privateRuns, { mode: 0o700 });
      for (const directory of ownedRuns) {
        check(realpathSync(directory) === directory, "uncanonical-lifecycle-directory");
        renameSync(directory, join(privateRuns, basename(directory)));
      }
      if (readdirSync(lifecycleRoot).length === 0) rmdirSync(lifecycleRoot);
      if (readdirSync(lifecycle).length === 0) rmdirSync(lifecycle);
    } catch {
      results.push({ name: "owned-receipts-preserved", passed: false });
    }
  }
  if (ownsLock) rmdirSync(lock);
  process.removeListener("SIGINT", stopSignal);
  process.removeListener("SIGTERM", stopSignal);
  const status = interrupted || results.some((r) => !r.passed) ? "FAIL" : "PASS";
  const report = {
    status,
    browserVersion,
    results,
    cleanup,
    runs: runs.map(({ apiPid: _apiPid, ...summary }) => summary),
    comparison,
    externalRequests,
    previewCookieLeak,
    privateValuesOrPreviewUrlsSaved: false,
    scope: "recette persistante E6 locale synthétique, candidate manuelle, exécuteur E3 simulé",
  };
  if (evidence)
    writeFileSync(join(evidence, "RESULT.json"), `${JSON.stringify(report, null, 2)}\n`, {
      mode: 0o600,
      flag: "wx",
    });
  console.log(
    JSON.stringify({ ...report, privateReceipt: evidence && join(evidence, "RESULT.json") }),
  );
  if (status === "FAIL") process.exitCode = 1;
}
