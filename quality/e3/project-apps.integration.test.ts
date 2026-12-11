// P3 lot A (ADR-017): a project's connected Apps. Only a person with Can manage
// (`project.manage_access`) connects, checks or removes one; every member sees which are connected
// and as whom, without the key's hint. A key is checked with the App before it is kept, sealed with
// the host's key (CREWMUNK_MODEL_SECRETS_KEY_FILE) and never returned, logged or audited in clear.
// Every call to GitHub or Linear goes to a stand-in `fetch` (E3Options.appFetch): no App is called.
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { E3ErrorDetails, PROJECT_APPS } from "@crewmunk/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildApp } from "../../apps/api/dist/app.js";
import { createDatabase } from "../../packages/db/dist/index.js";
import { readE3Context } from "./context.mjs";

const context = readE3Context(process.env.CREWMUNK_E3_CONTEXT_PATH);
const fixture = JSON.parse(readFileSync(context.fixturePath, "utf8"));
const ids = fixture.identities;
const { pool } = createDatabase(context.databaseUrl);
const keyDir = mkdtempSync(path.join(tmpdir(), "project-apps-"));
const keyFile = path.join(keyDir, "model-secrets.key");
writeFileSync(keyFile, randomBytes(32).toString("hex"), { mode: 0o600 });

const GITHUB_KEY = `github_pat_${"Gh".repeat(20)}WXYZ`;
const GITHUB_REPLACED = `github_pat_${"Rp".repeat(20)}RRRR`;
const LINEAR_KEY = `lin_api_${"Ln".repeat(20)}9876`;
const REVOKED = new Set<string>();

// The stand-in GitHub and Linear: who each key is, or a refusal for a key they do not know.
const seen: { url: string; authorization: string | null }[] = [];
const appFetch = (async (url: string | URL, init: RequestInit = {}) => {
  const authorization = new Headers(init.headers).get("authorization");
  seen.push({ url: String(url), authorization });
  const key = authorization?.replace(/^Bearer /, "") ?? "";
  if (String(url) === `${PROJECT_APPS.github.host}/user`) {
    if (![GITHUB_KEY, GITHUB_REPLACED].includes(key) || REVOKED.has(key))
      return new Response('{"message":"Bad credentials"}', { status: 401 });
    return Response.json({ login: key === GITHUB_KEY ? "octocat" : "hubot" });
  }
  if (String(url) === `${PROJECT_APPS.linear.host}/graphql`) {
    if (key !== LINEAR_KEY || REVOKED.has(key))
      return Response.json(
        {
          errors: [
            { message: "Authentication required", extensions: { code: "AUTHENTICATION_ERROR" } },
          ],
        },
        { status: 400 },
      );
    return Response.json({
      data: { viewer: { name: "Ada Lovelace" }, organization: { name: "Acme" } },
    });
  }
  throw new TypeError("fetch failed");
}) as typeof fetch;

const build = (key: string | undefined) => {
  if (key === undefined) Reflect.deleteProperty(process.env, "CREWMUNK_MODEL_SECRETS_KEY_FILE");
  else process.env.CREWMUNK_MODEL_SECRETS_KEY_FILE = key;
  try {
    return Reflect.apply(buildApp, null, [
      context,
      { artifactRoot: path.join(context.artifactRoot, "e2"), simulationOnly: true },
      { ...context, simulationOnly: true, appFetch },
    ]);
  } finally {
    Reflect.deleteProperty(process.env, "CREWMUNK_MODEL_SECRETS_KEY_FILE");
  }
};
const app = build(keyFile);
type App = typeof app;
// Built once `app` is closed: one workflow worker and one E2 API per database.
let keyless: App | undefined;

// A: e manages it, a is a plain member. B: d manages it; neither e nor a belongs to it.
const org = randomUUID();
const P = { a: randomUUID(), b: randomUUID() };
const projects = Object.values(P);
const cookies: Record<string, string> = {};
const headers = {
  origin: context.webOrigin,
  "x-crewmunk-csrf": "1",
  "x-crewmunk-project-representation": "3",
};
async function call(who: string, method: string, url: string, body?: unknown, on: App = app) {
  const response = await on.inject({
    method: method as "GET",
    url,
    headers: { ...headers, cookie: cookies[who] ?? "" },
    ...(body === undefined ? {} : { payload: body as object }),
  });
  return {
    status: response.statusCode,
    text: response.body,
    body: response.body ? JSON.parse(response.body) : null,
  };
}
async function login(person: { email: string; password: string }) {
  const r = await app.inject({
    method: "POST",
    url: "/api/e1/login",
    headers,
    payload: { email: person.email, password: person.password },
  });
  expect(r.statusCode).toBe(200);
  const set = r.headers["set-cookie"];
  return (Array.isArray(set) ? set : [String(set)]).map((s) => s.split(";", 1)[0]).join("; ");
}
const route = (project: string, rest = "") => `/api/e3/projects/${project}/apps${rest}`;
const rows = async (project: string) =>
  (await pool.query("SELECT * FROM project_apps WHERE project_id=$1 ORDER BY app", [project])).rows;
const audit = async () =>
  (
    await pool.query(
      `SELECT type,actor_user_id,payload FROM outbox_events WHERE project_id=ANY($1::uuid[])
       AND type LIKE 'project.app_%' ORDER BY created_at,id`,
      [projects],
    )
  ).rows;
const detail = (name: keyof typeof E3ErrorDetails) => ({
  error: { code: E3ErrorDetails[name].code, message: E3ErrorDetails[name].message },
});
const connect = (who: string, project: string, name: string, key: string, on: App = app) =>
  call(who, "PUT", route(project, `/${name}`), { key }, on);
const KEYS = [GITHUB_KEY, GITHUB_REPLACED, LINEAR_KEY];
const leaks = (text: string) => KEYS.filter((key) => text.includes(key));

beforeAll(async () => {
  const statements: [string, unknown[]][] = [
    ["INSERT INTO organizations(id,name) VALUES($1,'Apps')", [org]],
    [
      "INSERT INTO projects(id,organization_id,name) VALUES($1,$3,'Apps A'),($2,$3,'Apps B')",
      [P.a, P.b, org],
    ],
    [
      "INSERT INTO organization_memberships(organization_id,user_id) VALUES($1,$2),($1,$3),($1,$4)",
      [org, ids.e.id, ids.a.id, ids.d.id],
    ],
    [
      "INSERT INTO project_memberships(project_id,user_id) VALUES($1,$3),($1,$4),($2,$5)",
      [P.a, P.b, ids.e.id, ids.a.id, ids.d.id],
    ],
    [
      `INSERT INTO project_capabilities(project_id,user_id,capability)
       VALUES($1,$3,'project.read'),($1,$3,'project.manage_access'),($1,$4,'project.read'),
             ($1,$4,'project.manage_workflow'),($2,$5,'project.read'),($2,$5,'project.manage_access')`,
      [P.a, P.b, ids.e.id, ids.a.id, ids.d.id],
    ],
  ];
  for (const [sql, values] of statements) await pool.query(sql, values);
  for (const key of ["e", "a", "d"]) cookies[key] = await login(ids[key]);
});
afterAll(async () => {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query("SET LOCAL session_replication_role=replica");
    await c.query("DELETE FROM project_apps WHERE project_id=ANY($1::uuid[])", [projects]);
    await c.query("DELETE FROM outbox_events WHERE project_id=ANY($1::uuid[])", [projects]);
    await c.query("DELETE FROM project_capabilities WHERE project_id=ANY($1::uuid[])", [projects]);
    await c.query("DELETE FROM project_memberships WHERE project_id=ANY($1::uuid[])", [projects]);
    await c.query("DELETE FROM workflow_authority_versions WHERE project_id=ANY($1::uuid[])", [
      projects,
    ]);
    await c.query("DELETE FROM projects WHERE id=ANY($1::uuid[])", [projects]);
    await c.query("DELETE FROM organization_memberships WHERE organization_id=$1", [org]);
    await c.query("DELETE FROM organizations WHERE id=$1", [org]);
    await c.query("COMMIT");
  } finally {
    c.release();
    await (keyless ?? app).close();
    await pool.end();
  }
});

it("APPS-01 a manager connects GitHub: the key is checked first, sealed, and never comes back", async () => {
  const empty = await call("a", "GET", route(P.a));
  expect(empty.body).toEqual({ available: true, canEdit: false, apps: [] });
  const before = seen.length;
  const connected = await connect("e", P.a, "github", `  ${GITHUB_KEY}\n`);
  expect(connected.status).toBe(200);
  expect(leaks(connected.text)).toEqual([]);
  expect(seen.slice(before)).toEqual([
    { url: `${PROJECT_APPS.github.host}/user`, authorization: `Bearer ${GITHUB_KEY}` },
  ]);
  expect(connected.body).toMatchObject({
    result: "ok",
    app: { app: "github", account: "octocat", hint: "WXYZ", state: "connected" },
  });
  expect(connected.body.app.connectedBy.id).toBe(ids.e.id);
  const [row] = await rows(P.a);
  expect(row.secret_ciphertext).toMatch(/^v1\./);
  expect(leaks(JSON.stringify(row))).toEqual([]);
  expect(row).toMatchObject({ app: "github", hint: "WXYZ", connected_by: ids.e.id });
  expect(await audit()).toEqual([
    {
      type: "project.app_connected",
      actor_user_id: ids.e.id,
      payload: { app: "github", account: "octocat", change: "connected" },
    },
  ]);
  // A plain member sees it, without the hint; another project sees nothing of it.
  const member = await call("a", "GET", route(P.a));
  expect(member.body).toEqual({
    available: true,
    canEdit: false,
    apps: [{ ...connected.body.app, hint: null }],
  });
  expect((await call("d", "GET", route(P.b))).body.apps).toEqual([]);
  expect((await call("d", "GET", route(P.a))).status).toBe(404);
});

it("APPS-02 a key the App refuses, or one of another App, is not kept", async () => {
  const before = seen.length;
  const refused = await connect("e", P.a, "linear", `lin_api_${"No".repeat(20)}`);
  expect(refused.body).toEqual({ result: "refused", app: null });
  const wrong = await connect("e", P.a, "linear", GITHUB_KEY);
  expect(wrong.body).toEqual({ result: "wrong_kind", app: null });
  // The wrong kind of key was sent nowhere.
  expect(seen.length).toBe(before + 1);
  expect((await rows(P.a)).map((row) => row.app)).toEqual(["github"]);
  expect(await audit()).toHaveLength(1);
});

it("APPS-03 a member without Can manage connects, checks and removes nothing", async () => {
  const before = await rows(P.a);
  const calls = seen.length;
  for (const [method, url, body] of [
    ["PUT", route(P.a, "/linear"), { key: LINEAR_KEY }],
    ["PUT", route(P.a, "/github"), { key: GITHUB_REPLACED }],
    ["POST", route(P.a, "/github/check"), {}],
    ["DELETE", route(P.a, "/github"), undefined],
  ] as const) {
    const answer = await call("a", method, url, body);
    expect(answer.status, `${method} ${url}`).toBe(403);
  }
  // Nor can a manager of another project reach this one.
  expect((await connect("d", P.a, "linear", LINEAR_KEY)).status).toBe(404);
  expect((await call("d", "DELETE", route(P.a, "/github"))).status).toBe(404);
  expect(await rows(P.a)).toEqual(before);
  expect(seen.length).toBe(calls);
});

it("APPS-04 Linear connects with its key bare; replacing GitHub's key is audited as such", async () => {
  const linear = await connect("e", P.a, "linear", LINEAR_KEY);
  expect(linear.body.app).toMatchObject({ account: "Ada Lovelace · Acme", hint: "9876" });
  expect(seen.at(-1)).toEqual({
    url: `${PROJECT_APPS.linear.host}/graphql`,
    authorization: LINEAR_KEY,
  });
  const replaced = await connect("e", P.a, "github", GITHUB_REPLACED);
  expect(replaced.body.app).toMatchObject({ account: "hubot", hint: "RRRR", state: "connected" });
  const listed = await call("e", "GET", route(P.a));
  expect(listed.body.apps.map((entry: { app: string }) => entry.app)).toEqual(["github", "linear"]);
  expect((await audit()).slice(1).map((event) => event.payload)).toEqual([
    { app: "linear", account: "Ada Lovelace · Acme", change: "connected" },
    { app: "github", account: "hubot", change: "key_replaced" },
  ]);
});

it("APPS-05 a check finds a revoked key: the App turns refused until a check succeeds", async () => {
  REVOKED.add(LINEAR_KEY);
  const refused = await call("e", "POST", route(P.a, "/linear/check"), {});
  expect(refused.body).toMatchObject({ result: "refused", app: { state: "refused" } });
  expect((await call("a", "GET", route(P.a))).body.apps[1].state).toBe("refused");
  REVOKED.delete(LINEAR_KEY);
  const back = await call("e", "POST", route(P.a, "/linear/check"), {});
  expect(back.body).toMatchObject({ result: "ok", app: { state: "connected" } });
  expect(leaks(refused.text + back.text)).toEqual([]);
});

it("APPS-06 an unknown App answers as an unknown address", async () => {
  for (const [method, url] of [
    ["PUT", route(P.a, "/notion")],
    ["DELETE", route(P.a, "/constructor")],
    ["POST", route(P.a, "/__proto__/check")],
  ] as const) {
    const answer = await call("e", method, url, method === "PUT" ? { key: LINEAR_KEY } : {});
    expect(answer.status, url).toBe(404);
  }
});

it("APPS-07 a key sealed under another host key, or moved to another project, reads as unreadable", async () => {
  await pool.query(
    `INSERT INTO project_apps(project_id,app,account,secret_ciphertext,key_id,hint,connected_by)
     SELECT $2,app,account,secret_ciphertext,key_id,hint,$3 FROM project_apps
     WHERE project_id=$1 AND app='linear'`,
    [P.a, P.b, ids.d.id],
  );
  // Copied as is to project B: its seal names project A, so it never opens there.
  const moved = await call("d", "POST", route(P.b, "/linear/check"), {});
  expect(moved.status).toBe(422);
  expect(moved.body).toEqual(detail("APP_KEY_UNREADABLE"));
  await pool.query("UPDATE project_apps SET key_id='0000000000000000' WHERE project_id=$1", [P.b]);
  const listed = await call("d", "GET", route(P.b));
  expect(listed.body.apps).toEqual([
    expect.objectContaining({ app: "linear", state: "unreadable" }),
  ]);
});

it("APPS-08 removing an App deletes its key and is audited; removing it again finds nothing", async () => {
  const removed = await call("e", "DELETE", route(P.a, "/github"));
  expect(removed.status).toBe(204);
  expect((await rows(P.a)).map((row) => row.app)).toEqual(["linear"]);
  expect((await audit()).at(-1)).toEqual({
    type: "project.app_removed",
    actor_user_id: ids.e.id,
    payload: { app: "github", account: "hubot" },
  });
  expect((await call("e", "DELETE", route(P.a, "/github"))).status).toBe(404);
  expect(leaks(JSON.stringify(await audit()))).toEqual([]);
});

it("APPS-09 a server without a host key keeps no App key and says so", async () => {
  await app.close();
  keyless = build(undefined);
  const listed = await call("e", "GET", route(P.a), undefined, keyless);
  expect(listed.body).toMatchObject({ available: false, canEdit: true });
  expect(listed.body.apps).toEqual([
    expect.objectContaining({ app: "linear", state: "unreadable" }),
  ]);
  const calls = seen.length;
  const refused = await connect("e", P.a, "github", GITHUB_KEY, keyless);
  expect(refused.status).toBe(422);
  expect(refused.body).toEqual(detail("APP_KEYS_UNAVAILABLE"));
  const check = await call("e", "POST", route(P.a, "/linear/check"), {}, keyless);
  expect(check.body).toEqual(detail("APP_KEYS_UNAVAILABLE"));
  expect(seen.length).toBe(calls);
});
