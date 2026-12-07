import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import {
  CapabilityGrantsResponseSchema,
  CreateInvitationResponseSchema,
  E3AdmitResponseSchema,
  type E3Channel,
  E3ConfigResponseSchema,
  E3ErrorResponseSchema,
  E3Limits,
  E3RequestResponseSchema,
  E3RequestsResponseSchema,
  E3RolesResponseSchema,
  E3RunResponseSchema,
  E3SubmissionPreviewResponseSchema,
  type E3TaskBoardResponse,
  E5ResultResponseSchema,
  E6ArchitectureRegistryResponseSchema,
  E6DocumentResponseSchema,
  E6DocumentRevisionResponseSchema,
  E6RegistryResponseSchema,
  IdeaBriefResponseSchema,
  ProjectAccessAuditResponseSchema,
  ProjectResponseSchema,
  ProjectsResponseSchema,
  WorkflowProofRepresentation,
  ideaSubmissionSource,
} from "@crewmunk/contracts";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { buildApp } from "../../apps/api/dist/app.js";
import { setExecutionDrain } from "../../apps/api/dist/execution-maintenance.js";
import { prepareLocalGallery } from "../../apps/api/dist/local-gallery/routes.js";
import { createGitHubReader } from "../../apps/api/dist/workflow/git-reader.js";
import { deterministicExecutor } from "../../apps/api/dist/workflow/worker.js";
import { createDatabase } from "../../packages/db/dist/index.js";
import { availablePort } from "../e2/run.mjs";
import { asRuleManager } from "../e6/rule-manager.mjs";
import { readE3Context } from "./context.mjs";
import { holdExecutionSlot } from "./held-slot.mjs";
import { compileImportedWeb } from "./par03-build-native.mjs";
const context = readE3Context(process.env.CREWMUNK_E3_CONTEXT_PATH);
const fixture = JSON.parse(readFileSync(context.fixturePath, "utf8"));
const sampleRepo = "recette/depot-interne";
const repoId = "13579";
const sampleRef = "recette/mobile";
const testTokenEnv = "CREWMUNK_GITHUB_TOKEN_RECETTE_PAR03";
const githubTransport = vi.fn<typeof fetch>();
const gitReader = createGitHubReader(
  JSON.stringify({
    [fixture.organizationId]: [
      {
        repository: sampleRepo,
        tokenEnv: testTokenEnv,
        repositoryId: repoId,
        readers: [fixture.identities.a.id, fixture.identities.b.id],
      },
    ],
  }),
  githubTransport,
);
let heldGuide: { release: Promise<void>; costCents?: number; startedRunId?: string } | undefined;
const executor: typeof deterministicExecutor = {
  ...deterministicExecutor,
  async run(input, signal) {
    const hold = input.task.key === "guide" ? heldGuide : undefined;
    if (hold) {
      hold.startedRunId = input.runId;
      await hold.release;
      const result = await deterministicExecutor.run(input, signal);
      return { text: result.text, costCents: hold.costCents };
    }
    return deterministicExecutor.run(input, signal);
  },
};
const app = Reflect.apply(buildApp, null, [
  context,
  { artifactRoot: path.join(context.artifactRoot, "e2"), simulationOnly: true },
  { ...context, simulationOnly: true, gitReader, executor },
  await prepareLocalGallery({
    directory: path.resolve("quality/e5/gallery"),
    correctedDirectory: path.resolve("quality/e6/gallery"),
    fixturePath: context.fixturePath,
    port: await availablePort(),
  }),
]);
let apiOrigin: string;
beforeAll(async () => {
  apiOrigin = await app.listen({ host: "127.0.0.1", port: 0 });
});
afterAll(() => app.close());
// D16: c, lent project.manage_workflow for one command, sets a plan's rule.
async function asRuleManagerC<T>(command: () => Promise<T>) {
  const { pool } = createDatabase(context.databaseUrl);
  try {
    return await asRuleManager(pool, fixture.projects.a, fixture.identities.c.id, command);
  } finally {
    await pool.end();
  }
}
async function login(who: string) {
  const person = fixture.identities[who];
  const r = await fetch(`${apiOrigin}/api/e1/login`, {
    method: "POST",
    headers: {
      origin: context.webOrigin,
      "x-crewmunk-csrf": "1",
      "content-type": "application/json",
    },
    body: JSON.stringify({ email: person.email, password: person.password }),
  });
  expect(r.status).toBe(200);
  return r.headers
    .getSetCookie()
    .map((s) => s.split(";", 1)[0])
    .join("; ");
}
it("E3 configuration refuses an anonymous HTTP request", async () => {
  const r = await fetch(`${apiOrigin}/api/e3/projects/${fixture.projects.a}/config`);
  expect(r.status).toBe(401);
});
const modernRepresentation = { "x-crewmunk-project-representation": "2" };

const call = (cookie: string, method: string, pathname: string, body?: unknown) =>
  fetch(apiOrigin + pathname, {
    method,
    headers: {
      cookie,
      origin: context.webOrigin,
      "x-crewmunk-csrf": "1",
      "content-type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

it("PAR01 : création autorisée et rejouable, cadrage protégé des écritures concurrentes", async () => {
  const [creator, colleague] = await Promise.all([login("a"), login("b")]);
  const createPath = "/api/e3/idea/projects";
  const content = { audience: "", objective: "Réserver sur mobile", result: "", criteria: [] };
  const creation = {
    organizationId: fixture.organizationId,
    name: "Réservation PAR01",
    requestKey: randomUUID(),
    content,
  };
  const denied = await call(colleague, "POST", createPath, creation);
  expect([403, 404]).toContain(denied.status);
  const created = await Promise.all([
    call(creator, "POST", createPath, creation),
    call(creator, "POST", createPath, creation),
  ]);
  expect(created.map((r) => r.status).sort()).toEqual([200, 201]);
  const first = ProjectResponseSchema.parse(await created[0].json());
  const replay = ProjectResponseSchema.parse(await created[1].json());
  expect(replay.project.id).toBe(first.project.id);
  expect(
    (await call(creator, "POST", createPath, { ...creation, name: "Une autre idée" })).status,
  ).toBe(409);
  const path = `/api/e3/projects/${first.project.id}/idea`;
  expect((await call(colleague, "GET", path)).status).toBe(404);
  const change = {
    expectedRevision: 1,
    content: {
      ...content,
      audience: "Clients",
      result: "Choisir un créneau",
      criteria: ["Le créneau retenu est confirmé"],
    },
  };
  const concurrent = await Promise.all([
    call(creator, "PUT", path, change),
    call(creator, "PUT", path, {
      ...change,
      content: { ...change.content, result: "Afficher un créneau" },
    }),
  ]);
  expect(concurrent.map((r) => r.status).sort()).toEqual([200, 409]);
  expect(await (await call(creator, "GET", path)).json()).toMatchObject({
    brief: { revision: 2, firstRequestId: null },
  });
});

it("isole le réglage des tests par projet et sérialise les modifications autorisées", async () => {
  const [manager, reader, outsider] = await Promise.all([login("a"), login("e"), login("d")]);
  const endpoint = (project: string) => `/api/e1/projects/${project}/test-settings`;
  const target = endpoint(fixture.projects.a);
  const read = (cookie: string, project = fixture.projects.a) =>
    fetch(apiOrigin + endpoint(project), { headers: { cookie } });
  const write = (
    cookie: string,
    mode: string,
    expectedRevision: number,
    origin = context.webOrigin,
  ) =>
    fetch(apiOrigin + target, {
      method: "PUT",
      headers: { cookie, origin, "x-crewmunk-csrf": "1", "content-type": "application/json" },
      body: JSON.stringify({ mode, expectedRevision }),
    });
  expect((await fetch(apiOrigin + target)).status).toBe(401);
  expect((await read(outsider)).status).toBe(404);
  const initial = await read(manager);
  expect(initial.headers.get("cache-control")).toBe("no-store");
  expect(await initial.json()).toEqual({ mode: "propose", revision: 1, canManage: true });
  expect(await (await read(reader)).json()).toEqual({
    mode: "propose",
    revision: 1,
    canManage: false,
  });
  expect((await write(reader, "auto_within_budget", 1)).status).toBe(403);
  expect((await write(manager, "auto_within_budget", 1, "https://example.invalid")).status).toBe(
    403,
  );
  expect((await write(manager, "invalid", 1)).status).toBe(400);
  const concurrent = await Promise.all([
    write(manager, "auto_within_budget", 1),
    write(manager, "auto_within_budget", 1),
  ]);
  expect(concurrent.map((r) => r.status).sort()).toEqual([200, 409]);
  const conflict = concurrent.find((r) => r.status === 409);
  expect(conflict).toBeDefined();
  expect((await conflict?.json())?.error.code).toBe("REVISION_CONFLICT");
  const selected = { mode: "auto_within_budget", revision: 2, canManage: true };
  expect(await (await write(manager, "auto_within_budget", 2)).json()).toEqual(selected);
  expect(await (await read(outsider, fixture.projects.b)).json()).toEqual({
    mode: "propose",
    revision: 1,
    canManage: false,
  });
  const restarted = buildApp(context);
  const { pool } = createDatabase(context.databaseUrl);
  try {
    const result = await restarted.inject({
      method: "GET",
      url: target,
      headers: { cookie: manager },
    });
    expect(result.statusCode).toBe(200);
    expect(result.json()).toEqual(selected);
    expect(await (await write(manager, "propose", 2)).json()).toEqual({
      mode: "propose",
      revision: 3,
      canManage: true,
    });
    const history = await pool.query(
      "SELECT revision,mode,actor_user_id,created_at FROM project_test_setting_revisions WHERE project_id=$1 ORDER BY revision",
      [fixture.projects.a],
    );
    expect(history.rows).toEqual([
      {
        revision: 2,
        mode: "auto_within_budget",
        actor_user_id: fixture.identities.a.id,
        created_at: expect.any(Date),
      },
      {
        revision: 3,
        mode: "propose",
        actor_user_id: fixture.identities.a.id,
        created_at: expect.any(Date),
      },
    ]);
  } finally {
    await restarted.close();
    await pool.end();
  }
});

it("E8.5 : même accès E1/E3 et capacités décodables dans les deux représentations", async () => {
  const projectId = fixture.projects.a;
  const cookie = await login("b");
  const e1 = "/api/e1/projects";
  const e3 = `/api/e3/projects/${projectId}`;
  const capability = "project.review_candidate";
  async function read(endpoint: string, current: boolean) {
    const r = await fetch(apiOrigin + endpoint, {
      headers: { cookie, ...(current && modernRepresentation) },
    });
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    return r.json();
  }
  for (const current of [false, true]) {
    const projects = ProjectsResponseSchema.parse(await read(e1, current)).projects;
    const { project } = ProjectResponseSchema.parse(await read(`${e1}/${projectId}`, current));
    const { capabilities } = E3ConfigResponseSchema.parse(await read(`${e3}/config`, current));
    const { assignments } = E3RolesResponseSchema.parse(await read(`${e3}/roles`, current));
    const assignment = assignments.find(({ user }) => user.id === fixture.identities.b.id);
    expect(projects.find(({ id }) => id === projectId)).toEqual(project);
    expect(project.capabilities).toContain("project.read");
    expect(project.capabilities.includes(capability)).toBe(current);
    expect(capabilities.current).toEqual(project.capabilities);
    expect(capabilities.vocabulary.includes(capability)).toBe(current);
    expect(capabilities.vocabulary.includes("project.accept_candidate")).toBe(current);
    expect(assignment?.capabilities).toEqual(project.capabilities);
    expect(
      (
        await fetch(`${apiOrigin}${e1}/${projectId}/members`, {
          headers: { cookie, ...(current && modernRepresentation) },
        })
      ).status,
    ).toBe(403);
  }
});

it("workflow manager without manage_access can list all current members including no-role readers", async () => {
  const cookie = await login("a");
  const base = `${apiOrigin}/api/e3/projects/${fixture.projects.a}`;
  const config = await fetch(`${base}/config`, { headers: { cookie } });
  expect(config.status).toBe(200);
  const parsed = E3ConfigResponseSchema.parse(await config.json());
  expect(parsed.capabilities.current.includes("project.manage_access")).toBe(false);
  const response = await fetch(`${base}/roles`, { headers: { cookie } });
  expect(response.status).toBe(200);
  const { assignments } = E3RolesResponseSchema.parse(await response.json());
  expect(assignments.length).toBe(5);
  const reader = assignments.find((x) => x.user.id === fixture.identities.e.id);
  expect(reader?.roles).toEqual([]);
  expect(reader?.capabilities).toEqual(["project.read"]);
});
it("ROLE04/06 galerie : configure, vérifie et invalide un mandat séparé des rôles", async () => {
  const project = fixture.projects.a;
  const [a, b, c, e, outside] = await Promise.all([
    login("a"),
    login("b"),
    login("c"),
    login("e"),
    login("d"),
  ]);
  const reviewer = fixture.identities.b.id;
  const decider = fixture.identities.c.id;
  const replacement = fixture.identities.e.id;
  const call = (cookie: string, method: string, endpoint: string, body?: object, current = true) =>
    fetch(apiOrigin + endpoint, {
      method,
      headers: {
        cookie,
        origin: context.webOrigin,
        "x-crewmunk-csrf": "1",
        ...(current && modernRepresentation),
        ...(body && { "content-type": "application/json" }),
      },
      ...(body && { body: JSON.stringify(body) }),
    });
  const requests = `/api/e3/projects/${project}`;
  const prepared = await call(a, "POST", `${requests}/submission-previews`, {
    requestKey: randomUUID(),
    source: {
      kind: "direct",
      target: { kind: "unqualified" },
      title: "Changement d’écran et mandat de vérification",
      objective: "Vérifier qui peut valider la sélection.",
      result: "La recette conserve ses preuves distinctes.",
      criteria: ["Sélectionner plusieurs photos"],
      impacts: "",
    },
  });
  expect(prepared.status).toBe(201);
  const { preview } = await prepared.json();
  expect(
    (
      await call(a, "POST", `${requests}/submission-previews/${preview.id}/confirm`, {
        sha256: preview.sha256,
      })
    ).status,
  ).toBe(200);
  const sent = await call(a, "POST", `${requests}/requests`, {
    requestKey: randomUUID(),
    previewId: preview.id,
    sha256: preview.sha256,
  });
  expect(sent.status).toBe(201);
  const { request } = await sent.json();
  const registry = `/api/e6/projects/${project}/requests/${request.id}`;
  const result = `/api/e5/projects/${project}/requests/${request.id}`;
  const reviewRole = `${requests}/roles/${replacement}/quality`;
  const state = async (cookie = a) =>
    E6RegistryResponseSchema.parse(await (await call(cookie, "GET", registry)).json());
  const resultState = async (cookie = a) => (await call(cookie, "GET", result)).json();
  const version = ({ expectedVersion, fingerprint }: Awaited<ReturnType<typeof state>>) => ({
    expectedVersion,
    fingerprint,
    requestKey: randomUUID(),
  });
  const put = (cookie: string, body: object) => call(cookie, "PUT", `${registry}/mandates`, body);
  const { pool } = createDatabase(context.databaseUrl);
  const grant = () =>
    pool.query(
      "INSERT INTO project_capabilities (project_id,user_id,capability) VALUES ($1,$2,'project.review_candidate') RETURNING grant_id",
      [project, replacement],
    );
  const revoke = () =>
    pool.query(
      "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability='project.review_candidate'",
      [project, replacement],
    );
  try {
    const blank = await state();
    expect(blank).toMatchObject({
      canManageMandates: true,
      reviewer: { actorId: null, available: false },
      decider: { actorId: null, available: false },
      mandateHistory: [],
    });
    const legacy = E6RegistryResponseSchema.parse(
      await (await call(a, "GET", registry, undefined, false)).json(),
    );
    expect(typeof legacy.reviewer.actorId).toBe("string");
    expect(legacy.reviewer.actorId).not.toBe("");
    expect(legacy).toEqual({
      ...blank,
      reviewer: { actorId: legacy.reviewer.actorId, available: false },
      decider: { actorId: legacy.reviewer.actorId, available: false },
    });
    expect((await call(outside, "GET", registry)).status).toBe(404);
    expect((await call(outside, "GET", registry, undefined, false)).status).toBe(404);
    expect(
      (await put(a, { ...version(blank), reviewerId: legacy.reviewer.actorId, deciderId: null }))
        .status,
    ).toBe(400);
    expect(
      (
        await call(a, "POST", `${result}/annotation`, {
          requestKey: randomUUID(),
          expectedVersion: blank.expectedVersion,
          comment: "Vérifier la consigne actuelle.",
          target: "instructions",
        })
      ).status,
    ).toBe(200);
    const annotated = await state();
    expect(annotated.firstAnnotation?.comment).toBe("Vérifier la consigne actuelle.");
    expect(annotated.reviewer.actorId).toBeNull();
    expect((await resultState()).deciderId, "API-S5-3 a decider without a mandate").toBeNull();
    expect(
      (await put(b, { ...version(annotated), reviewerId: reviewer, deciderId: decider })).status,
    ).toBe(403);
    // Old, expired evidence offers historical owners for reading only.
    await pool.query(
      `INSERT INTO e5_local_gallery_events
       (project_id,request_id,request_revision,actor_id,request_key,kind,basis,payload_hash,data)
       VALUES ($1,$2,1,$3,$4,'review',$5,$5,$6)`,
      [
        project,
        request.id,
        reviewer,
        randomUUID(),
        "0".repeat(64),
        JSON.stringify({ status: "passed", notes: "Contrôle historique importé." }),
      ],
    );
    await pool.query(
      "INSERT INTO project_capabilities (project_id,user_id,capability) VALUES ($1,$2,'project.manage_roles')",
      [project, reviewer],
    );
    try {
      const inherited = await state(b);
      expect(inherited.reviewer.actorId).toBe(reviewer);
      expect(inherited.mandateHistory).toEqual([]);
      expect((await resultState(b)).canReview).toBe(false);
      expect(
        (await put(b, { ...version(inherited), reviewerId: reviewer, deciderId: decider })).status,
      ).toBe(400);
    } finally {
      await pool.query(
        "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability='project.manage_roles'",
        [project, reviewer],
      );
    }
    const first = { ...version(await state()), reviewerId: reviewer, deciderId: decider };
    expect((await put(a, { ...first, reviewerId: decider })).status).toBe(400);
    expect((await put(a, { ...first, reviewerId: fixture.identities.a.id })).status).toBe(400);
    expect((await call(a, "PUT", reviewRole)).status).toBe(200);
    expect((await put(a, { ...first, reviewerId: replacement })).status).toBe(403);
    const initialSet = await put(a, first);
    expect(initialSet.status).toBe(200);
    expect((await put(a, first)).status).toBe(200);
    expect((await put(a, { ...first, deciderId: null })).status).toBe(409);
    const configured = await state();
    expect(configured.expectedVersion).toBe(annotated.expectedVersion);
    expect(configured.mandateHistory.map((event) => event.revision)).toEqual([1]);
    expect(configured.fingerprint).not.toBe(annotated.fingerprint);
    // API-S5-3: every reader learns who decides from the result, without reading the registry.
    expect(
      [(await resultState(e)).deciderId, (await resultState(c)).deciderId],
      "API-S5-3 the result does not name its decider",
    ).toEqual([decider, decider]);
    const proof = { ...version(configured), status: "passed", notes: "Contrôle de la galerie." };
    expect((await call(e, "POST", `${result}/review`, proof)).status).toBe(403);
    expect((await call(b, "POST", `${result}/review`, proof)).status).toBe(200);
    const accept = async () =>
      call(c, "POST", `${result}/decision`, {
        ...version(await state(c)),
        outcome: "accepted",
        note: "Acceptation de recette.",
      });
    expect((await accept()).status).toBe(200);
    const beforeReplacement = await resultState();
    expect(beforeReplacement.decision.valid).toBe(true);
    const accepted = await state();
    expect(
      (await put(a, { ...version(accepted), reviewerId: reviewer, deciderId: decider })).status,
    ).toBe(200);
    expect(await state()).toEqual(accepted);
    expect((await resultState()).decision.valid).toBe(true);
    const originalGrant = (await grant()).rows[0].grant_id;
    expect((await call(e, "POST", `${result}/review`, proof)).status).toBe(403);
    const swap = await put(a, {
      ...version(await state()),
      reviewerId: replacement,
      deciderId: decider,
    });
    expect(swap.status).toBe(200);
    expect((await resultState()).decision.valid).toBe(false);
    expect((await resultState()).proof).toBeNull();
    const renewedMandate = await state(b);
    const oldProof = {
      actorId: reviewer,
      status: "passed",
      notes: proof.notes,
      requestRevision: request.revision,
      fingerprint: beforeReplacement.proof.fingerprint,
    };
    expect(renewedMandate.staleProof).toMatchObject(oldProof);
    expect(renewedMandate.mandateHistory[0]).toMatchObject({
      revision: 2,
      actorId: fixture.identities.a.id,
      reviewerId: replacement,
      previousReviewerId: reviewer,
      previousDeciderId: decider,
    });
    expect((await call(b, "POST", `${result}/review`, proof)).status).toBe(403);
    const replacementProof = { ...proof, ...version(await state(e)) };
    expect((await call(e, "POST", `${result}/review`, replacementProof)).status).toBe(200);
    expect((await accept()).status).toBe(200);
    expect((await resultState()).decision.valid).toBe(true);
    expect((await state()).staleProof).toMatchObject(oldProof);
    await revoke();
    expect((await state()).reviewer).toEqual({ actorId: replacement, available: false });
    expect((await resultState()).decision.valid).toBe(false);
    const renewedGrant = (await grant()).rows[0].grant_id;
    expect(renewedGrant).not.toBe(originalGrant);
    expect((await state()).reviewer.available).toBe(true);
    expect((await resultState()).decision.valid).toBe(false);
    expect((await call(e, "POST", `${result}/review`, replacementProof)).status).toBe(409);
    const renewedProof = { ...proof, ...version(await state(e)) };
    expect((await call(e, "POST", `${result}/review`, renewedProof)).status).toBe(200);
    expect((await accept()).status).toBe(200);
    expect((await call(a, "DELETE", reviewRole)).status).toBe(200);
    expect((await call(a, "PUT", reviewRole)).status).toBe(200);
    expect((await resultState()).decision.valid).toBe(false);
    expect((await call(e, "POST", `${result}/review`, renewedProof)).status).toBe(409);
    const current = await state();
    const contenders = await Promise.all([
      put(a, { ...version(current), reviewerId: reviewer, deciderId: decider }),
      put(a, { ...version(current), reviewerId: null, deciderId: null }),
    ]);
    expect(contenders.map((response) => response.status).sort()).toEqual([200, 409]);
    expect(
      (await put(a, { ...version(await state()), reviewerId: null, deciderId: null })).status,
    ).toBe(200);
    expect(await state(c)).toMatchObject({
      reviewer: { actorId: null, available: false },
      decider: { actorId: null, available: false },
    });
    expect((await resultState()).decision.valid).toBe(false);
    expect((await resultState()).deciderId, "API-S5-3 a cleared mandate still names").toBeNull();
  } finally {
    await revoke();
    await call(a, "DELETE", reviewRole);
    await pool.end();
  }
});
it("IRIS-ACCEPTANCE-01 pins business evidence from admission to result", async () => {
  const [a, b, c] = await Promise.all([login("a"), login("b"), login("c")]);
  const project = fixture.projects.a;
  const prefix = `/api/e3/projects/${project}`;
  const request = (
    cookie: string,
    method: string,
    endpoint: string,
    body?: object,
    workflowProofs = true,
  ) =>
    fetch(apiOrigin + endpoint, {
      method,
      headers: {
        cookie,
        origin: context.webOrigin,
        "x-crewmunk-csrf": "1",
        "content-type": "application/json",
        ...modernRepresentation,
        ...(workflowProofs && {
          [WorkflowProofRepresentation.header]: WorkflowProofRepresentation.version,
        }),
      },
      body: JSON.stringify(body),
    });
  const prepared = await request(a, "POST", `${prefix}/submission-previews`, {
    requestKey: randomUUID(),
    source: {
      kind: "direct",
      target: { kind: "unqualified" },
      title: "Reset a selection and write the guide",
      objective: "Add a keyboard shortcut to reset selections",
      result: "A tested candidate and its guide",
      criteria: ["Reset the selection with the keyboard"],
      impacts: "",
    },
  });
  expect(prepared.status).toBe(201);
  const { preview } = E3SubmissionPreviewResponseSchema.parse(await prepared.json());
  expect(
    (
      await request(a, "POST", `${prefix}/submission-previews/${preview.id}/confirm`, {
        sha256: preview.sha256,
      })
    ).status,
  ).toBe(200);
  const opened = await request(a, "POST", `${prefix}/requests`, {
    requestKey: randomUUID(),
    previewId: preview.id,
    sha256: preview.sha256,
  });
  expect(opened.status).toBe(201);
  let detail = E3RequestResponseSchema.parse(await opened.json()).request;
  const e3 = `${prefix}/requests/${detail.id}`;
  const e5 = `/api/e5/projects/${project}/requests/${detail.id}`;
  const e6 = `/api/e6/projects/${project}/requests/${detail.id}`;
  const refresh = async () => {
    const response = await request(a, "GET", e3);
    expect(response.status).toBe(200);
    detail = E3RequestResponseSchema.parse(await response.json()).request;
  };
  const change = async (part: string, body: object, cookie = a, method = "PUT") => {
    const response = await request(cookie, method, `${e3}/${part}`, {
      requestKey: randomUUID(),
      expectedVersion: detail.version,
      ...body,
    });
    expect(response.status).toBe(method === "POST" ? 201 : 200);
    detail = E3RequestResponseSchema.parse(await response.json()).request;
  };
  const triage = { channel: "application", risk: "low", priority: 3 };
  await change("triage", triage);
  const source = { planRevision: 1, taskKey: "candidate" };
  await asRuleManagerC(() =>
    change(
      "decision-rule",
      {
        rule: {
          mode: "named",
          reviewerIds: [fixture.identities.b.id],
          businessReviewerIds: [],
          technicalReviewerIds: [],
          independent: true,
        },
      },
      c,
    ),
  );
  await change("plan", {
    plan: {
      format: "e3-plan-v1",
      budgetEur: 10,
      tasks: [
        {
          key: source.taskKey,
          title: "Candidate",
          deliverable: "Corrected screen",
          criteria: ["Reset the selection using the keyboard"],
          dependencies: [],
          maxCostEur: 2,
        },
        {
          key: "guide",
          title: "Guide",
          deliverable: "Trial guide",
          criteria: ["Describe the selected candidate"],
          dependencies: [{ requestId: detail.id, ...source, milestone: "business_accepted" }],
          maxCostEur: 4,
        },
      ],
    },
  });
  await change(
    "decisions",
    { basisHash: detail.approvalBasisHash, choice: "approve", comment: "" },
    b,
    "POST",
  );
  const result = async (cookie = a) =>
    E5ResultResponseSchema.parse(await (await request(cookie, "GET", e5)).json());
  const evidence = async (cookie: string) => {
    const { expectedVersion, fingerprint } = await result(cookie);
    return { requestKey: randomUUID(), expectedVersion, fingerprint };
  };
  const grant = async (deciderId: string | null) =>
    request(a, "PUT", `${e6}/mandates`, {
      ...(await evidence(a)),
      reviewerId: fixture.identities.b.id,
      deciderId,
    });
  expect((await grant(fixture.identities.c.id)).status).toBe(200);
  const initial = await result();
  expect(
    (
      await request(a, "POST", `${e5}/annotation`, {
        requestKey: randomUUID(),
        expectedVersion: initial.expectedVersion,
        comment: "Reset the selection without a mouse.",
        target: "instructions",
      })
    ).status,
  ).toBe(200);
  const review = async (notes = "Checked the displayed candidate.") =>
    request(b, "POST", `${e5}/review`, {
      ...(await evidence(b)),
      status: "passed",
      notes,
    });
  expect((await review()).status).toBe(200);
  const firstCandidateDecision = await evidence(c);
  expect(
    (
      await request(c, "POST", `${e5}/decision`, {
        ...firstCandidateDecision,
        outcome: "correction_requested",
        note: "Add the reset shortcut.",
      })
    ).status,
  ).toBe(200);
  expect((await request(a, "POST", `${e6}/candidate`, await evidence(a))).status).toBe(200);
  const correctedCandidate = await result();
  expect(correctedCandidate.candidate.sha256).not.toBe(initial.candidate.sha256);
  expect(correctedCandidate.proof).toBeNull();
  expect(correctedCandidate.decision).toBeNull();
  const staleCandidateDecision = await request(c, "POST", `${e5}/decision`, {
    ...firstCandidateDecision,
    requestKey: randomUUID(),
    outcome: "accepted",
    note: "Accept the previously reviewed candidate.",
  });
  expect(staleCandidateDecision.status).toBe(409);
  expect(E3ErrorResponseSchema.parse(await staleCandidateDecision.json()).error.code).toBe(
    "REVISION_CONFLICT",
  );
  const prepareAdmission = async (taskKey = "guide") => {
    await refresh();
    const businessDependencyHash = detail.taskEligibility.find(
      (task) => task.taskKey === taskKey,
    )?.businessDependencyHash;
    return {
      requestKey: randomUUID(),
      expectedVersion: detail.version,
      basisHash: detail.approvalBasisHash,
      planRevision: source.planRevision,
      ...(businessDependencyHash && { businessDependencyHash }),
    };
  };
  const submitAdmission = (
    body: Awaited<ReturnType<typeof prepareAdmission>>,
    taskKey = "guide",
    workflowProofs = true,
  ) => request(a, "POST", `${e3}/tasks/${taskKey}/runs`, body, workflowProofs);
  const admit = async (taskKey = "guide") =>
    submitAdmission(await prepareAdmission(taskKey), taskKey);
  const readRun = async (id: string) =>
    E3RunResponseSchema.parse(await (await request(a, "GET", `${e3}/runs/${id}`)).json()).run;
  const settle = (id: string) =>
    expect.poll(async () => (await readRun(id)).state, { timeout: 12000, interval: 100 });
  const independentCommand = await prepareAdmission(source.taskKey);
  expect(independentCommand.businessDependencyHash).toBeUndefined();
  const candidate = await submitAdmission(independentCommand, source.taskKey, false);
  expect(candidate.status).toBe(202);
  const { run: candidateRun } = E3AdmitResponseSchema.parse(await candidate.json());
  await settle(candidateRun.id).toBe("simulated");
  expect((await review()).status).toBe(200);
  async function expectBlocked() {
    const refused = await admit();
    expect(refused.status).toBe(422);
    expect(E3ErrorResponseSchema.parse(await refused.json()).error.code).toBe("DEPENDENCY_BLOCKED");
  }
  const accept = async (taskKey = source.taskKey) =>
    request(c, "POST", `${e5}/decision`, {
      ...(await evidence(c)),
      outcome: "accepted",
      note: "Accept the corrected candidate.",
      acceptedTask: { ...source, taskKey },
    });
  await expectBlocked();
  expect((await result(c)).linkableTasks).toEqual([source]);
  const legacyResultSchema = E5ResultResponseSchema.omit({ linkableTasks: true })
    .extend({
      decision: E5ResultResponseSchema.shape.decision
        .unwrap()
        .omit({ acceptedTask: true })
        .strict()
        .nullable(),
    })
    .strict();
  const oldDeciderRead = await request(c, "GET", e5, undefined, false);
  expect(oldDeciderRead.status).toBe(200);
  expect(legacyResultSchema.parse(await oldDeciderRead.json()).canDecide).toBe(true);
  const invalidTask = await accept("autre");
  expect(invalidTask.status).toBe(422);
  expect(E3ErrorResponseSchema.parse(await invalidTask.json()).error.code).toBe("PLAN_INVALID");
  const legacy = await request(
    c,
    "POST",
    `${e5}/decision`,
    {
      ...(await evidence(c)),
      outcome: "accepted",
      note: "Accept the candidate without a task link.",
    },
    false,
  );
  expect(legacy.status).toBe(200);
  const legacyAcceptance = E5ResultResponseSchema.parse(await legacy.json()).decision;
  expect(legacyAcceptance).toMatchObject({ valid: true, outcome: "accepted" });
  expect(legacyAcceptance?.acceptedTask).toBeUndefined();
  await expectBlocked();
  expect((await result(c)).canDecide).toBe(false);
  expect((await result(b)).canReview).toBe(true);
  const oldReviewerRead = await request(b, "GET", e5, undefined, false);
  expect(oldReviewerRead.status).toBe(200);
  expect(legacyResultSchema.parse(await oldReviewerRead.json()).canReview).toBe(false);
  const oldReview = await request(
    b,
    "POST",
    `${e5}/review`,
    {
      ...(await evidence(b)),
      status: "passed",
      notes: "The old form did not present the decision reopening action.",
    },
    false,
  );
  expect(oldReview.status).toBe(409);
  expect((await review("New technical evidence for a task-linked business decision.")).status).toBe(
    200,
  );
  expect((await result(c)).decision).toMatchObject({ valid: false, outcome: "accepted" });
  const accepted = await accept();
  expect(accepted.status).toBe(200);
  expect(E5ResultResponseSchema.parse(await accepted.json()).decision).toMatchObject({
    outcome: "accepted",
    valid: true,
    acceptedTask: source,
  });
  const oldResult = await request(c, "GET", e5, undefined, false);
  expect(oldResult.status).toBe(200);
  expect(legacyResultSchema.parse(await oldResult.json()).decision).toMatchObject({ valid: true });
  await refresh();
  await change("triage", { ...triage, priority: 9 });
  expect((await result()).decision).toMatchObject({ valid: true, acceptedTask: source });
  await change("triage", { ...triage, risk: "medium" });
  await change("triage", triage);
  expect((await result()).decision?.valid).toBe(false);
  await expectBlocked();
  expect((await review()).status).toBe(200);
  expect((await accept()).status).toBe(200);

  async function rejectInFlight(changeProof: () => Promise<void>, costCents?: number) {
    let release!: () => void;
    const hold: NonNullable<typeof heldGuide> = {
      release: new Promise<void>((resolve) => {
        release = resolve;
      }),
      costCents,
    };
    let runId: string;
    heldGuide = hold;
    try {
      const admitted = await admit();
      expect(admitted.status).toBe(202);
      const { run } = E3AdmitResponseSchema.parse(await admitted.json());
      runId = run.id;
      await expect.poll(() => hold.startedRunId, { timeout: 12000, interval: 100 }).toBe(runId);
      await changeProof();
    } finally {
      heldGuide = undefined;
      release();
    }
    await settle(runId).toBe("failed");
    expect(await readRun(runId)).toMatchObject({ reason: "CONTEXT_CHANGED", receipt: null });
    return runId;
  }

  const revokedGuide = await rejectInFlight(async () => {
    expect((await grant(null)).status).toBe(200);
    expect((await result()).decision?.valid).toBe(false);
  });
  await expectBlocked();
  expect(detail.budget).toEqual({ limitEur: 10, spentEur: 0, reservedEur: 4, availableEur: 6 });
  expect((await grant(fixture.identities.c.id)).status).toBe(200);
  expect((await review()).status).toBe(200);
  expect((await accept()).status).toBe(200);

  const replacedGuide = await rejectInFlight(async () => {
    const prior = (await result()).decision;
    expect(prior?.valid).toBe(true);
    expect(
      (await review("Retested the keyboard reset and superseded the prior evidence.")).status,
    ).toBe(200);
    expect((await result()).decision?.valid).toBe(false);
    const renewed = await accept();
    expect(renewed.status).toBe(200);
    const next = E5ResultResponseSchema.parse(await renewed.json()).decision;
    expect(next).toMatchObject({ valid: true, acceptedTask: source });
    expect(next?.fingerprint).not.toBe(prior?.fingerprint);
  }, 125);

  const preparedWithOldProof = await prepareAdmission();
  expect(preparedWithOldProof.businessDependencyHash).toMatch(/^[0-9a-f]{64}$/);
  const currentRequestSchema = E3RequestResponseSchema.shape.request;
  const legacyRequestSchema = E3RequestResponseSchema.extend({
    request: currentRequestSchema.extend({
      taskEligibility: currentRequestSchema.shape.taskEligibility.element
        .omit({ businessDependencyHash: true })
        .array(),
    }),
  });
  const oldRequest = await request(a, "GET", e3, undefined, false);
  expect(oldRequest.status).toBe(200);
  const oldPayload: unknown = await oldRequest.json();
  expect(legacyRequestSchema.parse(oldPayload).request.version).toBe(detail.version);
  expect(E3RequestResponseSchema.parse(oldPayload).request.version).toBe(detail.version);
  expect((await review("Replace technical evidence after the command was prepared.")).status).toBe(
    200,
  );
  expect((await accept()).status).toBe(200);
  const preparedWithCurrentProof = await prepareAdmission();
  expect(preparedWithCurrentProof.expectedVersion).toBe(preparedWithOldProof.expectedVersion);
  expect(preparedWithCurrentProof.basisHash).toBe(preparedWithOldProof.basisHash);
  expect(preparedWithCurrentProof.businessDependencyHash).not.toBe(
    preparedWithOldProof.businessDependencyHash,
  );
  const refusedStaleCommand = await submitAdmission(preparedWithOldProof);
  expect(refusedStaleCommand.status).toBe(409);
  expect(E3ErrorResponseSchema.parse(await refusedStaleCommand.json()).error.code).toBe(
    "REVISION_CONFLICT",
  );
  const { businessDependencyHash: _, ...legacyCommand } = preparedWithCurrentProof;
  const refusedUnboundCommand = await submitAdmission(legacyCommand, "guide", false);
  expect(refusedUnboundCommand.status).toBe(409);
  expect(E3ErrorResponseSchema.parse(await refusedUnboundCommand.json()).error.code).toBe(
    "REVISION_CONFLICT",
  );
  // S1: while a live run of another task holds the only slot, the task keeps its dependency
  // proof, so a lost race answers CAPACITY_BUSY and an unbound command is still refused.
  const witness = createDatabase(context.databaseUrl).pool;
  const releaseWitness = await holdExecutionSlot(witness, {
    requestId: detail.id,
    planRevision: source.planRevision,
    taskKey: "slot-witness",
    actorId: fixture.identities.a.id,
    live: true,
  });
  try {
    const during = await prepareAdmission();
    expect(
      detail.taskEligibility.find((task) => task.taskKey === "guide")?.blockedReasons,
      "SLOT-BUSY-07 control: the slot is not busy",
    ).toEqual(["RUN_ACTIVE"]); // this client reads representation 2: the busy wait as RUN_ACTIVE
    expect(during.businessDependencyHash, "SLOT-BUSY-07 the busy task lost its proof").toBe(
      preparedWithCurrentProof.businessDependencyHash,
    );
    const raced = await submitAdmission(during);
    expect([raced.status, (await raced.json()).error?.code], "SLOT-BUSY-07").toEqual([
      409,
      "CAPACITY_BUSY",
    ]);
    const { businessDependencyHash: _proof, ...unbound } = during;
    const refusedUnbound = await submitAdmission(unbound, "guide", false);
    expect(
      [refusedUnbound.status, (await refusedUnbound.json()).error?.code],
      "SLOT-BUSY-08 an unbound command was admitted while the slot is busy",
    ).toEqual([409, "REVISION_CONFLICT"]);
  } finally {
    await releaseWitness();
    await witness.end();
  }
  const admittedAgain = await submitAdmission(preparedWithCurrentProof);
  expect(admittedAgain.status).toBe(202);
  const { run: currentGuide } = E3AdmitResponseSchema.parse(await admittedAgain.json());
  await settle(currentGuide.id).toBe("simulated");
  expect((await result()).decision).toMatchObject({ valid: true, acceptedTask: source });
  await refresh();
  expect(detail.budget).toEqual({
    limitEur: 10,
    spentEur: 1.25,
    reservedEur: 4,
    availableEur: 4.75,
  });

  const { pool } = createDatabase(context.databaseUrl);
  try {
    const pins = await pool.query(
      `SELECT id, business_dependency_hash AS hash, budget_reserved_cents, budget_spent_cents
       FROM workflow_runs WHERE request_id=$1`,
      [detail.id],
    );
    const byId = new Map(pins.rows.map((row) => [row.id, row]));
    expect(byId.size).toBe(4);
    expect(byId.get(candidateRun.id)?.hash).toBeNull();
    expect(byId.get(revokedGuide)).toMatchObject({
      budget_reserved_cents: 400,
      budget_spent_cents: null,
    });
    expect(byId.get(replacedGuide)).toMatchObject({ budget_spent_cents: 125 });
    const proofs = [revokedGuide, replacedGuide, currentGuide.id].map((id) => byId.get(id)?.hash);
    for (const proof of proofs) expect(proof).toMatch(/^[0-9a-f]{64}$/);
    expect(new Set(proofs).size).toBe(3);
    expect(byId.get(currentGuide.id)?.hash).toBe(preparedWithCurrentProof.businessDependencyHash);
    const history = await pool.query(
      `SELECT data FROM e5_local_gallery_events WHERE request_id=$1 AND kind='decision'
       AND data->>'outcome'='accepted' AND NOT (data ? 'acceptedTask')`,
      [detail.id],
    );
    expect(history.rows).toMatchObject([{ data: { note: legacyAcceptance?.note } }]);
  } finally {
    await pool.end();
  }
}, 55000);

it("COLLAB05 criteria and rule changes wait for a held result, then void only the affected eligibility", async () => {
  // D16: c, a workflow manager who did not author the plan, owns its rule.
  const [a, b, c] = await Promise.all([login("a"), login("b"), login("c")]);
  const base = `${apiOrigin}/api/e3/projects/${fixture.projects.a}`;
  const call = async (cookie: string, method: string, url: string, body?: unknown) =>
    fetch(base + url, {
      method,
      headers: {
        cookie,
        origin: context.webOrigin,
        "x-crewmunk-csrf": "1",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  const content = {
    title: "Critères et règle face à un résultat",
    objective: "Préparer un guide local",
    result: "Un guide simulé",
    criteria: ["Le guide décrit la version courante"],
    impacts: "",
  };
  async function open(title: string) {
    const prepared = await call(a, "POST", "/submission-previews", {
      requestKey: randomUUID(),
      source: { kind: "direct", target: { kind: "unqualified" }, ...content, title },
    });
    expect(prepared.status).toBe(201);
    const { preview } = E3SubmissionPreviewResponseSchema.parse(await prepared.json());
    await call(a, "POST", `/submission-previews/${preview.id}/confirm`, {
      sha256: preview.sha256,
    });
    const submitted = await call(a, "POST", "/requests", {
      requestKey: randomUUID(),
      previewId: preview.id,
      sha256: preview.sha256,
    });
    expect(submitted.status).toBe(201);
    return E3RequestResponseSchema.parse(await submitted.json()).request;
  }
  let r = await open(content.title);
  let other = await open("Demande voisine indépendante");
  const path = `/requests/${r.id}`;
  const send = (cookie: string, part: string, body: object, method = "PUT", target = r) =>
    call(cookie, method, `/requests/${target.id}/${part}`, {
      requestKey: randomUUID(),
      expectedVersion: target.version,
      ...body,
    });
  const mutate = async (cookie: string, part: string, body: object, method = "PUT") => {
    const response = await send(cookie, part, body, method);
    expect(response.status).toBe(method === "POST" ? 201 : 200);
    r = E3RequestResponseSchema.parse(await response.json()).request;
  };
  const refresh = async () => {
    r = E3RequestResponseSchema.parse(await (await call(a, "GET", path)).json()).request;
  };
  const task = {
    key: "guide",
    title: "Guide",
    deliverable: "Un guide de recette",
    criteria: ["Décrire la version courante"],
    dependencies: [],
  };
  const named = {
    mode: "named",
    reviewerIds: [fixture.identities.b.id],
    businessReviewerIds: [],
    technicalReviewerIds: [],
    independent: true,
  } as const;
  const revised = { ...content, criteria: ["Le guide décrit la version révisée"] };
  const vote = (choice: "approve" | "reject") =>
    mutate(b, "decisions", { basisHash: r.approvalBasisHash, choice, comment: choice }, "POST");
  // The decision state is exposed to the current client representation only.
  const decision = async () =>
    E3RequestResponseSchema.parse(
      await (
        await fetch(base + path, {
          headers: { cookie: a, "x-crewmunk-project-representation": "3" },
        })
      ).json(),
    ).request.decision;
  // DECISION-WAIT-01 (CI-11): without a plan the next action is planning, not a manager.
  expect(await decision(), "DECISION-WAIT-01 a request without a plan names a manager").toEqual({
    status: "none",
    waitingOn: "none",
    resolutionOwnerId: null,
  });
  await mutate(a, "triage", { channel: "application", risk: "low", priority: 3 });
  await mutate(a, "plan", { plan: { format: "e3-plan-v1", tasks: [task] } });
  // GRANT-OWNER-02 (CI-11, D2): with no manager who may set the rule, the access administrator
  // who can grant the right is named instead of nobody. Under D16 the plan author, though a
  // manager, never sets its own plan's rule and is not named for it.
  const missingManager = {
    status: "none",
    waitingOn: "manager_grant",
    resolutionOwnerId: fixture.identities.accessOnly.id,
  };
  // The plan author is the only manager: another member needs the right, from the administrator.
  expect(await decision(), "OWN-PLAN-RULE-05 the plan author was named for its rule").toEqual({
    ...missingManager,
    waitingOn: "other_manager_grant",
  });
  const managerSql = async (sql: string, who = fixture.identities.c.id) => {
    const { pool } = createDatabase(context.databaseUrl);
    try {
      await pool.query(sql, [fixture.projects.a, who]);
    } finally {
      await pool.end();
    }
  };
  const grantManager = (who?: string) =>
    managerSql(
      "INSERT INTO project_capabilities VALUES($1,$2,'project.manage_workflow') ON CONFLICT DO NOTHING",
      who,
    );
  const revokeManager = (who?: string) =>
    managerSql(
      "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability='project.manage_workflow'",
      who,
    );
  await grantManager();
  // A plan without a rule waits on a workflow manager to set one.
  expect(await decision()).toEqual({
    status: "none",
    waitingOn: "workflow_manager",
    resolutionOwnerId: fixture.identities.c.id,
  });
  try {
    await revokeManager();
    await revokeManager(fixture.identities.a.id);
    expect(await decision(), "GRANT-OWNER-02 a missing manager named nobody").toEqual(
      missingManager,
    );
  } finally {
    await grantManager(fixture.identities.a.id);
    await grantManager();
  }
  await refresh();
  await mutate(c, "decision-rule", { rule: named });
  await vote("approve");
  const admission = () =>
    call(a, "POST", `${path}/tasks/guide/runs`, {
      requestKey: randomUUID(),
      expectedVersion: r.version,
      basisHash: r.approvalBasisHash,
      planRevision: r.plan?.revision,
    });
  const readRun = async (id: string) =>
    E3RunResponseSchema.parse(await (await call(a, "GET", `${path}/runs/${id}`)).json()).run;
  const lineage = () =>
    r.decisions.map(({ actor, choice, basisHash, invalidated }) => [
      actor.id,
      choice,
      basisHash,
      invalidated,
    ]);
  const reviewer = fixture.identities.b.id;
  const b1 = r.approvalBasisHash;

  // While the result is held, criteria and rule changes to its request are refused, not raced.
  let release!: () => void;
  const hold: NonNullable<typeof heldGuide> = {
    release: new Promise<void>((resolve) => {
      release = resolve;
    }),
  };
  heldGuide = hold;
  let held: string;
  try {
    const admitted = await admission();
    expect(admitted.status).toBe(202);
    held = E3AdmitResponseSchema.parse(await admitted.json()).run.id;
    await expect.poll(() => hold.startedRunId, { timeout: 12000, interval: 100 }).toBe(held);
    await refresh();
    for (const [part, body] of [
      ["revision", revised],
      ["decision-rule", { rule: { ...named, mode: "one_of" } }],
    ] as const) {
      const refused = await send(a, part, body);
      expect(refused.status).toBe(409);
      expect(E3ErrorResponseSchema.parse(await refused.json()).error.code).toBe("CAPACITY_BUSY");
    }
    // An unrelated request still progresses: no project-wide lock.
    const neighbour = await send(
      a,
      "triage",
      { channel: "application", risk: "low", priority: 5 },
      "PUT",
      other,
    );
    expect(neighbour.status).toBe(200);
    other = E3RequestResponseSchema.parse(await neighbour.json()).request;
  } finally {
    heldGuide = undefined;
    release();
  }
  await expect
    .poll(async () => (await readRun(held)).state, { timeout: 12000, interval: 100 })
    .toBe("simulated");
  await refresh();
  expect(r.approvalBasisHash).toBe(b1);
  expect(lineage()).toEqual([[reviewer, "approve", b1, false]]);

  // After the result, a criteria change voids the approval; the result keeps its own basis.
  const prepared = {
    requestKey: randomUUID(),
    expectedVersion: r.version,
    basisHash: b1,
    planRevision: r.plan?.revision,
  };
  await mutate(a, "revision", revised);
  expect(r.approvalBasisHash).not.toBe(b1);
  expect(lineage()).toEqual([[reviewer, "approve", b1, true]]);
  expect(r.taskEligibility[0]?.blockedReasons).toEqual(
    expect.arrayContaining(["CONTEXT_STALE", "DECISION_REQUIRED"]),
  );
  const stale = await call(a, "POST", `${path}/tasks/guide/runs`, prepared);
  expect(stale.status).toBe(409);
  expect(E3ErrorResponseSchema.parse(await stale.json()).error.code).toBe("REVISION_CONFLICT");
  await mutate(a, "plan", { plan: { format: "e3-plan-v1", tasks: [task] } });
  const b2 = r.approvalBasisHash;
  await vote("approve");
  expect(r.taskEligibility[0]?.canAdmit).toBe(true);

  // A decision-rule change voids the approval on the same plan.
  await mutate(c, "decision-rule", { rule: { ...named, mode: "one_of" } });
  const b3 = r.approvalBasisHash;
  expect(new Set([b1, b2, b3]).size).toBe(3);
  expect(lineage().map(([, , basis, invalidated]) => [basis, invalidated])).toEqual([
    [b1, true],
    [b2, true],
  ]);
  expect(r.taskEligibility[0]?.blockedReasons).toContain("DECISION_REQUIRED");

  // Rejection lineage: the reject blocks admission and a revised plan needs a fresh decision.
  await vote("reject");
  expect(r.taskEligibility[0]?.blockedReasons).toContain("DECISION_REQUIRED");
  const refused = await admission();
  expect(refused.status).toBe(422);
  expect(E3ErrorResponseSchema.parse(await refused.json()).error.code).toBe("DECISION_REQUIRED");
  await mutate(a, "plan", {
    plan: { format: "e3-plan-v1", tasks: [{ ...task, deliverable: "Un guide corrigé" }] },
  });
  const b4 = r.approvalBasisHash;
  expect(r.taskEligibility[0]?.blockedReasons).toContain("DECISION_REQUIRED");
  await vote("approve");
  expect(r.taskEligibility[0]?.canAdmit).toBe(true);
  expect(lineage()).toEqual([
    [reviewer, "approve", b1, true],
    [reviewer, "approve", b2, true],
    [reviewer, "reject", b3, true],
    [reviewer, "approve", b4, false],
  ]);
  // The result stays attributable to the exact basis it was admitted under.
  expect(r.runs.map(({ id, state }) => [id, state])).toEqual([[held, "simulated"]]);
  const { pool } = createDatabase(context.databaseUrl);
  try {
    const { rows } = await pool.query(
      "SELECT basis_hash,actor_id,plan_revision FROM workflow_runs WHERE id=$1",
      [held],
    );
    expect(rows).toEqual([{ basis_hash: b1, actor_id: fixture.identities.a.id, plan_revision: 1 }]);
  } finally {
    await pool.end();
  }

  // COLLAB05-MANDATE-RACE, a separate held run: the reviewer's validation mandate is withdrawn
  // while the result is held. Ruling (contract 2.6, 2.8): result admission rechecks the approval
  // the run was admitted under, and the decision mandate is part of that subject, so the held
  // result is refused and stays attributable. Only this approval loses its eligibility; the
  // neighbouring request is untouched. The access administrator withdraws the mandate through
  // the capability command (L4-RES-CAP-API), which takes the same project lock as the raw write.
  const b4Lineage = lineage();
  let releaseMandate!: () => void;
  const mandateHold: { release: Promise<void>; startedRunId?: string } = {
    release: new Promise<void>((resolve) => {
      releaseMandate = resolve;
    }),
  };
  heldGuide = mandateHold;
  let mandateRun: string;
  const admin = await login("accessOnly");
  const access = `/api/e1/projects/${fixture.projects.a}`;
  const reviewerGrant = async () => {
    const { members } = CapabilityGrantsResponseSchema.parse(
      await (
        await fetch(`${apiOrigin}${access}/capability-grants`, { headers: { cookie: admin } })
      ).json(),
    );
    const listed = members.find(({ userId }) => userId === reviewer);
    if (!listed) throw new Error("the reviewer is missing from the capability listing");
    return listed;
  };
  const capabilityCommand = async (
    action: "grant" | "revoke",
    capability = "project.review_plans",
  ) => {
    const { version } = await reviewerGrant();
    const response = await fetch(`${apiOrigin}${access}/members/${reviewer}/capabilities`, {
      method: "POST",
      headers: {
        cookie: admin,
        origin: context.webOrigin,
        "x-crewmunk-csrf": "1",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        commandId: randomUUID(),
        action,
        capability,
        expectedVersion: version,
      }),
    });
    expect(response.status, `the ${action} ${capability} command was refused`).toBe(200);
  };
  // CAP-SCOPE-01 (CI-04, contract 2.6): withdrawing then restoring the reviewer's workshop right,
  // outside the E3 authority set, leaves the vote eligible, the task admissible and the E3
  // authority generation that designations, builds and admissions bind unchanged.
  const generationOf = async () => {
    const { pool } = createDatabase(context.databaseUrl);
    try {
      return (
        await pool.query(
          "SELECT generation::text FROM workflow_authority_versions WHERE project_id=$1 AND user_id=$2",
          [fixture.projects.a, reviewer],
        )
      ).rows[0]?.generation;
    } finally {
      await pool.end();
    }
  };
  const e3Generation = await generationOf();
  for (const action of ["revoke", "grant"] as const) {
    await capabilityCommand(action, "project.use_workshop");
    await refresh();
    expect(
      [lineage().at(-1), r.taskEligibility[0]?.canAdmit, await generationOf()],
      `CAP-SCOPE-01 the ${action} of an unrelated right voided the vote`,
    ).toEqual([[reviewer, "approve", b4, false], true, e3Generation]);
  }
  try {
    const admitted = await admission();
    expect(admitted.status).toBe(202);
    mandateRun = E3AdmitResponseSchema.parse(await admitted.json()).run.id;
    await expect
      .poll(() => mandateHold.startedRunId, { timeout: 12000, interval: 100 })
      .toBe(mandateRun);
    await capabilityCommand("revoke");
  } finally {
    heldGuide = undefined;
    releaseMandate();
  }
  try {
    await expect
      .poll(async () => (await readRun(mandateRun)).state, { timeout: 12000, interval: 100 })
      .not.toMatch(/^(queued|running)$/);
    const refusedRun = await readRun(mandateRun);
    expect(
      { state: refusedRun.state, reason: refusedRun.reason, receipt: refusedRun.receipt },
      "MANDATE-RACE-01 a result was admitted under a withdrawn approval",
    ).toEqual({ state: "failed", reason: "CONTEXT_CHANGED", receipt: null });
    await refresh();
    expect(r.approvalBasisHash).toBe(b4);
    expect(lineage(), "MANDATE-RACE-01 a withdrawn mandate kept its approval").toEqual([
      ...b4Lineage.slice(0, -1),
      [reviewer, "approve", b4, true],
    ]);
    const neighbourAfter = E3RequestResponseSchema.parse(
      await (await call(a, "GET", `/requests/${other.id}`)).json(),
    ).request;
    expect(neighbourAfter.version).toBe(other.version);
  } finally {
    // Restore only a right actually withdrawn: a 400 here would mask the assertion that failed.
    if (!(await reviewerGrant()).capabilities.includes("project.review_plans"))
      await capabilityCommand("grant");
    await revokeManager();
  }
}, 60000);

it("direct-only submitter explicitly previews, confirms and transmits once to fresh project ACL", async () => {
  const cookie = await login("c");
  const base = `${apiOrigin}/api/e3/projects/${fixture.projects.a}`;
  const call = async (method: string, url: string, body?: unknown) =>
    fetch(base + url, {
      method,
      headers: {
        cookie,
        origin: context.webOrigin,
        "x-crewmunk-csrf": "1",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  const source = {
    kind: "direct",
    title: "Demande synthétique",
    objective: "Clarifier la modification",
    result: "Une proposition",
    criteria: ["Vérifiable"],
    impacts: "Aucun effet réel",
    target: { kind: "unqualified" },
  };
  const prepared = await call("POST", "/submission-previews", {
    requestKey: crypto.randomUUID(),
    source,
  });
  expect(prepared.status).toBe(201);
  const { preview } = await prepared.json();
  expect(preview.confirmed).toBe(false);
  expect(JSON.parse(preview.canonicalJson).packet).toBeNull();
  const key = crypto.randomUUID();
  const unconfirmed = await call("POST", "/requests", {
    requestKey: key,
    previewId: preview.id,
    sha256: preview.sha256,
  });
  expect(unconfirmed.status).toBe(409);
  expect(
    (await call("POST", `/submission-previews/${preview.id}/confirm`, { sha256: preview.sha256 }))
      .status,
  ).toBe(200);
  const body = { requestKey: key, previewId: preview.id, sha256: preview.sha256 };
  const submitted = await call("POST", "/requests", body);
  expect(submitted.status).toBe(201);
  const result = await submitted.json();
  expect(result.request.target).toEqual({ kind: "unqualified" });
  expect((await call("POST", "/requests", body)).status).toBe(200);
  const reader = await login("e");
  const read = await fetch(`${base}/requests/${result.request.id}`, {
    headers: { cookie: reader },
  });
  expect(read.status).toBe(200);
  expect((await read.json()).request.content.objective).toBe(source.objective);
  const outside = await login("d");
  expect(
    (await fetch(`${base}/requests/${result.request.id}`, { headers: { cookie: outside } })).status,
  ).toBe(404);
  expect(
    (
      await call("POST", "/submission-previews", {
        requestKey: crypto.randomUUID(),
        source: { ...source, objective: "bad\0text" },
      })
    ).status,
  ).toBe(400);
});
it("manual plan, named independent decision and task-scoped question govern admission", async () => {
  const a = await login("a");
  const b = await login("b");
  const base = `${apiOrigin}/api/e3/projects/${fixture.projects.a}`;
  const call = async (cookie: string, method: string, url: string, body?: unknown) =>
    fetch(base + url, {
      method,
      headers: {
        cookie,
        origin: context.webOrigin,
        "x-crewmunk-csrf": "1",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  const source = {
    kind: "direct",
    title: "Plan synthétique",
    objective: "Modifier une application non qualifiée",
    result: "Recette simulée",
    criteria: ["Reçu local"],
    impacts: "Aucun déploiement",
    target: { kind: "unqualified" },
  };
  const prepared = await call(a, "POST", "/submission-previews", {
    requestKey: crypto.randomUUID(),
    source,
  });
  expect(prepared.status).toBe(201);
  const { preview } = await prepared.json();
  await call(a, "POST", `/submission-previews/${preview.id}/confirm`, { sha256: preview.sha256 });
  const submitted = await call(a, "POST", "/requests", {
    requestKey: crypto.randomUUID(),
    previewId: preview.id,
    sha256: preview.sha256,
  });
  expect(submitted.status).toBe(201);
  let { request: r } = await submitted.json();
  const mutate = async (cookie: string, path: string, body: object, method = "PUT") => {
    const response = await call(cookie, method, `/requests/${r.id}/${path}`, {
      requestKey: crypto.randomUUID(),
      expectedVersion: r.version,
      ...body,
    });
    expect(response.status).toBe(method === "POST" ? 201 : 200);
    r = (await response.json()).request;
  };
  await mutate(a, "triage", { channel: "application", risk: "low", priority: 3 });
  const c = await login("c");
  await asRuleManagerC(() =>
    mutate(c, "decision-rule", {
      rule: {
        mode: "named",
        reviewerIds: [fixture.identities.b.id],
        businessReviewerIds: [],
        technicalReviewerIds: [],
        independent: true,
      },
    }),
  );
  await mutate(a, "plan", {
    plan: {
      format: "e3-plan-v1",
      tasks: [
        {
          key: "one",
          title: "Une tâche",
          deliverable: "Un reçu",
          criteria: ["Local"],
          dependencies: [],
        },
        {
          key: "two",
          title: "Indépendante",
          deliverable: "Un reçu distinct",
          criteria: ["Local"],
          dependencies: [],
        },
      ],
    },
  });
  const own = await call(a, "POST", `/requests/${r.id}/decisions`, {
    requestKey: crypto.randomUUID(),
    expectedVersion: r.version,
    basisHash: r.approvalBasisHash,
    choice: "approve",
    comment: "",
  });
  expect(own.status).toBe(403);
  await mutate(
    a,
    "questions",
    {
      text: "Valider seulement one ?",
      recipientId: fixture.identities.b.id,
      blocking: true,
      taskKeys: ["one"],
    },
    "POST",
  );
  await mutate(
    b,
    "decisions",
    { basisHash: r.approvalBasisHash, choice: "approve", comment: "Accord de recette" },
    "POST",
  );
  expect(r.taskEligibility.find((x: { taskKey: string }) => x.taskKey === "one").canAdmit).toBe(
    false,
  );
  expect(r.taskEligibility.find((x: { taskKey: string }) => x.taskKey === "two").canAdmit).toBe(
    true,
  );
  const q = r.questions[0];
  await mutate(b, `questions/${q.id}/answers`, { contextHash: q.contextHash, text: "Oui" }, "POST");
  expect(r.taskEligibility.every((x: { canAdmit: boolean }) => x.canAdmit)).toBe(true);
  const { pool } = createDatabase(context.databaseUrl);
  const observer = await pool.connect();
  try {
    await observer.query(
      `CREATE OR REPLACE FUNCTION e3_qa_terminal_notice() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.state IN('simulated','failed','cancelled','uncertain') THEN PERFORM pg_notify('e3_qa_terminal',NEW.id::text); END IF; RETURN NEW; END $$; DROP TRIGGER IF EXISTS e3_qa_terminal_notice ON workflow_runs; CREATE TRIGGER e3_qa_terminal_notice AFTER UPDATE OF state ON workflow_runs FOR EACH ROW EXECUTE FUNCTION e3_qa_terminal_notice(); LISTEN e3_qa_terminal`,
    );
    const notified = new Set<string>();
    let wake: ((id: string) => void) | undefined;
    observer.on("notification", (m) => {
      if (m.payload) {
        notified.add(m.payload);
        wake?.(m.payload);
      }
    });
    const key = crypto.randomUUID();
    const body = {
      requestKey: key,
      expectedVersion: r.version,
      basisHash: r.approvalBasisHash,
      planRevision: r.plan.revision,
    };
    const admit = await call(a, "POST", `/requests/${r.id}/tasks/two/runs`, body);
    expect(admit.status).toBe(202);
    const admitted = await admit.json();
    await new Promise<void>((resolve, reject) => {
      if (notified.has(admitted.run.id)) {
        resolve();
        return;
      }
      const timer = setTimeout(() => reject(new Error("Terminal commit non observé.")), 8000);
      wake = (id) => {
        if (id === admitted.run.id) {
          clearTimeout(timer);
          resolve();
        }
      };
    });
    const terminal = await call(a, "GET", `/requests/${r.id}/runs/${admitted.run.id}`);
    expect(terminal.status).toBe(200);
    const { run } = await terminal.json();
    expect(run.state).toBe("simulated");
    expect(run.receipt.externalCalls).toBe(0);
    expect(run.receipt.modelCostEur).toBeNull();
    const replay = await call(a, "POST", `/requests/${r.id}/tasks/two/runs`, body);
    expect(replay.status).toBe(200);
    expect((await replay.json()).run.id).toBe(run.id);
  } finally {
    await observer.query(
      "UNLISTEN *; DROP TRIGGER IF EXISTS e3_qa_terminal_notice ON workflow_runs; DROP FUNCTION IF EXISTS e3_qa_terminal_notice()",
    );
    observer.release();
    await pool.end();
  }
});
it("UI-FLOW-1 saving an unchanged plan is a no-op and keeps the reviewer's approval", async () => {
  const [a, b, c] = await Promise.all([login("a"), login("b"), login("c")]);
  const base = `/api/e3/projects/${fixture.projects.a}`;
  const submit = async (title: string) => {
    const prepared = await call(a, "POST", `${base}/submission-previews`, {
      requestKey: randomUUID(),
      source: {
        kind: "direct",
        title,
        objective: "Enregistrer deux fois le même plan",
        result: "Une seule version",
        criteria: ["L’accord reste"],
        impacts: "",
        target: { kind: "unqualified" },
      },
    });
    expect(prepared.status).toBe(201);
    const { preview } = await prepared.json();
    await call(a, "POST", `${base}/submission-previews/${preview.id}/confirm`, {
      sha256: preview.sha256,
    });
    const submitted = await call(a, "POST", `${base}/requests`, {
      requestKey: randomUUID(),
      previewId: preview.id,
      sha256: preview.sha256,
    });
    expect(submitted.status).toBe(201);
    return (await submitted.json()).request;
  };
  const send = (
    cookie: string,
    request: { id: string; version: number },
    path: string,
    body: object,
    method = "PUT",
  ) =>
    call(cookie, method, `${base}/requests/${request.id}/${path}`, {
      requestKey: randomUUID(),
      expectedVersion: request.version,
      ...body,
    });
  let r = await submit("Plan inchangé");
  const R = `${base}/requests/${r.id}`;
  const mutate = async (cookie: string, path: string, body: object, method = "PUT") => {
    const response = await send(cookie, r, path, body, method);
    expect(response.status).toBe(method === "POST" ? 201 : 200);
    r = (await response.json()).request;
  };
  const decide = (choice: "approve" | "reject") =>
    mutate(b, "decisions", { basisHash: r.approvalBasisHash, choice, comment: "" }, "POST");
  // A cap and a local dependency. The drain below keeps Iris from launching while states are read.
  const plan = (revision: number, title = "Première") => ({
    format: "e3-plan-v1",
    budgetEur: 10,
    tasks: [
      {
        key: "one",
        title,
        deliverable: "Un reçu",
        criteria: ["Local"],
        dependencies: [],
        maxCostEur: 1,
      },
      {
        key: "two",
        title: "Seconde",
        deliverable: "Un reçu lié",
        criteria: ["Local"],
        dependencies: [
          {
            requestId: r.id,
            planRevision: revision,
            taskKey: "one",
            milestone: "simulation_completed",
          },
        ],
        maxCostEur: null,
      },
    ],
  });
  // Saves the plan and expects revision `revision` waiting for a decision.
  const replanned = async (cookie: string, revision: number, title: string) => {
    await mutate(cookie, "plan", { plan: plan(revision, title) });
    expect([r.plan.revision, r.state]).toEqual([revision, "awaiting_decision"]);
  };
  const { pool } = createDatabase(context.databaseUrl);
  await setExecutionDrain(pool, true);
  try {
    await mutate(a, "triage", { channel: "application", risk: "low", priority: 3 });
    await asRuleManagerC(() =>
      mutate(c, "decision-rule", {
        rule: {
          mode: "named",
          reviewerIds: [fixture.identities.b.id],
          businessReviewerIds: [],
          technicalReviewerIds: [],
          independent: true,
        },
      }),
    );
    await mutate(a, "plan", { plan: plan(1) });
    await decide("approve");
    const kept = (x: typeof r) => ({
      revision: x.plan.revision,
      version: x.version,
      approvalBasisHash: x.approvalBasisHash,
      history: x.planHistory.length,
      state: x.state,
      canAdmit: x.taskEligibility.map((t: { taskKey: string; canAdmit: boolean }) => [
        t.taskKey,
        t.canAdmit,
      ]),
    });
    const approved = kept(r);
    expect(approved).toMatchObject({ revision: 1, history: 1, state: "ready" });
    const plans = async () =>
      (
        await pool.query(
          "SELECT revision,delegated_session_id AS session FROM workflow_plans WHERE request_id=$1 ORDER BY revision",
          [r.id],
        )
      ).rows;
    const delegated = await plans();
    expect(delegated).toEqual([{ revision: 1, session: expect.any(String) }]);
    // The author, from a new session, sends the same plan with a new key.
    const fresh = await login("a");
    const same = { requestKey: randomUUID(), expectedVersion: r.version, plan: plan(2) };
    for (const attempt of ["first", "replay"]) {
      const response = await call(fresh, "PUT", `${R}/plan`, same);
      expect(response.status, attempt).toBe(200);
      expect(kept((await response.json()).request), attempt).toEqual(approved);
    }
    // Proposal §6 point 3: the approval stays, Iris's permission to launch alone is not renewed.
    expect(await plans()).toEqual(delegated);
    // The no-op recorded its key, and still checks the version it was read at.
    for (const [why, body, code] of [
      ["same key, another plan", { ...same, plan: plan(2, "Autre") }, "REQUEST_CONFLICT"],
      [
        "stale version",
        { ...same, requestKey: randomUUID(), expectedVersion: r.version - 1 },
        "REVISION_CONFLICT",
      ],
    ] as const) {
      const refused = await call(fresh, "PUT", `${R}/plan`, body);
      expect(refused.status, why).toBe(409);
      expect((await refused.json()).error.code, why).toBe(code);
    }
    // A plan in another request depends on this one: unchanged and live, its save is a no-op.
    let d = await submit("Plan dépendant");
    const saveDependent = async () => {
      // An invalidation bumps the dependent request's version; read it first.
      d = (await (await call(a, "GET", `${base}/requests/${d.id}`)).json()).request;
      const response = await send(a, d, "plan", {
        plan: {
          format: "e3-plan-v1",
          tasks: [
            {
              key: "after",
              title: "Après",
              deliverable: "Un reçu",
              criteria: ["Local"],
              dependencies: [
                {
                  requestId: r.id,
                  planRevision: 1,
                  taskKey: "one",
                  milestone: "simulation_completed",
                },
              ],
            },
          ],
        },
      });
      expect(response.status).toBe(200);
      d = (await response.json()).request;
      return d.plan.revision;
    };
    expect([await saveDependent(), await saveDependent()]).toEqual([1, 1]);
    // Controls: each writes revision + 1 and asks for a new decision.
    await replanned(fresh, 2, "Première, renommée");
    const [, renamed] = await plans();
    expect(renamed.session).toEqual(expect.any(String));
    expect(renamed.session).not.toBe(delegated[0].session);
    // Revision 2 invalidated the dependent plan: the same plan is now a new revision.
    expect(await saveDependent()).toBe(2);
    await decide("approve");
    expect(r.state).toBe("ready");
    await mutate(a, "revision", {
      title: "Plan inchangé, demande revue",
      objective: "Enregistrer deux fois le même plan",
      result: "Une seule version",
      criteria: ["L’accord reste"],
      impacts: "",
    });
    await replanned(a, 3, "Première, renommée");
    // Tech Lead: a refused plan is never a no-op; saving it again asks for a new decision.
    await decide("reject");
    // Representation 2 reports the refusal as DECISION_REQUIRED; the vote itself is current.
    expect([r.state, r.decisions.at(-1)]).toEqual([
      "awaiting_decision",
      expect.objectContaining({ choice: "reject", invalidated: false }),
    ]);
    await replanned(a, 4, "Première, renommée");
    // Saves the same plan and expects nothing to change, the approval included.
    const unchangedSave = async (title: string) => {
      const before = kept(r);
      expect(before.state).toBe("ready");
      await mutate(a, "plan", { plan: plan(r.plan.revision + 1, title) });
      expect(kept(r)).toEqual(before);
    };
    // Review probe A: a refusal of an earlier revision does not count once a changed revision
    // is approved; saving that one again keeps it.
    await decide("reject");
    await replanned(a, 5, "Première, deuxième");
    await decide("approve");
    await unchangedSave("Première, deuxième");
    // Only a refusal under the current rule counts: after a new rule and a new approval, the
    // same plan keeps that approval.
    await replanned(a, 6, "Première, troisième");
    await decide("reject");
    await asRuleManagerC(() =>
      mutate(c, "decision-rule", {
        rule: {
          mode: "one_of",
          reviewerIds: [fixture.identities.b.id],
          businessReviewerIds: [],
          technicalReviewerIds: [],
          independent: true,
        },
      }),
    );
    await decide("approve");
    await unchangedSave("Première, troisième");
    const project = fixture.projects.a;
    const [{ phase }] = (await pool.query("SELECT phase FROM projects WHERE id=$1", [project]))
      .rows;
    await pool.query("UPDATE projects SET phase=$2 WHERE id=$1", [
      project,
      phase === "mvp" ? "production" : "mvp",
    ]);
    try {
      await replanned(a, 7, "Première, troisième");
    } finally {
      await pool.query("UPDATE projects SET phase=$2 WHERE id=$1", [project, phase]);
    }
    await decide("approve");
    expect(r.state).toBe("ready");
    await asRuleManagerC(() => replanned(c, 8, "Première, troisième"));
    // At the revision limit, the same plan is still a no-op and a changed one is refused.
    let l = await submit("Plan au plafond");
    const single = (title: string) => ({
      format: "e3-plan-v1",
      tasks: [
        { key: "seule", title, deliverable: "Un reçu", criteria: ["Local"], dependencies: [] },
      ],
    });
    for (let n = 1; n <= E3Limits.planRevisions; n++) {
      const response = await send(a, l, "plan", { plan: single(`Version ${n}`) });
      expect(response.status).toBe(200);
      l = (await response.json()).request;
    }
    const last = single(`Version ${E3Limits.planRevisions}`);
    const atLimit = await send(a, l, "plan", { plan: last });
    expect(atLimit.status).toBe(200);
    const unchanged = (await atLimit.json()).request;
    expect([unchanged.plan.revision, unchanged.version]).toEqual([
      E3Limits.planRevisions,
      l.version,
    ]);
    const over = await send(a, l, "plan", { plan: single("Une de trop") });
    expect((await over.json()).error.code).toBe("LIMIT_EXCEEDED");
  } finally {
    await setExecutionDrain(pool, false);
    await pool.end();
  }
}, 60000);

it("E6-DOC-01, E6-ADR-01 et E6-METIERS-01 : versions, mandats et archives", async () => {
  const { a, b, c, e } = fixture.identities;
  const projectId = fixture.projects.a;
  const auth = {
    a: await login("a"),
    b: await login("b"),
    c: await login("c"),
    d: await login("d"),
    e: await login("e"),
  };
  const call = (who: keyof typeof auth, method: string, url: string, body?: unknown) =>
    fetch(apiOrigin + url, {
      method,
      headers: {
        cookie: auth[who],
        origin: context.webOrigin,
        "x-crewmunk-csrf": "1",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  const e3 = `/api/e3/projects/${projectId}`;
  const source = {
    kind: "direct",
    title: "Document local de contrôle",
    objective: "Rédiger un document synthétique",
    result: "Document versionné et relu",
    criteria: ["Texte et historique identiques"],
    impacts: "",
    target: { kind: "unqualified" },
  };
  const prepared = await call("a", "POST", `${e3}/submission-previews`, {
    requestKey: randomUUID(),
    source,
  });
  expect(prepared.status).toBe(201);
  const { preview } = E3SubmissionPreviewResponseSchema.parse(await prepared.json());
  expect(
    (
      await call("a", "POST", `${e3}/submission-previews/${preview.id}/confirm`, {
        sha256: preview.sha256,
      })
    ).status,
  ).toBe(200);
  const submitted = await call("a", "POST", `${e3}/requests`, {
    requestKey: randomUUID(),
    previewId: preview.id,
    sha256: preview.sha256,
  });
  expect(submitted.status).toBe(201);
  const { request } = E3RequestResponseSchema.parse(await submitted.json());
  const url = `/api/e6/projects/${projectId}/requests/${request.id}/document`;
  expect((await call("a", "GET", url)).status).toBe(404);
  const triaged = await call("a", "PUT", `${e3}/requests/${request.id}/triage`, {
    requestKey: randomUUID(),
    expectedVersion: request.version,
    channel: "documentation",
    risk: "low",
    priority: 0,
  });
  expect(triaged.status).toBe(200);

  let current = E6DocumentResponseSchema.parse(await (await call("a", "GET", url)).json());
  const { pool } = createDatabase(context.databaseUrl);
  const grant = async (userId: string, capability: string) =>
    pool.query("INSERT INTO project_capabilities(project_id,user_id,capability) VALUES($1,$2,$3)", [
      projectId,
      userId,
      capability,
    ]);
  const revoke = async (userId: string, capability: string) =>
    pool.query(
      "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability=$3",
      [projectId, userId, capability],
    );
  const generations = async () =>
    (
      await pool.query(
        "SELECT user_id,generation FROM workflow_authority_versions WHERE project_id=$1 AND user_id=ANY($2) ORDER BY user_id",
        [projectId, [a.id, b.id, c.id, e.id]],
      )
    ).rows;
  const command = (data: object) => ({
    requestKey: randomUUID(),
    expectedVersion: current.version,
    expectedRequestVersion: current.requestVersion,
    ...data,
  });
  const apply = async (who: keyof typeof auth, body: object) => {
    const result = await call(who, "POST", url, body);
    expect(result.status).toBe(200);
    expect(result.headers.get("cache-control")).toBe("no-store");
    current = E6DocumentResponseSchema.parse(await result.json());
  };
  const fail = async (who: keyof typeof auth, body: object, status: number, code: string) => {
    const result = await call(who, "POST", url, body);
    expect(result.status).toBe(status);
    expect(E3ErrorResponseSchema.parse(await result.json()).error.code).toBe(code);
  };
  const observed = () => {
    if (!current.draft || !current.basis) throw new Error("Le document n’a pas de base courante.");
    return { sha256: current.draft.sha256, basis: current.basis };
  };
  const approve = (who: keyof typeof auth) =>
    apply(who, command({ kind: "review", outcome: "approved", note: "", ...observed() }));
  const reviewCap = "project.review_document";
  const acceptCap = "project.accept_document";
  try {
    const baseline = await generations();
    const text = "Document synthétique\r\n Version originale — œuf 🚀. ";
    const sha256 = createHash("sha256").update(text).digest("hex");
    const initial = command({ kind: "draft", text });
    await apply("a", initial);
    expect(current.draft).toMatchObject({ text, sha256, requestRevision: 1 });
    await apply("a", initial);
    expect(current.version).toBe(1);
    const nominate = (reviewerId: string) =>
      command({ kind: "mandate", reviewerId, acceptorId: c.id });
    await fail("a", nominate(b.id), 403, "FORBIDDEN");
    await grant(a.id, reviewCap);
    await grant(b.id, reviewCap);
    await grant(c.id, acceptCap);
    await fail("a", nominate(a.id), 403, "SELF_REVIEW_FORBIDDEN");
    await apply("a", nominate(b.id));
    await fail("c", command({ kind: "accept", ...observed() }), 422, "DECISION_REQUIRED");
    await apply(
      "b",
      command({
        kind: "review",
        outcome: "changes_requested",
        note: "Réviser la dernière ligne.",
        ...observed(),
      }),
    );
    expect(current.status).toBe("changes_requested");
    await apply("a", command({ kind: "draft", text: "Version corrigée." }));
    await approve("b");
    await apply("c", command({ kind: "accept", ...observed() }));
    expect(current.status).toBe("accepted");
    const activeObservation = observed();
    const acceptedVersion = current.version;

    await revoke(b.id, reviewCap);
    current = E6DocumentResponseSchema.parse(await (await call("a", "GET", url)).json());
    expect(current.basis).toBeNull();
    expect(current.status).toBe("draft");
    await grant(b.id, reviewCap);
    current = E6DocumentResponseSchema.parse(await (await call("a", "GET", url)).json());
    expect(current.version).toBe(acceptedVersion);
    expect(current.basis).not.toBe(activeObservation.basis);
    expect(current.history.some((item) => "current" in item && item.current)).toBe(false);
    await fail("c", command({ kind: "accept", ...activeObservation }), 409, "REVISION_CONFLICT");

    await grant(e.id, reviewCap);
    await apply("a", nominate(e.id));
    const approveCurrent = command({
      kind: "review",
      outcome: "approved",
      note: "",
      ...observed(),
    });
    await fail("b", approveCurrent, 403, "NOT_ASSIGNED");
    await apply("e", approveCurrent);
    await apply("c", command({ kind: "accept", ...observed() }));
    expect(current.status).toBe("accepted");
    expect(await generations()).toEqual(baseline);

    const historical = await call("c", "GET", `${url}/revisions/1`);
    expect(historical.status).toBe(200);
    expect(E6DocumentRevisionResponseSchema.parse(await historical.json()).draft).toMatchObject({
      text,
      sha256,
      version: 1,
      requestRevision: 1,
    });
    expect((await call("d", "GET", url)).status).toBe(404);
    expect((await call("d", "GET", `${url}/revisions/1`)).status).toBe(404);
    expect((await call("d", "GET", url.replace(projectId, fixture.projects.b))).status).toBe(404);

    const staleAcceptance = command({ kind: "accept", ...observed() });
    const revised = await call("a", "PUT", `${e3}/requests/${request.id}/revision`, {
      requestKey: randomUUID(),
      expectedVersion: current.requestVersion,
      title: source.title,
      objective: "Modifier le contexte du document",
      result: source.result,
      criteria: source.criteria,
      impacts: "",
    });
    expect(revised.status).toBe(200);
    await fail("c", staleAcceptance, 409, "REVISION_CONFLICT");
    current = E6DocumentResponseSchema.parse(await (await call("a", "GET", url)).json());
    expect(current.status).toBe("draft");
    expect(current.basis).toBeNull();
    expect(current.history.filter((item) => item.kind === "accept")).toMatchObject([
      { current: false, actorId: c.id },
      { current: false, actorId: c.id },
    ]);

    const route = async (channel: E3Channel, version: number) => {
      const result = await call("a", "PUT", `${e3}/requests/${request.id}/triage`, {
        requestKey: randomUUID(),
        expectedVersion: version,
        channel,
        risk: "low",
        priority: 0,
      });
      expect(result.status).toBe(200);
      return E3RequestResponseSchema.parse(await result.json()).request;
    };
    const routed = await route("architecture", current.requestVersion);
    const planned = await call("a", "PUT", `${e3}/requests/${request.id}/plan`, {
      requestKey: randomUUID(),
      expectedVersion: routed.version,
      plan: {
        format: "e3-plan-v1",
        tasks: [
          {
            key: "schema",
            title: "Présenter le schéma",
            deliverable: "Note d’architecture",
            criteria: ["Décision argumentée"],
            dependencies: [],
          },
        ],
      },
    });
    expect(planned.status).toBe(200);
    const plan = E3RequestResponseSchema.parse(await planned.json()).request.plan;
    if (!plan) throw new Error("Révision de plan manquante.");
    current = E6DocumentResponseSchema.parse(await (await call("a", "GET", url)).json());
    const architecture = {
      kind: "adr",
      task: { requestId: request.id, planRevision: plan.revision, taskKey: "schema" },
      code: { commitSha: "a".repeat(40), path: "apps/api/src/app.ts" },
    };
    await fail(
      "a",
      command({
        kind: "draft",
        text,
        architecture: { ...architecture, task: { ...architecture.task, taskKey: "inconnue" } },
      }),
      404,
      "NOT_FOUND",
    );
    await apply("a", command({ kind: "draft", text, architecture }));
    const adrVersion = current.draft?.version;
    await approve("e");
    await apply("c", command({ kind: "accept", ...observed() }));

    const registry = `/api/e6/projects/${projectId}/architecture-register`;
    const entries = async () => {
      const result = await call("c", "GET", registry);
      expect(result.status).toBe(200);
      expect(result.headers.get("cache-control")).toBe("no-store");
      return E6ArchitectureRegistryResponseSchema.parse(await result.json()).items;
    };
    expect(await entries()).toEqual([
      {
        requestId: request.id,
        title: source.title,
        ownerId: a.id,
        status: "accepted",
        draftVersion: adrVersion,
        sha256,
        architecture,
      },
    ]);
    expect((await call("d", "GET", registry)).status).toBe(404);
    const contract = { ...architecture, kind: "contract" };
    await apply("a", command({ kind: "draft", text, architecture: contract }));
    expect((await entries())[0]).toMatchObject({ status: "draft", architecture: contract, sha256 });
    await route("documentation", current.requestVersion);
    expect((await entries())[0]).toMatchObject({ status: "archived" });
    const oldAdr = await call("c", "GET", `${url}/revisions/${adrVersion}`);
    expect(E6DocumentRevisionResponseSchema.parse(await oldAdr.json()).draft).toMatchObject({
      architecture,
      sha256,
      text,
    });

    const archivedDrafts: { version: number; text: string }[] = [];
    for (const channel of ["design", "marketing"] as const) {
      const state = await call("a", "GET", url);
      current = E6DocumentResponseSchema.parse(await state.json());
      await route(channel, current.requestVersion);
      current = E6DocumentResponseSchema.parse(await (await call("a", "GET", url)).json());
      const draft = `Livrable texte de recette pour le canal ${channel}.`;
      await fail(
        "a",
        command({ kind: "draft", text: draft, architecture }),
        400,
        "VALIDATION_ERROR",
      );
      await apply("a", command({ kind: "draft", text: draft }));
      expect(current.draft?.architecture).toBeUndefined();
      if (!current.draft) throw new Error("Brouillon métier absent.");
      archivedDrafts.push({ version: current.draft.version, text: draft });
      await fail("c", command({ kind: "accept", ...observed() }), 422, "DECISION_REQUIRED");
      await fail(
        "b",
        command({
          kind: "review",
          outcome: "approved",
          note: "",
          ...observed(),
        }),
        403,
        "NOT_ASSIGNED",
      );
      await approve("e");
      await apply("c", command({ kind: "accept", ...observed() }));
      expect(current.status).toBe("accepted");
    }
    await route("operations", current.requestVersion);
    const archived = E6DocumentResponseSchema.parse(await (await call("c", "GET", url)).json());
    expect(archived.actions).toEqual({
      draft: false,
      mandate: false,
      review: false,
      accept: false,
    });
    expect(
      archived.history.filter((item) => item.kind === "accept").every((item) => !item.current),
    ).toBe(true);
    for (const draft of archivedDrafts) {
      const saved = await call("c", "GET", `${url}/revisions/${draft.version}`);
      expect(saved.status).toBe(200);
      expect(E6DocumentRevisionResponseSchema.parse(await saved.json()).draft).toMatchObject(draft);
    }
    expect((await entries())[0]).toMatchObject({ status: "archived", architecture: contract });
  } finally {
    try {
      for (const who of [a, b, e]) await revoke(who.id, reviewCap);
      await revoke(c.id, acceptCap);
    } finally {
      await pool.end();
    }
  }
});

it("PAR01 : deux membres convertissent le même cadrage une seule fois sous leurs droits courants", async () => {
  const [owner, member, reader] = await Promise.all([login("a"), login("b"), login("e")]);
  const name = "Partage de créneaux";
  const initial = {
    objective: "Réserver une salle",
    audience: "Équipe",
    result: "Une réservation est visible",
    criteria: ["La date apparaît"],
  };
  const creation = await call(owner, "POST", "/api/e3/idea/projects", {
    organizationId: fixture.organizationId,
    name,
    requestKey: randomUUID(),
    content: initial,
  });
  expect(creation.status).toBe(201);
  const { project } = ProjectResponseSchema.parse(await creation.json());
  const base = `/api/e3/projects/${project.id}`;
  async function invite(who: string, cookie: string, canContribute: boolean) {
    const invitation = await call(owner, "POST", `/api/e1/projects/${project.id}/invitations`, {
      targetEmail: fixture.identities[who].email,
      canContribute,
    });
    expect(invitation.status).toBe(201);
    const { token } = CreateInvitationResponseSchema.parse(await invitation.json()).localDelivery;
    expect((await call(cookie, "POST", "/api/e1/invitations/accept", { token })).status).toBe(200);
  }
  await Promise.all([invite("b", member, true), invite("e", reader, false)]);
  async function preview(cookie: string, content: typeof initial) {
    const prepared = await call(cookie, "POST", `${base}/submission-previews`, {
      requestKey: randomUUID(),
      source: ideaSubmissionSource(name, content),
    });
    expect(prepared.status).toBe(201);
    const { preview: result } = E3SubmissionPreviewResponseSchema.parse(await prepared.json());
    const confirmed = await call(
      cookie,
      "POST",
      `${base}/submission-previews/${result.id}/confirm`,
      {
        sha256: result.sha256,
      },
    );
    expect(confirmed.status).toBe(200);
    return { requestKey: randomUUID(), previewId: result.id, sha256: result.sha256 };
  }
  const original = await preview(owner, initial);
  const content = { ...initial, criteria: [...initial.criteria, "La salle est indiquée"] };
  const change = { expectedRevision: 1, content };
  expect((await call(reader, "PUT", `${base}/idea`, change)).status).toBe(403);
  expect((await call(member, "PUT", `${base}/idea`, change)).status).toBe(200);
  const unchanged = await call(member, "PUT", `${base}/idea`, { content, expectedRevision: 2 });
  expect(unchanged.status).toBe(200);
  expect(await unchanged.json()).toMatchObject({ brief: { revision: 2 } });
  const submit = (cookie: string, body: typeof original, ideaRevision = 2) =>
    call(cookie, "POST", `${base}/requests`, { ...body, ideaRevision });
  expect((await submit(owner, original, 1)).status).toBe(409);
  expect((await submit(owner, original)).status).toBe(409);
  const [first, second] = await Promise.all([preview(owner, content), preview(member, content)]);
  expect((await submit(reader, first)).status).toBe(403);
  expect((await submit(member, first)).status).toBe(404);
  const responses = await Promise.all([submit(owner, first), submit(member, second)]);
  expect(responses.map((r) => r.status).sort()).toEqual([200, 201]);
  const a = E3RequestResponseSchema.parse(await responses[0].json()).request;
  const b = E3RequestResponseSchema.parse(await responses[1].json()).request;
  expect(a.id).toBe(b.id);
  expect(a.content.criteria).toEqual(content.criteria);
  expect(await (await call(reader, "GET", `${base}/idea`)).json()).toMatchObject({
    brief: { revision: 2, firstRequestId: a.id, content },
  });
  expect((await submit(member, { ...first, requestKey: randomUUID() })).status).toBe(404);
  const replays = await Promise.all([submit(owner, first), submit(member, second)]);
  for (const replay of replays) {
    expect(replay.status).toBe(200);
    expect(E3RequestResponseSchema.parse(await replay.json()).request.id).toBe(a.id);
  }
  const [loser, consumed] = responses[0].status === 200 ? [owner, first] : [member, second];
  expect(
    (await call(loser, "POST", `${base}/requests`, { ...consumed, requestKey: randomUUID() }))
      .status,
  ).toBe(409);
  const { pool } = createDatabase(context.databaseUrl);
  try {
    const revisions = await pool.query(
      "SELECT revision,content,actor_id,created_at FROM project_idea_brief_revisions WHERE project_id=$1 ORDER BY revision",
      [project.id],
    );
    expect(revisions.rows).toEqual([
      {
        revision: 1,
        content: initial,
        actor_id: fixture.identities.a.id,
        created_at: expect.any(Date),
      },
      { revision: 2, content, actor_id: fixture.identities.b.id, created_at: expect.any(Date) },
    ]);
    await expect(
      pool.query("DELETE FROM project_idea_brief_revisions WHERE project_id=$1 AND revision=1", [
        project.id,
      ]),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      pool.query(
        "UPDATE project_idea_brief_revisions SET content='{}'::jsonb WHERE project_id=$1 AND revision=2",
        [project.id],
      ),
    ).rejects.toMatchObject({ code: "23514" });
    const counts = await pool.query(
      `SELECT (SELECT count(*)::int FROM workflow_requests WHERE project_id=$1) AS requests,
              (SELECT count(*)::int FROM outbox_events WHERE project_id=$1 AND type='workflow.request_submitted') AS events,
              (SELECT count(*)::int FROM workflow_submission_previews WHERE project_id=$1 AND id=ANY($2::uuid[]) AND invalidated_at IS NOT NULL) AS consumed`,
      [project.id, [first.previewId, second.previewId]],
    );
    expect(counts.rows).toEqual([{ requests: 1, events: 1, consumed: 2 }]);
  } finally {
    await pool.end();
  }
});

it("modifier le droit de créer des projets conserve les générations du projet, un retrait les invalide", async () => {
  const { pool } = createDatabase(context.databaseUrl);
  const client = await pool.connect();
  const membership = [fixture.organizationId, fixture.identities.a.id];
  async function generations() {
    const { rows } = await client.query(
      `SELECT w.generation::int AS workflow, a.generation::int AS atelier
       FROM workflow_authority_versions w JOIN workshop_access_versions a USING (project_id,user_id)
       WHERE w.project_id=$1 AND w.user_id=$2`,
      [fixture.projects.a, fixture.identities.a.id],
    );
    expect(rows).toHaveLength(1);
    return rows[0];
  }
  try {
    await client.query("BEGIN");
    const initial = await generations();
    const changed = await client.query(
      "UPDATE organization_memberships SET can_create_projects=NOT can_create_projects WHERE organization_id=$1 AND user_id=$2",
      membership,
    );
    expect(changed.rowCount).toBe(1);
    expect(await generations()).toEqual(initial);
    await client.query(
      "DELETE FROM organization_memberships WHERE organization_id=$1 AND user_id=$2",
      membership,
    );
    const revoked = await generations();
    expect(revoked.atelier).toBeGreaterThan(initial.atelier);
    expect(revoked.workflow).toBeGreaterThan(initial.workflow);
  } finally {
    await client.query("ROLLBACK");
    client.release();
    await pool.end();
  }
});

it("PAR03 : deux membres reprennent un commit et partagent leur première demande après retrait du dépôt privé", async () => {
  const [owner, member, reader] = await Promise.all([login("a"), login("b"), login("e")]);
  const repoDir = mkdtempSync(path.join(context.stateRoot, "par03-source-"));
  const gitBytes = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "commit.gpgSign=false",
        "-c",
        "user.name=Recette",
        "-c",
        "user.email=recette@example.invalid",
        ...args,
      ],
      {
        cwd: repoDir,
        env: { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
      },
    );
  const git = (...args: string[]) =>
    gitBytes(...args)
      .toString("utf8")
      .trim();
  const qualifyBuild = process.env.CREWMUNK_PAR03_BUILD_NATIVE === "1";
  const webFile = "agenda.ts";
  const webSource = (appointment: string) =>
    `const appointment: string = ${appointment};\ndocument.querySelector("main")?.append(appointment);\n`;
  const token = "fixture-private-credential-par03";
  vi.stubEnv(testTokenEnv, token);
  const { pool } = createDatabase(context.databaseUrl);
  try {
    git("init", "--quiet", "--template=", "--object-format=sha1", "--initial-branch=main");
    git("commit", "--quiet", "--allow-empty", "-m", "Socle");
    const main = git("rev-parse", "HEAD");
    git("checkout", "--quiet", "-b", sampleRef);
    const privateFile = "plan-interne.txt";
    writeFileSync(path.join(repoDir, privateFile), "Contenu de recette privé\n");
    if (qualifyBuild) writeFileSync(path.join(repoDir, webFile), webSource("42"));
    git("add", "--", privateFile, ...(qualifyBuild ? [webFile] : []));
    git("commit", "--quiet", "-m", "Version mobile");
    const selected = git("rev-parse", "HEAD");
    const tree = git("rev-parse", "HEAD^{tree}");
    const blob = git("rev-parse", `HEAD:${privateFile}`);
    const initialRefs = git("show-ref", "--heads");
    let contentsAccess = true;
    let offline = false;
    githubTransport.mockImplementation(async (url, init) => {
      const target = new URL(String(url));
      expect(target.origin).toBe("https://api.github.com");
      const root = `/repos/${sampleRepo}`;
      expect(target.pathname === root || target.pathname.startsWith(`${root}/`)).toBe(true);
      expect(init?.method).toBe("GET");
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${token}`);
      const resource = decodeURIComponent(target.pathname.slice(root.length));
      if (offline) return new Response(null, { status: 503 });
      if (resource === "")
        return Response.json({
          id: repoId,
          full_name: sampleRepo,
          private: true,
          visibility: "private",
        });
      if (!contentsAccess) return new Response(null, { status: 403 });
      const tip = git("rev-parse", sampleRef);
      if (resource === "/branches") {
        const branches = [
          { name: "main", commit: { sha: main } },
          { name: sampleRef, commit: { sha: tip } },
        ];
        return Response.json(
          target.searchParams.get("per_page") === "1" ? branches.slice(0, 1) : branches,
        );
      }
      if (resource === `/branches/${sampleRef}`)
        return Response.json({
          name: sampleRef,
          commit: { sha: tip, commit: { tree: { sha: git("rev-parse", `${sampleRef}^{tree}`) } } },
        });
      if (resource === `/git/trees/${tree}`)
        return Response.json({
          sha: tree,
          truncated: false,
          tree: [
            ...(qualifyBuild
              ? [
                  {
                    path: webFile,
                    mode: "100644",
                    type: "blob",
                    sha: git("rev-parse", `${selected}:${webFile}`),
                  },
                ]
              : []),
            { path: privateFile, mode: "100644", type: "blob", sha: blob },
          ],
        });
      return new Response(null, { status: 404 });
    });
    const organizationId = fixture.organizationId;
    const query = new URLSearchParams({ organizationId, repository: sampleRepo });
    const list = `/api/e3/git/repositories?organizationId=${organizationId}`;
    const branchesUrl = `/api/e3/git/branches?${query}`;
    const creationUrl = "/api/e3/git/projects";
    const content = {
      objective: "Retrouver les rendez-vous",
      audience: "Clients",
      result: "Une liste apparaît",
      criteria: ["Le rendez-vous apparaît dans la liste"],
    };
    const creation = {
      name: "Agenda de l’équipe",
      organizationId,
      requestKey: randomUUID(),
      repository: sampleRepo,
      branch: sampleRef,
      expectedSha: selected,
      content,
    };
    expect((await call(member, "GET", branchesUrl)).status).toBe(403);
    expect((await call(member, "POST", creationUrl, creation)).status).toBe(403);
    expect(
      (await call(owner, "GET", `/api/e3/git/repositories?organizationId=${randomUUID()}`)).status,
    ).toBe(403);
    expect(
      (await call(owner, "POST", creationUrl, { ...creation, organizationId: randomUUID() }))
        .status,
    ).toBe(403);
    expect(
      (await call(owner, "POST", creationUrl, { ...creation, repository: "autre/refuse" })).status,
    ).toBe(404);
    expect(
      (
        await call(owner, "POST", creationUrl, {
          ...creation,
          repository: "https://git.invalid/lecture",
        })
      ).status,
    ).toBe(400);
    expect(githubTransport).not.toHaveBeenCalled();
    expect(await (await call(owner, "GET", list)).json()).toEqual({ repositories: [sampleRepo] });
    expect(await (await call(owner, "GET", branchesUrl)).json()).toEqual({
      branches: [
        { name: "main", sha: main },
        { name: sampleRef, sha: selected },
      ],
    });
    const mismatched = await call(owner, "POST", creationUrl, { ...creation, expectedSha: main });
    expect(mismatched.status).toBe(409);
    expect((await mismatched.json()).error.code).toBe("GIT_BRANCH_CHANGED");
    const created = await Promise.all([
      call(owner, "POST", creationUrl, creation),
      call(owner, "POST", creationUrl, creation),
    ]);
    expect(created.map((r) => r.status).sort()).toEqual([200, 201]);
    const ids = await Promise.all(
      created.map(async (r) => ProjectResponseSchema.parse(await r.json()).project.id),
    );
    expect(ids[0]).toBe(ids[1]);
    const projectId = ids[0];
    if (!projectId) throw new Error("Projet PAR03 absent.");
    const base = `/api/e3/projects/${projectId}`;
    const briefPath = `${base}/idea`;
    expect(git("show-ref", "--heads")).toBe(initialRefs);
    if (qualifyBuild) {
      writeFileSync(path.join(repoDir, webFile), webSource(JSON.stringify("Rendez-vous")));
      git("add", "--", webFile);
    }
    git("commit", "--quiet", "--allow-empty", "-m", "Avance externe de la branche");
    const newHead = git("rev-parse", "HEAD");
    expect(newHead).not.toBe(selected);
    const finalRefs = git("show-ref", "--heads");
    const calls = githubTransport.mock.calls.length;
    expect((await call(owner, "POST", creationUrl, creation)).status).toBe(200);
    expect(
      (await call(owner, "POST", creationUrl, { ...creation, expectedSha: newHead })).status,
    ).toBe(409);
    expect((await call(member, "GET", briefPath)).status).toBe(404);
    expect(githubTransport).toHaveBeenCalledTimes(calls);
    const stale = await call(owner, "POST", creationUrl, { ...creation, requestKey: randomUUID() });
    expect(stale.status).toBe(409);
    expect((await stale.json()).error.code).toBe("GIT_BRANCH_CHANGED");
    for (const [cookie, who, canContribute] of [
      [member, "b", true],
      [reader, "e", false],
    ] as const) {
      const invitation = await call(owner, "POST", `/api/e1/projects/${ids[0]}/invitations`, {
        targetEmail: fixture.identities[who].email,
        canContribute,
      });
      expect(invitation.status).toBe(201);
      const delivery = CreateInvitationResponseSchema.parse(await invitation.json()).localDelivery;
      expect(
        (await call(cookie, "POST", "/api/e1/invitations/accept", { token: delivery.token }))
          .status,
      ).toBe(200);
    }
    const beforeReader = githubTransport.mock.calls.length;
    const readerView = await call(reader, "GET", briefPath);
    expect(readerView.status).toBe(200);
    expect(await readerView.json()).toEqual({
      brief: { revision: 1, content, firstRequestId: null },
    });
    const membership = [organizationId, fixture.identities.e.id];
    const permit = await pool.query(
      "UPDATE organization_memberships SET can_create_projects=true WHERE organization_id=$1 AND user_id=$2 AND NOT can_create_projects",
      membership,
    );
    expect(permit.rowCount).toBe(1);
    try {
      expect(await (await call(reader, "GET", list)).json()).toEqual({ repositories: [] });
      expect((await call(reader, "GET", branchesUrl)).status).toBe(404);
      expect(
        (
          await call(reader, "POST", creationUrl, {
            ...creation,
            requestKey: randomUUID(),
            expectedSha: newHead,
          })
        ).status,
      ).toBe(404);
      expect(githubTransport).toHaveBeenCalledTimes(beforeReader);
    } finally {
      await pool.query(
        "UPDATE organization_memberships SET can_create_projects=false WHERE organization_id=$1 AND user_id=$2",
        membership,
      );
    }
    for (const cookie of [owner, member]) {
      const res = await call(cookie, "GET", briefPath);
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      const data = IdeaBriefResponseSchema.parse(await res.json());
      expect(data.gitOrigin).toEqual({
        repository: sampleRepo,
        repositoryId: repoId,
        visibility: "private",
        branch: sampleRef,
        sha: selected,
        manifest: "absent",
        rootEntries: qualifyBuild ? [webFile, privateFile] : [privateFile],
        scripts: [],
        truncated: false,
      });
    }
    await expect(
      pool.query(
        "UPDATE project_git_origins SET origin=jsonb_set(origin,'{sha}',to_jsonb($2::text)) WHERE project_id=$1",
        [ids[0], newHead],
      ),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      pool.query("DELETE FROM project_git_origins WHERE project_id=$1", [ids[0]]),
    ).rejects.toMatchObject({ code: "23514" });
    const build = qualifyBuild
      ? compileImportedWeb(context.stateRoot, {
          imported: gitBytes("cat-file", "blob", `${selected}:${webFile}`),
          head: gitBytes("cat-file", "blob", `${newHead}:${webFile}`),
        })
      : undefined;
    if (build) {
      expect(build.attempts.map(({ blob }) => blob)).toEqual([
        git("rev-parse", `${selected}:${webFile}`),
        git("rev-parse", `${newHead}:${webFile}`),
      ]);
    }
    contentsAccess = false;
    expect(await (await call(owner, "GET", list)).json()).toEqual({ repositories: [] });
    for (const cookie of [owner, member]) {
      const res = await call(cookie, "GET", briefPath);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        brief: { revision: 1, content, firstRequestId: null },
      });
    }
    offline = true;
    const revised = { ...content, criteria: [...content.criteria, "La date est lisible"] };
    const edit = await call(member, "PUT", briefPath, { expectedRevision: 1, content: revised });
    expect(edit.status).toBe(200);
    expect(await edit.json()).toEqual({
      brief: { revision: 2, content: revised, firstRequestId: null },
      gitOriginUnavailable: true,
    });
    const callsBeforeSubmission = githubTransport.mock.calls.length;
    const prepared = await call(member, "POST", `${base}/submission-previews`, {
      requestKey: randomUUID(),
      source: ideaSubmissionSource(creation.name, revised),
    });
    expect(prepared.status).toBe(201);
    const { preview } = E3SubmissionPreviewResponseSchema.parse(await prepared.json());
    expect(
      (
        await call(member, "POST", `${base}/submission-previews/${preview.id}/confirm`, {
          sha256: preview.sha256,
        })
      ).status,
    ).toBe(200);
    const req = await call(member, "POST", `${base}/requests`, {
      ideaRevision: 2,
      previewId: preview.id,
      sha256: preview.sha256,
      requestKey: randomUUID(),
    });
    expect(req.status).toBe(201);
    const { request } = E3RequestResponseSchema.parse(await req.json());
    expect(githubTransport).toHaveBeenCalledTimes(callsBeforeSubmission);
    for (const cookie of [owner, member]) {
      const result = await call(cookie, "GET", `${base}/requests/${request.id}`);
      expect(result.status).toBe(200);
      const text = await result.text();
      expect(JSON.parse(text).request.content.criteria).toEqual(revised.criteria);
      for (const secret of [sampleRepo, sampleRef, privateFile, selected, token])
        expect(text).not.toContain(secret);
      expect(await (await call(cookie, "GET", briefPath)).json()).toMatchObject({
        brief: { firstRequestId: request.id },
        gitOriginUnavailable: true,
      });
    }
    offline = false;
    contentsAccess = true;
    if (build) {
      for (const actor of [owner, member]) {
        const response = await call(actor, "GET", briefPath);
        expect(response.status).toBe(200);
        const brief = IdeaBriefResponseSchema.parse(await response.json());
        expect(brief.gitOrigin?.sha).toBe(selected);
        expect(brief.brief?.firstRequestId).toBe(request.id);
      }
    }
    let removalStatus = 0;
    githubTransport.mockImplementationOnce(async () => {
      // Remove B while B's authorized request is waiting for GitHub's metadata response.
      const removal = await fetch(
        `${apiOrigin}/api/e1/projects/${ids[0]}/members/${fixture.identities.b.id}`,
        {
          method: "DELETE",
          headers: { cookie: owner, origin: context.webOrigin, "x-crewmunk-csrf": "1" },
        },
      );
      removalStatus = removal.status;
      return Response.json({
        id: repoId,
        full_name: sampleRepo,
        private: true,
        visibility: "private",
      });
    });
    const interrupted = await call(member, "GET", briefPath);
    expect(removalStatus).toBe(200);
    expect(interrupted.status).toBe(404);
    expect(await interrupted.text()).not.toContain(privateFile);
    expect(git("show-ref", "--heads")).toBe(finalRefs);
    expect(git("rev-parse", "HEAD^")).toBe(selected);
    expect(git("status", "--porcelain")).toBe("");
    if (build) {
      const fingerprint = (value: string) => createHash("sha256").update(value).digest("hex");
      writeFileSync(
        path.join(context.stateRoot, "par03-build-result.json"),
        JSON.stringify({
          build,
          importedSha: selected,
          currentHeadSha: newHead,
          projectSha256: fingerprint(projectId),
          firstRequestSha256: fingerprint(request.id),
          sameProjectAndPinnedShaSeenByBothMembers: true,
          firstRequestSubmissionStatus: req.status,
          gitHistoryUnchangedByApplication: true,
        }),
        { flag: "wx", mode: 0o600 },
      );
    }
  } finally {
    githubTransport.mockReset();
    vi.unstubAllEnvs();
    await pool.end();
    rmSync(repoDir, { recursive: true });
  }
}, 120_000);

// L1-O1 / L4-RES-CAP-API (contract 2.5, 2.6, 2.8): the access administrator changes one right of
// another member under that member's authority generation, with an audit row; never their own.
it("CAP-GRANT an access administrator grants and revokes one right of another member", async () => {
  const [admin, manager, target] = await Promise.all([login("accessOnly"), login("a"), login("e")]);
  const e1 = `/api/e1/projects/${fixture.projects.a}`;
  const adminId = fixture.identities.accessOnly.id;
  const targetId = fixture.identities.e.id;
  const read = (cookie: string, pathname: string) =>
    fetch(apiOrigin + pathname, { headers: { cookie, "x-crewmunk-project-representation": "3" } });
  const grants = async () => {
    const r = await read(admin, `${e1}/capability-grants`);
    expect(r.status).toBe(200);
    return CapabilityGrantsResponseSchema.parse(await r.json());
  };
  const version = async (userId: string) => {
    const listed = (await grants()).members.find((member) => member.userId === userId);
    // A missing member is a failure, not version "1".
    if (!listed) throw new Error(`${userId} is missing from the capability listing`);
    return listed.version;
  };
  const held = async (cookie: string) =>
    ProjectResponseSchema.parse(await (await read(cookie, e1)).json()).project.capabilities;
  const audit = async () =>
    ProjectAccessAuditResponseSchema.parse(await (await read(admin, `${e1}/access-audit`)).json())
      .events;
  const command = async (userId: string, action: string, capability: string) => ({
    commandId: randomUUID(),
    action,
    capability,
    expectedVersion: await version(userId),
  });
  const change = async (cookie: string, userId: string, body: unknown) => {
    const r = await call(cookie, "POST", `${e1}/members/${userId}/capabilities`, body);
    const json = await r.json();
    return { status: r.status, code: json.error?.code, json };
  };

  const listed = await grants();
  expect(listed.capabilities).not.toContain("project.read");
  expect(listed.capabilities).not.toContain("project.build_candidate");
  expect(listed.members.find((member) => member.userId === adminId)?.editable).toBe(false);
  expect(listed.members.find((member) => member.userId === targetId)?.editable).toBe(true);
  // CAP-LIST-01 (CI-05): the listing carries the rights held under each version.
  expect(
    listed.members.find((member) => member.userId === targetId)?.capabilities,
    "CAP-LIST-01",
  ).toEqual(await held(target));
  // A non-administrator cannot read the grant state.
  expect((await read(manager, `${e1}/capability-grants`)).status).toBe(403);

  const selfGrant = await change(
    admin,
    adminId,
    await command(adminId, "grant", "project.accept_candidate"),
  );
  const selfRevoke = await change(
    admin,
    adminId,
    await command(adminId, "revoke", "project.manage_access"),
  );
  expect(
    [selfGrant.status, selfGrant.code, selfRevoke.status, selfRevoke.code],
    "CAP-SELF-01 an administrator changed their own rights",
  ).toEqual([403, "SELF_ACCESS_CHANGE", 403, "SELF_ACCESS_CHANGE"]);
  expect(await held(admin)).toEqual(["project.manage_access", "project.read"]);

  // d is a member of project B only; unknown and membership-bound rights are refused.
  const outsider = await change(admin, fixture.identities.d.id, {
    ...(await command(targetId, "grant", "project.review_plans")),
  });
  const unknown = await change(
    admin,
    targetId,
    await command(targetId, "grant", "project.everything"),
  );
  const readRight = await change(
    admin,
    targetId,
    await command(targetId, "revoke", "project.read"),
  );
  const forbidden = await change(
    manager,
    targetId,
    await command(targetId, "grant", "project.review_plans"),
  );
  expect(
    [outsider, unknown, readRight, forbidden].map(({ status, code }) => [status, code]),
    "CAP-REFUSAL-01",
  ).toEqual([
    [404, "NOT_FOUND"],
    [400, "VALIDATION_ERROR"],
    [400, "VALIDATION_ERROR"],
    [403, "FORBIDDEN"],
  ]);
  expect(await held(target)).toEqual(["project.read"]);

  // A replay of the same command returns its first result once; another payload is refused.
  const before = (await audit()).length;
  const grantPilot = await command(targetId, "grant", "project.propose_pilot");
  const first = await change(admin, targetId, grantPilot);
  const again = await change(admin, targetId, grantPilot);
  const reused = await change(admin, targetId, {
    ...grantPilot,
    capability: "project.review_plans",
  });
  expect(first.status).toBe(200);
  expect(Number(first.json.version), "CAP-VERSION-01 a change kept its version").toBeGreaterThan(
    Number(grantPilot.expectedVersion),
  );
  expect([again.status, again.json], "CAP-REPLAY-01 a replay changed the result").toEqual([
    200,
    first.json,
  ]);
  expect([reused.status, reused.code]).toEqual([409, "REQUEST_CONFLICT"]);
  const events = await audit();
  expect(events.length - before, "CAP-REPLAY-01 a replay wrote a second audit row").toBe(1);
  expect(events[0], "CAP-AUDIT-01 the audit hides the target or the right").toMatchObject({
    type: "project.capability_granted",
    actorUserId: adminId,
    targetUserId: targetId,
    capability: "project.propose_pilot",
  });
  expect(await held(target)).toEqual(["project.propose_pilot", "project.read"]);

  // An open stream of the target observes the revocation as a new authorized revision. Any write
  // to project_capabilities bumps that revision (0032 trigger), so this shows the command's write
  // reaches the stream, not a stream guard of the command's own; the re-read checks the rights.
  const stream = await fetch(`${apiOrigin}/api/e6/projects/${fixture.projects.a}/stream`, {
    headers: { cookie: target },
  });
  expect(stream.status).toBe(200);
  if (!stream.body) throw new Error("CAP-STREAM-01 the stream has no body");
  const reader = stream.body.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  const revision = async () => {
    for (;;) {
      const end = buffered.indexOf("\n\n");
      if (end >= 0) {
        const frame = buffered.slice(0, end);
        buffered = buffered.slice(end + 2);
        const match = /^event: revision\ndata: (.+)$/m.exec(frame);
        if (match?.[1]) return Number(JSON.parse(match[1]).revision);
        continue;
      }
      const entry = await reader.read();
      if (entry.done) return null;
      buffered += decoder.decode(entry.value, { stream: true });
    }
  };
  try {
    const opened = await revision();
    const revoked = await change(
      admin,
      targetId,
      await command(targetId, "revoke", "project.propose_pilot"),
    );
    expect(revoked.status).toBe(200);
    expect(await revision(), "CAP-STREAM-01 the open stream missed the revocation").toBeGreaterThan(
      opened ?? 0,
    );
    expect(await held(target), "CAP-STREAM-01").toEqual(["project.read"]);
  } finally {
    await reader.cancel();
  }

  // Two edits under the same version: one commits, the other meets a stable conflict. Both
  // rights sit outside the E3 authority set, so only the capability version (0045) orders them.
  const shared = await version(targetId);
  const raced = await Promise.all(
    ["project.review_document", "project.use_workshop"].map((capability) =>
      change(admin, targetId, {
        commandId: randomUUID(),
        action: "grant",
        capability,
        expectedVersion: shared,
      }),
    ),
  );
  expect(
    raced.map(({ status, code }) => [status, code ?? null]).sort(),
    "CAP-STALE-01 two edits under one version both committed",
  ).toEqual([
    [200, null],
    [409, "REVISION_CONFLICT"],
  ]);
  const winner = raced.find(({ status }) => status === 200)?.json.capability;
  expect(await held(target)).toEqual([winner, "project.read"].sort());
  const stale = await change(admin, targetId, {
    commandId: randomUUID(),
    action: "revoke",
    capability: winner,
    expectedVersion: shared,
  });
  expect([stale.status, stale.code], "CAP-STALE-01 a stale version committed").toEqual([
    409,
    "REVISION_CONFLICT",
  ]);
  const restored = await change(admin, targetId, await command(targetId, "revoke", winner));
  expect(restored.status).toBe(200);
  expect(await held(target)).toEqual(["project.read"]);

  // CAP-LIST-02: like /members and the command, the listing leaves out a project member who left
  // the organization, so it never offers an action the command answers with 404.
  const { pool } = createDatabase(context.databaseUrl);
  const organization = [fixture.projects.a, targetId];
  try {
    await pool.query(
      "DELETE FROM organization_memberships WHERE organization_id=(SELECT organization_id FROM projects WHERE id=$1) AND user_id=$2",
      organization,
    );
    expect(
      (await grants()).members.map((member) => member.userId),
      "CAP-LIST-02 a former organization member is listed",
    ).not.toContain(targetId);
  } finally {
    await pool.query(
      "INSERT INTO organization_memberships(organization_id,user_id) SELECT organization_id,$2 FROM projects WHERE id=$1 ON CONFLICT DO NOTHING",
      organization,
    );
  }

  // CAP-METERED-01 (DECISIONS D-B): only a holder of the metered right grants it; anyone with
  // manage_access may still withdraw it.
  const metered = "project.admit_metered_run";
  const adminMetered = [fixture.projects.a, adminId, metered];
  try {
    const refusedMetered = await change(admin, targetId, await command(targetId, "grant", metered));
    expect(
      [refusedMetered.status, refusedMetered.code],
      "CAP-METERED-01 a granter without the metered right granted it",
    ).toEqual([403, "FORBIDDEN"]);
    expect(await held(target)).toEqual(["project.read"]);
    await pool.query("INSERT INTO project_capabilities VALUES($1,$2,$3)", adminMetered);
    const generations = async () =>
      (
        await pool.query(
          `SELECT generation::text AS e3, plan_author_generation::text AS author,
             reviewer_generation::text AS reviewer
           FROM workflow_authority_versions WHERE project_id=$1 AND user_id=$2`,
          [fixture.projects.a, targetId],
        )
      ).rows[0];
    const beforeGrant = await generations();
    const grantedMetered = await change(admin, targetId, await command(targetId, "grant", metered));
    expect(grantedMetered.status, "CAP-METERED-01 a holder could not grant it").toBe(200);
    // CAP-METERED-02 (0047): the metered right fences pilot admission and claim through the E3
    // generation only; the plan-author and reviewer generations, and so plan votes, stay put.
    const afterGrant = await generations();
    expect(
      [Number(afterGrant.e3) - Number(beforeGrant.e3), afterGrant.author, afterGrant.reviewer],
      "CAP-METERED-02 the metered right moved a role generation",
    ).toEqual([1, beforeGrant.author, beforeGrant.reviewer]);
    await pool.query(
      "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability=$3",
      adminMetered,
    );
    const revokedMetered = await change(
      admin,
      targetId,
      await command(targetId, "revoke", metered),
    );
    expect(revokedMetered.status, "CAP-METERED-01 the revocation was refused").toBe(200);
    expect(await held(target)).toEqual(["project.read"]);
  } finally {
    await pool.query(
      "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability=$3",
      adminMetered,
    );
    await pool.end();
  }
});

it("API-S5-1 the list tells each reader whether a plan decision waits on them", async () => {
  const [a, b, c, e, d] = await Promise.all([
    login("a"),
    login("b"),
    login("c"),
    login("e"),
    login("d"),
  ]);
  const project = fixture.projects.a;
  const base = `/api/e3/projects/${project}`;
  const send = (
    cookie: string,
    method: string,
    url: string,
    body?: unknown,
    representation: string | null = "3",
  ) =>
    fetch(apiOrigin + base + url, {
      method,
      headers: {
        cookie,
        origin: context.webOrigin,
        "x-crewmunk-csrf": "1",
        ...(representation && { "x-crewmunk-project-representation": representation }),
        ...(body !== undefined && { "content-type": "application/json" }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
  const prepared = await send(a, "POST", "/submission-previews", {
    requestKey: randomUUID(),
    source: {
      kind: "direct",
      title: "File de revue par lecteur",
      objective: "Dire à chacun ce qui l’attend",
      result: "Une liste ordonnée",
      criteria: ["Le compte est juste"],
      impacts: "Aucun",
      target: { kind: "unqualified" },
    },
  });
  const { preview } = await prepared.json();
  await send(a, "POST", `/submission-previews/${preview.id}/confirm`, { sha256: preview.sha256 });
  const submitted = await send(a, "POST", "/requests", {
    requestKey: randomUUID(),
    previewId: preview.id,
    sha256: preview.sha256,
  });
  expect(submitted.status).toBe(201);
  let r = (await submitted.json()).request;
  const mutate = async (cookie: string, path: string, body: object, method = "PUT") => {
    const response = await send(cookie, method, `/requests/${r.id}/${path}`, {
      requestKey: randomUUID(),
      expectedVersion: r.version,
      ...body,
    });
    expect(response.status, path).toBe(method === "POST" && path !== "cancel" ? 201 : 200);
    r = (await response.json()).request;
  };
  // The reader's row: its queue, or "absent" when the representation carries none.
  const queue = async (cookie: string, representation: string | null = "3") => {
    const listed = await send(cookie, "GET", "/requests", undefined, representation);
    expect(listed.status).toBe(200);
    const body = E3RequestsResponseSchema.parse(await listed.json());
    const row = body.requests.find((x) => x.id === r.id);
    return row && ("reviewQueue" in row ? row.reviewQueue : "absent");
  };
  const readers = async () => ({ a: await queue(a), b: await queue(b), e: await queue(e) });
  await mutate(a, "triage", { channel: "application", risk: "low", priority: 1 });
  expect(await readers(), "API-S5-1 a request without a plan has no decision").toEqual({
    a: null,
    b: null,
    e: null,
  });
  // D16: c, lent the manager right, names a and b; a then writes the plan.
  await asRuleManagerC(() =>
    mutate(c, "decision-rule", {
      rule: {
        mode: "one_of",
        reviewerIds: [fixture.identities.a.id, fixture.identities.b.id],
        businessReviewerIds: [],
        technicalReviewerIds: [],
        independent: true,
      },
    }),
  );
  await mutate(a, "plan", {
    plan: {
      format: "e3-plan-v1",
      tasks: [
        {
          key: "file",
          title: "File",
          deliverable: "Un reçu",
          criteria: ["Local"],
          dependencies: [],
        },
      ],
    },
  });
  // The author named in the rule is not asked to decide their own plan, nor a mere reader.
  expect(await readers(), "API-S5-1 needs-you after the plan").toEqual({
    a: "waiting_on_others",
    b: "needs_you",
    e: "waiting_on_others",
  });
  expect((await send(d, "GET", "/requests")).status, "API-S5-1 an outsider read the list").toBe(
    404,
  );
  // N-1: representations 2 and none never carry the field, in the list or the detail.
  expect([await queue(b, "2"), await queue(b, null)], "API-S5-1 N-1 list").toEqual([
    "absent",
    "absent",
  ]);
  const detail = async (cookie: string, representation: string | null = "3") =>
    (await (await send(cookie, "GET", `/requests/${r.id}`, undefined, representation)).json())
      .request;
  expect((await detail(b)).reviewQueue, "API-S5-1 the detail disagrees with the list").toBe(
    "needs_you",
  );
  expect("reviewQueue" in (await detail(b, "2")), "API-S5-1 N-1 detail").toBe(false);
  expect("reviewQueue" in (await detail(b, null)), "API-S5-1 N-1 detail").toBe(false);
  const { pool } = createDatabase(context.databaseUrl);
  const reviewRight = [project, fixture.identities.b.id];
  const revoke = () =>
    pool.query(
      "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability='project.review_plans'",
      reviewRight,
    );
  const regrant = () =>
    pool.query(
      "INSERT INTO project_capabilities(project_id,user_id,capability) VALUES($1,$2,'project.review_plans') ON CONFLICT DO NOTHING",
      reviewRight,
    );
  try {
    await revoke();
    expect(await queue(b), "API-S5-1 a revoked reviewer is still asked").toBe("waiting_on_others");
    await regrant();
    expect(await queue(b)).toBe("needs_you");
    await mutate(
      b,
      "decisions",
      { basisHash: r.approvalBasisHash, choice: "approve", comment: "" },
      "POST",
    );
    expect(await readers(), "API-S5-1 decided").toEqual({
      a: "decided",
      b: "decided",
      e: "decided",
    });
    // A new reviewer generation voids b's vote: the decision waits on b again.
    await revoke();
    await regrant();
    expect(await readers(), "API-S5-1 stale generation").toEqual({
      a: "waiting_on_others",
      b: "needs_you",
      e: "waiting_on_others",
    });
    r = await detail(a);
    await mutate(a, "cancel", {}, "POST");
    expect(await queue(b), "API-S5-1 a cancelled request still waits").toBe(null);
  } finally {
    await regrant();
    await pool.end();
  }
});

// API-S5-1 review fix: the list's per-reader projection must not hold the project write lock.
const currentRead = (cookie: string, pathname: string) =>
  fetch(apiOrigin + pathname, {
    headers: { cookie, "x-crewmunk-project-representation": "3" },
  });
it("API-S5-1 the request list is read without the project write lock", async () => {
  const b = await login("b");
  const { pool } = createDatabase(context.databaseUrl);
  const holder = await pool.connect();
  try {
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM projects WHERE id=$1 FOR UPDATE", [fixture.projects.a]);
    const listed = await Promise.race([
      currentRead(b, `/api/e3/projects/${fixture.projects.a}/requests`).then((r) => r.status),
      new Promise((resolve) => setTimeout(() => resolve("blocked"), 3000)),
    ]);
    expect(listed, "API-S5-1 a held project write lock blocked the list").toBe(200);
  } finally {
    await holder.query("ROLLBACK");
    holder.release();
    await pool.end();
  }
});

// UI-FLOW U4 (D54): a decided plan not yet started reads in the list as its detail does, so Work
// lists an approved plan under "to start" and never a refused one.
it("UI-FLOW-U4 the list reads a decided plan's state as its detail does", async () => {
  const [a, b, c, e] = await Promise.all([login("a"), login("b"), login("c"), login("e")]);
  const base = `/api/e3/projects/${fixture.projects.a}`;
  const send = (
    cookie: string,
    method: string,
    url: string,
    body?: unknown,
    representation: string | null = "3",
  ) =>
    fetch(apiOrigin + base + url, {
      method,
      headers: {
        cookie,
        origin: context.webOrigin,
        "x-crewmunk-csrf": "1",
        ...(representation && { "x-crewmunk-project-representation": representation }),
        ...(body !== undefined && { "content-type": "application/json" }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
  // A request planned by a and decided by b, the only other reviewer the rule names.
  const decided = async (title: string, choice: "approve" | "reject") => {
    const { preview } = await (
      await send(a, "POST", "/submission-previews", {
        requestKey: randomUUID(),
        source: {
          kind: "direct",
          title,
          objective: "Lire l’état décidé dans la liste",
          result: "La même lecture que le détail",
          criteria: ["La liste et le détail concordent"],
          impacts: "Aucun",
          target: { kind: "unqualified" },
        },
      })
    ).json();
    await send(a, "POST", `/submission-previews/${preview.id}/confirm`, { sha256: preview.sha256 });
    const submitted = await send(a, "POST", "/requests", {
      requestKey: randomUUID(),
      previewId: preview.id,
      sha256: preview.sha256,
    });
    expect(submitted.status).toBe(201);
    let r = (await submitted.json()).request;
    const mutate = async (cookie: string, part: string, body: object, method = "PUT") => {
      const response = await send(cookie, method, `/requests/${r.id}/${part}`, {
        requestKey: randomUUID(),
        expectedVersion: r.version,
        ...body,
      });
      expect(response.status, part).toBe(method === "POST" ? 201 : 200);
      r = (await response.json()).request;
    };
    await mutate(a, "triage", { channel: "application", risk: "low", priority: 1 });
    await asRuleManagerC(() =>
      mutate(c, "decision-rule", {
        rule: {
          mode: "one_of",
          reviewerIds: [fixture.identities.a.id, fixture.identities.b.id],
          businessReviewerIds: [],
          technicalReviewerIds: [],
          independent: true,
        },
      }),
    );
    await mutate(a, "plan", {
      plan: {
        format: "e3-plan-v1",
        tasks: [
          {
            key: "lancer",
            title: "Lancer",
            deliverable: "Un reçu",
            criteria: ["L"],
            dependencies: [],
          },
        ],
      },
    });
    await mutate(b, "decisions", { basisHash: r.approvalBasisHash, choice, comment: "" }, "POST");
    return r;
  };
  const approved = await decided("Plan approuvé, prêt à lancer", "approve");
  const refused = await decided("Plan refusé", "reject");
  // The reader's row: its state and queue, the queue "absent" when the representation has none.
  const row = async (cookie: string, id: string, representation: string | null = "3") => {
    const listed = await send(cookie, "GET", "/requests", undefined, representation);
    expect(listed.status).toBe(200);
    const found = E3RequestsResponseSchema.parse(await listed.json()).requests.find(
      (x) => x.id === id,
    );
    return found && [found.state, "reviewQueue" in found ? found.reviewQueue : "absent"];
  };
  const detail = async (cookie: string, id: string) =>
    (await (await send(cookie, "GET", `/requests/${id}`)).json()).request.state;
  // D57: which decision a plan that still reads awaiting_decision holds; "absent" without one.
  const decisionOf = async (cookie: string, id: string, representation: string | null = "3") => {
    const listed = await send(cookie, "GET", "/requests", undefined, representation);
    const found = E3RequestsResponseSchema.parse(await listed.json()).requests.find(
      (x) => x.id === id,
    );
    return found && ("decided" in found ? found.decided : "absent");
  };
  expect(
    [
      await decisionOf(a, approved.id),
      await decisionOf(a, refused.id),
      await decisionOf(e, approved.id),
      await decisionOf(a, approved.id, "2"),
      await decisionOf(a, approved.id, null),
    ],
    "D57 the list says which decision a plan awaiting_decision holds",
  ).toEqual(["absent", "rejected", "approved", "absent", "absent"]);
  // D57: the detail says the same as the list; representations 2 and none carry no `decided` key.
  const detailDecision = async (
    cookie: string,
    id: string,
    representation: string | null = "3",
  ) => {
    const { request } = await (
      await send(cookie, "GET", `/requests/${id}`, undefined, representation)
    ).json();
    return "decided" in request ? request.decided : "absent";
  };
  expect(
    [
      await detailDecision(e, approved.id),
      await detailDecision(a, refused.id),
      await detailDecision(a, approved.id),
      await detailDecision(e, approved.id, "2"),
      await detailDecision(e, approved.id, null),
      await detailDecision(a, refused.id, "2"),
    ],
    "D57 the detail says which decision a plan awaiting_decision holds",
  ).toEqual(["approved", "rejected", "absent", "absent", "absent", "absent"]);
  expect(
    [await row(a, approved.id), await detail(a, approved.id)],
    "UI-FLOW-U4 an approved plan a can start is not ready in the list",
  ).toEqual([["ready", "decided"], "ready"]);
  expect(
    [await row(a, refused.id), await detail(a, refused.id)],
    "UI-FLOW-U4 a refused plan read as ready",
  ).toEqual([["awaiting_decision", "decided"], "awaiting_decision"]);
  // e cannot start a run: the row keeps the detail's answer for that reader.
  expect(
    [await row(e, approved.id), await detail(e, approved.id)],
    "UI-FLOW-U4 the list and the detail disagree for a reader who cannot start",
  ).toEqual([["awaiting_decision", "decided"], "awaiting_decision"]);
  // N-1: representations 2 and none keep the stored state.
  expect(
    [await row(a, approved.id, "2"), await row(a, approved.id, null)],
    "UI-FLOW-U4 N-1 list",
  ).toEqual([
    ["awaiting_decision", "absent"],
    ["awaiting_decision", "absent"],
  ]);
  // The run waits in the queue (its job deferred, as in the worker suite), then runs.
  const { pool } = createDatabase(context.databaseUrl);
  try {
    await pool.query(`
      CREATE FUNCTION e3_qa_defer_list_job() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        NEW.start_after := clock_timestamp() + interval '1 hour';
        RETURN NEW;
      END $$;
      CREATE TRIGGER e3_qa_defer_list_job BEFORE INSERT ON crewmunk_e3_jobs.job
        FOR EACH ROW EXECUTE FUNCTION e3_qa_defer_list_job();
    `);
    let runId: string;
    try {
      const admitted = await send(a, "POST", `/requests/${approved.id}/tasks/lancer/runs`, {
        requestKey: randomUUID(),
        expectedVersion: approved.version,
        basisHash: approved.approvalBasisHash,
        planRevision: approved.plan?.revision,
      });
      expect(admitted.status).toBe(202);
      runId = E3AdmitResponseSchema.parse(await admitted.json()).run.id;
    } finally {
      await pool.query(`
        DROP TRIGGER e3_qa_defer_list_job ON crewmunk_e3_jobs.job;
        DROP FUNCTION e3_qa_defer_list_job();
      `);
    }
    expect(await row(a, approved.id), "UI-FLOW-U4 a queued run").toEqual(["queued", "decided"]);
    const released = await pool.query(
      `UPDATE crewmunk_e3_jobs.job SET start_after=clock_timestamp()-interval '1 second'
       WHERE id=$1 AND state='created' AND start_after>clock_timestamp()`,
      [runId],
    );
    expect(released.rowCount).toBe(1);
    // A done run keeps its stored state, though its detail could start it again.
    await expect
      .poll(async () => (await row(a, approved.id))?.[0], { timeout: 12000, interval: 100 })
      .toBe("simulated");
  } finally {
    await pool.end();
  }
});

// The list cost per planned request, measured on a project holding the 100-request maximum.
// Measured at 8.08 queries per planned row (one decision reading each); more means a regression.
const perRowQueryBound = 9;
// UI-FLOW U4: the expected count for the fixture below (one task, one vote, no question,
// dependency, budget, packet or run), derived from the code, not yet measured: a decided plan not
// yet started also reads its state as its detail does. The list's decision reading is 9 (the 8
// above, less the pending reviewer check, plus the voter's generation and authority);
// listRequestState is 19 (row, revisions, project, the same reading 9, questions, runs, suspended
// tasks, slot, request author, plan author, voter). 28 per row, plus the list's 8 fixed statements
// over 20 rows: 28.4. The retest measures it; record the measure here.
const decidedRowExpectedQueries = 29;
// Reads the list of `count` planned requests as b, 21 times, and returns the worst per-row count.
async function listCost(name: string, count: number, queue: "needs_you" | "decided") {
  const [a, b, c] = await Promise.all([login("a"), login("b"), login("c")]);
  const created = await call(a, "POST", "/api/e3/idea/projects", {
    organizationId: fixture.organizationId,
    name,
    requestKey: randomUUID(),
    content: { audience: "", objective: "Mesurer la liste", result: "", criteria: [] },
  });
  expect(created.status).toBe(201);
  const project = ProjectResponseSchema.parse(await created.json()).project.id;
  const { pool } = createDatabase(context.databaseUrl);
  try {
    for (const [who, capabilities] of [
      ["a", ["project.manage_workflow"]],
      [
        "b",
        [
          "project.read",
          "project.review_plans",
          ...(queue === "decided" ? ["project.admit_recipe"] : []),
        ],
      ],
      ["c", ["project.read", "project.manage_workflow"]],
    ] as const) {
      const id = fixture.identities[who].id;
      await pool.query(
        "INSERT INTO project_memberships(project_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING",
        [project, id],
      );
      for (const capability of capabilities)
        await pool.query(
          "INSERT INTO project_capabilities(project_id,user_id,capability) VALUES($1,$2,$3) ON CONFLICT DO NOTHING",
          [project, id, capability],
        );
    }
  } finally {
    await pool.end();
  }
  const base = `/api/e3/projects/${project}`;
  const json = async (cookie: string, method: string, url: string, body: object) => {
    const response = await call(cookie, method, base + url, body);
    expect(response.status, url).toBeLessThan(300);
    return response.json();
  };
  for (let i = 0; i < count; i++) {
    const { preview } = await json(a, "POST", "/submission-previews", {
      requestKey: randomUUID(),
      source: {
        kind: "direct",
        title: `Mesure ${i}`,
        objective: "Lire la liste",
        result: "Une file",
        criteria: ["Mesurée"],
        impacts: "Aucun",
        target: { kind: "unqualified" },
      },
    });
    await json(a, "POST", `/submission-previews/${preview.id}/confirm`, { sha256: preview.sha256 });
    let { request } = await json(a, "POST", "/requests", {
      requestKey: randomUUID(),
      previewId: preview.id,
      sha256: preview.sha256,
    });
    const step = async (cookie: string, segment: string, body: object, method = "PUT") => {
      ({ request } = await json(cookie, method, `/requests/${request.id}/${segment}`, {
        requestKey: randomUUID(),
        expectedVersion: request.version,
        ...body,
      }));
    };
    await step(a, "triage", { channel: "application", risk: "low", priority: 1 });
    await step(c, "decision-rule", {
      rule: {
        mode: "named",
        reviewerIds: [fixture.identities.b.id],
        businessReviewerIds: [],
        technicalReviewerIds: [],
        independent: true,
      },
    });
    await step(a, "plan", {
      plan: {
        format: "e3-plan-v1",
        tasks: [
          { key: "une", title: "Une", deliverable: "Un reçu", criteria: ["L"], dependencies: [] },
        ],
      },
    });
    if (queue === "decided")
      await step(
        b,
        "decisions",
        { basisHash: request.approvalBasisHash, choice: "approve", comment: "" },
        "POST",
      );
  }
  // Count the statements of the one connection that serves the list (the worker shares the pool).
  const pg = createRequire(path.resolve("packages/db/package.json"))("pg");
  const original = pg.Client.prototype.query;
  const perClient = new Map<object, number>();
  let listClient: object | undefined;
  pg.Client.prototype.query = function (this: object, ...args: unknown[]) {
    perClient.set(this, (perClient.get(this) ?? 0) + 1);
    const text = typeof args[0] === "string" ? args[0] : (args[0] as { text?: string })?.text;
    if (text?.includes("visible_state")) listClient = this;
    return original.apply(this, args);
  };
  const samples: { ms: number; queries: number }[] = [];
  try {
    for (let i = 0; i < 21; i++) {
      perClient.clear();
      listClient = undefined;
      const started = performance.now();
      const response = await currentRead(b, `${base}/requests`);
      const ms = performance.now() - started;
      const { requests } = E3RequestsResponseSchema.parse(await response.json());
      expect(requests).toHaveLength(count);
      expect(new Set(requests.map((x) => x.reviewQueue))).toEqual(new Set([queue]));
      expect(new Set(requests.map((x) => x.state))).toEqual(
        new Set([queue === "decided" ? "ready" : "awaiting_decision"]),
      );
      if (i > 0) samples.push({ ms, queries: listClient ? (perClient.get(listClient) ?? 0) : -1 });
    }
  } finally {
    pg.Client.prototype.query = original;
  }
  const sorted = (values: number[]) => [...values].sort((x, y) => x - y);
  const ms = sorted(samples.map((x) => x.ms));
  const queries = sorted(samples.map((x) => x.queries));
  console.log(
    `API-S5-1 list cost ${JSON.stringify({
      queue,
      rows: count,
      samples: samples.length,
      latencyMs: {
        median: Math.round(ms[10] ?? 0),
        p95: Math.round(ms[18] ?? 0),
        max: Math.round(ms.at(-1) ?? 0),
      },
      queries: { median: queries[10], max: queries.at(-1), perRow: (queries.at(-1) ?? 0) / count },
    })}`,
  );
  return (queries.at(-1) ?? Number.POSITIVE_INFINITY) / count;
}
it("API-S5-1 list cost: a reviewer reads 100 planned requests", async () => {
  expect(
    await listCost("Coût de la file de revue", 100, "needs_you"),
    "API-S5-1 the per-row query count regressed",
  ).toBeLessThanOrEqual(perRowQueryBound);
}, 300_000);
it("UI-FLOW-U4 list cost: 20 decided plans, expected 29 queries per row for this fixture", async () => {
  expect(
    await listCost("Coût des plans décidés", 20, "decided"),
    "UI-FLOW-U4 a decided plan's row cost more than this fixture's expected count",
  ).toBeLessThanOrEqual(decidedRowExpectedQueries);
}, 300_000);

// TASK-KANBAN K1 (D60, D61): the task board. A task of the project's open plans is a card once
// its plan is approved or once it ran on the current plan revision; its column comes from that
// last run, then from the request detail's own eligibility for the reader.
type BoardTask = E3TaskBoardResponse["tasks"][number];
// A project of its own, so the board holds only the test's requests: a creates it (Can manage),
// c sets the rules, b reviews, e only reads; d stays outside.
async function boardProject(name: string) {
  const [a, b, c, e] = await Promise.all([login("a"), login("b"), login("c"), login("e")]);
  const created = await call(a, "POST", "/api/e3/idea/projects", {
    organizationId: fixture.organizationId,
    name,
    requestKey: randomUUID(),
    content: { audience: "", objective: "Suivre les tâches", result: "", criteria: [] },
  });
  expect(created.status).toBe(201);
  const project = ProjectResponseSchema.parse(await created.json()).project.id;
  const { pool } = createDatabase(context.databaseUrl);
  try {
    for (const [who, capabilities] of [
      ["b", ["project.read", "project.review_plans"]],
      ["c", ["project.read", "project.manage_workflow"]],
      ["e", ["project.read"]],
    ] as const) {
      const id = fixture.identities[who].id;
      await pool.query("INSERT INTO project_memberships(project_id,user_id) VALUES($1,$2)", [
        project,
        id,
      ]);
      for (const capability of capabilities)
        await pool.query(
          "INSERT INTO project_capabilities(project_id,user_id,capability) VALUES($1,$2,$3)",
          [project, id, capability],
        );
    }
  } finally {
    await pool.end();
  }
  const base = `/api/e3/projects/${project}`;
  const json = async (cookie: string, method: string, url: string, body?: object) => {
    const response = await call(cookie, method, base + url, body);
    expect(response.status, url).toBeLessThan(300);
    return response.json();
  };
  // A request a plans with `tasks` (given its id), under c's rule naming b; b approves it unless
  // `approve` is false. Returns the request as its last command left it.
  const request = async (
    title: string,
    tasks: (id: string) => object[],
    { approve = true, risk = "low" } = {},
  ) => {
    const { preview } = await json(a, "POST", "/submission-previews", {
      requestKey: randomUUID(),
      source: {
        kind: "direct",
        title,
        objective: "Suivre les tâches du plan",
        result: "Une carte par tâche",
        criteria: ["La colonne est juste"],
        impacts: "Aucun",
        target: { kind: "unqualified" },
      },
    });
    await json(a, "POST", `/submission-previews/${preview.id}/confirm`, { sha256: preview.sha256 });
    let { request: r } = await json(a, "POST", "/requests", {
      requestKey: randomUUID(),
      previewId: preview.id,
      sha256: preview.sha256,
    });
    const step = async (cookie: string, segment: string, body: object, method = "PUT") => {
      ({ request: r } = await json(cookie, method, `/requests/${r.id}/${segment}`, {
        requestKey: randomUUID(),
        expectedVersion: r.version,
        ...body,
      }));
    };
    await step(a, "triage", { channel: "application", risk, priority: 1 });
    await step(c, "decision-rule", {
      rule: {
        mode: "named",
        reviewerIds: [fixture.identities.b.id],
        businessReviewerIds: [],
        technicalReviewerIds: [],
        independent: true,
      },
    });
    await step(a, "plan", { plan: { format: "e3-plan-v1", tasks: tasks(r.id) } });
    if (approve)
      await step(
        b,
        "decisions",
        { basisHash: r.approvalBasisHash, choice: "approve", comment: "" },
        "POST",
      );
    return r;
  };
  const admit = (r: { id: string; version: number; approvalBasisHash: string }, task: string) =>
    call(a, "POST", `${base}/requests/${r.id}/tasks/${task}/runs`, {
      requestKey: randomUUID(),
      expectedVersion: r.version,
      basisHash: r.approvalBasisHash,
      planRevision: 1,
    });
  const board = (cookie: string, representation: string | null = "3") =>
    fetch(`${apiOrigin}${base}/task-board`, {
      headers: {
        cookie,
        ...(representation && { "x-crewmunk-project-representation": representation }),
      },
    });
  const cards = async (cookie: string): Promise<BoardTask[]> => {
    const response = await board(cookie);
    expect(response.status, "TASK-BOARD the board read").toBe(200);
    return ((await response.json()) as E3TaskBoardResponse).tasks;
  };
  return { a, b, c, e, base, json, request, admit, board, cards };
}
const task = (key: string, dependencies: object[] = []) => ({
  key,
  title: `Tâche ${key}`,
  deliverable: "Un reçu",
  criteria: ["L"],
  dependencies,
});
// Two tasks of one plan, the second waiting on the first's simulation.
const linkedTasks = (first: string) => (id: string) => [
  task(first),
  task("suite", [
    { requestId: id, planRevision: 1, taskKey: first, milestone: "simulation_completed" },
  ]),
];

it("TASK-BOARD-1 a task goes to start, in progress, done, and frees the task waiting on it", async () => {
  const { a, request, admit, cards } = await boardProject("Tableau des tâches, colonnes");
  const r = await request("Deux tâches liées", linkedTasks("guide"));
  const card = (
    taskKey: string,
    column: BoardTask["column"],
    runState: BoardTask["runState"],
    canAdmit: boolean,
    blockedReasons: BoardTask["blockedReasons"],
  ) => ({
    requestId: r.id,
    requestTitle: "Deux tâches liées",
    taskKey,
    title: `Tâche ${taskKey}`,
    column,
    runState,
    // K2: a finished last run carries its finish time, which orders « Terminées ».
    finishedAt: runState && !["queued", "running"].includes(runState) ? expect.any(String) : null,
    canAdmit,
    blockedReasons,
    dependsOn: taskKey === "suite" ? [{ requestId: r.id, taskKey: "guide" }] : [],
  });
  expect(await cards(a), "TASK-BOARD-1 before the launch").toEqual([
    card("guide", "to_start", null, true, []),
    card("suite", "blocked", null, false, ["DEPENDENCY_BLOCKED"]),
  ]);
  // The run is held while it runs, so the board reads it in progress.
  let release!: () => void;
  const hold: NonNullable<typeof heldGuide> = {
    release: new Promise<void>((resolve) => {
      release = resolve;
    }),
  };
  heldGuide = hold;
  try {
    const admitted = await admit(r, "guide");
    expect(admitted.status).toBe(202);
    const runId = E3AdmitResponseSchema.parse(await admitted.json()).run.id;
    await expect.poll(() => hold.startedRunId, { timeout: 12000, interval: 100 }).toBe(runId);
    expect(await cards(a), "TASK-BOARD-1 while it runs").toEqual([
      card("guide", "in_progress", "running", false, []),
      card("suite", "blocked", null, false, ["DEPENDENCY_BLOCKED"]),
    ]);
  } finally {
    heldGuide = undefined;
    release();
  }
  await expect
    .poll(async () => (await cards(a))[0]?.runState, { timeout: 12000, interval: 100 })
    .toBe("simulated");
  expect(await cards(a), "TASK-BOARD-1 once the worker is done").toEqual([
    card("guide", "done", "simulated", false, []),
    card("suite", "to_start", null, true, []),
  ]);
  // D61 point 4: a last run of unknown outcome is blocked, « À vérifier », whatever admission
  // would say. The run is seeded without a slot reservation, so it holds no execution slot.
  const { pool } = createDatabase(context.databaseUrl);
  const seed = await pool.connect();
  try {
    const id = randomUUID();
    await seed.query("BEGIN");
    await seed.query(
      `INSERT INTO workflow_runs(id,request_id,plan_revision,task_key,actor_id,admitted_session_id,
         request_key,fingerprint,basis_hash)
       VALUES($1,$2,1,'suite',$3,'synthetic',gen_random_uuid(),$4,$4)`,
      [id, r.id, fixture.identities.a.id, "d".repeat(64)],
    );
    await seed.query(
      `UPDATE workflow_runs SET state='running',started_at=clock_timestamp(),lease_owner=gen_random_uuid(),
         lease_until=clock_timestamp()+interval '1 minute',lease_generation=1 WHERE id=$1`,
      [id],
    );
    await seed.query(
      `UPDATE workflow_runs SET state='uncertain',reason='RECOVERY_REQUIRED',finished_at=clock_timestamp(),
         lease_owner=NULL,lease_until=NULL,lease_generation=2 WHERE id=$1`,
      [id],
    );
    await seed.query("COMMIT");
  } catch (error) {
    await seed.query("ROLLBACK");
    throw error;
  } finally {
    seed.release();
    await pool.end();
  }
  expect(await cards(a), "TASK-BOARD-1 a run of unknown outcome").toEqual([
    card("guide", "done", "simulated", false, []),
    card("suite", "blocked", "uncertain", false, []),
  ]);
}, 60_000);

it("TASK-BOARD-2 a reader without the launch right sees the same columns and launches nothing", async () => {
  const { a, e, request, cards } = await boardProject("Tableau des tâches, lecteur");
  await request("Deux tâches liées", linkedTasks("une"));
  const [manager, reader] = [await cards(a), await cards(e)];
  expect(reader.map((x) => [x.taskKey, x.column])).toEqual([
    ["une", "to_start"],
    ["suite", "blocked"],
  ]);
  expect(reader.map((x) => [x.taskKey, x.column])).toEqual(
    manager.map((x) => [x.taskKey, x.column]),
  );
  expect(manager.map((x) => x.canAdmit)).toEqual([true, false]);
  expect(reader.map((x) => [x.canAdmit, x.blockedReasons])).toEqual([
    [false, ["MISSING_CAPABILITY"]],
    [false, ["MISSING_CAPABILITY", "DEPENDENCY_BLOCKED"]],
  ]);
});

it("TASK-BOARD-3 a waiting plan, a cancelled request and another project give no card", async () => {
  const one = await boardProject("Tableau des tâches, périmètre");
  const other = await boardProject("Tableau des tâches, autre projet");
  const single = () => [task("une")];
  const approved = await one.request("Plan approuvé", single);
  await one.request("Plan en attente", single, { approve: false });
  const cancelled = await one.request("Demande annulée", single);
  await one.json(one.a, "POST", `/requests/${cancelled.id}/cancel`, {
    requestKey: randomUUID(),
    expectedVersion: cancelled.version,
  });
  const elsewhere = await other.request("Autre projet", single);
  expect((await one.cards(one.a)).map((x) => x.requestId)).toEqual([approved.id]);
  expect((await other.cards(other.a)).map((x) => x.requestId)).toEqual([elsewhere.id]);
  // A non-member reads no board, as on the request list.
  const outsider = await one.board(await login("d"));
  expect(outsider.status).toBe(404);
  expect((await outsider.json()).error.code).toBe("NOT_FOUND");
});

it("TASK-BOARD-4 every card to start or blocked says what its request's detail says", async () => {
  const { a, b, e, base, request, cards } = await boardProject("Tableau des tâches, détail");
  await request("Deux tâches liées", linkedTasks("une"));
  await request("Risque moyen", () => [task("une")], { risk: "medium" });
  const seen = new Set<string>();
  for (const cookie of [a, b, e])
    for (const x of await cards(cookie)) {
      expect(["to_start", "blocked"]).toContain(x.column);
      seen.add(x.column);
      const detail = await (await currentRead(cookie, `${base}/requests/${x.requestId}`)).json();
      const eligibility = detail.request.taskEligibility.find(
        (y: { taskKey: string }) => y.taskKey === x.taskKey,
      );
      expect(
        { canAdmit: x.canAdmit, blockedReasons: x.blockedReasons },
        `TASK-BOARD-4 ${x.requestTitle} « ${x.taskKey} »`,
      ).toEqual({ canAdmit: eligibility.canAdmit, blockedReasons: eligibility.blockedReasons });
    }
  expect([...seen].sort()).toEqual(["blocked", "to_start"]);
});

// TASK-BOARD-5: the board's statements for the fixture below (one task, one vote, no question,
// dependency, budget or packet; reader b), derived from the code. Fixed whatever the number of
// requests: BEGIN, the session, the project's access, the requests, their last runs, COMMIT: 6.
// A request whose every task runs or ran adds nothing. An open request (a task with no run, or
// whose last run failed or was cancelled) adds one reading: 19, as listRequestState on the U4
// fixture above (row, revisions, project, decision reading 9, questions, runs, suspended tasks,
// slot, request author, plan author, voter). Counted on the board's own transaction only, since
// the session check before it may use the same connection. Measured by the author (K1): 6 for 1
// and for 20 finished requests, 386 with 20 open ones added, so 19 per open request.
const boardFixedStatements = 6;
const boardOpenRequestStatements = 19;
// The statements of the transaction that serves the board (the worker shares the pool).
async function boardStatements(cookie: string, base: string) {
  const pg = createRequire(path.resolve("packages/db/package.json"))("pg");
  const original = pg.Client.prototype.query;
  const sent = new Map<object, string[]>();
  let board: { client: object; at: number } | undefined;
  pg.Client.prototype.query = function (this: object, ...args: unknown[]) {
    const text =
      (typeof args[0] === "string" ? args[0] : (args[0] as { text?: string })?.text) ?? "";
    const texts = sent.get(this) ?? [];
    sent.set(this, [...texts, text]);
    if (text.includes("DISTINCT ON (run.request_id,run.task_key)"))
      board = { client: this, at: texts.length };
    return original.apply(this, args);
  };
  try {
    const response = await currentRead(cookie, `${base}/task-board`);
    expect(response.status).toBe(200);
    await response.json();
  } finally {
    pg.Client.prototype.query = original;
  }
  if (!board) return Number.POSITIVE_INFINITY;
  const { client, at } = board;
  const texts = sent.get(client) ?? [];
  const begin = texts.findLastIndex((text, i) => i < at && text.startsWith("BEGIN"));
  const commit = texts.indexOf("COMMIT", at);
  return begin < 0 || commit < 0 ? Number.POSITIVE_INFINITY : commit - begin + 1;
}
it("TASK-BOARD-5 the board costs the same for 1 and 20 finished requests, and 19 per open one", async () => {
  const { a, b, base, request, admit } = await boardProject("Tableau des tâches, coût");
  const finished = async (i: number) => {
    const r = await request(`Terminée ${i}`, () => [task("une")]);
    const admitted = await admit(r, "une");
    expect(admitted.status).toBe(202);
    await expect
      .poll(
        async () =>
          (await (await call(a, "GET", `${base}/requests/${r.id}`)).json()).request.runs[0]?.state,
        { timeout: 12000, interval: 100 },
      )
      .toBe("simulated");
  };
  // The worst of three reads: the count is deterministic, the worker only shares the pool.
  const cost = async () =>
    Math.max(
      await boardStatements(b, base),
      await boardStatements(b, base),
      await boardStatements(b, base),
    );
  await finished(0);
  const one = await cost();
  for (let i = 1; i < 20; i++) await finished(i);
  const twenty = await cost();
  for (let i = 0; i < 20; i++) await request(`Ouverte ${i}`, () => [task("une")]);
  const open = await cost();
  const perOpen = (open - twenty) / 20;
  console.log(`TASK-BOARD-5 board cost ${JSON.stringify({ one, twenty, open, perOpen })}`);
  expect(twenty, "TASK-BOARD-5 the fixed cost grew with finished requests").toBe(one);
  expect(twenty, "TASK-BOARD-5 the fixed cost regressed").toBeLessThanOrEqual(boardFixedStatements);
  expect(perOpen, "TASK-BOARD-5 an open request cost more than derived").toBeLessThanOrEqual(
    boardOpenRequestStatements,
  );
}, 300_000);

it("TASK-BOARD-7 a target named under two milestones is one dependsOn entry", async () => {
  const { a, request, cards } = await boardProject("Tableau des tâches, jalons");
  const r = await request("Deux jalons", (id) => [
    task("guide"),
    task("suite", [
      { requestId: id, planRevision: 1, taskKey: "guide", milestone: "simulation_completed" },
      { requestId: id, planRevision: 1, taskKey: "guide", milestone: "business_accepted" },
    ]),
  ]);
  const suite = (await cards(a)).find((x) => x.taskKey === "suite");
  expect(suite?.dependsOn).toEqual([{ requestId: r.id, taskKey: "guide" }]);
  // The finish time of a card that never ran is null.
  expect(suite?.finishedAt).toBeNull();
});

// A live run holds the only execution slot: a waiting task, of its request or another, is not
// offered, and says so; the slot a run left unresolved keeps its own, different wait (CRV-19).
it("SLOT-BUSY-1 a live run holding the only slot shows a team wait, which clears when it frees", async () => {
  const { a, base, request, admit, cards } = await boardProject("Tableau des tâches, créneau");
  const one = await request("Une exécution tient le créneau", () => [task("guide"), task("deux")]);
  const other = await request("Une autre demande attend", () => [task("trois")]);
  const waits = async () =>
    (await cards(a))
      .map((x) => [x.taskKey, x.column, x.canAdmit, x.blockedReasons])
      .sort(([x], [y]) => String(x).localeCompare(String(y)));
  expect(await waits(), "SLOT-BUSY-00 control: nothing holds the slot").toEqual([
    ["deux", "to_start", true, []],
    ["guide", "to_start", true, []],
    ["trois", "to_start", true, []],
  ]);
  let release!: () => void;
  const hold: NonNullable<typeof heldGuide> = {
    release: new Promise<void>((resolve) => {
      release = resolve;
    }),
  };
  heldGuide = hold;
  try {
    const admitted = await admit(one, "guide");
    expect(admitted.status).toBe(202);
    const runId = E3AdmitResponseSchema.parse(await admitted.json()).run.id;
    await expect.poll(() => hold.startedRunId, { timeout: 12000, interval: 100 }).toBe(runId);
    const busy = ["EXECUTION_SLOT_BUSY"];
    expect(await waits(), "SLOT-BUSY-01 the board offers a task the slot refuses").toEqual([
      ["deux", "blocked", false, busy],
      ["guide", "in_progress", false, []],
      ["trois", "blocked", false, busy],
    ]);
    for (const [r, key] of [
      [one, "deux"],
      [other, "trois"],
    ] as const) {
      const read = (current: Record<string, string>) =>
        fetch(`${apiOrigin}${base}/requests/${r.id}`, { headers: { cookie: a, ...current } });
      const waiting = async (current: Record<string, string>) =>
        (await (await read(current)).json()).request.taskEligibility.find(
          (x: { taskKey: string }) => x.taskKey === key,
        );
      const eligibility = await waiting({ "x-crewmunk-project-representation": "3" });
      // Representation 2 knows no such reason; it reads the closest one it knows.
      expect(
        await waiting(modernRepresentation),
        "SLOT-BUSY-06 the old client's schema",
      ).toMatchObject({ canAdmit: false, blockedReasons: ["RUN_ACTIVE"] });
      expect(eligibility, `SLOT-BUSY-02 the detail offers ${key}`).toMatchObject({
        canAdmit: false,
        blockedReasons: busy,
      });
    }
    // The request left with only that wait still reads as decided (D57): the web names the wait
    // from the reasons, not from this state (SubjectStatus).
    const pending = (
      await (
        await fetch(`${apiOrigin}${base}/requests/${other.id}`, {
          headers: { cookie: a, "x-crewmunk-project-representation": "3" },
        })
      ).json()
    ).request;
    expect(pending, "SLOT-BUSY-09").toMatchObject({
      state: "awaiting_decision",
      decided: "approved",
    });
    // Admission stays the authority: the same refusal the race path gives.
    const refused = await admit(other, "trois");
    expect([refused.status, (await refused.json()).error?.code], "SLOT-BUSY-03").toEqual([
      409,
      "CAPACITY_BUSY",
    ]);
  } finally {
    heldGuide = undefined;
    release();
  }
  await expect
    .poll(async () => (await waits())[1]?.[1], { timeout: 12000, interval: 100 })
    .toBe("done");
  expect(await waits(), "SLOT-BUSY-04 the wait did not clear when the slot freed").toEqual([
    ["deux", "to_start", true, []],
    ["guide", "done", false, []],
    ["trois", "to_start", true, []],
  ]);
  const { pool } = createDatabase(context.databaseUrl);
  const heldSlot = await holdExecutionSlot(pool, {
    requestId: one.id,
    planRevision: 1,
    taskKey: "unused",
    actorId: fixture.identities.a.id,
  });
  try {
    expect(
      (await waits()).filter(([key]) => key !== "guide"),
      "SLOT-BUSY-05 a slot kept by an unresolved run lost its own wait",
    ).toEqual([
      ["deux", "blocked", false, ["EXECUTION_SLOT_HELD"]],
      ["trois", "blocked", false, ["EXECUTION_SLOT_HELD"]],
    ]);
  } finally {
    await heldSlot();
    await pool.end();
  }
}, 60_000);

it("TASK-BOARD-6 an older client has no board: NOT_FOUND without representation 3", async () => {
  const { a, board } = await boardProject("Tableau des tâches, représentation");
  for (const representation of [null, "2"]) {
    const response = await board(a, representation);
    expect(response.status, `TASK-BOARD-6 representation ${representation}`).toBe(404);
    expect((await response.json()).error.code).toBe("NOT_FOUND");
  }
  expect((await board(a)).status, "TASK-BOARD-6 representation 3").toBe(200);
});
