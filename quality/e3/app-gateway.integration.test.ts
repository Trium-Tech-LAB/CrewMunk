// P3 lot B (ADR-017, contract §5): the App gateway is the one way CrewMunk reads GitHub or Linear.
// Each call re-reads the caller's right to read the project, the project's connection and, for
// GitHub, its linked repositories; it is bounded per execution and recorded before it leaves; it
// goes to the App's fixed address only, without following a redirect; and only the operation's
// fields come back, each bounded. Every call goes to a stand-in `fetch`: no App is called.
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { PROJECT_APPS } from "@crewmunk/contracts";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { modelSecrets } from "../../apps/api/dist/model-secrets.js";
import {
  APP_CALLS_PER_EXECUTION,
  createAppGateway,
} from "../../apps/api/dist/workflow/app-gateway.js";
import { createDatabase } from "../../packages/db/dist/index.js";
import { readE3Context } from "./context.mjs";

const context = readE3Context(process.env.CREWMUNK_E3_CONTEXT_PATH);
const fixture = JSON.parse(readFileSync(context.fixturePath, "utf8"));
const ids = fixture.identities;
const { pool } = createDatabase(context.databaseUrl);
const secrets = modelSecrets(randomBytes(32));
const otherHost = modelSecrets(randomBytes(32));

const GITHUB_KEY = `github_pat_${"Gw".repeat(20)}ABCD`;
const LINEAR_KEY = `lin_api_${"Lg".repeat(20)}EFGH`;

type Sent = { url: string; init: RequestInit };
let sent: Sent[] = [];
// The nth request sent; a missing one fails the case.
const nth = (n = 0) => {
  const found = sent[n];
  if (!found) throw new Error(`no request ${n} was sent`);
  return found;
};
// The answer the stand-in gives next, by URL; a function may also act before answering.
let answer: (url: string, init: RequestInit) => Response | Promise<Response>;
const appFetch = (async (url: string | URL, init: RequestInit = {}) => {
  sent.push({ url: String(url), init });
  return answer(String(url), init);
}) as typeof fetch;
const gateway = createAppGateway(pool, appFetch, secrets);

// A: e reads it (project.read), a is a member without project.read. B: d reads it, no App linked.
const org = randomUUID();
const P = { a: randomUUID(), b: randomUUID() };
const projects = Object.values(P);
const execution = () => randomUUID();
const asE = (executionId = execution()) => ({
  projectId: P.a,
  actorId: ids.e.id,
  executionId,
});
const calls = async (executionId: string) =>
  (
    await pool.query("SELECT * FROM project_app_calls WHERE execution_id=$1 ORDER BY call_index", [
      executionId,
    ])
  ).rows;
const appRow = async (app: string) =>
  (await pool.query("SELECT * FROM project_apps WHERE project_id=$1 AND app=$2", [P.a, app]))
    .rows[0];
async function connect(app: "github" | "linear", key: string, sealer = secrets) {
  await pool.query(
    `INSERT INTO project_apps(project_id,app,account,secret_ciphertext,key_id,hint,connected_by)
     VALUES($1,$2,'someone',$3,$4,$5,$6)
     ON CONFLICT (project_id,app) DO UPDATE SET secret_ciphertext=excluded.secret_ciphertext,
       key_id=excluded.key_id, refused_at=NULL`,
    [P.a, app, sealer.seal(key, { projectId: P.a, app }), sealer.keyId, key.slice(-4), ids.e.id],
  );
}
const issue = (number: number, extra: object = {}) => ({
  number,
  title: `Issue ${number}`,
  state: "open",
  user: { login: "octocat", id: 1, site_admin: false },
  labels: [{ name: "bug", id: 9 }],
  comments: 2,
  created_at: "2026-12-01T00:00:00Z",
  updated_at: "2026-12-02T00:00:00Z",
  html_url: `https://github.com/acme/web/issues/${number}`,
  node_id: "I_secret_node",
  body: "the body",
  ...extra,
});

beforeAll(async () => {
  const statements: [string, unknown[]][] = [
    ["INSERT INTO organizations(id,name) VALUES($1,'Gateway')", [org]],
    [
      "INSERT INTO projects(id,organization_id,name) VALUES($1,$3,'Gateway A'),($2,$3,'Gateway B')",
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
       VALUES($1,$3,'project.read'),($2,$4,'project.read')`,
      [P.a, P.b, ids.e.id, ids.d.id],
    ],
    [
      `INSERT INTO project_github_repositories(project_id,repository_id,full_name,visibility,branch,usage)
       VALUES($1,'424242','Acme/Web','private','main',''),($1,'gitlab:4343','acme/lab','private','main','')`,
      [P.a],
    ],
  ];
  for (const [sql, values] of statements) await pool.query(sql, values);
  await connect("github", GITHUB_KEY);
  await connect("linear", LINEAR_KEY);
});
beforeEach(() => {
  sent = [];
  answer = () => Response.json([]);
});
afterAll(async () => {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query("SET LOCAL session_replication_role=replica");
    for (const table of [
      "project_app_calls",
      "project_apps",
      "project_github_repositories",
      "project_capabilities",
      "project_memberships",
      "workflow_authority_versions",
    ])
      await c.query(`DELETE FROM ${table} WHERE project_id=ANY($1::uuid[])`, [projects]);
    await c.query("DELETE FROM projects WHERE id=ANY($1::uuid[])", [projects]);
    await c.query("DELETE FROM organization_memberships WHERE organization_id=$1", [org]);
    await c.query("DELETE FROM organizations WHERE id=$1", [org]);
    await c.query("COMMIT");
  } finally {
    c.release();
    await pool.end();
  }
});

it("APP-GW-01 reads a linked repository's issues: fixed address, key, no redirect, kept fields only, recorded", async () => {
  answer = () => Response.json([issue(1), issue(2, { pull_request: { url: "x" } }), issue(3)]);
  const executionId = execution();
  // The repository is matched as GitHub does, whatever its case.
  const result = await gateway.call(asE(executionId), "github.listIssues", {
    repository: "acme/web",
    state: "all",
    page: 2,
  });
  expect(result.ok).toBe(true);
  const data = (result as { data: Record<string, unknown>[] }).data;
  // The pull request is left out; no field the operation does not keep comes back.
  expect(data.map((item) => item.number)).toEqual([1, 3]);
  expect(Object.keys(data[0] ?? {}).sort()).toEqual(
    [
      "author",
      "comments",
      "createdAt",
      "labels",
      "number",
      "state",
      "title",
      "updatedAt",
      "url",
    ].sort(),
  );
  expect(data[0]).toMatchObject({ author: "octocat", labels: ["bug"] });
  expect(JSON.stringify(data)).not.toContain("secret_node");
  expect(sent).toHaveLength(1);
  expect(nth().url).toBe(
    `${PROJECT_APPS.github.host}/repos/acme/web/issues?state=all&per_page=20&page=2`,
  );
  expect(nth().init.redirect).toBe("manual");
  expect(nth().init.signal).toBeInstanceOf(AbortSignal);
  const headers = new Headers(nth().init.headers);
  expect(headers.get("authorization")).toBe(`Bearer ${GITHUB_KEY}`);
  expect(headers.get("x-github-api-version")).toBe("2026-03-10");
  const [row] = await calls(executionId);
  expect(row).toMatchObject({
    project_id: P.a,
    app: "github",
    operation: "github.listIssues",
    actor_id: ids.e.id,
    call_index: 0,
    outcome: "ok",
  });
  expect(row.ended_at.getTime()).toBeGreaterThanOrEqual(row.started_at.getTime());
  // The record holds no key, input or answer.
  expect(JSON.stringify(row)).not.toMatch(/github_pat_|acme|Issue 1/);
});

it("APP-GW-02 rights are re-read at each call: a member without project.read, or one who left, sends nothing", async () => {
  const executionId = execution();
  expect(
    await gateway.call({ projectId: P.a, actorId: ids.a.id, executionId }, "linear.listTeams", {}),
  ).toEqual({ ok: false, reason: "not_allowed" });
  // d reads project B, not project A.
  expect(
    await gateway.call({ projectId: P.a, actorId: ids.d.id, executionId }, "linear.listTeams", {}),
  ).toEqual({ ok: false, reason: "not_allowed" });
  await pool.query(
    "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability='project.read'",
    [P.a, ids.e.id],
  );
  try {
    expect(await gateway.call(asE(executionId), "linear.listTeams", {})).toEqual({
      ok: false,
      reason: "not_allowed",
    });
  } finally {
    await pool.query(
      "INSERT INTO project_capabilities(project_id,user_id,capability) VALUES($1,$2,'project.read')",
      [P.a, ids.e.id],
    );
  }
  expect(sent).toEqual([]);
  expect(await calls(executionId)).toEqual([]);
});

it("APP-GW-03 refuses, without sending, an unknown operation, a bad input, an unlinked repository and an unconnected App", async () => {
  const executionId = execution();
  const cases: [string, unknown, string][] = [
    ["github.deleteRepository", {}, "unknown_operation"],
    ["__proto__", {}, "unknown_operation"],
    ["github.listIssues", { repository: "acme/.." }, "invalid_input"],
    ["github.listIssues", { repository: "acme/web", extra: 1 }, "invalid_input"],
    ["github.getIssue", { repository: "acme/web", number: 0 }, "invalid_input"],
    ["github.listIssues", { repository: "acme/other" }, "repository_not_linked"],
    // A GitLab repository of the same name is not a GitHub one.
    ["github.listIssues", { repository: "acme/lab" }, "repository_not_linked"],
    ["linear.getIssue", { issue: "ENG-1 OR 1=1" }, "invalid_input"],
  ];
  for (const [operation, input, reason] of cases)
    expect(await gateway.call(asE(executionId), operation, input), operation).toEqual({
      ok: false,
      reason,
    });
  // Project B has no App connected.
  expect(
    await gateway.call({ projectId: P.b, actorId: ids.d.id, executionId }, "linear.listTeams", {}),
  ).toEqual({ ok: false, reason: "not_connected" });
  expect(sent).toEqual([]);
  expect(await calls(executionId)).toEqual([]);
});

it("APP-GW-04 bounds the calls of one execution, also when they are sent at once", async () => {
  answer = () => Response.json({ data: { teams: { nodes: [] } } });
  const executionId = execution();
  const results = await Promise.all(
    Array.from({ length: APP_CALLS_PER_EXECUTION + 5 }, () =>
      gateway.call(asE(executionId), "linear.listTeams", {}),
    ),
  );
  expect(results.filter((r) => r.ok)).toHaveLength(APP_CALLS_PER_EXECUTION);
  expect(results.filter((r) => !r.ok)).toEqual(
    Array(5).fill({ ok: false, reason: "limit_reached" }),
  );
  expect(sent).toHaveLength(APP_CALLS_PER_EXECUTION);
  expect((await calls(executionId)).map((row) => row.call_index)).toEqual(
    Array.from({ length: APP_CALLS_PER_EXECUTION }, (_, i) => i),
  );
  // Another execution starts its own count.
  expect((await gateway.call(asE(), "linear.listTeams", {})).ok).toBe(true);
});

it("APP-GW-05 a redirect is not followed; a failed, oversized or unexpected answer is a refusal", async () => {
  const cases: [() => Response | Promise<Response>, string][] = [
    [
      () => new Response(null, { status: 302, headers: { location: "https://attacker.test/" } }),
      "unexpected",
    ],
    [
      () => {
        throw new TypeError("fetch failed");
      },
      "unreachable",
    ],
    [() => new Response("x".repeat(2 * 1024 * 1024 + 1), { status: 200 }), "unexpected"],
    [() => new Response("not json", { status: 200 }), "unexpected"],
    [() => Response.json({ not: "a list" }), "unexpected"],
    [() => new Response("{}", { status: 500 }), "unexpected"],
    [() => new Response("{}", { status: 404 }), "not_found"],
    [() => new Response("{}", { status: 429 }), "limit_reached"],
    [
      () => new Response("{}", { status: 403, headers: { "x-ratelimit-remaining": "0" } }),
      "limit_reached",
    ],
  ];
  const executionId = execution();
  for (const [respond, reason] of cases) {
    answer = respond;
    expect(
      await gateway.call(asE(executionId), "github.listPullRequests", { repository: "Acme/Web" }),
      reason,
    ).toEqual({ ok: false, reason });
  }
  expect(sent).toHaveLength(cases.length);
  expect(sent.every((s) => s.url.startsWith(`${PROJECT_APPS.github.host}/`))).toBe(true);
  expect((await calls(executionId)).map((row) => row.outcome)).toEqual(
    cases.map(([, reason]) => reason),
  );
  // None of these marks the key refused.
  expect((await appRow("github")).refused_at).toBeNull();
});

it("APP-GW-06 Linear: bare key, kept fields, text cleaned and bounded, unknown issue and limit", async () => {
  answer = () =>
    Response.json({
      data: {
        issue: {
          identifier: "ENG-7",
          title: "Fix\u0007 the‮ login",
          url: "https://linear.app/acme/issue/ENG-7",
          priority: 2,
          createdAt: "2026-12-01T00:00:00.000Z",
          updatedAt: "2026-12-02T00:00:00.000Z",
          state: { name: "In Progress", type: "started" },
          assignee: { name: "Ada", email: "ada@acme.test" },
          team: { key: "ENG", name: "Engineering" },
          description: `line one\n${"d".repeat(9000)}`,
          comments: { nodes: [{ body: "c".repeat(3000), createdAt: "x", user: { name: "Bob" } }] },
        },
      },
    });
  const result = await gateway.call(asE(), "linear.getIssue", { issue: "ENG-7" });
  expect(result.ok).toBe(true);
  const data = (result as { data: Record<string, unknown> }).data;
  expect(data).toMatchObject({
    identifier: "ENG-7",
    title: "Fix  the  login",
    state: "In Progress",
    done: false,
    assignee: "Ada",
    team: "ENG",
  });
  expect(JSON.stringify(data)).not.toContain("ada@acme.test");
  expect((data.description as string).startsWith("line one\n")).toBe(true);
  expect(data.description).toHaveLength(8000);
  expect((data.comments as { body: string }[])[0]?.body).toHaveLength(2000);
  expect(nth().url).toBe(`${PROJECT_APPS.linear.host}/graphql`);
  expect(new Headers(nth().init.headers).get("authorization")).toBe(LINEAR_KEY);
  expect(JSON.parse(String(nth().init.body)).variables).toEqual({ id: "ENG-7" });

  answer = () =>
    Response.json(
      { errors: [{ message: "Entity not found: Issue" }], data: null },
      { status: 200 },
    );
  expect(await gateway.call(asE(), "linear.getIssue", { issue: "ENG-8" })).toEqual({
    ok: false,
    reason: "not_found",
  });
  answer = () =>
    Response.json(
      { errors: [{ message: "Rate limited", extensions: { code: "RATELIMITED" } }] },
      { status: 400 },
    );
  expect(await gateway.call(asE(), "linear.listIssues", { team: "ENG" })).toEqual({
    ok: false,
    reason: "limit_reached",
  });
  // The list's filter is built from the typed input only.
  answer = () => Response.json({ data: { issues: { nodes: [] } } });
  await gateway.call(asE(), "linear.listIssues", { team: "ENG", search: "login", open: false });
  expect(JSON.parse(String(sent.at(-1)?.init.body)).variables).toEqual({
    first: 20,
    filter: { team: { key: { eq: "ENG" } }, title: { containsIgnoreCase: "login" } },
  });
});

it("APP-GW-07 a key the App refuses is marked refused and serves no further call, unless it was replaced meanwhile", async () => {
  // Replaced while the call was out: the new key is not marked.
  answer = async () => {
    await connect("linear", `lin_api_${"Nw".repeat(20)}IJKL`);
    return Response.json(
      { errors: [{ message: "x", extensions: { code: "AUTHENTICATION_ERROR" } }] },
      { status: 400 },
    );
  };
  expect(await gateway.call(asE(), "linear.listTeams", {})).toEqual({
    ok: false,
    reason: "app_refused",
  });
  expect((await appRow("linear")).refused_at).toBeNull();

  answer = () => new Response('{"message":"Bad credentials"}', { status: 401 });
  expect(
    await gateway.call(asE(), "github.getIssue", { repository: "acme/web", number: 4 }),
  ).toEqual({ ok: false, reason: "app_refused" });
  expect((await appRow("github")).refused_at).toBeInstanceOf(Date);
  sent = [];
  expect(
    await gateway.call(asE(), "github.getIssue", { repository: "acme/web", number: 4 }),
  ).toEqual({ ok: false, reason: "not_connected" });
  expect(sent).toEqual([]);
  // A new key serves again.
  await connect("github", GITHUB_KEY);
  answer = () => Response.json(issue(4));
  const result = await gateway.call(asE(), "github.getIssue", {
    repository: "acme/web",
    number: 4,
  });
  expect(result).toMatchObject({ ok: true, data: { number: 4, body: "the body" } });
});

it("APP-GW-08 a key sealed under another host key is not connected, and the issue endpoint's pull request is not an issue", async () => {
  await connect("linear", LINEAR_KEY, otherHost);
  try {
    expect(await gateway.call(asE(), "linear.listTeams", {})).toEqual({
      ok: false,
      reason: "not_connected",
    });
    expect(sent).toEqual([]);
  } finally {
    await connect("linear", LINEAR_KEY);
  }
  answer = () => Response.json(issue(5, { pull_request: { url: "x" } }));
  expect(
    await gateway.call(asE(), "github.getIssue", { repository: "acme/web", number: 5 }),
  ).toEqual({ ok: false, reason: "not_found" });
});

it("APP-GW-09 a call whose outcome was never written ends as unexpected once long past its time", async () => {
  const lost = randomUUID();
  const recent = randomUUID();
  await pool.query(
    `INSERT INTO project_app_calls(id,project_id,app,operation,actor_id,execution_id,call_index,started_at)
     VALUES($1,$3,'linear','linear.listTeams',$4,$1,0,clock_timestamp()-interval '10 minutes'),
           ($2,$3,'linear','linear.listTeams',$4,$2,0,clock_timestamp())`,
    [lost, recent, P.a, ids.e.id],
  );
  answer = () => Response.json({ data: { teams: { nodes: [] } } });
  expect((await gateway.call(asE(), "linear.listTeams", {})).ok).toBe(true);
  const rows = await pool.query(
    "SELECT id,outcome FROM project_app_calls WHERE id=ANY($1::uuid[]) ORDER BY started_at",
    [[lost, recent]],
  );
  expect(rows.rows).toEqual([
    { id: lost, outcome: "unexpected" },
    { id: recent, outcome: null },
  ]);
});
