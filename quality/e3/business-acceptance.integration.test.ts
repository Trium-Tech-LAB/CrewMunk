// CLR-B1 and CLR-B14: business acceptance needs a manager-designated, grant-bound validator, and
// neither a role label nor access administration accepts, deploys, spends or reconciles.
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  E3RequestResponseSchema,
  E3SubmissionPreviewResponseSchema,
  E5ResultResponseSchema,
  GitBuildResponseSchema,
  GitCorrectionResponseSchema,
  ProjectResponseSchema,
  ideaSubmissionSource,
} from "@crewmunk/contracts";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { buildApp } from "../../apps/api/dist/app.js";
import { setExecutionDrain } from "../../apps/api/dist/execution-maintenance.js";
import { prepareLocalGallery } from "../../apps/api/dist/local-gallery/routes.js";
import { buildGitCandidate } from "../../apps/api/dist/workflow/git-build-executor.js";
import type { GitReader } from "../../apps/api/dist/workflow/git-reader.js";
import { createDatabase } from "../../packages/db/dist/index.js";
import { availablePort } from "../e2/run.mjs";
import { readE3Context } from "./context.mjs";

vi.mock(import("../../apps/api/dist/workflow/git-build-executor.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  buildGitCandidate: vi.fn<typeof buildGitCandidate>(),
  removeInterruptedGuests: vi.fn(async () => {}),
}));

const context = readE3Context(process.env.CREWMUNK_E3_CONTEXT_PATH);
const { organizationId, identities, projects } = JSON.parse(
  readFileSync(context.fixturePath, "utf8"),
);
type Who = "a" | "b" | "c" | "d" | "e" | "accessOnly";
const base = "a".repeat(40);
const fix = "b".repeat(40);
const origin = {
  repository: "recette/acceptation-metier",
  repositoryId: "84211",
  branch: "main",
  sha: base,
  visibility: "private",
  manifest: "absent",
  rootEntries: ["index.html"],
  scripts: [],
  truncated: false,
} as const;
const git: GitReader = {
  repositories: async () => [origin.repository],
  branches: async () => [
    { name: "main", sha: base },
    { name: "correctif", sha: fix },
  ],
  inspect: async () => ({ ...origin, rootEntries: [...origin.rootEntries], scripts: [] }),
  verifyCorrection: async () => {},
  canReadOrigin: async (org) => org === organizationId,
  readSource: async () => [{ path: "index.html", content: "<h1>Fiche</h1>" }],
};
const html = "<!doctype html><h1>Fiche corrigée</h1>";
const sha256 = createHash("sha256").update(html).digest("hex");
const { pool } = createDatabase(context.databaseUrl);
const app = buildApp(
  context,
  undefined,
  { ...context, simulationOnly: true, gitReader: git },
  await prepareLocalGallery({
    directory: path.resolve("quality/e5/gallery"),
    fixturePath: context.fixturePath,
    port: await availablePort(),
  }),
);
const headers = { origin: context.webOrigin, "x-crewmunk-csrf": "1" };
const cookies = {} as Record<Who, string>;
async function call(who: Who, method: string, url: string, payload?: unknown) {
  return app.inject({
    method: method as "GET",
    url,
    headers: { ...headers, cookie: cookies[who] },
    ...(payload === undefined ? {} : { payload: payload as object }),
  });
}
async function grant(project: string, who: Who, capabilities: string[], roles: string[] = []) {
  const user = identities[who].id;
  await pool.query(
    "INSERT INTO project_memberships(project_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING",
    [project, user],
  );
  for (const capability of ["project.read", ...capabilities])
    await pool.query(
      "INSERT INTO project_capabilities(project_id,user_id,capability) VALUES($1,$2,$3) ON CONFLICT DO NOTHING",
      [project, user, capability],
    );
  for (const role of roles)
    await pool.query(
      "INSERT INTO workflow_role_assignments(project_id,user_id,role,granted_by) VALUES($1,$2,$3,$2) ON CONFLICT DO NOTHING",
      [project, user, role],
    );
}
const revoke = (project: string, who: Who, capability: string) =>
  pool.query(
    "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability=$3",
    [project, identities[who].id, capability],
  );
// a, the creator, keeps only its pre-D41 rights in this suite's projects, so the cases keep their
// role layout (and the scheduler never admits a's plans under admit_recipe); the creator's Can
// manage level is proven in LEVEL-01.
const narrowCreator = (project: string) =>
  pool.query(
    "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability <> ALL($3)",
    [
      project,
      identities.a.id,
      [
        "project.read",
        "project.manage_access",
        "project.submit_requests",
        "project.build_candidate",
      ],
    ],
  );
const allRoles = ["product", "business", "design", "engineering", "quality"];
let project: string;
let request: { id: string; revision: number; version: number };
let failed: { id: string };
let pilotDir: string;

// A Git project a creates, set up by `setup`, whose first build fails, and a's request to repair it.
async function failedGitRequest(name: string, setup: (project: string) => Promise<unknown>) {
  const created = await call("a", "POST", "/api/e3/git/projects", {
    organizationId,
    name,
    requestKey: randomUUID(),
    repository: origin.repository,
    branch: origin.branch,
    expectedSha: origin.sha,
    content: { audience: "", objective: "Corriger la fiche", result: "", criteria: [] },
  });
  expect(created.statusCode).toBe(201);
  const id = ProjectResponseSchema.parse(created.json()).project.id;
  await setup(id);
  vi.mocked(buildGitCandidate).mockResolvedValueOnce({
    status: "failed",
    reason: "command_failed",
    exitCode: 23,
  });
  const prefix = `/api/e3/projects/${id}`;
  const first = await call("a", "POST", `${prefix}/git-builds`, { requestKey: randomUUID() });
  expect(first.statusCode).toBe(201);
  const failedBuild = GitBuildResponseSchema.parse(first.json()).build;
  const prepared = await call("a", "POST", `${prefix}/submission-previews`, {
    requestKey: randomUUID(),
    failedBuildId: failedBuild.id,
    source: {
      kind: "direct",
      title: "Réparer la fiche",
      objective: "Corriger la génération de la fiche",
      result: "Une fiche lisible",
      criteria: ["La fiche s’ouvre"],
      impacts: "",
      target: { kind: "unqualified" },
    },
  });
  expect(prepared.statusCode).toBe(201);
  const { preview } = E3SubmissionPreviewResponseSchema.parse(prepared.json());
  expect(
    (
      await call("a", "POST", `${prefix}/submission-previews/${preview.id}/confirm`, {
        sha256: preview.sha256,
        failedBuildId: failedBuild.id,
      })
    ).statusCode,
  ).toBe(200);
  const submitted = await call("a", "POST", `${prefix}/requests`, {
    requestKey: randomUUID(),
    previewId: preview.id,
    sha256: preview.sha256,
    failedBuildId: failedBuild.id,
  });
  expect(submitted.statusCode).toBe(201);
  return {
    project: id,
    failed: failedBuild,
    request: E3RequestResponseSchema.parse(submitted.json()).request,
  };
}

beforeAll(async () => {
  for (const who of ["a", "b", "c", "d", "e", "accessOnly"] as const) {
    const login = await app.inject({
      method: "POST",
      url: "/api/e1/login",
      headers,
      payload: { email: identities[who].email, password: identities[who].password },
    });
    expect(login.statusCode).toBe(200);
    cookies[who] = login.cookies.map(({ name, value }) => `${name}=${value}`).join("; ");
  }
  vi.mocked(buildGitCandidate).mockReset().mockResolvedValue({ status: "ready", html });
  ({ project, failed, request } = await failedGitRequest(
    "Recette de l’acceptation métier",
    async (id) => {
      await narrowCreator(id);
      // b only contributes, c also holds the grant-bound acceptance, e manages the workflow.
      await grant(id, "b", ["project.submit_requests"]);
      await grant(id, "c", ["project.submit_requests", "project.accept_candidate"]);
      await grant(id, "e", ["project.manage_workflow"]);
      await grant(id, "accessOnly", ["project.manage_access", "project.manage_roles"], allRoles);
      await grant(id, "d", [], allRoles);
    },
  ));
  pilotDir = mkdtempSync(path.join(tmpdir(), "crewmunk-b1-pilot-"));
  const key = () => randomUUID().replaceAll("-", "").padEnd(43, "k");
  writeFileSync(
    path.join(pilotDir, "pilot.json"),
    JSON.stringify({
      id: randomUUID(),
      port: await availablePort(),
      controlKey: key(),
      projects: {
        [project]: { branch: "main", operators: [identities.e.id], readKey: key() },
      },
    }),
    { mode: 0o600 },
  );
  process.env.CREWMUNK_PILOT_DIR = pilotDir;
}, 60_000);
afterAll(async () => {
  Reflect.deleteProperty(process.env, "CREWMUNK_PILOT_DIR");
  if (pilotDir) rmSync(pilotDir, { recursive: true, force: true });
  await app.close();
  await pool.end();
});

const recipe = () => `/api/e3/projects/${project}/requests/${request.id}/git-correction`;
const correction = async (who: Who) => {
  const response = await call(who, "GET", recipe());
  expect(response.statusCode).toBe(200);
  return GitCorrectionResponseSchema.parse(response.json()).correction;
};
const command = (validatorId: string) => ({
  requestKey: randomUUID(),
  parentBuildId: failed.id,
  expectedSha: fix,
  branch: "correctif",
  requestRevision: request.revision,
  validatorId,
});
const designate = (who: Who, validatorId: string, expectedRevision: number) =>
  call(who, "POST", `${recipe()}/designations`, {
    requestKey: randomUUID(),
    validatorId,
    expectedRevision,
  });

it("B1-01 a contributor holding only project.submit_requests never becomes the business validator", async () => {
  expect((await call("a", "POST", `${recipe()}/builds`, command(identities.b.id))).statusCode).toBe(
    403,
  );
  expect((await designate("e", identities.b.id, 0)).statusCode).toBe(403);
  expect((await correction("e"))?.designees.map(({ id }) => id)).toEqual([identities.c.id]);
  // L1-O1 (contract 2.5): without a designation, every reader sees who resolves it.
  expect((await correction("b"))?.designationWait).toEqual({
    waitingOn: "workflow_manager",
    owner: { id: identities.e.id, name: expect.any(String) },
  });
  // CI-11 (D2): a missing right waits on a holder of project.manage_access, who can grant it.
  const administrators = [identities.a.id, identities.accessOnly.id];
  await revoke(project, "c", "project.accept_candidate");
  try {
    const noValidator = (await correction("b"))?.designationWait;
    expect(noValidator?.waitingOn).toBe("validator_grant");
    expect(administrators, "GRANT-OWNER-01 no access administrator named").toContain(
      noValidator?.owner?.id,
    );
    await revoke(project, "e", "project.manage_workflow");
    try {
      const noManager = (await correction("b"))?.designationWait;
      expect(noManager?.waitingOn).toBe("manager_grant");
      expect(administrators, "GRANT-OWNER-01 no access administrator named").toContain(
        noManager?.owner?.id,
      );
    } finally {
      await grant(project, "e", ["project.manage_workflow"]);
    }
  } finally {
    await grant(project, "c", ["project.accept_candidate"]);
  }
});

it("B1-02 the builder cannot choose the validator, even as a workflow manager", async () => {
  expect((await call("a", "POST", `${recipe()}/builds`, command(identities.c.id))).statusCode).toBe(
    403,
  );
  await grant(project, "a", ["project.manage_workflow"]);
  try {
    // A builder never designates, so no designation leaves the builder unable to build (D41):
    // the recipe still names e, and a's designation is refused.
    const asManager = await correction("a");
    expect(asManager).toMatchObject({ canDesignate: false, designees: [] });
    expect(asManager?.designationWait.owner?.id).toBe(identities.e.id);
    expect((await designate("a", identities.c.id, 0)).statusCode).toBe(403);
    expect((await correction("a"))?.validators).toEqual([]);
    expect(
      (await call("a", "POST", `${recipe()}/builds`, command(identities.c.id))).statusCode,
    ).toBe(403);
  } finally {
    await revoke(project, "a", "project.manage_workflow");
  }
});

it("B1-03 a manager other than the builder designates a grant-bound validator without project.manage_access", async () => {
  await revoke(project, "a", "project.manage_access");
  const before = await correction("a");
  expect(before?.canBuild).toBe(true);
  expect(before?.validators).toEqual([]);
  expect((await call("a", "GET", `${recipe()}/branches`)).statusCode).toBe(200);
  for (const who of ["a", "accessOnly", "d", "c"] as const)
    expect((await designate(who, identities.c.id, 0)).statusCode).toBe(403);
  expect((await designate("e", identities.c.id, 1)).statusCode).toBe(409);
  expect((await designate("e", identities.c.id, 0)).statusCode).toBe(201);
  const named = await correction("a");
  expect(named?.designation).toMatchObject({
    revision: 1,
    validator: { id: identities.c.id },
    designatedBy: { id: identities.e.id },
  });
  expect(named?.validators.map(({ id }) => id)).toEqual([identities.c.id]);
  const built = await call("a", "POST", `${recipe()}/builds`, command(identities.c.id));
  expect(built.statusCode).toBe(201);
  const { build } = GitBuildResponseSchema.parse(built.json());
  expect(build).toMatchObject({ status: "ready", sha: fix, sha256 });
  const trial = {
    kind: "technical",
    buildId: build.id,
    sha: fix,
    sha256,
    requestRevision: request.revision,
    note: "La fiche s’ouvre.",
  };
  const accept = { ...trial, kind: "accept", note: "La fiche répond au besoin." };
  const assess = (who: Who, body: object) => call(who, "POST", `${recipe()}/assessments`, body);
  const preview = `/api/e3/projects/${project}/git-builds/${build.id}/preview`;
  // GIT-TRIAL-CSRF-01: another site can make the browser GET the preview with the SameSite=lax
  // session cookie (a top-level navigation), without Origin or CSRF header. That GET still serves
  // the page, but it is no trial receipt, and the receipt's POST refuses it.
  const crossSite = (method: "GET" | "POST") =>
    app.inject({ method, url: preview, headers: { cookie: cookies.a } });
  expect((await crossSite("GET")).statusCode).toBe(200);
  expect(
    (await assess("a", trial)).statusCode,
    "GIT-TRIAL-CSRF-01 a cross-site GET recorded the trial receipt",
  ).toBe(409);
  expect((await crossSite("POST")).json().error.code).toBe("ORIGIN_NOT_ALLOWED");
  // GIT-PREVIEW-READ-01: that GET writes nothing, so it takes no lock: it serves the page while a
  // command holds the project row, instead of waiting for it.
  const holder = await pool.connect();
  try {
    await holder.query("BEGIN");
    await holder.query("SELECT 1 FROM projects WHERE id=$1 FOR UPDATE", [project]);
    const read = await Promise.race([
      crossSite("GET").then((answer) => answer.statusCode),
      new Promise<"blocked">((resolve) => setTimeout(() => resolve("blocked"), 3000)),
    ]);
    expect(read, "GIT-PREVIEW-READ-01 the GET preview waited for the project lock").toBe(200);
  } finally {
    await holder.query("ROLLBACK");
    holder.release();
  }
  const open = (who: Who) => call(who, "POST", preview);
  expect((await open("a")).statusCode).toBe(200);
  expect((await assess("a", trial)).statusCode).toBe(201);
  // Administration, role labels and plain contribution never accept the candidate.
  for (const who of ["accessOnly", "d", "b", "e"] as const)
    expect((await assess(who, accept)).statusCode).toBe(403);
  expect((await open("c")).statusCode).toBe(200);
  expect((await assess("c", accept)).statusCode).toBe(201);
  expect((await assess("c", accept)).statusCode).toBe(200);
  expect((await correction("c"))?.candidates[0]).toMatchObject({
    id: build.id,
    mandatesCurrent: true,
    acceptance: { note: accept.note },
  });
  // A revoked and regranted acceptance capability is a new grant: the old mandate stays historical.
  await revoke(project, "c", "project.accept_candidate");
  await grant(project, "c", ["project.accept_candidate"]);
  expect((await correction("c"))?.candidates[0]).toMatchObject({
    id: build.id,
    mandatesCurrent: false,
    acceptance: { note: accept.note },
  });
  expect((await correction("a"))?.designation).toBeNull();
  expect((await assess("c", accept)).statusCode).toBe(409);
});

it("B1-04 proposing a pilot deployment needs project.propose_pilot, not contribution or administration", async () => {
  const proposal = {
    id: randomUUID(),
    environmentId: randomUUID(),
    expectedOperationId: null,
    kind: "deploy",
    buildId: randomUUID(),
    sha: fix,
    sha256,
  };
  const proposals = `/api/e3/projects/${project}/pilot/proposals`;
  for (const who of ["a", "b", "accessOnly", "d"] as const)
    expect((await call(who, "POST", proposals, proposal)).statusCode).toBe(403);
  await grant(project, "b", ["project.propose_pilot"]);
  try {
    // The capability holder passes the authority gate and meets the stale release instead.
    expect((await call("b", "POST", proposals, proposal)).statusCode).toBe(409);
  } finally {
    await revoke(project, "b", "project.propose_pilot");
  }
  const { id, ...approval } = proposal;
  for (const who of ["accessOnly", "d"] as const)
    expect((await call(who, "POST", `${proposals}/${id}/authorize`, approval)).statusCode).toBe(
      403,
    );
});

it("B1-05 administration and role labels alone cannot spend or reconcile", async () => {
  const runs = `/api/e3/projects/${project}/requests/${request.id}`;
  const admission = {
    requestKey: randomUUID(),
    expectedVersion: request.version,
    basisHash: "0".repeat(64),
    planRevision: 1,
  };
  const reconciliation = {
    kind: "observed_cost",
    requestKey: randomUUID(),
    expectedPositionHash: "0".repeat(64),
    amountCents: 0,
    evidenceSha256: "0".repeat(64),
    evidenceRef: "facture-synthetique",
  };
  const reconcile = `${runs}/runs/${randomUUID()}/budget-reconciliations`;
  for (const who of ["accessOnly", "d"] as const) {
    expect((await call(who, "POST", `${runs}/tasks/t/runs`, admission)).statusCode).toBe(403);
    expect((await call(who, "POST", reconcile, reconciliation)).statusCode).toBe(403);
  }
  // Holders of the capability pass the same authority gate and meet the missing subject.
  await grant(project, "e", ["project.admit_recipe"]);
  try {
    expect((await call("e", "POST", `${runs}/tasks/t/runs`, admission)).statusCode).not.toBe(403);
    expect((await call("e", "POST", reconcile, reconciliation)).statusCode).toBe(404);
  } finally {
    await revoke(project, "e", "project.admit_recipe");
  }
});

it("COLLAB08-01 role labels alone and access administration alone are refused on a mutating route of every family", async () => {
  // d holds every role label and project.read only; accessOnly manages access and roles but
  // holds none of the working capabilities. Each route below needs a capability neither holds.
  const prefix = `/api/e3/projects/${project}`;
  const zero = "0".repeat(64);
  const routes = [
    // Requests (project.submit_requests).
    [
      "POST",
      `${prefix}/requests`,
      { requestKey: randomUUID(), previewId: randomUUID(), sha256: zero },
    ],
    // Plans and runs (project.admit_recipe).
    [
      "POST",
      `${prefix}/requests/${request.id}/tasks/t/runs`,
      { requestKey: randomUUID(), expectedVersion: 1, basisHash: zero, planRevision: 1 },
    ],
    // Budget (the organisation's reconcile-budget grant, not a project capability).
    ["PUT", `${prefix}/organization-default-cap`, { defaultCapCents: 20_000 }],
    // Repositories (project.manage_workflow).
    [
      "DELETE",
      `/api/e1/projects/${project}/repositories/${origin.repositoryId}`,
      { fullName: origin.repository, visibility: "private" },
    ],
    // Settings (project.manage_workflow).
    ["PUT", `/api/e1/projects/${project}/test-settings`, { mode: "propose", expectedRevision: 1 }],
  ] as const;
  for (const who of ["d", "accessOnly"] as const)
    for (const [method, url, payload] of routes) {
      const response = await call(who, method, url, payload);
      expect(response.statusCode, `${who} ${method} ${url}: ${response.body}`).toBe(403);
      expect(response.json().error.code, `${who} ${method} ${url}`).toBe("FORBIDDEN");
    }
  // Controls: e holds project.manage_workflow, so the repository removal passes the capability
  // check and meets the missing repository; granted the organisation's budget right, e also passes the default cap's.
  const removal = routes[3];
  const removed = await call("e", removal[0], removal[1], removal[2]);
  expect(removed.statusCode, removed.body).toBe(404);
  expect(removed.json().error.code).toBe("NOT_FOUND");
  const cap = `${prefix}/organization-default-cap`;
  const read = (await call("e", "GET", cap)).json();
  // Saving the current amount again lowers a cap in force to it, so the control needs none.
  expect(read.organizationCapState).toBe("none");
  const current = read.defaultCapCents;
  const budget = (value: boolean) =>
    pool.query(
      "UPDATE organization_memberships SET can_reconcile_budget=$2 WHERE organization_id=$1 AND user_id=$3",
      [organizationId, value, identities.e.id],
    );
  const before = (
    await pool.query<{ can_reconcile_budget: boolean }>(
      "SELECT can_reconcile_budget FROM organization_memberships WHERE organization_id=$1 AND user_id=$2",
      [organizationId, identities.e.id],
    )
  ).rows[0]?.can_reconcile_budget;
  expect(before).toBe(false);
  await budget(true);
  try {
    const kept = await call("e", "PUT", cap, { defaultCapCents: current });
    expect(kept.statusCode, kept.body).toBe(200);
  } finally {
    await budget(false);
  }
  // A role label never grants access administration either: accessOnly passes the gate that d meets.
  const phase = { phase: "mvp" };
  expect((await call("d", "PUT", `/api/e1/projects/${project}/phase`, phase)).statusCode).toBe(403);
  expect(
    (await call("accessOnly", "PUT", `/api/e1/projects/${project}/phase`, phase)).statusCode,
  ).toBe(200);
});

it("B1-06 a revoked then regranted designator or validator never revives a designation or its acceptance", async () => {
  // Revision 1 was recorded by B1-03.
  expect((await designate("e", identities.c.id, 1)).statusCode).toBe(201);
  const built = await call("a", "POST", `${recipe()}/builds`, command(identities.c.id));
  expect(built.statusCode).toBe(201);
  const { build } = GitBuildResponseSchema.parse(built.json());
  const trial = {
    kind: "technical",
    buildId: build.id,
    sha: fix,
    sha256,
    requestRevision: request.revision,
    note: "La fiche s’ouvre.",
  };
  for (const [who, body] of [
    ["a", trial],
    ["c", { ...trial, kind: "accept", note: "La fiche répond au besoin." }],
  ] as const) {
    expect(
      (await call(who, "POST", `/api/e3/projects/${project}/git-builds/${build.id}/preview`))
        .statusCode,
    ).toBe(200);
    expect((await call(who, "POST", `${recipe()}/assessments`, body)).statusCode).toBe(201);
  }
  const mandates = async () => (await correction("c"))?.candidates[0]?.mandatesCurrent;
  expect(await mandates()).toBe(true);
  // The designator's right is revoked and regranted: the pilot basis (currentGrants) stays stale.
  await revoke(project, "e", "project.manage_workflow");
  expect(await mandates()).toBe(false);
  await grant(project, "e", ["project.manage_workflow"]);
  expect(await mandates()).toBe(false);
  expect((await correction("a"))?.designation).toBeNull();
  expect((await call("a", "POST", `${recipe()}/builds`, command(identities.c.id))).statusCode).toBe(
    403,
  );
  // The validator's project access is revoked and regranted: a fresh designation goes stale too.
  expect((await designate("e", identities.c.id, 2)).statusCode).toBe(201);
  expect((await correction("a"))?.designation?.revision).toBe(3);
  await revoke(project, "c", "project.read");
  await grant(project, "c", []);
  expect((await correction("a"))?.designation).toBeNull();
  expect((await call("a", "POST", `${recipe()}/builds`, command(identities.c.id))).statusCode).toBe(
    403,
  );
});

// D41: in a new Git project the creator builds, is the only workflow manager and the only holder of
// the acceptance right. The recipe sends them to grant the manager right, never to a designation
// that would leave nobody able to build.
it("B1-07 a Git project's Can manage creator never designates; another manager unblocks the build", async () => {
  const fresh = await failedGitRequest("Recette d’un créateur gestionnaire", async () => {});
  const url = `/api/e3/projects/${fresh.project}/requests/${fresh.request.id}/git-correction`;
  const read = async (who: Who) => {
    const response = await call(who, "GET", url);
    expect(response.statusCode).toBe(200);
    return GitCorrectionResponseSchema.parse(response.json()).correction;
  };
  const designateIn = (who: Who, validatorId: string) =>
    call(who, "POST", `${url}/designations`, {
      requestKey: randomUUID(),
      validatorId,
      expectedRevision: 0,
    });
  const alone = await read("a");
  expect(alone).toMatchObject({ canBuild: true, canDesignate: false, designees: [] });
  expect(alone?.designationWait).toEqual({
    waitingOn: "manager_grant",
    owner: { id: identities.a.id, name: expect.any(String) },
  });
  expect((await designateIn("a", identities.a.id)).statusCode).toBe(403);
  // b becomes a manager who may also accept: b is named, designates themself, and a builds.
  await grant(fresh.project, "b", ["project.manage_workflow", "project.accept_candidate"]);
  expect((await read("a"))?.designationWait).toEqual({
    waitingOn: "workflow_manager",
    owner: { id: identities.b.id, name: expect.any(String) },
  });
  expect((await designateIn("b", identities.b.id)).statusCode).toBe(201);
  const built = await call("a", "POST", `${url}/builds`, {
    requestKey: randomUUID(),
    parentBuildId: fresh.failed.id,
    expectedSha: fix,
    branch: "correctif",
    requestRevision: fresh.request.revision,
    validatorId: identities.b.id,
  });
  expect(built.statusCode, built.body).toBe(201);
});

// A legacy E5 gallery request annotated by a and reviewed by b.
async function reviewedLegacyRequest(title: string) {
  const p = projects.a;
  const prefix = `/api/e3/projects/${p}`;
  const prepared = await call("a", "POST", `${prefix}/submission-previews`, {
    requestKey: randomUUID(),
    source: {
      kind: "direct",
      target: { kind: "unqualified" },
      title,
      objective: "Vérifier qu’un rôle seul ne décide pas.",
      result: "Seul un droit accordé décide.",
      criteria: ["Sélectionner plusieurs photos"],
      impacts: "",
    },
  });
  expect(prepared.statusCode).toBe(201);
  const { preview } = E3SubmissionPreviewResponseSchema.parse(prepared.json());
  await call("a", "POST", `${prefix}/submission-previews/${preview.id}/confirm`, {
    sha256: preview.sha256,
  });
  const sent = await call("a", "POST", `${prefix}/requests`, {
    requestKey: randomUUID(),
    previewId: preview.id,
    sha256: preview.sha256,
  });
  expect(sent.statusCode).toBe(201);
  const route = `/api/e5/projects/${p}/requests/${E3RequestResponseSchema.parse(sent.json()).request.id}`;
  const state = async (who: Who) =>
    E5ResultResponseSchema.parse((await call(who, "GET", route)).json());
  const evidence = async (who: Who) => {
    const { expectedVersion, fingerprint } = await state(who);
    return { requestKey: randomUUID(), expectedVersion, fingerprint };
  };
  expect(
    (
      await call("a", "POST", `${route}/annotation`, {
        requestKey: randomUUID(),
        expectedVersion: (await state("a")).expectedVersion,
        comment: "Ajouter plusieurs photos.",
        target: "instructions",
      })
    ).statusCode,
  ).toBe(200);
  expect((await call("b", "POST", `${route}/preview`, { build: "candidate" })).statusCode).toBe(
    200,
  );
  const reviewed = await call("b", "POST", `${route}/review`, {
    ...(await evidence("b")),
    status: "passed",
    notes: "Vérification de la galerie.",
  });
  expect(reviewed.statusCode).toBe(200);
  return { route, state, evidence };
}

it("B14-01 the legacy E5 gallery never authorizes a business decision by role label alone", async () => {
  const p = projects.a;
  const { route, state, evidence } = await reviewedLegacyRequest(
    "Galerie héritée sans droit de décision",
  );
  expect((await state("c")).canDecide).toBe(true);
  await revoke(p, "c", "project.accept_candidate");
  try {
    // c keeps the business role label but no longer holds project.accept_candidate.
    expect((await state("c")).canDecide).toBe(false);
    const decided = await call("c", "POST", `${route}/decision`, {
      ...(await evidence("c")),
      outcome: "accepted",
      note: "Décision par simple rôle.",
    });
    expect(decided.statusCode).toBe(403);
  } finally {
    await grant(p, "c", ["project.accept_candidate"]);
  }
});

it("B14-02 a revoked then regranted candidate grant never revives a legacy review or decision", async () => {
  const p = projects.a;
  const { route, state, evidence } = await reviewedLegacyRequest(
    "Galerie héritée liée à la même attribution",
  );
  const decided = await call("c", "POST", `${route}/decision`, {
    ...(await evidence("c")),
    outcome: "accepted",
    note: "La galerie répond au besoin.",
  });
  expect(decided.statusCode).toBe(200);
  expect((await state("c")).decision?.valid).toBe(true);
  await revoke(p, "c", "project.accept_candidate");
  await grant(p, "c", ["project.accept_candidate"]);
  expect((await state("c")).decision?.valid).toBe(false);
  // The review attests to both mandates, so b reviews again under the new decider grant.
  const again = await call("b", "POST", `${route}/review`, {
    ...(await evidence("b")),
    status: "passed",
    notes: "Nouvelle vérification de la galerie.",
  });
  expect(again.statusCode).toBe(200);
  expect((await state("b")).proof).not.toBeNull();
  await revoke(p, "b", "project.review_candidate");
  await grant(p, "b", ["project.review_candidate"]);
  expect((await state("b")).proof).toBeNull();
});

// CLR-B3 (COLLAB05): acceptance and pilot eligibility bind the exact build, not its Git SHA.
it("B3-01 a same-SHA rebuild and a tested-build, designation or criteria change each void only the affected acceptance", async () => {
  // B1-06 left designation revision 3 stale.
  expect((await designate("e", identities.c.id, 3)).statusCode).toBe(201);
  const build = async () => {
    const built = await call("a", "POST", `${recipe()}/builds`, command(identities.c.id));
    expect(built.statusCode).toBe(201);
    return GitBuildResponseSchema.parse(built.json()).build;
  };
  const trial = (id: string) => ({
    kind: "technical",
    buildId: id,
    sha: fix,
    sha256,
    requestRevision: request.revision,
    note: "La fiche s’ouvre.",
  });
  const acceptance = (id: string) => ({
    ...trial(id),
    kind: "accept",
    note: "La fiche répond au besoin.",
  });
  const assess = (who: Who, body: object) => call(who, "POST", `${recipe()}/assessments`, body);
  const tried = async (id: string) => {
    for (const who of ["a", "c"] as const)
      expect(
        (await call(who, "POST", `/api/e3/projects/${project}/git-builds/${id}/preview`))
          .statusCode,
      ).toBe(200);
    expect((await assess("a", trial(id))).statusCode).toBe(201);
  };
  const stale = async (response: Awaited<ReturnType<typeof call>>, code: string) => {
    expect(response.statusCode).toBe(409);
    expect(response.json().error.code).toBe(code);
  };
  const proposals = `/api/e3/projects/${project}/pilot/proposals`;
  const propose = (id: string) =>
    call("b", "POST", proposals, {
      id: randomUUID(),
      environmentId: randomUUID(),
      expectedOperationId: null,
      kind: "deploy",
      buildId: id,
      sha: fix,
      sha256,
    });
  const x1 = await build();
  await tried(x1.id);
  expect((await assess("c", acceptance(x1.id))).statusCode).toBe(201);
  // An unrelated grant to another member keeps the acceptance current.
  await grant(project, "b", ["project.propose_pilot"]);
  try {
    expect((await correction("c"))?.candidates[0]).toMatchObject({
      id: x1.id,
      mandatesCurrent: true,
      acceptance: { note: "La fiche répond au besoin." },
    });
    // X1 passes the release check and meets the branch tip check.
    await stale(await propose(x1.id), "PILOT_BRANCH");

    // A rebuild of the same SHA yields the same digest but a new subject without acceptance.
    const x2 = await build();
    expect(x2).toMatchObject({ sha: x1.sha, sha256: x1.sha256 });
    expect(x2.id).not.toBe(x1.id);
    const [fresh, accepted] = (await correction("a"))?.candidates ?? [];
    expect(fresh).toMatchObject({
      id: x2.id,
      current: true,
      acceptance: null,
      action: "technical",
    });
    expect(accepted).toMatchObject({
      id: x1.id,
      current: false,
      mandatesCurrent: false,
      validator: { id: identities.c.id },
      acceptance: { note: "La fiche répond au besoin." },
    });
    await stale(await propose(x1.id), "PILOT_STALE");
    await stale(await assess("c", acceptance(x1.id)), "GIT_RECIPE_STALE");

    // The tested build changes while its acceptance arrives.
    await tried(x2.id);
    const x3 = await build();
    await stale(await assess("c", acceptance(x2.id)), "GIT_RECIPE_STALE");
    expect((await correction("c"))?.candidates[1]).toMatchObject({
      id: x2.id,
      technical: { note: "La fiche s’ouvre." },
      acceptance: null,
    });

    // The validator designation changes while the acceptance arrives.
    await tried(x3.id);
    expect((await designate("e", identities.c.id, 4)).statusCode).toBe(201);
    await stale(await assess("c", acceptance(x3.id)), "GIT_RECIPE_STALE");

    // The criteria change while the acceptance of the current build arrives.
    const x4 = await build();
    await tried(x4.id);
    const detail = `/api/e3/projects/${project}/requests/${request.id}`;
    const current = E3RequestResponseSchema.parse((await call("a", "GET", detail)).json()).request;
    const revised = await call("a", "PUT", `${detail}/revision`, {
      requestKey: randomUUID(),
      expectedVersion: current.version,
      title: "Réparer la fiche",
      objective: "Corriger la génération de la fiche",
      result: "Une fiche lisible",
      criteria: ["La fiche s’ouvre", "La fiche se lit au clavier"],
      impacts: "",
    });
    expect(revised.statusCode).toBe(200);
    await stale(await assess("c", acceptance(x4.id)), "GIT_RECIPE_STALE");
    const after = await correction("c");
    expect(after?.requestRevision).toBe(request.revision + 1);
    expect(
      after?.candidates.map(({ id, current, acceptance }) => [id, current, acceptance]),
    ).toEqual([
      [x4.id, false, null],
      [x3.id, false, null],
      [x2.id, false, null],
      [x1.id, false, { at: expect.any(String), note: "La fiche répond au besoin." }],
      ...(after?.candidates.slice(4).map(({ id, acceptance }) => [id, false, acceptance]) ?? []),
    ]);
  } finally {
    await revoke(project, "b", "project.propose_pilot");
  }
});

// COLLAB02 (CLR-B15): d leaves the Git project P and holds every right in a second Git project Q
// and the idea rights in a second idea project, so each gate there passes and only the
// project-scoped lookup can refuse P's Git and idea resources.
const content = {
  audience: "Visiteurs",
  objective: "Afficher un horaire",
  result: "Un horaire lisible",
  criteria: ["L’horaire apparaît"],
};
async function ideaProject(name: string) {
  const created = await call("a", "POST", "/api/e3/idea/projects", {
    organizationId,
    name,
    requestKey: randomUUID(),
    content,
  });
  expect(created.statusCode).toBe(201);
  const id = ProjectResponseSchema.parse(created.json()).project.id;
  await narrowCreator(id);
  const base = `/api/e3/projects/${id}`;
  const prepared = await call("a", "POST", `${base}/submission-previews`, {
    requestKey: randomUUID(),
    source: ideaSubmissionSource(name, content),
  });
  expect(prepared.statusCode).toBe(201);
  const { preview } = E3SubmissionPreviewResponseSchema.parse(prepared.json());
  await call("a", "POST", `${base}/submission-previews/${preview.id}/confirm`, {
    sha256: preview.sha256,
  });
  const sent = await call("a", "POST", `${base}/requests`, {
    requestKey: randomUUID(),
    previewId: preview.id,
    sha256: preview.sha256,
    ideaRevision: 1,
  });
  expect(sent.statusCode).toBe(201);
  const first = E3RequestResponseSchema.parse(sent.json()).request;
  return { id, first, path: `${base}/requests/${first.id}/idea-development` };
}

it("COLLAB02-01 an outsider with every right in Q reaches no Git build, correction or idea bundle of P", async () => {
  vi.mocked(buildGitCandidate).mockResolvedValue({ status: "ready", html });
  await pool.query("DELETE FROM project_memberships WHERE project_id=$1 AND user_id=$2", [
    project,
    identities.d.id,
  ]);
  const sibling = await call("a", "POST", "/api/e3/git/projects", {
    organizationId,
    name: "Recette du cloisonnement Git",
    requestKey: randomUUID(),
    repository: origin.repository,
    branch: origin.branch,
    expectedSha: origin.sha,
    content: { audience: "", objective: "Cloisonner les projets", result: "", criteria: [] },
  });
  expect(sibling.statusCode).toBe(201);
  const q = ProjectResponseSchema.parse(sibling.json()).project.id;
  await narrowCreator(q);
  await grant(
    q,
    "d",
    [
      "project.submit_requests",
      "project.manage_workflow",
      "project.manage_access",
      "project.build_candidate",
      "project.accept_candidate",
      "project.review_candidate",
    ],
    allRoles,
  );

  const {
    id: idea,
    first,
    path: ideaPath,
  } = await ideaProject("Recette du cloisonnement d’une idée");
  await grant(idea, "b", ["project.submit_requests"]);
  // The idea Q: d may approve (manage access) and build (submit requests) there.
  const ideaQ = await ideaProject("Recette du cloisonnement d’une autre idée");
  await grant(ideaQ.id, "d", ["project.manage_access", "project.submit_requests"]);
  const authorized = await call("a", "POST", `${ideaPath}/authorize`, {
    expectedVersion: first.version,
    builderId: identities.b.id,
  });
  expect(authorized.statusCode).toBe(200);
  const built = await call("b", "POST", `${ideaPath}/builds`, {
    requestKey: randomUUID(),
    expectedVersion: first.version,
    html: "<main>Horaire du jeudi</main>",
  });
  expect(built.statusCode).toBe(201);
  const ideaBuild = GitBuildResponseSchema.parse(built.json()).build;
  const candidate = (await correction("a"))?.candidates[0];
  expect(candidate?.status).toBe("ready");

  // Git resources go through the Git Q, idea resources through the idea Q.
  const owner = (url: string) => /\/projects\/([0-9a-f-]{36})\//.exec(url)?.[1];
  const swap = (url: string) =>
    url.replace(`/projects/${owner(url)}/`, `/projects/${owner(url) === idea ? ideaQ.id : q}/`);
  const refused = async (method: string, url: string, body?: object) => {
    for (const target of [url, swap(url)]) {
      const response = await call("d", method, target, body);
      expect(response.statusCode, `SUBST-02 ${method} ${target}`).toBe(404);
      expect(response.json()).toMatchObject({ error: { code: "NOT_FOUND" } });
      expect(response.body).not.toContain(owner(url));
    }
  };
  const builds = `/api/e3/projects/${project}/git-builds`;
  for (const [who, url] of [
    ["a", `${builds}/${candidate?.id}/preview`],
    ["a", `${recipe()}/branches`],
    ["a", ideaPath],
    ["a", `${ideaPath}/base.bundle`],
    ["a", `${ideaPath}/builds/${ideaBuild.id}/preview`],
    ["a", `${ideaPath}/builds/${ideaBuild.id}/source.bundle`],
  ] as const) {
    expect((await call(who, "GET", url)).statusCode, `SUBST-00 control ${url}`).toBe(200);
    await refused("GET", url);
  }
  // Q's own views answer, without P's builds or correction.
  const own = await call("d", "GET", swap(builds));
  expect(own.statusCode).toBe(200);
  expect(own.body).not.toContain(failed.id);
  expect((await call("d", "GET", builds)).statusCode).toBe(404);
  const qCorrection = await call("d", "GET", swap(recipe()));
  expect(qCorrection.statusCode).toBe(200);
  expect(qCorrection.json()).toEqual({ correction: null });
  expect((await call("d", "GET", recipe())).statusCode).toBe(404);
  await refused("POST", `${recipe()}/builds`, command(identities.d.id));
  await refused("POST", `${recipe()}/assessments`, {
    kind: "technical",
    buildId: candidate?.id,
    sha: fix,
    sha256,
    requestRevision: request.revision,
    note: "Essai étranger.",
  });
  await refused("POST", `${ideaPath}/authorize`, {
    expectedVersion: first.version,
    builderId: identities.d.id,
  });
  await refused("POST", `${ideaPath}/builds`, {
    requestKey: randomUUID(),
    expectedVersion: first.version,
    html: "<main>Autre</main>",
  });
  // Q's own idea request cannot reach P's build either.
  expect((await call("d", "GET", ideaQ.path)).statusCode).toBe(200);
  for (const artifact of ["preview", "source.bundle"]) {
    const response = await call("d", "GET", `${ideaQ.path}/builds/${ideaBuild.id}/${artifact}`);
    expect(response.statusCode, `SUBST-02 Q's own idea request read P's build ${artifact}`).toBe(
      404,
    );
    expect(response.body).not.toContain(idea);
  }
  const unchanged = await call("a", "GET", ideaPath);
  expect(unchanged.json()).toMatchObject({ builds: [{ id: ideaBuild.id }] });
});
it("L6-R1 a lost snapshot blocks idea development, and a revision restores the packet (CLR-B11 c)", async () => {
  const { id, first, path: ideaPath } = await ideaProject("Recette d’une idée au contenu perdu");
  await grant(id, "b", ["project.submit_requests"]);
  // The detail view is refused, so the commands below show the redacted request instead.
  await grant(id, "a", ["project.manage_workflow"]);
  const before = await call("a", "GET", ideaPath);
  expect(before.json()).toMatchObject({ eligible: true, canAuthorize: true });
  const authorized = await call("a", "POST", `${ideaPath}/authorize`, {
    expectedVersion: first.version,
    builderId: identities.b.id,
  });
  expect(authorized.statusCode).toBe(200);
  const { file_id: fileId } = (
    await pool.query(
      "SELECT file_id FROM workflow_request_revisions WHERE request_id=$1 AND revision=1",
      [first.id],
    )
  ).rows[0];
  writeFileSync(path.join(context.artifactRoot, "blobs", fileId), "INSTANTANÉ PERDU");
  const requestPath = `/api/e3/projects/${id}/requests/${first.id}`;
  // L6-RES-UI: the detail stays readable as the redacted recovery view.
  const redacted = await call("a", "GET", requestPath);
  expect(redacted.statusCode).toBe(200);
  expect(E3RequestResponseSchema.parse(redacted.json()).request).toMatchObject({
    packetAvailable: false,
    packet: null,
  });
  for (const [method, url, body] of [
    ["GET", `${requestPath}/revisions/1`, undefined],
    ["POST", `${requestPath}/export`, { expectedRevision: 1 }],
  ] as const) {
    const refused = await call("a", method, url, body);
    expect(refused.statusCode, `LOST-01 ${method} ${url}`).toBe(409);
    expect(refused.json()).toMatchObject({ error: { code: "CONTENT_UNAVAILABLE" } });
  }
  const after = await call("a", "GET", ideaPath);
  expect(after.statusCode).toBe(200);
  expect(after.json(), "L6-R1 a lost snapshot kept idea development eligible").toMatchObject({
    eligible: false,
    canAuthorize: false,
    canBuild: false,
    approval: { current: false },
  });
  const reauthorized = await call("a", "POST", `${ideaPath}/authorize`, {
    expectedVersion: first.version,
    builderId: identities.b.id,
  });
  expect(reauthorized.statusCode, "L6-R1 a lost snapshot was authorized").toBe(422);
  expect(reauthorized.json()).toMatchObject({ error: { code: "DECISION_REQUIRED" } });
  const built = await call("b", "POST", `${ideaPath}/builds`, {
    requestKey: randomUUID(),
    expectedVersion: first.version,
    html: "<main>Horaire perdu</main>",
  });
  expect(built.statusCode, "L6-R1 a lost snapshot was built").toBe(422);
  expect(built.json()).toMatchObject({ error: { code: "DECISION_REQUIRED" } });

  let view = first;
  async function change(route: string, fields: object) {
    const response = await call("a", "PUT", `${requestPath}/${route}`, {
      requestKey: randomUUID(),
      expectedVersion: view.version,
      ...fields,
    });
    expect(response.statusCode, `LOST-02 ${route}`).toBe(200);
    view = E3RequestResponseSchema.parse(response.json()).request;
    return view;
  }
  const planned = await change("plan", {
    plan: {
      format: "e3-plan-v1",
      tasks: [
        {
          key: "lost",
          title: "lost",
          deliverable: "A result",
          criteria: ["Done"],
          dependencies: [],
        },
      ],
    },
  });
  expect(planned).toMatchObject({ packetAvailable: false, packet: null });
  expect(planned.taskEligibility.every((t) => t.blockedReasons.includes("CONTEXT_STALE"))).toBe(
    true,
  );
  const revised = await change("revision", {
    title: "Idée sans instantané perdu",
    objective: content.objective,
    result: content.result,
    criteria: content.criteria,
    impacts: "",
  });
  expect(revised).toMatchObject({ revision: 2, packetAvailable: true });
  expect(
    (await call("a", "GET", requestPath)).statusCode,
    "LOST-03 the revision kept the loss",
  ).toBe(200);
});
it("SLOT-IDEA-01 an uncertain run in another project holding the slot never blocks an idea build", async () => {
  const { id, first, path: ideaPath } = await ideaProject("Recette d’une idée planifiée");
  const holder = await ideaProject("Recette d’une idée qui retient l’emplacement");
  await grant(id, "a", ["project.manage_workflow"]);
  await grant(id, "b", ["project.submit_requests"]);
  await grant(id, "c", ["project.review_plans"]);
  await grant(holder.id, "a", ["project.manage_workflow"]);
  // D16: e, a manager who does not write the plans, sets their rules.
  for (const project of [id, holder.id]) await grant(project, "e", ["project.manage_workflow"]);
  const task = { key: "page", title: "Page", deliverable: "Une page", criteria: ["Lisible"] };
  async function plan(project: string, start: typeof first, rule = true, budget = false) {
    let view = start;
    const change = async (who: Who, method: string, part: string, fields: object) => {
      const response = await call(
        who,
        method,
        `/api/e3/projects/${project}/requests/${view.id}/${part}`,
        { requestKey: randomUUID(), expectedVersion: view.version, ...fields },
      );
      expect(response.statusCode, `SLOT-IDEA-00 ${part}`).toBeLessThan(300);
      view = E3RequestResponseSchema.parse(response.json()).request;
    };
    await change("a", "PUT", "triage", { channel: "application", risk: "low", priority: 3 });
    if (rule)
      await change("e", "PUT", "decision-rule", {
        rule: {
          mode: "named",
          reviewerIds: [identities.c.id],
          businessReviewerIds: [],
          technicalReviewerIds: [],
          independent: true,
        },
      });
    await change("a", "PUT", "plan", {
      plan: budget
        ? {
            format: "e3-plan-v1",
            budgetEur: 2,
            tasks: [{ ...task, maxCostEur: 1, dependencies: [] }],
          }
        : { format: "e3-plan-v1", tasks: [{ ...task, dependencies: [] }] },
    });
    if (!rule) return view;
    await change("c", "POST", "decisions", {
      basisHash: view.approvalBasisHash,
      choice: "approve",
      comment: "Accord",
    });
    return view;
  }
  const reasons = async (project: string, request: string) => {
    const detail = await app.inject({
      method: "GET",
      url: `/api/e3/projects/${project}/requests/${request}`,
      headers: { ...headers, cookie: cookies.a, "x-crewmunk-project-representation": "3" },
    });
    return E3RequestResponseSchema.parse(detail.json()).request.taskEligibility[0]?.blockedReasons;
  };
  // SLOT-IDEA-02/03: a shared cap smaller than the task, then frozen, refuses run admission only.
  const capped = await ideaProject("Recette d’une idée sous plafond partagé");
  await grant(capped.id, "a", ["project.manage_workflow"]);
  await grant(capped.id, "c", ["project.review_plans"]);
  await grant(capped.id, "e", ["project.manage_workflow"]);
  const caps = [randomUUID(), randomUUID(), randomUUID()];
  const binding = randomUUID();
  const breach = randomUUID();
  // An organization cap makes every unbound project of the fixture organization refuse admission
  // with COST_UNKNOWN; the provisioning and run triggers keep bindings and bound runs, so the
  // seeds below bypass them.
  async function replica(statements: [string, unknown[]][]) {
    const seed = await pool.connect();
    try {
      await seed.query("BEGIN");
      await seed.query("SET LOCAL session_replication_role=replica");
      for (const [sql, values] of statements) await seed.query(sql, values);
      await seed.query("COMMIT");
    } catch (error) {
      await seed.query("ROLLBACK");
      throw error;
    } finally {
      seed.release();
    }
  }
  async function dropCap() {
    await replica([
      ["DELETE FROM workflow_runs WHERE id=$1", [breach]],
      ["DELETE FROM workflow_budget_bindings WHERE id=$1", [binding]],
      ["DELETE FROM workflow_budget_caps WHERE id=ANY($1::uuid[])", [caps]],
    ]);
  }
  await setExecutionDrain(pool, true);
  try {
    await pool.query(
      `INSERT INTO workflow_budget_caps(id,scope,scope_id,limit_micros)
       VALUES ($1,'organization',$2,500000),($3,'project',$4,500000),($5,'account',gen_random_uuid(),500000)`,
      [caps[0], organizationId, caps[1], capped.id, caps[2]],
    );
    await pool.query(
      `INSERT INTO workflow_budget_bindings(id,project_id,organization_cap_id,project_cap_id,account_cap_id)
       VALUES ($1,$2,$3,$4,$5)`,
      [binding, capped.id, ...caps],
    );
  } finally {
    await setExecutionDrain(pool, false);
  }
  try {
    const cappedRequest = await plan(capped.id, capped.first, true, true);
    expect(
      await reasons(capped.id, cappedRequest.id),
      "SLOT-IDEA-00 the seeded cap is not exhausted",
    ).toContain("SHARED_BUDGET_EXHAUSTED");
    expect(
      (await call("a", "GET", capped.path)).json(),
      "SLOT-IDEA-02 a full shared cap blocked idea development",
    ).toMatchObject({ eligible: true, canAuthorize: true });
    // SLOT-IDEA-03: an open breach of a run bound to the cap freezes it (SHARED_BUDGET_FROZEN),
    // which refuses run admission only. The run sits on a task outside the plan.
    await replica([
      [
        `INSERT INTO workflow_runs(id,request_id,plan_revision,task_key,actor_id,admitted_session_id,
           request_key,fingerprint,basis_hash,state,reason,started_at,finished_at,lease_generation,
           budget_binding_id,budget_reserved_cents,budget_review_required)
         VALUES($1,$2,$3,'gel',$4,'synthetic',gen_random_uuid(),$5,$5,'uncertain','RECOVERY_REQUIRED',
           clock_timestamp(),clock_timestamp(),2,$6,10,true)`,
        [
          breach,
          cappedRequest.id,
          cappedRequest.plan?.revision,
          identities.a.id,
          "e".repeat(64),
          binding,
        ],
      ],
    ]);
    expect(
      await reasons(capped.id, cappedRequest.id),
      "SLOT-IDEA-00 the seeded breach does not freeze the cap",
    ).toContain("SHARED_BUDGET_FROZEN");
    expect(
      (await call("a", "GET", capped.path)).json(),
      "SLOT-IDEA-03 a frozen shared cap blocked idea development",
    ).toMatchObject({ eligible: true, canAuthorize: true });
  } finally {
    await dropCap();
  }
  const approved = await plan(id, first);
  const held = await plan(holder.id, holder.first, false);
  const run = randomUUID();
  const hash = "d".repeat(64);
  // An unresolved run of the other project keeps the only execution slot (CRV-19).
  await pool.query(
    `INSERT INTO workflow_runs(id,request_id,plan_revision,task_key,actor_id,admitted_session_id,
       request_key,fingerprint,basis_hash)
     VALUES($1,$2,$3,'page',$4,'synthetic',gen_random_uuid(),$5,$5)`,
    [run, held.id, held.plan?.revision, identities.a.id, hash],
  );
  await pool.query(
    `UPDATE workflow_runs SET state='running',started_at=clock_timestamp(),lease_owner=gen_random_uuid(),
       lease_until=clock_timestamp()+interval '1 minute',lease_generation=1 WHERE id=$1`,
    [run],
  );
  await pool.query(
    `INSERT INTO workflow_reservations(resource,run_id,lease_generation,lease_owner,lease_until)
     SELECT 'local-simulation',id,lease_generation,lease_owner,lease_until FROM workflow_runs WHERE id=$1`,
    [run],
  );
  await pool.query(
    `UPDATE workflow_runs SET state='uncertain',reason='RECOVERY_REQUIRED',finished_at=clock_timestamp(),
       lease_owner=NULL,lease_until=NULL,lease_generation=2 WHERE id=$1`,
    [run],
  );
  try {
    expect(await reasons(id, first.id), "SLOT-IDEA-00 the seeded slot is not held").toContain(
      "EXECUTION_SLOT_HELD",
    );
    const before = await call("a", "GET", ideaPath);
    expect(
      before.json(),
      "SLOT-IDEA-01 another project's held slot blocked idea development",
    ).toMatchObject({
      eligible: true,
      canAuthorize: true,
    });
    const authorized = await call("a", "POST", `${ideaPath}/authorize`, {
      expectedVersion: approved.version,
      builderId: identities.b.id,
    });
    expect(authorized.statusCode, "SLOT-IDEA-01 authorization refused").toBe(200);
    const built = await call("b", "POST", `${ideaPath}/builds`, {
      requestKey: randomUUID(),
      expectedVersion: approved.version,
      html: "<main>Horaire planifié</main>",
    });
    expect(built.statusCode, "SLOT-IDEA-01 the builder was refused").toBe(201);
  } finally {
    await pool.query("DELETE FROM workflow_reservations WHERE run_id=$1", [run]);
  }
});
