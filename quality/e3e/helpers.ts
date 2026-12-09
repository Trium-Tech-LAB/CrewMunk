import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  type E3RequestDto,
  E3RequestResponseSchema,
  E3SubmissionPreviewResponseSchema,
  ProjectResponseSchema,
} from "@crewmunk/contracts";
import {
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
  expect,
} from "@playwright/test";
export { privateFill, signIn, heldResponse, committedFrame } from "../e2e/workshop-helpers.js";
import { createDatabase } from "../../packages/db/dist/index.js";
import { openProjectRequests } from "../e2e/project-rail.mjs";
import { privateFill, signIn } from "../e2e/workshop-helpers.js";
import { readE3Context } from "../e3/context.mjs";
import { asRuleManager } from "../e6/rule-manager.mjs";
export const WEB = (() => {
  const origin = process.env.CREWMUNK_WEB_ORIGIN;
  if (origin !== "http://127.0.0.1:4175") throw new Error("Origine E3 de recette requise.");
  return origin;
})();
export type Identity = "a" | "b" | "c" | "d" | "e" | "accessOnly";
type Fixture = {
  fixtureVersion: 3;
  instanceId: string;
  projects: { a: string; b: string };
  identities: Record<Identity, { id: string; email: string; password: string }>;
};
export function fixture(): Fixture {
  const contextPath = process.env.CREWMUNK_E3_CONTEXT_PATH;
  if (!contextPath) throw new Error("Contexte E3 privé requis.");
  const context = readE3Context(contextPath);
  if (context.fixturePath !== process.env.CREWMUNK_E3_FIXTURE_PATH)
    throw new Error("Fixture E3 divergente.");
  return JSON.parse(readFileSync(context.fixturePath, "utf8")) as Fixture;
}
export const mutationHeaders = { origin: WEB, "x-crewmunk-csrf": "1" };
export const base = (projectId: string) => `${WEB}/api/e3/projects/${projectId}`;
export const view = (page: Page) =>
  page.getByRole("article", { name: "Fiche de la demande", exact: true });
export async function selectProject(page: Page, id: string) {
  const response = await page.request.get(`${WEB}/api/e1/projects/${id}`);
  expect(response.status()).toBe(200);
  const { project } = ProjectResponseSchema.parse(await response.json());
  expect(project.capabilities).toContain("project.read");
  await openProjectRequests(page, project.name);
}
/** S6: the Requests area is the request list; it is ready once the project rights are read. */
export async function openRequests(page: Page, _projectId: string) {
  await expect(
    page.getByRole("button", { name: "Actualiser les demandes et droits", exact: true }),
  ).toBeVisible();
}
const areaLinks = { requests: "Demandes", review: "Revue", work: "Travail" } as const;
/** Follows the open request into the area that shows the next part of it (S6). */
export async function toArea(page: Page, area: keyof typeof areaLinks) {
  const link = page
    .getByRole("navigation", { name: "Projets et navigation", exact: true })
    // The Review link reads "Revue, Vous attend : n" while decisions wait on the reader.
    .getByRole("link", { name: new RegExp(`^${areaLinks[area]}(?:,|$)`) });
  await link.click();
  await expect(link).toHaveAttribute("aria-current", "page");
}
export async function openAs(page: Page, who: Identity, project: "a" | "b" = "a") {
  const f = fixture();
  await signIn(page, f.identities[who]);
  await selectProject(page, f.projects[project]);
  await openRequests(page, f.projects[project]);
  return f;
}
export function responseFor(page: Page, method: string, pathname: string, timeout?: number) {
  return page.waitForResponse(
    (response) =>
      response.request().method() === method && new URL(response.url()).pathname === pathname,
    { timeout },
  );
}
/** UI-FLOW U4: opens the request's one « Détails », which holds its forms and history. */
export async function openRequestDetails(article: Locator) {
  const more = article.locator("details.workflow-request-more");
  if (!(await more.evaluate((node) => (node as HTMLDetailsElement).open)))
    await more.locator(":scope > summary").click();
}
export async function chooseRequest(page: Page, title: string) {
  // TASK-KANBAN K2: Work lists task cards, each naming its request; its first card opens it.
  await page
    .getByRole("navigation", { name: /^(?:Demandes|Tâches) du projet$/ })
    .getByRole("button")
    .filter({ has: page.getByText(title, { exact: true }) })
    .first()
    .click();
  await expect(
    view(page).getByRole("heading", { name: title, exact: true, level: 2 }),
  ).toBeVisible();
}
export async function prepareDirect(page: Page, projectId: string, title: string) {
  await page.getByRole("button", { name: "Nouvelle demande", exact: true }).click();
  const form = page.getByRole("region", { name: "Nouvelle demande", exact: true });
  await privateFill(
    form.getByRole("textbox", { name: "Titre de la nouvelle demande", exact: true }),
    title,
  );
  await privateFill(
    form.getByRole("textbox", { name: "Modification souhaitée", exact: true }),
    "Ajouter un champ de recette synthétique",
  );
  await privateFill(
    form.getByRole("textbox", { name: "Résultat attendu", exact: true }),
    "Une demande versionnée examinable",
  );
  await privateFill(
    form.getByRole("textbox", { name: "Critères — un par ligne", exact: true }),
    "Le champ est décrit\nAucun code réel exécuté",
  );
  const pending = responseFor(page, "POST", `/api/e3/projects/${projectId}/submission-previews`);
  await form.getByRole("button", { name: "Préparer l’aperçu de soumission", exact: true }).click();
  const response = await pending;
  expect([200, 201]).toContain(response.status());
  const preview = E3SubmissionPreviewResponseSchema.parse(await response.json()).preview;
  expect(createHash("sha256").update(preview.canonicalJson).digest("hex")).toBe(preview.sha256);
  const payload = JSON.parse(preview.canonicalJson);
  expect(payload.projectId).toBe(projectId);
  expect(payload.title).toBe(title);
  expect(payload.criteria).toEqual(["Le champ est décrit", "Aucun code réel exécuté"]);
  expect(payload.packet).toBeNull();
  return preview;
}
export async function confirmAndTransmit(
  page: Page,
  projectId: string,
  preview: { id: string; sha256: string },
) {
  const region = page.getByRole("region", { name: "Aperçu de soumission au projet", exact: true });
  await expect(
    region.getByRole("button", { name: "Transmettre au projet", exact: true }),
  ).toBeDisabled();
  await expect(
    region.getByText("Lecteurs habilités actuels et futurs de ce projet", { exact: true }),
  ).toBeVisible();
  const confirming = responseFor(
    page,
    "POST",
    `/api/e3/projects/${projectId}/submission-previews/${preview.id}/confirm`,
  );
  await region.getByRole("button", { name: "Confirmer cette soumission", exact: true }).click();
  const confirmed = await confirming;
  expect(confirmed.status()).toBe(200);
  expect(confirmed.request().postDataJSON()).toEqual({ sha256: preview.sha256 });
  expect(E3SubmissionPreviewResponseSchema.parse(await confirmed.json()).preview.confirmed).toBe(
    true,
  );
  const submitted = responseFor(page, "POST", `/api/e3/projects/${projectId}/requests`);
  await region.getByRole("button", { name: "Transmettre au projet", exact: true }).click();
  const response = await submitted;
  expect([200, 201]).toContain(response.status());
  const request = E3RequestResponseSchema.parse(await response.json()).request;
  await expect(
    view(page).getByRole("heading", { name: request.title, level: 2, exact: true }),
  ).toBeVisible();
  return request;
}
export async function createDirect(page: Page, projectId: string, title: string) {
  return confirmAndTransmit(page, projectId, await prepareDirect(page, projectId, title));
}
export async function detail(
  page: Page,
  projectId: string,
  requestId: string,
): Promise<E3RequestDto> {
  const response = await page.request.get(`${base(projectId)}/requests/${requestId}`);
  expect(response.status()).toBe(200);
  return E3RequestResponseSchema.parse(await response.json()).request;
}
export async function planThroughUi(
  page: Page,
  projectId: string,
  request: E3RequestDto,
  { secondTask = false } = {},
) {
  const article = view(page);
  await openRequestDetails(article);
  await article.getByText("Qualification", { exact: true }).click();
  await article.getByRole("combobox", { name: /^Canal/ }).selectOption("application");
  await article.getByRole("combobox", { name: /^Risque/ }).selectOption("low");
  const triage = responseFor(
    page,
    "PUT",
    `/api/e3/projects/${projectId}/requests/${request.id}/triage`,
  );
  await article.getByRole("button", { name: "Enregistrer le triage", exact: true }).click();
  expect((await triage).status()).toBe(200);
  // UI-FLOW U2: the plan reads first; a first plan may save the template as it is.
  await article.getByRole("button", { name: "Écrire le plan", exact: true }).click();
  if (secondTask) {
    await article.getByRole("button", { name: "Ajouter une tâche", exact: true }).click();
    await privateFill(
      article.getByRole("textbox", { name: "Livrable de la tâche 2", exact: true }),
      "Reçu indépendant de simulation",
    );
    await privateFill(
      article.getByRole("textbox", { name: "Critères de la tâche 2 — un par ligne", exact: true }),
      "Reçu explicitement simulé",
    );
  }
  const saving = responseFor(
    page,
    "PUT",
    `/api/e3/projects/${projectId}/requests/${request.id}/plan`,
  );
  await article.getByRole("button", { name: "Enregistrer le plan", exact: true }).click();
  const response = await saving;
  expect(response.status()).toBe(200);
  return E3RequestResponseSchema.parse(await response.json()).request;
}
async function ruleThroughUi(page: Page, projectId: string, requestId: string, reviewerId: string) {
  // S6: the mandate and its rule are part of the Review area.
  await toArea(page, "review");
  const article = view(page);
  await article.getByText("Définir le mandat et sa règle", { exact: true }).click();
  await article.getByRole("combobox", { name: /^Valideur nommé/ }).selectOption(reviewerId);
  const saving = responseFor(
    page,
    "PUT",
    `/api/e3/projects/${projectId}/requests/${requestId}/decision-rule`,
  );
  await article.getByRole("button", { name: "Enregistrer le mandat", exact: true }).click();
  const response = await saving;
  expect(response.status()).toBe(200);
  return E3RequestResponseSchema.parse(await response.json()).request;
}
// D16: c, lent project.manage_workflow, sets the rule in its own session, since a rule the plan
// author sets never governs that plan. The author's view is then read again.
export async function ruleByAnotherManager(
  page: Page,
  browser: Browser,
  projectId: string,
  request: E3RequestDto,
  reviewerId: string,
) {
  const f = fixture();
  const { pool } = createDatabase(readE3Context(process.env.CREWMUNK_E3_CONTEXT_PATH).databaseUrl);
  const other = await browser.newContext({ locale: "fr-FR" });
  try {
    const ruled = await asRuleManager(pool, projectId, f.identities.c.id, async () => {
      const manager = await other.newPage();
      await openAs(manager, "c");
      await chooseRequest(manager, request.title);
      return ruleThroughUi(manager, projectId, request.id, reviewerId);
    });
    await page.reload();
    await selectProject(page, projectId);
    await openRequests(page, projectId);
    await chooseRequest(page, request.title);
    return ruled;
  } finally {
    await other.close();
    await pool.end();
  }
}

export type AcceptedDecision = {
  requestId: string;
  draftVersion: number;
  sha256: string;
  pool: ReturnType<typeof createDatabase>["pool"];
};
// E10: an architecture decision accepted through the API, which a plan task can retain as a
// check. b reviews and c accepts it; both rights are lent for the body alone, and the decision
// is cancelled afterwards so that no later test meets it in the project's queues.
export async function withAcceptedDecision<T>(
  page: Page,
  browser: Browser,
  projectId: string,
  decision: { title: string; text: string },
  body: (accepted: AcceptedDecision) => Promise<T>,
): Promise<T> {
  const f = fixture();
  const context = readE3Context(process.env.CREWMUNK_E3_CONTEXT_PATH);
  if (!/crewmunk-e[36]-recipe-/.test(context.stateRoot))
    throw new Error("Recette QA jetable requise.");
  const e3 = base(projectId);
  const { pool } = createDatabase(context.databaseUrl);
  const lent = (
    await pool.query(
      `INSERT INTO project_capabilities(project_id,user_id,capability)
       VALUES($1,$2,'project.review_document'),($1,$3,'project.accept_document')
       ON CONFLICT DO NOTHING RETURNING user_id,capability`,
      [projectId, f.identities.b.id, f.identities.c.id],
    )
  ).rows;
  let reviewer: BrowserContext | undefined;
  let acceptor: BrowserContext | undefined;
  let requestId: string | undefined;
  const send = async (p: Page, method: string, url: string, data?: object) => {
    const response = await p.request.fetch(url, { method, data, headers: mutationHeaders });
    expect(response.status(), await response.text()).toBeLessThan(300);
    return response.json();
  };
  // The decision is cancelled and the lent rights are always taken back: one recipe serves the
  // whole spec run.
  const release = async () => {
    try {
      if (requestId)
        await send(page, "POST", `${e3}/requests/${requestId}/cancel`, {
          requestKey: randomUUID(),
          expectedVersion: (await detail(page, projectId, requestId)).version,
        });
    } finally {
      for (const row of lent)
        await pool.query(
          "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability=$3",
          [projectId, row.user_id, row.capability],
        );
      await Promise.all([reviewer?.close(), acceptor?.close()]);
      await pool.end();
    }
  };
  let value: T;
  try {
    reviewer = await browser.newContext({ locale: "fr-FR" });
    acceptor = await browser.newContext({ locale: "fr-FR" });
    const b = await reviewer.newPage();
    const c = await acceptor.newPage();
    await signIn(b, f.identities.b);
    await signIn(c, f.identities.c);
    const { preview } = await send(page, "POST", `${e3}/submission-previews`, {
      requestKey: randomUUID(),
      source: {
        kind: "direct",
        title: decision.title,
        objective: "Consigner une décision d’architecture",
        result: "Décision acceptée",
        criteria: ["Décision argumentée"],
        impacts: "",
        target: { kind: "unqualified" },
      },
    });
    await send(page, "POST", `${e3}/submission-previews/${preview.id}/confirm`, {
      sha256: preview.sha256,
    });
    const created = (
      await send(page, "POST", `${e3}/requests`, {
        requestKey: randomUUID(),
        previewId: preview.id,
        sha256: preview.sha256,
      })
    ).request;
    requestId = created.id;
    const triaged = (
      await send(page, "PUT", `${e3}/requests/${created.id}/triage`, {
        requestKey: randomUUID(),
        expectedVersion: created.version,
        channel: "architecture",
        risk: "low",
        priority: 0,
      })
    ).request;
    await send(page, "PUT", `${e3}/requests/${created.id}/plan`, {
      requestKey: randomUUID(),
      expectedVersion: triaged.version,
      plan: {
        format: "e3-plan-v1",
        tasks: [
          {
            key: "adr",
            title: "Rédiger la décision",
            deliverable: "Note d’architecture",
            criteria: ["Décision argumentée"],
            dependencies: [],
          },
        ],
      },
    });
    const url = `${WEB}/api/e6/projects/${projectId}/requests/${created.id}/document`;
    let current = await send(page, "GET", url);
    const step = async (p: Page, data: object) => {
      current = await send(p, "POST", url, {
        requestKey: randomUUID(),
        expectedVersion: current.version,
        expectedRequestVersion: current.requestVersion,
        ...data,
      });
    };
    await step(page, {
      kind: "draft",
      text: decision.text,
      architecture: {
        kind: "adr",
        task: { requestId: created.id, planRevision: 1, taskKey: "adr" },
        code: { commitSha: "b".repeat(40), path: "apps/web/src/main.tsx" },
      },
    });
    await step(page, {
      kind: "mandate",
      reviewerId: f.identities.b.id,
      acceptorId: f.identities.c.id,
    });
    const observed = () => ({ sha256: current.draft.sha256, basis: current.basis });
    await step(b, { kind: "review", outcome: "approved", note: "", ...observed() });
    await step(c, { kind: "accept", ...observed() });
    expect(current.status).toBe("accepted");
    value = await body({
      requestId: created.id,
      draftVersion: current.draft.version,
      sha256: current.draft.sha256,
      pool,
    });
  } catch (error) {
    // A failed release never hides the test's own error.
    await release().catch(() => undefined);
    throw error;
  }
  await release();
  return value;
}
