import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { WorkflowProofRepresentation } from "@crewmunk/contracts";
import { expect } from "@playwright/test";
import { createFixtureE3 } from "../../apps/api/dist/fixture-e3.js";
import { createGitHubReader } from "../../apps/api/dist/workflow/git-reader.js";
import { deterministicExecutor } from "../../apps/api/dist/workflow/worker.js";
import { openProjectRequests } from "../e2e/project-rail.mjs";
import { openForgeApp, runForgeLab, session } from "../e5/forge-lab.mjs";
import { asRuleManager } from "./rule-manager.mjs";

const title = "Version A, export CSV et guide";
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function exercise(config, pool, clean) {
  const fixture = await createFixtureE3(config);
  const exportStarted = Promise.withResolvers();
  const finishExport = Promise.withResolvers();
  const output = {
    export: join(config.stateRoot, "export.csv"),
    guide: join(config.stateRoot, "guide.txt"),
  };
  // The local executor charges fixed test amounts without calling a provider.
  const executor = {
    ...deterministicExecutor,
    async run(input, signal) {
      signal.throwIfAborted();
      switch (input.task.key) {
        case "parcours":
          return { text: "Parcours vérifié", costCents: 1200 };
        case "annexe":
          return { text: "Annexe préparée", costCents: 0 };
        case "export": {
          await writeFile(output.export, "photo,selection\nsommet,oui\n", { flag: "wx" });
          exportStarted.resolve();
          await finishExport.promise;
          signal.throwIfAborted();
          return { text: await readFile(output.export, "utf8"), costCents: 600 };
        }
        case "guide": {
          await writeFile(output.guide, "Ouvrir A et sélectionner les photos.", { flag: "wx" });
          return { text: await readFile(output.guide, "utf8"), costCents: 0 };
        }
        default:
          throw new Error("La tâche hors budget est entrée dans l’exécuteur.");
      }
    },
  };
  const browser = await openForgeApp({ ...config, executor }, clean, createGitHubReader());
  clean.defer(() => finishExport.resolve());
  const [a, b, c] = await Promise.all(
    ["a", "b", "c"].map((key) => session(browser, config.webOrigin, fixture.identities[key])),
  );
  const p = fixture.projects.a;
  const api = (edition) => `${config.webOrigin}/api/${edition}/projects/${p}`;
  const headers = {
    origin: config.webOrigin,
    "x-crewmunk-csrf": "1",
    "x-crewmunk-project-representation": "3",
    [WorkflowProofRepresentation.header]: WorkflowProofRepresentation.version,
  };
  async function call(page, method, url, data, status = 200) {
    const response = await page.request.fetch(url, { method, headers, data });
    const value = await response.json();
    assert.equal(
      response.status(),
      status,
      `${method} ${new URL(url).pathname}: ${JSON.stringify(value.error)}`,
    );
    return value;
  }
  const post = (page, url, data, status) =>
    call(page, "POST", url, { requestKey: randomUUID(), ...data }, status);
  // S6: Requests (the plan) opens with the project; the open request then follows the reader
  // into Review, which holds the vote and the candidate.
  async function openRequest(page, projectName, area = "Demandes") {
    await openProjectRequests(page, projectName);
    await page
      .getByRole("navigation", { name: "Demandes du projet" })
      .getByRole("button")
      .filter({ has: page.getByText(title, { exact: true }) })
      .click();
    await expect(page.getByRole("heading", { level: 2, name: title })).toBeVisible();
    const link = page
      .getByRole("navigation", { name: "Projets et navigation", exact: true })
      .getByRole("link", { name: new RegExp(`^${area}(?:,|$)`) });
    await link.click();
    await expect(link).toHaveAttribute("aria-current", "page");
  }
  const project = (await call(a, "GET", api("e1"))).project;
  const catalog = await call(a, "GET", `${api("e5")}/config`);
  const { preview } = await post(
    a,
    `${api("e3")}/submission-previews`,
    {
      source: {
        kind: "direct",
        target: { kind: "verified_screen", route: catalog.route, ...catalog.base },
        title,
        objective: "Garder le parcours stable pendant l’export",
        result: "Export et guide",
        criteria: ["Les photos restent sélectionnables"],
        impacts: "",
      },
    },
    201,
  );
  await call(a, "POST", `${api("e3")}/submission-previews/${preview.id}/confirm`, {
    sha256: preview.sha256,
  });
  let { request } = await post(
    a,
    `${api("e3")}/requests`,
    { previewId: preview.id, sha256: preview.sha256 },
    201,
  );
  const path = (edition) => `${api(edition)}/requests/${request.id}`;
  const detail = async () => (await call(a, "GET", path("e3"))).request;
  const result = () => call(a, "GET", path("e5"));
  const task = (key, name, dependencies = []) => ({
    key,
    title: name,
    deliverable: name,
    criteria: [name],
    dependencies,
  });
  for (const [endpoint, data] of [
    ["triage", { channel: "application", risk: "low", priority: 1 }],
    [
      "decision-rule",
      {
        rule: {
          mode: "named",
          reviewerIds: [fixture.identities.b.id],
          technicalReviewerIds: [],
          businessReviewerIds: [],
          independent: true,
        },
      },
    ],
    [
      "plan",
      {
        plan: {
          format: "e3-plan-v1",
          tasks: [
            task("parcours", "Préparer le parcours A"),
            task("annexe", "Préparer une annexe indépendante"),
            task("export", "Exporter les photos en CSV"),
            task("guide", "Rédiger le guide du parcours accepté", [
              {
                requestId: request.id,
                planRevision: 1,
                taskKey: "parcours",
                milestone: "business_accepted",
              },
            ]),
            task("suite", "Préparer la prochaine série de photos"),
            task("guide-export", "Attendre la vérification du CSV", [
              {
                requestId: request.id,
                planRevision: 1,
                taskKey: "export",
                milestone: "business_accepted",
              },
            ]),
            task("guide-annexe", "Attendre l’acceptation de l’annexe", [
              {
                requestId: request.id,
                planRevision: 1,
                taskKey: "annexe",
                milestone: "business_accepted",
              },
            ]),
          ],
        },
      },
    ],
  ]) {
    // D16: c, a manager who does not write the plan, sets its rule.
    const rule = endpoint === "decision-rule";
    const send = () =>
      call(rule ? c : a, "PUT", `${path("e3")}/${endpoint}`, {
        expectedVersion: request.version,
        requestKey: randomUUID(),
        ...data,
      });
    ({ request } = await (rule ? asRuleManager(pool, p, fixture.identities.c.id, send) : send()));
  }
  await openRequest(a, project.name);
  const planEditor = a.getByRole("region", { name: "Plan", exact: true });
  // UI-FLOW U2: the plan reads first; the editor opens on « Modifier le plan ».
  await planEditor.getByRole("button", { name: "Modifier le plan", exact: true }).click();
  await planEditor.getByLabel("Plafond du plan en euros").fill("20");
  const caps = [12, 0, 6, 0, 3, 0, 0];
  for (const [index, cap] of caps.entries()) {
    await planEditor
      .getByLabel(new RegExp(`Coût maximal de la tâche ${index + 1} en euros`))
      .fill(String(cap));
  }
  const [saved] = await Promise.all([
    a.waitForResponse((r) => r.request().method() === "PUT" && r.url() === `${path("e3")}/plan`),
    planEditor.getByRole("button", { name: "Enregistrer le plan" }).click(),
  ]);
  assert.equal(saved.status(), 200, await saved.text());
  request = (await saved.json()).request;
  assert.equal(request.plan.payload.budgetEur, 20);
  assert.deepEqual(
    request.plan.payload.tasks.map((entry) => entry.maxCostEur),
    caps,
  );
  const state = await result();
  await call(a, "PUT", `${path("e6")}/mandates`, {
    requestKey: randomUUID(),
    expectedVersion: state.expectedVersion,
    fingerprint: state.fingerprint,
    reviewerId: fixture.identities.b.id,
    deciderId: fixture.identities.c.id,
  });
  await post(a, `${path("e5")}/annotation`, {
    expectedVersion: state.expectedVersion,
    comment: "Tester A pendant l’export",
    target: "instructions",
  });
  await Promise.all([b, c].map((page) => openRequest(page, project.name, "Revue")));
  await c.getByRole("button", { name: "Préparer l’accès à la version après" }).click();
  const [tab, initial] = await Promise.all([
    c.context().waitForEvent("page"),
    c
      .context()
      .waitForEvent(
        "response",
        (r) =>
          new URL(r.url()).hostname === "localhost" &&
          new URL(r.url()).pathname.startsWith("/view/"),
      ),
    c.getByRole("link", { name: "Ouvrir la version après" }).click(),
  ]);
  assert.equal(initial.status(), 200);
  const digest = sha(await initial.body());
  assert.equal(digest, state.candidate.sha256);
  await tab.getByRole("checkbox").first().check();
  assert.equal((await detail()).runs.length, 0);

  const admissions = [];
  for (const page of [a, b, c])
    page.on("request", (request) => {
      if (
        request.method() === "POST" &&
        /\/tasks\/[^/]+\/runs$/.test(new URL(request.url()).pathname)
      )
        admissions.push(request.url());
    });
  async function submit(page, name, suffix, status) {
    const button = page.getByRole("button", { name, exact: true });
    await expect(button).toBeEnabled({ timeout: 10000 });
    const [res] = await Promise.all([
      page.waitForResponse(
        (r) => r.request().method() === "POST" && new URL(r.url()).pathname.endsWith(suffix),
      ),
      button.click(),
    ]);
    assert.equal(res.status(), status, await res.text());
    return res.json();
  }
  let duringExport;
  let reloadDuringExportHttp;
  let reloadedAt;
  let reloadedSha256;
  await submit(b, "Approuver le plan", "/decisions", 201);
  try {
    await Promise.race([
      exportStarted.promise,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("L’export n’a pas démarré seul.")), 45000).unref(),
      ),
    ]);
    const during = await detail();
    assert.equal(during.runs.find((r) => r.taskKey === "export")?.state, "running");
    assert.equal(during.runs.find((r) => r.taskKey === "annexe")?.state, "simulated");
    duringExport = during.budget;
    assert.deepEqual(duringExport, {
      limitEur: 20,
      spentEur: 12,
      reservedEur: 6,
      availableEur: 2,
    });
    // UI-FLOW U2: the cap and what is left read first; spent and reserved are in « Détails ».
    const amounts = planEditor.getByLabel("Budget du plan enregistré").locator("dd");
    await expect(amounts).toHaveText([
      /^20(?:,00)?\s*€$/,
      /^2(?:,00)?\s*€$/,
      /^12(?:,00)?\s*€$/,
      /^6(?:,00)?\s*€$/,
    ]);
    assert.ok(
      during.taskEligibility
        .find((t) => t.taskKey === "suite")
        .blockedReasons.includes("BUDGET_EXHAUSTED"),
    );
    assert.ok(
      during.taskEligibility
        .find((t) => t.taskKey === "guide")
        .blockedReasons.includes("DEPENDENCY_BLOCKED"),
    );
    assert.equal(
      during.runs.some((r) => ["guide", "suite"].includes(r.taskKey)),
      false,
    );
    assert.equal(await readFile(output.export, "utf8"), "photo,selection\nsommet,oui\n");
    await expect(tab.getByRole("checkbox").first()).toBeChecked();
    const reload = await tab.reload();
    reloadDuringExportHttp = reload.status();
    reloadedSha256 = sha(await reload.body());
    assert.equal(reloadDuringExportHttp, 200);
    assert.equal(reloadedSha256, digest);
    const atReload = await pool.query(
      `SELECT clock_timestamp() AS observed_at FROM workflow_runs
       WHERE request_id=$1 AND task_key='export' AND state='running'`,
      [request.id],
    );
    assert.equal(atReload.rowCount, 1);
    reloadedAt = atReload.rows[0].observed_at.toISOString();
    await tab.getByRole("checkbox").nth(1).check();
    await b.getByLabel("État de la vérification").selectOption("passed");
    await b
      .getByLabel("Constats de la vérification")
      .fill("Les photos de A restent sélectionnables après rechargement.");
    await submit(b, "Consigner la vérification", "/review", 200);
    await expect(c.getByRole("button", { name: "Accepter la candidate" })).toBeEnabled();
    await c
      .getByLabel("Commentaire de décision métier")
      .fill("J’ai testé A et je valide le parcours.");
  } finally {
    finishExport.resolve();
  }

  await expect
    .poll(async () => (await detail()).runs.find((r) => r.taskKey === "export")?.state, {
      timeout: 20000,
    })
    .toBe("simulated");
  const waiting = await detail();
  assert.equal(
    waiting.runs.some((r) => r.taskKey === "guide"),
    false,
  );
  assert.deepEqual(waiting.taskEligibility.find((t) => t.taskKey === "guide").blockedReasons, [
    "DEPENDENCY_BLOCKED",
  ]);
  const refused = await post(
    a,
    `${path("e3")}/tasks/suite/runs`,
    {
      expectedVersion: waiting.version,
      basisHash: waiting.approvalBasisHash,
      planRevision: waiting.plan.revision,
    },
    409,
  );
  assert.equal(refused.error.code, "BUDGET_EXHAUSTED");
  assert.equal((await result()).proof?.status, "passed");
  await expect(c.getByLabel("Commentaire de décision métier")).toHaveValue(
    "J’ai testé A et je valide le parcours.",
  );
  const taskLink = c.getByRole("combobox", {
    name: "Tâche liée à l’acceptation (facultatif)",
  });
  const expectedTask = { planRevision: waiting.plan.revision, taskKey: "parcours" };
  await expect(taskLink).toHaveValue("");
  await expect(taskLink.getByRole("option", { name: /\(annexe\)$/ })).toBeAttached();
  await taskLink.selectOption(`${expectedTask.planRevision}:${expectedTask.taskKey}`);
  const accepted = await submit(c, "Accepter la candidate", "/decision", 200);
  assert.equal(accepted.decision.valid, true);
  assert.deepEqual(accepted.decision.acceptedTask, expectedTask);
  assert.equal(accepted.candidate.sha256, digest);
  await expect
    .poll(async () => (await detail()).runs.find((r) => r.taskKey === "guide")?.state, {
      timeout: 30000,
    })
    .toBe("simulated");
  const end = await detail();
  const storedDecision = (await result()).decision;
  assert.equal(storedDecision?.valid, true);
  assert.deepEqual(storedDecision.acceptedTask, expectedTask);
  assert.deepEqual(
    end.runs.map((r) => r.taskKey),
    ["parcours", "annexe", "export", "guide"],
  );
  const csv = end.runs.find((run) => run.taskKey === "export");
  assert.ok(Date.parse(csv.startedAt) <= Date.parse(reloadedAt));
  assert.ok(Date.parse(reloadedAt) <= Date.parse(csv.finishedAt));
  const order = await pool.query(
    `SELECT guide.started_at >= decision.created_at AS guide_after_acceptance,
       annex.finished_at <= review.created_at AS unlinked_delivery_before_review,
       csv.finished_at > review.created_at AS export_after_review
     FROM workflow_runs guide
     JOIN workflow_runs annex ON annex.request_id=guide.request_id AND annex.task_key='annexe'
     JOIN workflow_runs csv ON csv.request_id=guide.request_id AND csv.task_key='export'
     JOIN e5_local_gallery_events review ON review.request_id=guide.request_id AND review.kind='review'
     JOIN e5_local_gallery_events decision ON decision.request_id=guide.request_id
       AND decision.kind='decision' AND decision.data->>'outcome'='accepted'
     WHERE guide.request_id=$1 AND guide.task_key='guide'`,
    [request.id],
  );
  assert.deepEqual(order.rows, [
    {
      guide_after_acceptance: true,
      unlinked_delivery_before_review: true,
      export_after_review: true,
    },
  ]);
  assert.equal(await readFile(output.guide, "utf8"), "Ouvrir A et sélectionner les photos.");
  assert.deepEqual(end.budget, { limitEur: 20, spentEur: 18, reservedEur: 0, availableEur: 2 });
  assert.deepEqual(end.taskEligibility.find((t) => t.taskKey === "suite").blockedReasons, [
    "BUDGET_EXHAUSTED",
  ]);
  const laterTask = end.taskEligibility.find((t) => t.taskKey === "guide-export");
  assert.deepEqual(laterTask.blockedReasons, ["DEPENDENCY_BLOCKED"]);
  const unlinkedTask = end.taskEligibility.find((t) => t.taskKey === "guide-annexe");
  assert.deepEqual(unlinkedTask.blockedReasons, ["DEPENDENCY_BLOCKED"]);
  assert.deepEqual(admissions, []);
  const registry = await call(a, "GET", path("e6"));
  await call(a, "PUT", `${path("e6")}/mandates`, {
    requestKey: randomUUID(),
    expectedVersion: registry.expectedVersion,
    fingerprint: registry.fingerprint,
    reviewerId: fixture.identities.b.id,
    deciderId: null,
  });
  const revoked = await result();
  assert.equal(revoked.decision.valid, false);
  assert.ok(
    (await detail()).taskEligibility
      .find((t) => t.taskKey === "guide")
      .blockedReasons.includes("DEPENDENCY_BLOCKED"),
  );
  return {
    verdict: "PASS",
    candidateSha256: digest,
    reloadDuringExportHttp,
    reloadedAt,
    reloadedSha256,
    duringExport,
    executed: end.runs.map((r) => ({
      task: r.taskKey,
      startedAt: r.startedAt,
      finishedAt: r.finishedAt,
    })),
    acceptedAt: accepted.decision.at,
    acceptedTask: storedDecision.acceptedTask,
    guideStartedAfterApproval: order.rows[0].guide_after_acceptance,
    finalBudget: end.budget,
    remaining: end.budget.availableEur,
    blockedTaskMaxEur: end.plan.payload.tasks.find((t) => t.key === "suite").maxCostEur,
    blockedReason: refused.error.code,
    browserAdmissionClicks: admissions.length,
    laterDeliveryStillAwaitingReview: laterTask.blockedReasons.includes("DEPENDENCY_BLOCKED"),
    earlierUnlinkedDeliveryStillBlocked:
      order.rows[0].unlinked_delivery_before_review &&
      unlinkedTask.blockedReasons.includes("DEPENDENCY_BLOCKED"),
    staleApprovalIgnored: !revoked.decision.valid,
    files: {
      csvSha256: sha(await readFile(output.export)),
      guideSha256: sha(await readFile(output.guide)),
    },
    chromium: browser.version(),
    executor: "local avec fichiers CSV et guide, tarif de recette, aucun appel fournisseur",
  };
}

const result = await runForgeLab("iris-autonomie", exercise);
console.log(JSON.stringify(result, null, 2));
