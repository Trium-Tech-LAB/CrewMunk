// Independent synthetic E5 recipe. No screenshots, traces, private URLs or raw errors are saved.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { chromium, expect } from "@playwright/test";
import { openProjectRequests } from "../e2e/project-rail.mjs";

const WEB = "http://127.0.0.1:4175";
const HEADERS = { origin: WEB, "x-crewmunk-csrf": "1" };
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
const child = spawn(
  node,
  [
    "--input-type=module",
    "-e",
    'import {runE5Local} from "./quality/e5/run.mjs";process.exitCode=await runE5Local({ephemeral:true})',
  ],
  {
    cwd: process.cwd(),
    env: {
      PATH: process.env.PATH,
      HOME: homedir(),
      USER: process.env.USER ?? "",
      TMPDIR: process.env.TMPDIR ?? "/tmp",
    },
    stdio: ["ignore", "pipe", "pipe"],
  },
);
const ended = once(child, "exit");
child.stderr.on("data", () => {});
const waiting = new Promise((resolve, reject) => {
  let line = "";
  child.stdout.on("data", (chunk) => {
    line += chunk.toString();
    if (line.length > 262144) line = line.slice(-65536);
    while (true) {
      const end = line.indexOf("\n");
      if (end < 0) break;
      const text = line.slice(0, end);
      line = line.slice(end + 1);
      try {
        const value = JSON.parse(text);
        if (value.event === "e5-local-ready") resolve(value);
      } catch {}
    }
  });
  child.once("exit", () => reject(new PublicFailure("runner-exited-before-ready")));
});
const startupTimer = setTimeout(() => child.kill("SIGINT"), 180000);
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
    .getByRole("button", { name: "Actualiser les demandes et droits", exact: true })
    .click();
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
  const prepared = requestWait(page, "POST", `/api/e3/projects/${projectId}/submission-previews`);
  await form.getByRole("button", { name: "Préparer l’aperçu de soumission", exact: true }).click();
  const response = await prepared;
  check(response.ok(), "prepare-failed");
  const { preview } = await response.json();
  check(
    createHash("sha256").update(preview.canonicalJson).digest("hex") === preview.sha256,
    "submission-hash",
  );
  const region = page.getByRole("region", { name: "Aperçu de soumission au projet", exact: true });
  await expect(
    region.getByRole("button", { name: "Transmettre au projet", exact: true }),
  ).toBeDisabled();
  const confirmed = requestWait(
    page,
    "POST",
    `/api/e3/projects/${projectId}/submission-previews/${preview.id}/confirm`,
  );
  await region.getByRole("button", { name: "Confirmer cette soumission", exact: true }).click();
  check((await confirmed).ok(), "confirm-failed");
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
  check(
    bytes.status() === 200 &&
      createHash("sha256")
        .update(await bytes.body())
        .digest("hex") === buildHash,
    "served-artifact-hash",
  );
  check(
    !(await page.context().cookies(opened.url())).some((c) => c.name !== "crewmunk-local-preview"),
    "preview-cookie-scope",
  );
  return opened;
}
try {
  ready = await waiting;
  clearTimeout(startupTimer);
  check(ready.webOrigin === WEB, "web-origin");
  const info = lstatSync(ready.fixturePath);
  check(
    info.isFile() &&
      !info.isSymbolicLink() &&
      (info.mode & 0o777) === 0o600 &&
      info.uid === process.getuid(),
    "fixture-private",
  );
  const f = JSON.parse(readFileSync(ready.fixturePath, "utf8"));
  check(f.fixtureVersion === 3 && f.projects.a !== f.projects.b, "fixture-identity");
  mark("ephemeral-ready");
  phase = "browser-launch";
  browser = await chromium.launch({ headless: true });
  const pages = {};
  for (const who of ["a", "b", "c", "d", "e"]) {
    const context = await browser.newContext({ locale: "fr-FR" });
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
  const { a, b, c, d, e } = pages;
  const p = f.projects.a;
  const prefix = `/api/e5/projects/${p}`;
  const route = (id) => `${prefix}/requests/${id}`;
  phase = "base-and-submission";
  const config = await json(a, "GET", `${prefix}/config`);
  const basePage = await gallery(a, "la galerie de départ", 1, config.base.sha256);
  await basePage.close();
  const first = await create(a, p, "Recette E5 — acceptation");
  await expect(
    a.getByRole("button", { name: "Préparer l’accès à la version après", exact: true }),
  ).toHaveCount(0);
  await a
    .getByRole("textbox", { name: "Commentaire sur l’écran", exact: true })
    .fill("Ajouter plusieurs photos sur cet écran.");
  const annotated = requestWait(a, "POST", `${route(first.id)}/annotation`);
  await a.getByRole("button", { name: "Rattacher le commentaire", exact: true }).click();
  check((await annotated).ok(), "annotation-failed");
  let state = await json(c, "GET", route(first.id));
  check(
    state.annotation?.requestRevision === first.revision &&
      state.base.sourceSha !== state.candidate.sourceSha,
    "annotation-version",
  );
  const missing = await call(c, "POST", `${route(first.id)}/decision`, {
    requestKey: randomUUID(),
    expectedVersion: state.expectedVersion,
    fingerprint: state.fingerprint,
    outcome: "accepted",
    note: "Sans preuve",
  });
  check(missing.status() === 409, "missing-proof-must-block");
  mark("real-submission-annotation-and-missing-proof-refusal");
  phase = "review-and-acceptance";
  await choose(b, first.title);
  state = await json(b, "GET", route(first.id));
  const opening = await json(b, "POST", `${route(first.id)}/preview`, { build: "candidate" });
  check(opening.url.startsWith("/api/e5/preview/open/"), "preview-relative-contract");
  check((await call(d, "GET", opening.url)).status() === 404, "transferred-opening-must-refuse");
  check((await call(a, "GET", opening.url)).status() === 404, "same-project-wrong-session-opening");
  const preview = await gallery(b, "la version après", 2, state.candidate.sha256);
  const blank = await browser.newContext({ locale: "fr-FR" });
  check(
    (await blank.request.get(preview.url(), { maxRedirects: 0 })).status() === 404,
    "bare-view-must-refuse",
  );
  await blank.close();
  const before = await gallery(b, "la version avant", 1, state.base.sha256);
  await before.close();
  await b
    .getByRole("combobox", { name: "État de la vérification", exact: true })
    .selectOption("passed");
  await b
    .getByRole("textbox", { name: "Constats de la vérification", exact: true })
    .fill("Avant une sélection, après deux sélections par Tab et Espace ; empreintes contrôlées.");
  const reviewed = requestWait(b, "POST", `${route(first.id)}/review`);
  await b.getByRole("button", { name: "Consigner la vérification", exact: true }).click();
  check((await reviewed).ok(), "review-failed");
  state = await json(c, "GET", route(first.id));
  for (const actor of [a, e])
    check(
      (
        await call(actor, "POST", `${route(first.id)}/decision`, {
          requestKey: randomUUID(),
          expectedVersion: state.expectedVersion,
          fingerprint: state.fingerprint,
          outcome: "accepted",
          note: "Refus attendu",
        })
      ).status() === 403,
      "nonmandated-author-refused",
    );
  for (const suffix of ["", "/captures/base", "/captures/candidate", "/diff"])
    check(
      (await call(d, "GET", route(first.id) + suffix)).status() === 404,
      "other-project-read-refused",
    );
  await choose(c, first.title);
  await c
    .getByRole("textbox", { name: "Commentaire de décision métier", exact: true })
    .fill("Candidate essayée et vérifiée.");
  const accepted = requestWait(c, "POST", `${route(first.id)}/decision`);
  await c.getByRole("button", { name: "Accepter la candidate", exact: true }).click();
  check((await accepted).ok(), "acceptance-failed");
  state = await json(c, "GET", route(first.id));
  check(state.decision?.outcome === "accepted" && state.decision.valid, "acceptance-persisted");
  mark("keyboard-before-after-and-independent-acceptance");
  phase = "correction-and-concurrency";
  const second = await create(a, p, "Recette E5 — correction");
  await a
    .getByRole("textbox", { name: "Commentaire sur l’écran", exact: true })
    .fill("Sélection multiple dans la galerie.");
  const annotation2 = requestWait(a, "POST", `${route(second.id)}/annotation`);
  await a.getByRole("button", { name: "Rattacher le commentaire", exact: true }).click();
  check((await annotation2).ok(), "second-annotation");
  state = await json(b, "GET", route(second.id));
  const failedBody = {
    requestKey: randomUUID(),
    expectedVersion: state.expectedVersion,
    fingerprint: state.fingerprint,
    status: "failed",
    notes: "Échec synthétique de recette",
  };
  const replies = await Promise.all([
    call(b, "POST", `${route(second.id)}/review`, failedBody),
    call(b, "POST", `${route(second.id)}/review`, failedBody),
  ]);
  check(
    replies.every((r) => r.status() === 200),
    "concurrent-identical-idempotence",
  );
  check(
    (
      await call(b, "POST", `${route(second.id)}/review`, { ...failedBody, notes: "Divergence" })
    ).status() === 409,
    "divergent-idempotence-conflict",
  );
  state = await json(c, "GET", route(second.id));
  check(
    (
      await call(c, "POST", `${route(second.id)}/decision`, {
        requestKey: randomUUID(),
        expectedVersion: state.expectedVersion,
        fingerprint: state.fingerprint,
        outcome: "accepted",
        note: "Refus sur échec",
      })
    ).status() === 409,
    "failed-proof-must-block",
  );
  await choose(c, second.title);
  await c
    .getByRole("textbox", { name: "Commentaire de décision métier", exact: true })
    .fill("Une correction est requise.");
  const corrected = requestWait(c, "POST", `${route(second.id)}/decision`);
  await c.getByRole("button", { name: "Demander une correction", exact: true }).click();
  check((await corrected).ok(), "correction-failed");
  check(
    (await json(c, "GET", route(second.id))).decision?.outcome === "correction_requested",
    "correction-persisted",
  );
  mark("separate-correction-failed-proof-and-idempotence");
  phase = "revocation-and-invalidation";
  for (const method of ["DELETE", "PUT"])
    check(
      (await call(a, method, `/api/e3/projects/${p}/roles/${f.identities.b.id}/quality`)).ok(),
      "role-change",
    );
  state = await json(c, "GET", route(first.id));
  check(
    state.decision && !state.decision.valid && !state.canAccept,
    "role-aba-must-not-revive-decision",
  );
  const { request: old } = await json(a, "GET", `/api/e3/projects/${p}/requests/${first.id}`);
  const changed = await call(a, "PUT", `/api/e3/projects/${p}/requests/${first.id}/revision`, {
    requestKey: randomUUID(),
    expectedVersion: old.version,
    title: old.title,
    ...old.content,
    criteria: ["Nouveau critère distinct"],
  });
  check(changed.ok(), "criteria-amendment");
  state = await json(c, "GET", route(first.id));
  check(
    !state.decision.valid && !state.canAccept && state.proof === null,
    "amendment-invalidates-proof-and-decision",
  );
  check(
    (
      await call(
        c,
        "POST",
        `${route(first.id)}/decision`,
        {
          requestKey: randomUUID(),
          expectedVersion: state.expectedVersion,
          fingerprint: state.fingerprint,
          outcome: "accepted",
          note: "Origine preview refusée",
        },
        { ...HEADERS, origin: "http://localhost:4176" },
      )
    ).status() === 403,
    "preview-origin-mutation-refused",
  );
  await b.getByRole("button", { name: "Se déconnecter", exact: true }).click();
  check(
    (await preview.request.get(preview.url(), { maxRedirects: 0 })).status() === 404,
    "revoked-session-view-refused",
  );
  await Promise.all(headerChecks);
  check(
    externalRequests === 0 && !previewCookieLeak,
    "no-external-request-or-crewmunk-cookie-leak",
  );
  mark("authority-aba-criteria-invalidation-and-preview-isolation");
} catch (error) {
  results.push({
    name: phase,
    passed: false,
    reason: error instanceof PublicFailure ? error.message : "browser-or-harness-assertion",
    errorName: ["Error", "TimeoutError", "AssertionError", "PublicFailure"].includes(error.name)
      ? error.name
      : "OtherError",
  });
} finally {
  clearTimeout(startupTimer);
  await browser?.close();
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGINT");
  const timeout = setTimeout(() => child.kill("SIGTERM"), 60000);
  const [code, signal] = await ended;
  clearTimeout(timeout);
  const destroyed = ready ? !existsSync(ready.stateRoot) : null;
  results.push({
    name: "owned-sigint-cleanup",
    passed: code === 0 && signal === null && destroyed === true,
    exitCode: code,
    ephemeralRootAbsent: destroyed,
  });
  const report = {
    results,
    externalRequests,
    previewCookieLeak,
    privateValuesOrPreviewUrlsSaved: false,
    scope: "independent synthetic E5 local; no supplier or E4",
  };
  writeFileSync(
    "implementation/evidence/e5-local/review/RESULT.json",
    `${JSON.stringify(report, null, 2)}\n`,
  );
  console.log(JSON.stringify(report));
  if (results.some((r) => !r.passed)) process.exitCode = 1;
}
