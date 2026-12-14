// COLLAB08-02: every mutating route that checks a project capability, an organisation grant or the
// pilot operator listing refuses, over HTTP and against PostgreSQL, a member holding every other
// project capability, and admits (or sends on to its next business check) a member holding exactly
// project.read and the capability its row in route-capabilities.ts names. A guard checking the wrong
// capability fails one side or the other. The refusal is 403 FORBIDDEN, or 404 NOT_FOUND where the
// row is project.read itself (the project is then unreadable). Same harness as COLLAB08-01 in
// business-acceptance.integration.test.ts: its fake Git reader and its grant helper, with three
// members of their own so the shared fixture identities keep their rights.
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  CapabilitySchema,
  E3RequestResponseSchema,
  E3SubmissionPreviewResponseSchema,
  ProjectResponseSchema,
} from "@crewmunk/contracts";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { buildApp } from "../../apps/api/dist/app.js";
import { createFixtureBootstrap } from "../../apps/api/dist/fixture.js";
import { prepareLocalGallery } from "../../apps/api/dist/local-gallery/routes.js";
import { GitReaderError } from "../../apps/api/dist/workflow/git-reader.js";
import type { GitReader } from "../../apps/api/dist/workflow/git-reader.js";
import { deterministicExecutor } from "../../apps/api/dist/workflow/worker.js";
import { createDatabase } from "../../packages/db/dist/index.js";
import { availablePort } from "../e2/run.mjs";
import { readE3Context } from "./context.mjs";
import {
  NOT_PROJECT_CAPABILITY,
  type Need,
  type Pair,
  ROUTE_CAPABILITIES,
  pairNeeds,
} from "./route-capabilities.js";

// No case builds: a leftover running build is closed without a container.
vi.mock(import("../../apps/api/dist/workflow/git-build-executor.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  buildGitCandidate: vi.fn(async () => ({
    status: "failed" as const,
    reason: "interrupted" as const,
  })),
  removeInterruptedGuests: vi.fn(async () => {}),
}));

const context = readE3Context(process.env.CREWMUNK_E3_CONTEXT_PATH);
const { organizationId, projects } = JSON.parse(readFileSync(context.fixturePath, "utf8"));
type Who = "lead" | "pos" | "neg";
const base = "a".repeat(40);
const zero = "0".repeat(64);
const stale = 999_999;
const origin = {
  repository: "recette/droits-par-route",
  repositoryId: "84311",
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
  branches: async () => [{ name: "main", sha: base }],
  inspect: async () => ({ ...origin, rootEntries: [...origin.rootEntries], scripts: [] }),
  verifyCorrection: async () => {},
  canReadOrigin: async (org) => org === organizationId,
  readSource: async () => [{ path: "index.html", content: "<h1>Fiche</h1>" }],
};
// One public GitHub repository every member sees; the forge itself is never reached.
const linked = {
  id: "880011",
  fullName: "recette/suivi",
  visibility: "public",
  defaultBranch: "main",
  canAssociate: true,
} as const;
const offline = async () => {
  throw new GitReaderError("UNAVAILABLE");
};
const { pool, db } = createDatabase(context.databaseUrl);
const gallery = await prepareLocalGallery({
  directory: path.resolve("quality/e5/gallery"),
  correctedDirectory: path.resolve("quality/e6/gallery"),
  fixturePath: context.fixturePath,
  port: await availablePort(),
});
// Every family at once: E2 workshop, E3 with the Git reader and the local effect observer, the E6
// corrected gallery, and the forge association. Creation and tracking reach no forge.
const app = buildApp(
  context,
  { artifactRoot: path.join(context.artifactRoot, "e2"), simulationOnly: true },
  {
    ...context,
    simulationOnly: true,
    gitReader: git,
    executor: deterministicExecutor,
    localEffects: { targetId: "fixture", bindingSha256: zero, start: async () => ({}) } as never,
  },
  gallery,
  undefined,
  async () => async () => [linked],
  { owners: async () => [], target: offline } as never,
  undefined,
  undefined,
  { observe: offline } as never,
);
const headers = { origin: context.webOrigin, "x-crewmunk-csrf": "1" };
const ids = {} as Record<Who, string>;
const cookies = {} as Record<Who, string>;
function call(who: Who, method: string, url: string, payload?: unknown) {
  return app.inject({
    method: method as "GET",
    url,
    headers: { ...headers, cookie: cookies[who] },
    ...(payload === undefined ? {} : { payload: payload as object }),
  });
}
const ALL = CapabilitySchema.options;
// The member's exact capabilities in the project, and its organisation grants.
async function hold(project: string, who: Who, capabilities: readonly string[]) {
  await pool.query(
    "INSERT INTO project_memberships(project_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING",
    [project, ids[who]],
  );
  await pool.query(
    "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability <> ALL($3)",
    [project, ids[who], capabilities],
  );
  await pool.query(
    `INSERT INTO project_capabilities(project_id,user_id,capability)
     SELECT $1,$2,unnest($3::text[]) ON CONFLICT DO NOTHING`,
    [project, ids[who], capabilities],
  );
}
const grantOrg = (who: Who, createProjects: boolean, reconcileBudget: boolean) =>
  pool.query(
    "UPDATE organization_memberships SET can_create_projects=$3,can_reconcile_budget=$4 WHERE organization_id=$1 AND user_id=$2",
    [organizationId, ids[who], createProjects, reconcileBudget],
  );

let G: string; // a Git project lead created
let I: string; // an idea project lead created
let R: string; // lead's request in G
let RA: string; // lead's request in the gallery project
let D: string; // pos's documentation request in G
let pilotDir: string;
const A = () => projects.a as string;
const content = { audience: "", objective: "Vérifier les droits", result: "", criteria: [] };
const source = {
  kind: "direct",
  title: "Droits par route",
  objective: "Vérifier chaque route",
  result: "Un refus par droit manquant",
  criteria: ["La route refuse"],
  impacts: "",
  target: { kind: "unqualified" },
};
async function submit(who: Who, project: string) {
  const prefix = `/api/e3/projects/${project}`;
  const prepared = await call(who, "POST", `${prefix}/submission-previews`, {
    requestKey: randomUUID(),
    source,
  });
  expect(prepared.statusCode, prepared.body).toBe(201);
  const { preview } = E3SubmissionPreviewResponseSchema.parse(prepared.json());
  const confirmed = await call(who, "POST", `${prefix}/submission-previews/${preview.id}/confirm`, {
    sha256: preview.sha256,
  });
  expect(confirmed.statusCode, confirmed.body).toBe(200);
  const sent = await call(who, "POST", `${prefix}/requests`, {
    requestKey: randomUUID(),
    previewId: preview.id,
    sha256: preview.sha256,
  });
  expect(sent.statusCode, sent.body).toBe(201);
  return E3RequestResponseSchema.parse(sent.json()).request.id;
}
const current = async (request: string) =>
  (
    await pool.query<{ version: number }>("SELECT version FROM workflow_requests WHERE id=$1", [
      request,
    ])
  ).rows[0]?.version;
// pos's own Chat conversation (and draft), made while pos reads the project.
async function conversation(project: string) {
  const made = await call("pos", "POST", `/api/chat/projects/${project}/conversations`, {
    requestKey: randomUUID(),
    title: "Fil de recette",
  });
  expect(made.statusCode, made.body).toBe(201);
  return (
    await pool.query<{ id: string }>(
      "SELECT id FROM chat_conversations WHERE project_id=$1 AND owner_id=$2 ORDER BY created_at DESC LIMIT 1",
      [project, ids.pos],
    )
  ).rows[0]?.id as string;
}
async function draft(project: string) {
  const id = await conversation(project);
  const made = await call(
    "pos",
    "POST",
    `/api/chat/projects/${project}/conversations/${id}/drafts`,
    {
      requestKey: randomUUID(),
      title: "Brouillon",
    },
  );
  expect(made.statusCode, made.body).toBe(201);
  return (
    await pool.query<{ id: string }>("SELECT id FROM chat_drafts WHERE conversation_id=$1", [id])
  ).rows[0]?.id as string;
}
// A memory note only Iris learning writes, seeded on a real message of pos, so the note routes
// have a note to reach.
async function note(project: string) {
  const id = await conversation(project);
  const said = await call(
    "pos",
    "POST",
    `/api/chat/projects/${project}/conversations/${id}/messages`,
    {
      requestKey: randomUUID(),
      text: "Je préfère des phrases courtes.",
    },
  );
  expect(said.statusCode, said.body).toBeLessThan(300);
  const message = (
    await pool.query<{ id: string }>("SELECT id FROM chat_messages WHERE conversation_id=$1", [id])
  ).rows[0]?.id;
  const noteId = randomUUID();
  await seeded(
    `INSERT INTO chat_memory_state(project_id,owner_id,updated_at) VALUES($1,$2,now())
     ON CONFLICT DO NOTHING`,
    [project, ids.pos],
  );
  await seeded(
    `INSERT INTO chat_memory_notes(id,project_id,owner_id,source_message_id,iris_call_id,text,
       created_at,updated_at) VALUES($1,$2,$3,$4,$5,'Phrases courtes.',now(),now())`,
    [noteId, project, ids.pos, message, randomUUID()],
  );
  return noteId;
}
// A Linear write Iris proposed on pos's reply, seeded: only a model call writes one. The reply sits
// in no listed conversation, so no other suite's thread or search meets it.
async function write(project: string) {
  const id = randomUUID();
  const callId = randomUUID();
  const writeId = randomUUID();
  await seeded(
    `INSERT INTO chat_messages(id,conversation_id,sequence,role,text,request_key,
       request_payload_hash,created_at,iris_call_id) VALUES($1,$2,1,'iris','Je propose ceci.',$3,$4,now(),$5)`,
    [randomUUID(), id, randomUUID(), "0".repeat(64), callId],
  );
  await seeded(
    `INSERT INTO project_app_writes(id,project_id,app,operation,input,proposed_by,iris_call_id)
     VALUES($1,$2,'linear','linear.addComment',$3,$4,$5)`,
    [writeId, project, JSON.stringify({ issue: "LIN-1", body: "Bonjour" }), ids.pos, callId],
  );
  return writeId;
}
// P3 lot F1: a reminder of pos's, a week ahead in UTC, made through its route.
async function schedule(project: string) {
  const made = await call("pos", "POST", `/api/chat/projects/${project}/schedules`, {
    requestKey: randomUUID(),
    text: "Essayer la version 2.",
    cadence: { every: "week", weekday: 5, time: "09:00" },
    timeZone: "UTC",
  });
  expect(made.statusCode, made.body).toBe(201);
  return (JSON.parse(made.body) as { schedule: { id: string } }).schedule.id;
}
// One statement with triggers and foreign keys off (the test database's owner may): a subject
// only a long recipe or a model call writes.
async function seeded(sql: string, values: unknown[]) {
  const client = await pool.connect();
  try {
    await client.query("SET session_replication_role = replica");
    await client.query(sql, values);
  } finally {
    await client.query("RESET session_replication_role");
    client.release();
  }
}
// The gallery request's current version and fingerprint, as lead reads them.
const galleryRoute = (request = RA) => `/api/e5/projects/${A()}/requests/${request}`;
const e6 = () => `/api/e6/projects/${A()}/requests/${RA}`;

type Send = (who: Who, own?: string) => Promise<{ statusCode: number; body: string }>;
interface Case {
  route: string;
  pair?: Pair;
  send: Send;
  // The admitted member's status: the next business check, or success.
  admitted: number;
  project?: () => string;
  // The member refused, then admitted (the same one when the authority is the subject's).
  subject?: { refused: Who; admitted: Who };
  // The subject's own resource, made while it reads the project, which both calls name: the
  // refusal then comes from the missing capability, not from a lookup that finds nothing.
  own?: () => Promise<string>;
}
const mine = { refused: "pos", admitted: "pos" } as const;
const e1 = (p = G) => `/api/e1/projects/${p}`;
const e3 = (p = G) => `/api/e3/projects/${p}`;
const req = (p = G, r = R) => `${e3(p)}/requests/${r}`;
const chat = (p = G) => `/api/chat/projects/${p}`;
const e2 = (p = G) => `/api/e2/projects/${p}/conversations`;
const absent = "absent-member";
const key = () => ({ requestKey: randomUUID() });
const command = (expectedVersion = stale) => ({ ...key(), expectedVersion });
const cases: Case[] = [
  // Access administration.
  {
    route: "POST /api/e1/projects/:projectId/invitations",
    pair: "project.manage_access",
    send: (who) =>
      call(who, "POST", `${e1()}/invitations`, {
        targetEmail: `x-${randomUUID()}@example.invalid`,
      }),
    admitted: 400,
  },
  {
    route: "POST /api/e1/projects/:projectId/invitations",
    pair: ["project.manage_access", "project.submit_requests"],
    send: (who) =>
      call(who, "POST", `${e1()}/invitations`, {
        targetEmail: `x-${randomUUID()}@example.invalid`,
        canContribute: true,
      }),
    admitted: 400,
  },
  ...(["project.review_plans", "project.admit_metered_run"] as const).map((capability) => ({
    route: "POST /api/e1/projects/:projectId/members/:userId/capabilities",
    pair:
      capability === "project.review_plans"
        ? ("project.manage_access" as const)
        : (["project.manage_access", "project.admit_metered_run"] as const),
    send: (who: Who) =>
      call(who, "POST", `${e1()}/members/${ids.lead}/capabilities`, {
        commandId: randomUUID(),
        action: "grant",
        capability,
        expectedVersion: String(stale),
      }),
    admitted: 409,
  })),
  {
    route: "PUT /api/e1/projects/:projectId/members/:userId/access-level",
    send: (who) =>
      call(who, "PUT", `${e1()}/members/${ids.lead}/access-level`, {
        commandId: randomUUID(),
        level: "view",
        expectedVersion: String(stale),
      }),
    admitted: 409,
  },
  {
    route: "PUT /api/e1/projects/:projectId/members/:userId/label",
    send: (who) => call(who, "PUT", `${e1()}/members/${absent}/label`, { label: "Recette" }),
    admitted: 404,
  },
  {
    route: "DELETE /api/e1/projects/:projectId/members/:userId",
    send: (who) => call(who, "DELETE", `${e1()}/members/${absent}`),
    admitted: 200,
  },
  {
    route: "PUT /api/e1/projects/:projectId/phase",
    send: (who) => call(who, "PUT", `${e1()}/phase`, { phase: "mvp" }),
    admitted: 200,
  },
  {
    route: "PUT /api/e1/projects/:projectId/harness",
    send: (who) => call(who, "PUT", `${e1()}/harness`, { defaultHarness: null, allowed: [] }),
    admitted: 200,
  },
  {
    route: "PUT /api/e1/projects/:projectId/formal-approval-roles",
    send: (who) => call(who, "PUT", `${e1()}/formal-approval-roles`, { enabled: false }),
    admitted: 200,
  },
  {
    // Keeping the index on, as by default: a success that changes no behaviour.
    route: "PUT /api/e6/projects/:projectId/memory-index",
    send: (who) => call(who, "PUT", `/api/e6/projects/${G}/memory-index`, { enabled: true }),
    admitted: 200,
  },
  {
    route: "PUT /api/e1/projects/:projectId/test-settings",
    send: (who) =>
      call(who, "PUT", `${e1()}/test-settings`, { mode: "propose", expectedRevision: stale }),
    admitted: 409,
  },
  {
    route: "POST /api/e1/projects/:projectId/repositories",
    send: (who) =>
      call(who, "POST", `${e1()}/repositories`, {
        owner: "recette",
        ownerId: "770011",
        name: "droits",
        visibility: "private",
      }),
    admitted: 503,
  },
  ...(["PUT", "DELETE"] as const).map((method) => ({
    route: `${method} /api/e1/projects/:projectId/repositories/:repositoryId`,
    send: (who: Who) =>
      call(who, method, `${e1()}/repositories/990099`, {
        fullName: "recette/absent",
        visibility: "public",
        ...(method === "PUT" && { branch: "main", usage: "" }),
      }),
    admitted: 404,
  })),
  // Chat: one's own thread needs project.read only.
  {
    route: "POST /api/chat/projects/:projectId/conversations",
    send: (who) => call(who, "POST", `${chat()}/conversations`, { ...key(), title: "Fil" }),
    admitted: 201,
  },
  {
    route: "DELETE /api/chat/projects/:projectId/conversations/:conversationId",
    subject: mine,
    own: () => conversation(G),
    send: (who, id) => call(who, "DELETE", `${chat()}/conversations/${id}`),
    admitted: 204,
  },
  {
    route: "POST /api/chat/projects/:projectId/conversations/:conversationId/drafts",
    subject: mine,
    own: () => conversation(G),
    send: (who, id) =>
      call(who, "POST", `${chat()}/conversations/${id}/drafts`, { ...key(), title: "Brouillon" }),
    admitted: 201,
  },
  {
    route: "POST /api/chat/projects/:projectId/conversations/:conversationId/messages",
    subject: mine,
    own: () => conversation(G),
    send: (who, id) =>
      call(who, "POST", `${chat()}/conversations/${id}/messages`, { ...key(), text: "Bonjour" }),
    admitted: 201,
  },
  {
    route: "DELETE /api/chat/projects/:projectId/drafts/:draftId",
    subject: mine,
    own: () => draft(G),
    send: (who, id) => call(who, "DELETE", `${chat()}/drafts/${id}`),
    admitted: 204,
  },
  {
    route: "PUT /api/chat/projects/:projectId/memory",
    send: (who) => call(who, "PUT", `${chat()}/memory`, { enabled: true }),
    admitted: 200,
  },
  {
    route: "PATCH /api/chat/projects/:projectId/memory/notes/:noteId",
    subject: mine,
    own: () => note(G),
    send: (who, id) =>
      call(who, "PATCH", `${chat()}/memory/notes/${id}`, { text: "Phrases très courtes." }),
    admitted: 200,
  },
  {
    route: "DELETE /api/chat/projects/:projectId/memory/notes/:noteId",
    subject: mine,
    own: () => note(G),
    send: (who, id) => call(who, "DELETE", `${chat()}/memory/notes/${id}`),
    admitted: 204,
  },
  {
    route: "DELETE /api/chat/projects/:projectId/memory/notes",
    send: (who) => call(who, "DELETE", `${chat()}/memory/notes`),
    admitted: 204,
  },
  // P3 lot D: pos holds project.read only, so confirming records a refusal on the card.
  ...(["confirm", "cancel"] as const).map((step) => ({
    route: `POST /api/chat/projects/:projectId/writes/:writeId/${step}`,
    subject: mine,
    own: () => write(G),
    send: (who: Who, id?: string) => call(who, "POST", `${chat()}/writes/${id}/${step}`, {}),
    admitted: 200,
  })),
  // P3 lot F1: pos's own reminders; sending one now posts it into pos's own thread.
  {
    route: "POST /api/chat/projects/:projectId/schedules",
    send: (who) =>
      call(who, "POST", `${chat()}/schedules`, {
        ...key(),
        text: "Relire la note.",
        cadence: { every: "day", time: "08:30" },
        timeZone: "Europe/Paris",
      }),
    admitted: 201,
  },
  {
    route: "PATCH /api/chat/projects/:projectId/schedules/:scheduleId",
    subject: mine,
    own: () => schedule(G),
    send: (who, id) => call(who, "PATCH", `${chat()}/schedules/${id}`, { state: "paused" }),
    admitted: 200,
  },
  {
    route: "DELETE /api/chat/projects/:projectId/schedules/:scheduleId",
    subject: mine,
    own: () => schedule(G),
    send: (who, id) => call(who, "DELETE", `${chat()}/schedules/${id}`),
    admitted: 204,
  },
  {
    route: "POST /api/chat/projects/:projectId/schedules/:scheduleId/run",
    subject: mine,
    own: () => schedule(G),
    send: (who, id) => call(who, "POST", `${chat()}/schedules/${id}/run`, {}),
    admitted: 200,
  },
  // E2 workshop.
  {
    route: "POST /api/e2/projects/:projectId/conversations",
    send: (who) => call(who, "POST", e2(), { ...key(), title: "Atelier" }),
    admitted: 201,
  },
  ...(
    [
      ["POST", "messages", { ...key(), expectedRevision: 1, text: "Bonjour" }],
      [
        "PUT",
        "draft",
        { expectedRevision: 1, objective: "", result: "", criteria: [], impacts: "" },
      ],
      [
        "POST",
        "attachments",
        {
          name: "note.txt",
          mediaType: "text/plain",
          base64: Buffer.from("Bonjour").toString("base64"),
        },
      ],
      ["DELETE", `attachments/${randomUUID()}`, undefined],
      ["POST", "attempts", { ...key(), previewId: randomUUID(), sha256: zero }],
      ["POST", `attempts/${randomUUID()}/cancel`, {}],
      [
        "POST",
        "previews/inference",
        {
          expectedRevision: 1,
          profileId: "local-deterministic",
          messageIds: [randomUUID()],
          attachmentIds: [],
          excerpts: [],
        },
      ],
      [
        "POST",
        "previews/share",
        {
          expectedRevision: 1,
          draftRevision: 1,
          includeTitle: true,
          messageIds: [],
          attachmentIds: [],
          excerpts: [],
        },
      ],
      ["POST", `previews/${randomUUID()}/confirm`, { sha256: zero }],
    ] as const
  ).map(([method, tail, body]) => ({
    route: `${method} /api/e2/projects/:projectId/conversations/:conversationId/${tail
      .replace(/attachments\/[0-9a-f-]{36}/, "attachments/:attachmentId")
      .replace(/attempts\/[0-9a-f-]{36}/, "attempts/:attemptId")
      .replace(/previews\/[0-9a-f-]{36}/, "previews/:previewId")}`,
    send: (who: Who) => call(who, method, `${e2()}/${randomUUID()}/${tail}`, body),
    admitted: 404,
  })),
  // Project creation, idea brief, organisation default cap, roles.
  {
    route: "POST /api/e3/idea/projects",
    send: (who) =>
      call(who, "POST", "/api/e3/idea/projects", {
        organizationId,
        name: "Idée de recette",
        ...key(),
        content,
      }),
    admitted: 201,
  },
  {
    route: "POST /api/e3/git/projects",
    send: (who) =>
      call(who, "POST", "/api/e3/git/projects", {
        organizationId,
        name: "Dépôt de recette",
        ...key(),
        repository: origin.repository,
        branch: origin.branch,
        expectedSha: origin.sha,
        content,
      }),
    admitted: 201,
  },
  {
    route: "PUT /api/e3/projects/:projectId/idea",
    send: (who) => call(who, "PUT", `${e3()}/idea`, { expectedRevision: stale, content }),
    admitted: 409,
  },
  {
    route: "PUT /api/e3/projects/:projectId/organization-default-cap",
    send: async (who) => {
      const read = (await call("lead", "GET", `${e3()}/organization-default-cap`)).json();
      // Saving the current amount changes nothing while no organisation cap is in force.
      expect(read.organizationCapState).toBe("none");
      return call(who, "PUT", `${e3()}/organization-default-cap`, {
        defaultCapCents: read.defaultCapCents,
      });
    },
    admitted: 200,
  },
  // D70: this app holds no host key, so an admitted creation stops at the next check, and the
  // other routes at an unknown account; nothing is written.
  {
    route: "POST /api/e3/projects/:projectId/model-accounts",
    send: (who) =>
      call(who, "POST", `${e3()}/model-accounts`, {
        provider: "openai_compatible",
        label: "Recette",
        baseUrl: "http://127.0.0.1:9/v1",
        secret: "sk-recette-00000000",
      }),
    admitted: 422,
  },
  {
    route: "PUT /api/e3/projects/:projectId/model-accounts/:accountId",
    send: (who) => call(who, "PUT", `${e3()}/model-accounts/${randomUUID()}`, { label: "Recette" }),
    admitted: 404,
  },
  {
    route: "DELETE /api/e3/projects/:projectId/model-accounts/:accountId",
    send: (who) => call(who, "DELETE", `${e3()}/model-accounts/${randomUUID()}`),
    admitted: 404,
  },
  {
    route: "POST /api/e3/projects/:projectId/model-accounts/:accountId/check",
    send: (who) => call(who, "POST", `${e3()}/model-accounts/${randomUUID()}/check`, {}),
    admitted: 404,
  },
  // P3 lot A: this app holds no host key, so an admitted connection stops before any App is called,
  // and the other routes at an App the project never connected; nothing is written.
  {
    route: "PUT /api/e3/projects/:projectId/apps/:app",
    send: (who) => call(who, "PUT", `${e3()}/apps/github`, { key: `github_pat_${"0".repeat(30)}` }),
    admitted: 422,
  },
  {
    route: "DELETE /api/e3/projects/:projectId/apps/:app",
    send: (who) => call(who, "DELETE", `${e3()}/apps/linear`),
    admitted: 404,
  },
  {
    route: "POST /api/e3/projects/:projectId/apps/:app/check",
    send: (who) => call(who, "POST", `${e3()}/apps/linear/check`, {}),
    admitted: 404,
  },
  // D70 lot 5: an unknown account stops an admitted choice; removing no choice changes nothing.
  {
    route: "PUT /api/e3/projects/:projectId/iris-model",
    send: (who) =>
      call(who, "PUT", `${e3()}/iris-model`, { accountId: randomUUID(), capCents: 2000 }),
    admitted: 404,
  },
  {
    route: "DELETE /api/e3/projects/:projectId/iris-model",
    send: (who) => call(who, "DELETE", `${e3()}/iris-model`),
    admitted: 200,
  },
  ...(["PUT", "DELETE"] as const).map((method) => ({
    route: `${method} /api/e3/projects/:projectId/roles/:userId/:role`,
    send: (who: Who) => call(who, method, `${e3()}/roles/${absent}/quality`),
    admitted: 404,
  })),
  // Sharing and submission.
  {
    route: "POST /api/e3/projects/:projectId/submission-previews",
    send: (who) => call(who, "POST", `${e3()}/submission-previews`, { ...key(), source }),
    admitted: 201,
  },
  {
    route: "POST /api/e3/projects/:projectId/submission-previews/:previewId/confirm",
    send: (who) =>
      call(who, "POST", `${e3()}/submission-previews/${randomUUID()}/confirm`, { sha256: zero }),
    // The next check: no such preview.
    admitted: 404,
  },
  {
    route: "POST /api/e3/projects/:projectId/requests",
    send: (who) =>
      call(who, "POST", `${e3()}/requests`, { ...key(), previewId: randomUUID(), sha256: zero }),
    admitted: 404,
  },
  // Request commands; revision needs the request's current version (its guard runs after).
  {
    route: "PUT /api/e3/projects/:projectId/requests/:requestId/revision",
    send: async (who) =>
      call(who, "PUT", `${req()}/revision`, {
        ...command(await current(R)),
        title: "Droits par route",
        objective: "Vérifier chaque route",
        result: "Un refus par droit manquant",
        criteria: ["La route refuse"],
        impacts: "",
      }),
    admitted: 200,
  },
  {
    route: "PUT /api/e3/projects/:projectId/requests/:requestId/triage",
    send: (who) =>
      call(who, "PUT", `${req()}/triage`, {
        ...command(),
        channel: "application",
        risk: "low",
        priority: 1,
      }),
    admitted: 409,
  },
  {
    route: "POST /api/e3/projects/:projectId/requests/:requestId/iris-plan",
    send: (who) => call(who, "POST", `${req()}/iris-plan`, command()),
    admitted: 409,
  },
  {
    route: "PUT /api/e3/projects/:projectId/requests/:requestId/plan",
    send: (who) =>
      call(who, "PUT", `${req()}/plan`, {
        ...command(),
        plan: {
          format: "e3-plan-v1",
          tasks: [
            {
              key: "t",
              title: "Tâche",
              deliverable: "Écran",
              criteria: ["La route refuse"],
              dependencies: [],
            },
          ],
        },
      }),
    admitted: 409,
  },
  {
    route: "PUT /api/e3/projects/:projectId/requests/:requestId/decision-rule",
    send: (who) =>
      call(who, "PUT", `${req()}/decision-rule`, {
        ...command(),
        rule: {
          mode: "one_of",
          reviewerIds: [ids.lead],
          businessReviewerIds: [],
          technicalReviewerIds: [],
          independent: true,
        },
      }),
    admitted: 409,
  },
  {
    route: "POST /api/e3/projects/:projectId/requests/:requestId/decisions",
    send: (who) =>
      call(who, "POST", `${req()}/decisions`, {
        ...command(),
        basisHash: zero,
        choice: "approve",
        comment: "",
      }),
    admitted: 409,
  },
  ...([undefined, randomUUID()] as const).map((question) => ({
    route: `${question ? "PUT" : "POST"} /api/e3/projects/:projectId/requests/:requestId/questions${question ? "/:questionId" : ""}`,
    send: (who: Who) =>
      call(who, question ? "PUT" : "POST", `${req()}/questions${question ? `/${question}` : ""}`, {
        ...command(),
        text: "Question ?",
        recipientId: ids.lead,
        blocking: false,
        taskKeys: [],
      }),
    admitted: 409,
  })),
  {
    route: "POST /api/e3/projects/:projectId/requests/:requestId/questions/:questionId/answers",
    send: (who) =>
      call(who, "POST", `${req()}/questions/${randomUUID()}/answers`, {
        ...command(),
        contextHash: zero,
        text: "Réponse",
      }),
    admitted: 409,
  },
  {
    route: "POST /api/e3/projects/:projectId/requests/:requestId/export",
    send: (who) => call(who, "POST", `${req()}/export`, { expectedRevision: stale }),
    admitted: 409,
  },
  // Runs, handover, budget and effects.
  {
    route: "POST /api/e3/projects/:projectId/requests/:requestId/tasks/:taskKey/runs",
    send: (who) =>
      call(who, "POST", `${req()}/tasks/t/runs`, {
        ...command(),
        basisHash: zero,
        planRevision: 1,
      }),
    admitted: 409,
  },
  {
    route: "POST /api/e3/projects/:projectId/requests/:requestId/runs/:runId/cancel",
    send: (who) => call(who, "POST", `${req()}/runs/${randomUUID()}/cancel`, key()),
    admitted: 404,
  },
  {
    route: "POST /api/e3/projects/:projectId/requests/:requestId/tasks/:taskKey/handover",
    send: (who) =>
      call(who, "POST", `${req()}/tasks/t/handover`, {
        ...command(),
        planRevision: 1,
        basisHash: zero,
        predecessorRunId: randomUUID(),
        successorId: ids.lead,
      }),
    admitted: 409,
  },
  {
    route:
      "POST /api/e3/projects/:projectId/requests/:requestId/tasks/:taskKey/handover/:handoverId/accept",
    send: (who) =>
      call(who, "POST", `${req()}/tasks/t/handover/${randomUUID()}/accept`, {
        ...command(),
        basisHash: zero,
        planRevision: 1,
      }),
    admitted: 409,
  },
  {
    route:
      "POST /api/e3/projects/:projectId/requests/:requestId/runs/:runId/budget-reconciliations",
    send: (who) =>
      call(who, "POST", `${req()}/runs/${randomUUID()}/budget-reconciliations`, {
        kind: "observed_cost",
        ...key(),
        expectedPositionHash: zero,
        amountCents: 0,
        evidenceSha256: zero,
        evidenceRef: "facture-synthetique",
      }),
    admitted: 404,
  },
  {
    route:
      "POST /api/e3/projects/:projectId/requests/:requestId/runs/:runId/effects/:effectId/observe",
    send: (who) =>
      call(who, "POST", `${req()}/runs/${randomUUID()}/effects/${randomUUID()}/observe`),
    admitted: 404,
  },
  // E6 document: each command kind has its own capability.
  ...(
    [
      ["project.submit_requests", { kind: "draft", text: "Texte du document" }],
      ["project.manage_workflow", { kind: "mandate" }],
      [
        "project.review_document",
        { kind: "review", outcome: "approved", note: "", sha256: zero, basis: zero },
      ],
      ["project.accept_document", { kind: "accept", sha256: zero, basis: zero }],
    ] as const
  ).map(([capability, body]) => ({
    route: "POST /api/e6/projects/:projectId/requests/:requestId/document",
    pair: capability,
    // pos authored D: only the author drafts, so the refused drafter is the author too; only a
    // member who is not the author reviews or accepts (the unnamed one meets NOT_ASSIGNED).
    send: (who: Who) =>
      call(who, "POST", `/api/e6/projects/${G}/requests/${D}/document`, {
        ...key(),
        expectedVersion: 0,
        expectedRequestVersion: stale,
        ...body,
        ...(capability === "project.manage_workflow" && {
          reviewerId: ids.lead,
          acceptorId: ids.lead,
        }),
      }),
    admitted: 409,
    ...(capability === "project.submit_requests" && {
      subject: { refused: "pos", admitted: "pos" } as const,
    }),
    ...((capability === "project.review_document" || capability === "project.accept_document") && {
      subject: { refused: "pos", admitted: "neg" } as const,
      admitted: 403,
    }),
  })),
  // Git builds and the Git recipe; an idea project has no Git origin to build from.
  {
    route: "POST /api/e3/projects/:projectId/git-builds",
    project: () => I,
    send: (who) => call(who, "POST", `${e3(I)}/git-builds`, key()),
    admitted: 404,
  },
  {
    route: "POST /api/e3/projects/:projectId/git-builds/:buildId/preview",
    // A ready build of G, seeded with the triggers off: building one takes a container.
    send: async (who) => {
      const id = randomUUID();
      const html = "<h1>Fiche</h1>";
      await seeded(
        `INSERT INTO project_git_builds(id,project_id,actor_id,request_key,sha,status,html,sha256)
         VALUES($1,$2,$3,$4,$5,'ready',$6,encode(sha256(convert_to($6,'UTF8')),'hex'))`,
        [id, G, ids.lead, randomUUID(), base, html],
      );
      try {
        return await call(who, "POST", `${e3()}/git-builds/${id}/preview`);
      } finally {
        await pool.query("DELETE FROM project_git_builds WHERE id=$1", [id]);
      }
    },
    admitted: 200,
  },
  {
    route: "POST /api/e3/projects/:projectId/requests/:requestId/git-correction/builds",
    project: () => I,
    send: (who) =>
      call(who, "POST", `${req(I, randomUUID())}/git-correction/builds`, {
        ...key(),
        parentBuildId: randomUUID(),
        expectedSha: base,
        branch: "main",
        requestRevision: 1,
        validatorId: ids.lead,
      }),
    admitted: 404,
  },
  ...(["project.build_candidate", "project.accept_candidate"] as const).map((capability) => ({
    route: "POST /api/e3/projects/:projectId/requests/:requestId/git-correction/assessments",
    pair: capability,
    send: (who: Who) =>
      call(who, "POST", `${req()}/git-correction/assessments`, {
        kind: capability === "project.build_candidate" ? "technical" : "accept",
        buildId: randomUUID(),
        sha: base,
        sha256: zero,
        requestRevision: 1,
        note: "Essai",
      }),
    admitted: 404,
  })),
  {
    route: "POST /api/e3/projects/:projectId/requests/:requestId/git-correction/designations",
    project: () => I,
    send: (who) =>
      call(who, "POST", `${req(I, randomUUID())}/git-correction/designations`, {
        ...key(),
        validatorId: ids.lead,
        expectedRevision: 0,
      }),
    admitted: 404,
  },
  {
    route: "POST /api/e3/projects/:projectId/requests/:requestId/idea-development/authorize",
    project: () => I,
    send: (who) =>
      call(who, "POST", `${req(I, randomUUID())}/idea-development/authorize`, {
        expectedVersion: 1,
        builderId: ids.lead,
      }),
    admitted: 404,
  },
  {
    route: "POST /api/e3/projects/:projectId/requests/:requestId/idea-development/builds",
    project: () => I,
    send: (who) =>
      call(who, "POST", `${req(I, randomUUID())}/idea-development/builds`, {
        ...key(),
        expectedVersion: 1,
        html: "<h1>Idée</h1>",
      }),
    admitted: 404,
  },
  // Pilot: proposing needs project.propose_pilot; confirming, a configured operator.
  ...(["proposals", "authorize"] as const).map((step) => ({
    route: `POST /api/e3/projects/:projectId/pilot/proposals${step === "authorize" ? "/:id/authorize" : ""}`,
    send: (who: Who) =>
      call(
        who,
        "POST",
        `${e3()}/pilot/proposals${step === "authorize" ? `/${randomUUID()}/authorize` : ""}`,
        {
          ...(step === "proposals" && { id: randomUUID() }),
          environmentId: randomUUID(),
          expectedOperationId: null,
          kind: "deploy",
          buildId: randomUUID(),
          sha: base,
          sha256: zero,
        },
      ),
    admitted: step === "proposals" ? 409 : 404,
  })),
  // Linking a tracked pull request.
  ...(["github-pulls", "forge-pulls"] as const).map((family) => ({
    route: `POST /api/e3/projects/:projectId/requests/:requestId/${family}/repositories/:repositoryId`,
    send: (who: Who) =>
      call(who, "POST", `${req()}/${family}/repositories/${linked.id}`, { number: 7 }),
    admitted: 503,
  })),
  // E5/E6 local gallery, bound to the fixture's project a.
  {
    route: "POST /api/e5/projects/:projectId/preview",
    project: A,
    send: (who) => call(who, "POST", `/api/e5/projects/${A()}/preview`, { build: "base" }),
    admitted: 200,
  },
  {
    route: "POST /api/e5/projects/:projectId/requests/:requestId/preview",
    project: A,
    send: (who) => call(who, "POST", `${galleryRoute()}/preview`, { build: "base" }),
    admitted: 200,
  },
  {
    route: "POST /api/e5/projects/:projectId/requests/:requestId/annotation",
    project: A,
    subject: { refused: "lead", admitted: "lead" },
    send: (who) =>
      call(who, "POST", `${galleryRoute()}/annotation`, { ...command(), comment: "Note" }),
    admitted: 409,
  },
  {
    route: "POST /api/e5/projects/:projectId/requests/:requestId/review",
    project: A,
    subject: { refused: "pos", admitted: "pos" },
    send: (who) =>
      call(who, "POST", `${galleryRoute()}/review`, {
        ...command(),
        fingerprint: zero,
        status: "passed",
        notes: "Revue",
      }),
    admitted: 409,
  },
  {
    route: "POST /api/e5/projects/:projectId/requests/:requestId/decision",
    project: A,
    subject: { refused: "neg", admitted: "neg" },
    send: (who) =>
      call(who, "POST", `${galleryRoute()}/decision`, {
        ...command(),
        fingerprint: zero,
        outcome: "correction_requested",
        note: "Décision",
      }),
    admitted: 409,
  },
  {
    route: "PUT /api/e6/projects/:projectId/requests/:requestId/mandates",
    project: A,
    send: (who) =>
      call(who, "PUT", `/api/e6/projects/${A()}/requests/${RA}/mandates`, {
        ...command(),
        fingerprint: zero,
        reviewerId: ids.pos,
        deciderId: ids.neg,
      }),
    admitted: 409,
  },
  {
    route: "POST /api/e6/projects/:projectId/requests/:requestId/candidate",
    project: A,
    subject: { refused: "lead", admitted: "lead" },
    send: (who) =>
      call(who, "POST", `/api/e6/projects/${A()}/requests/${RA}/candidate`, {
        ...command(),
        fingerprint: zero,
      }),
    admitted: 409,
  },
  {
    route: "POST /api/e6/projects/:projectId/requests/:requestId/preview/first",
    project: A,
    // A selected corrected candidate, seeded with the triggers off before each call: reaching one
    // takes the whole E6 recipe (quality/e6), and without it both members meet 404.
    send: async (who) => {
      await seeded(
        `INSERT INTO e6_local_gallery_selections(request_id,project_id,actor_id,request_key,
           payload_hash,first_manifest,corrected_manifest,annotation_sequence,correction_sequence)
         VALUES($1,$2,$3,$4,$5,$6,$7,1,1)`,
        [
          RA,
          A(),
          ids.lead,
          randomUUID(),
          zero,
          gallery.gallery.identity,
          gallery.corrected?.identity,
        ],
      );
      try {
        return await call(who, "POST", `${e6()}/preview/first`);
      } finally {
        await pool.query("DELETE FROM e6_local_gallery_selections WHERE request_id=$1", [RA]);
      }
    },
    admitted: 200,
  },
  // Last: cancelling the request needs its current version (its guard runs after).
  {
    route: "POST /api/e3/projects/:projectId/requests/:requestId/cancel",
    send: async (who) => call(who, "POST", `${req()}/cancel`, command(await current(R))),
    admitted: 200,
  },
];

const pairKey = (pair: Pair) => pairNeeds(pair).join("+");
const rowPair = (route: string): Pair => {
  const pairs = ROUTE_CAPABILITIES[route];
  if (pairs?.length !== 1) throw new Error(`${route}: name the pair`);
  return pairs[0] as Pair;
};

beforeAll(async () => {
  const boot = createFixtureBootstrap(db, context);
  for (const who of ["lead", "pos", "neg"] as const) {
    const email = `droits-${who}-${randomUUID()}@example.invalid`;
    const password = randomUUID() + randomUUID();
    const person = await boot.api.signUpEmail({
      body: { name: `Recette droits ${who}`, email, password },
    });
    ids[who] = person.user.id;
    await pool.query(
      "INSERT INTO organization_memberships(organization_id,user_id,can_create_projects) VALUES($1,$2,$3)",
      [organizationId, ids[who], who === "lead"],
    );
    const login = await app.inject({
      method: "POST",
      url: "/api/e1/login",
      headers,
      payload: { email, password },
    });
    expect(login.statusCode).toBe(200);
    cookies[who] = login.cookies.map(({ name, value }) => `${name}=${value}`).join("; ");
  }
  const created = async (url: string, body: object) => {
    const response = await call("lead", "POST", url, {
      organizationId,
      ...key(),
      content,
      ...body,
    });
    expect(response.statusCode, response.body).toBe(201);
    return ProjectResponseSchema.parse(response.json()).project.id;
  };
  G = await created("/api/e3/git/projects", {
    name: "Droits Git",
    repository: origin.repository,
    branch: origin.branch,
    expectedSha: origin.sha,
  });
  I = await created("/api/e3/idea/projects", { name: "Droits idée" });
  R = await submit("lead", G);
  await hold(G, "pos", ["project.read", "project.submit_requests"]);
  D = await submit("pos", G);
  const triaged = await call("lead", "PUT", `${req(G, D)}/triage`, {
    ...command(await current(D)),
    channel: "documentation",
    risk: "low",
    priority: 1,
  });
  expect(triaged.statusCode, triaged.body).toBe(200);
  // The tracked-pull association, made by lead (who manages G's workflow).
  const bound = await call("lead", "PUT", `${e1()}/repositories/${linked.id}`, {
    fullName: linked.fullName,
    visibility: linked.visibility,
    branch: "main",
    usage: "",
    accessMode: "read_write",
  });
  expect(bound.statusCode, bound.body).toBe(200);
  // pos is G's pilot operator; the release and target are never reached.
  pilotDir = mkdtempSync(path.join(tmpdir(), "crewmunk-collab08-pilot-"));
  const pilotKey = () => randomUUID().replaceAll("-", "").padEnd(43, "k");
  writeFileSync(
    path.join(pilotDir, "pilot.json"),
    JSON.stringify({
      id: randomUUID(),
      port: await availablePort(),
      controlKey: pilotKey(),
      projects: { [G]: { branch: "main", operators: [ids.pos], readKey: pilotKey() } },
    }),
    { mode: 0o600 },
  );
  process.env.CREWMUNK_PILOT_DIR = pilotDir;
  // The gallery request: lead submits it in project a and names pos reviewer and neg decider, who
  // hold the formal roles project a requires and the capability each mandate pins.
  await hold(A(), "lead", ["project.read", "project.submit_requests", "project.manage_roles"]);
  await hold(A(), "pos", ["project.read", "project.review_candidate"]);
  await hold(A(), "neg", ["project.read", "project.accept_candidate"]);
  for (const [who, role] of [
    ["pos", "quality"],
    ["neg", "business"],
  ] as const)
    await pool.query(
      "INSERT INTO workflow_role_assignments(project_id,user_id,role,granted_by) VALUES($1,$2,$3,$4)",
      [A(), ids[who], role, ids.lead],
    );
  RA = await submit("lead", A());
  const state = (await call("lead", "GET", galleryRoute())).json();
  const named = await call("lead", "PUT", `/api/e6/projects/${A()}/requests/${RA}/mandates`, {
    ...key(),
    expectedVersion: state.expectedVersion,
    fingerprint: state.fingerprint,
    reviewerId: ids.pos,
    deciderId: ids.neg,
  });
  expect(named.statusCode, named.body).toBe(200);
}, 60_000);
afterAll(async () => {
  Reflect.deleteProperty(process.env, "CREWMUNK_PILOT_DIR");
  if (pilotDir) rmSync(pilotDir, { recursive: true, force: true });
  // Project a is shared with later suites: its members are restored.
  if (ids.lead) {
    const mine = [ids.lead, ids.pos, ids.neg];
    await pool.query(
      "DELETE FROM workflow_role_assignments WHERE project_id=$1 AND user_id=ANY($2)",
      [A(), mine],
    );
    await pool.query("DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=ANY($2)", [
      A(),
      mine,
    ]);
    await pool.query("DELETE FROM project_memberships WHERE project_id=$1 AND user_id=ANY($2)", [
      A(),
      mine,
    ]);
  }
  await app.close();
  await pool.end();
});

it("COLLAB08-02 every capability row has its HTTP pair, and every reviewed exception is outside it", () => {
  const sent = new Set(
    cases.map(({ route, pair }) => `${route} ${pairKey(pair ?? rowPair(route))}`),
  );
  const rows = Object.entries(ROUTE_CAPABILITIES).flatMap(([route, pairs]) =>
    pairs.map((pair) => `${route} ${pairKey(pair)}`),
  );
  expect(rows.filter((row) => !sent.has(row))).toEqual([]);
  expect([...sent].filter((row) => !rows.includes(row))).toEqual([]);
  expect(cases.some(({ route }) => route in NOT_PROJECT_CAPABILITY)).toBe(false);
});

it("COLLAB08-02 each mutating route refuses the member without its capability and admits the holder", async () => {
  for (const entry of cases) {
    const pair = entry.pair ?? rowPair(entry.route);
    const needs = pairNeeds(pair);
    const last = needs.at(-1) as Need;
    const project = (entry.project ?? (() => G))();
    const { refused, admitted } = entry.subject ?? { refused: "neg", admitted: "pos" };
    const name = `${entry.route} [${pairKey(pair)}]`;
    let own: string | undefined;
    if (entry.own) {
      await hold(project, refused, ["project.read"]);
      own = await entry.own();
    }
    // Refused: every project capability but the last need, and no organisation grant.
    await hold(
      project,
      refused,
      ALL.filter((capability) => capability !== last),
    );
    await grantOrg(refused, false, false);
    const no = await entry.send(refused, own);
    const read = last === "project.read";
    expect.soft(no.statusCode, `${name} refused: ${no.body}`).toBe(read ? 404 : 403);
    expect.soft(no.body, name).toContain(`"code":"${read ? "NOT_FOUND" : "FORBIDDEN"}"`);
    // Admitted: project.read and exactly the needs.
    await hold(project, admitted, [
      "project.read",
      ...needs.filter((need) => (ALL as readonly string[]).includes(need)),
    ]);
    await grantOrg(
      admitted,
      needs.includes("org.can_create_projects"),
      needs.includes("org.can_reconcile_budget"),
    );
    const yes = await entry.send(admitted, own);
    expect.soft(yes.statusCode, `${name} admitted: ${yes.body}`).toBe(entry.admitted);
    expect.soft(yes.body, `${name} admitted`).not.toContain('"code":"FORBIDDEN"');
    await grantOrg(admitted, false, false);
  }
});

// Revision also admits the request's author holding project.submit_requests (routes.ts): pos
// authored D and holds no project.manage_workflow either time.
it("COLLAB08-02 the author revises their own request with project.submit_requests only", async () => {
  const revise = async () =>
    call("pos", "PUT", `${req(G, D)}/revision`, {
      ...command(await current(D)),
      title: "Document révisé",
      objective: "Vérifier chaque route",
      result: "Un refus par droit manquant",
      criteria: ["La route refuse"],
      impacts: "",
    });
  await hold(G, "pos", ["project.read"]);
  const no = await revise();
  expect(no.statusCode, no.body).toBe(403);
  expect(no.body).toContain('"code":"FORBIDDEN"');
  await hold(G, "pos", ["project.read", "project.submit_requests"]);
  const yes = await revise();
  expect(yes.statusCode, yes.body).toBe(200);
});

// PROJECT-ID-01: a :projectId PostgreSQL cannot read as a uuid names no project. It answers as an
// unknown project does (same status and body, so no new oracle) and never reaches SQL, where it
// failed as a 500 (22P02). One route per way in: the access transaction itself (config), the
// lock-free read (request list) and the workflow command transaction (submission preview).
it("PROJECT-ID-01 a malformed project id answers as an unknown project", async () => {
  const routes: [string, (project: string) => string, unknown?][] = [
    ["GET", (p) => `${e3(p)}/config`],
    ["GET", (p) => `${e3(p)}/requests`],
    ["POST", (p) => `${e3(p)}/submission-previews`, { ...key(), source }],
  ];
  for (const [method, url, body] of routes) {
    const unknown = await call("lead", method, url(randomUUID()), body);
    expect(unknown.statusCode, `${method} ${url(":unknown")}: ${unknown.body}`).toBe(404);
    for (const malformed of ["not-a-uuid", `${G}x`, "0"]) {
      const answer = await call("lead", method, url(malformed), body);
      expect
        .soft(
          { status: answer.statusCode, body: answer.body },
          `PROJECT-ID-01 ${method} ${url(malformed)}`,
        )
        .toEqual({ status: unknown.statusCode, body: unknown.body });
    }
  }
});

// ROUTE-ID-01: the same for the other ids a route sends to SQL (request, submission preview, run,
// question) and for a revision number, which PostgreSQL reads as an int4 above zero: a malformed
// one answers as an unknown one does, after the same checks, and never reaches SQL, where it
// failed as a 500 (22P02, 22003; a non-number revision answered 400 before).
it("ROUTE-ID-01 a malformed id or revision answers as an unknown one", async () => {
  // "" too: an empty path segment must not read as no id at all (a new question).
  const malformedIds = ["not-a-uuid", `${R}x`, "0", ""];
  // A question needs an open request, and COLLAB08-02 ends by cancelling R.
  const open = await submit("lead", G);
  const question = async () => ({
    ...command(await current(open)),
    text: "Question ?",
    recipientId: ids.lead,
    blocking: false,
    taskKeys: [],
  });
  const routes: [string, (id: string) => string, string[], string, (() => unknown)?][] = [
    [
      "POST",
      (x) => `${e3()}/submission-previews/${x}/confirm`,
      malformedIds,
      randomUUID(),
      async () => ({ sha256: zero }),
    ],
    ["GET", (x) => `${req(G, x)}/revisions/1`, malformedIds, randomUUID()],
    ["GET", (x) => `${req(G, x)}/plans/1`, malformedIds, randomUUID()],
    [
      "POST",
      (x) => `${req(G, x)}/tasks/t/runs`,
      malformedIds,
      randomUUID(),
      async () => ({ ...command(), basisHash: zero, planRevision: 1 }),
    ],
    ["GET", (x) => `${req(G, x)}/runs/${randomUUID()}`, malformedIds, randomUUID()],
    ["GET", (x) => `${req()}/runs/${x}`, malformedIds, randomUUID()],
    ["POST", (x) => `${req(G, x)}/runs/${randomUUID()}/cancel`, malformedIds, randomUUID(), key],
    ["POST", (x) => `${req()}/runs/${x}/cancel`, malformedIds, randomUUID(), key],
    ["PUT", (x) => `${req(G, open)}/questions/${x}`, malformedIds, randomUUID(), question],
    ...(["revisions", "plans"] as const).map(
      (kind): [string, (n: string) => string, string[], string] => [
        "GET",
        (n) => `${req()}/${kind}/${n}`,
        ["abc", "0", "-1", "1.5", "01", "2147483648", "99999999999"],
        String(stale),
      ],
    ),
  ];
  for (const [method, url, malformed, unknownId, body] of routes) {
    const unknown = await call("lead", method, url(unknownId), await body?.());
    expect(unknown.statusCode, `${method} ${url(":unknown")}: ${unknown.body}`).toBe(404);
    for (const value of malformed) {
      const answer = await call("lead", method, url(value), await body?.());
      expect
        .soft(
          { status: answer.statusCode, body: answer.body },
          `ROUTE-ID-01 ${method} ${url(value)}`,
        )
        .toEqual({ status: unknown.statusCode, body: unknown.body });
    }
  }
  // A revision that exists still reads.
  expect((await call("lead", "GET", `${req()}/revisions/1`)).statusCode).toBe(200);
});
